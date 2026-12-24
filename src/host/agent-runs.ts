import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir, uptime } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  GIT_MISSING_WARNING,
  IGNORED_FOLDER_WARNING,
  NO_COMMITS_WARNING,
  NON_GIT_WARNING,
  ignoredFilesWarning,
  isAgentRunIsolation,
  isAgentRunStatus,
  type AgentRunChange,
  type AgentRunIsolation,
  type AgentRunSnapshot,
  type AgentRunStatus
} from '../shared/agent-runs'
const RUN_SKIP_DIRS = new Set(['node_modules', '.git', '.next', '.carbonide', '.turbo', '.vercel'])

export type AgentRunHost = {
  start: (projectRoot: string) => { ok: true; run: AgentRunSnapshot } | { ok: false; error: string }
  stop: (runId: string) => { ok: true; run: AgentRunSnapshot } | { ok: false; error: string }
  list: () => AgentRunSnapshot[]
  accept: (
    runId: string,
    openRoot: string | null
  ) => { ok: true; run: null; changed: string[] } | { ok: false; error: string }
  discard: (runId: string) => { ok: true; run: null } | { ok: false; error: string }
}

type FolderIdentity = {
  ino: string
  birthtime: string | null
}

type RunRecord = {
  id: string
  projectRoot: string
  canonicalRoot: string
  rootIdentity: FolderIdentity | null
  cwd: string
  isolation: AgentRunIsolation
  warning: string | null
  status: AgentRunStatus
  gitRoot: string | null
  worktreeRoot: string | null
  snapshot: Record<string, string>
  worktreeSnapshot: Record<string, string> | null
  startLinks: Record<string, string>
  worktreeStartLinks: Record<string, string> | null
  reviewSnapshot: Record<string, string> | null
  outsideChanges: string[] | null
  ignoredFiles: string[] | null
  ownerPid: number | null
  startedAt: number | null
  starting: boolean
  settled: 'accepted' | 'discarded' | null
  trackedIgnoredAtStart: string[]
  applying: boolean
  applyTargets: string[]
  keptDeletedPaths: string[] | null
}

type TreeWalk = {
  files: string[]
  links: Record<string, string>
}

const META_NAME = 'run.json'
const RUNS_DIR_MODE = 0o700
const OUTSIDE_WARNING_PREFIX = 'This run also edited files outside the opened folder:'
const SKIPPED_PATHS_PREFIX = 'These paths were left out of the isolated copy:'
const TRACKED_SKIPPED_PREFIX = 'Git tracks files in tool folders that runs do not carry over:'
const GIT_SAFE_ARGS = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  // git-lfs runs commands named in the project's own .git/config.
  '-c',
  'filter.lfs.process=',
  '-c',
  'filter.lfs.clean=',
  '-c',
  'filter.lfs.smudge=',
  '-c',
  'filter.lfs.required=false'
]
const GIT_STATUS_TIMEOUT_MS = 60_000

function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    if (parent !== path) {
      return join(canonicalPath(parent), basename(path))
    }
    return resolve(path)
  }
}

// The device number is left out because it can change when the computer restarts or a drive is mounted again.
function folderIdentity(path: string): FolderIdentity | null {
  try {
    const stat = lstatSync(path, { bigint: true })
    if (!stat.isDirectory()) {
      return null
    }
    // Disks without a creation time report zero or the last change time, which does not identify the folder.
    const hasBirthtime = stat.birthtimeNs > 0n && stat.birthtimeNs !== stat.ctimeNs
    return { ino: String(stat.ino), birthtime: hasBirthtime ? String(stat.birthtimeNs) : null }
  } catch {
    return null
  }
}

function isSameFolder(path: string, saved: FolderIdentity | null): boolean {
  if (!saved) {
    return false
  }
  try {
    const stat = lstatSync(path, { bigint: true })
    return (
      stat.isDirectory() &&
      String(stat.ino) === saved.ino &&
      (saved.birthtime === null || String(stat.birthtimeNs) === saved.birthtime)
    )
  } catch {
    return false
  }
}

function isFolderIdentity(value: unknown): value is FolderIdentity {
  if (!value || typeof value !== 'object') {
    return false
  }
  const identity = value as Partial<FolderIdentity>
  return typeof identity.ino === 'string' && (identity.birthtime === null || typeof identity.birthtime === 'string')
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function ownerStillRunning(record: RunRecord): boolean {
  if (typeof record.ownerPid !== 'number' || record.ownerPid === process.pid || !processIsAlive(record.ownerPid)) {
    return false
  }
  // A PID saved before this boot cannot belong to the app that started the run.
  if (typeof record.startedAt === 'number' && record.startedAt < Date.now() - uptime() * 1000 - 2000) {
    return false
  }
  return true
}

function shouldSkipRunEntry(name: string): boolean {
  return RUN_SKIP_DIRS.has(name)
}

function pathSkipped(relativePath: string): boolean {
  return relativePath.split('/').some((part) => shouldSkipRunEntry(part))
}

function insideNestedGit(repoRoot: string, relativePath: string): boolean {
  let current = dirname(join(repoRoot, relativePath))
  const root = resolve(repoRoot)
  while (resolve(current) !== root && resolve(current).startsWith(`${root}${sep}`)) {
    if (existsSync(join(current, '.git'))) {
      return true
    }
    current = dirname(current)
  }
  return false
}

function gitPathList(repoCwd: string, args: string[]): string[] {
  const listed = git(repoCwd, args, GIT_STATUS_TIMEOUT_MS)
  if (!listed.ok) {
    throw new Error(listed.stderr || 'Ignored files could not be listed.')
  }
  return listed.stdout
    .split('\0')
    .filter(Boolean)
    .map((path) => path.replace(/\/+$/, ''))
}

function ignoredRepoPaths(worktreeRoot: string, nestedRoot: string, trackedIgnoredAtStart: string[]): string[] {
  const kept = new Set(trackedIgnoredAtStart)
  const listed = [
    ...gitPathList(worktreeRoot, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']),
    ...gitPathList(worktreeRoot, ['ls-files', '-z', '-c', '-i', '--exclude-standard'])
  ]
  const expanded: string[] = []
  for (const path of listed) {
    const coversKept = [...kept].some((entry) => entry === path || entry.startsWith(`${path}/`))
    // A staged file can sit inside an ignored folder. The folder name alone would hide that file.
    if (coversKept && !kept.has(path)) {
      expanded.push(
        ...gitPathList(worktreeRoot, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', path]),
        ...gitPathList(worktreeRoot, ['ls-files', '-z', '-c', '-i', '--exclude-standard', '--', path])
      )
      continue
    }
    expanded.push(path)
  }
  return [...new Set(expanded.filter((path) => path && !kept.has(path) && !insideNestedGit(nestedRoot, path)))].sort()
}

function submoduleIgnoredRepoPaths(gitRoot: string, treeRoot: string, prefix = ''): string[] {
  const ignored: string[] = []
  let submodules: string[] = []
  try {
    submodules = checkedOutSubmodulePaths(gitRoot)
  } catch {
    // The copy already left an unreadable submodule out. Do not fail the run for the same checkout.
    return ignored
  }
  for (const submodule of submodules) {
    const checkout = join(gitRoot, submodule)
    const copy = join(treeRoot, submodule)
    const repoPrefix = prefix ? `${prefix}/${submodule}` : submodule
    // An uninitialised submodule is an empty folder. Git then answers from the parent repo.
    if (!existsSync(checkout) || !existsSync(copy) || !existsSync(join(checkout, '.git'))) {
      continue
    }
    ignored.push(...submoduleIgnoredRepoPaths(checkout, copy, repoPrefix))
    let files: string[] = []
    try {
      const walked = walkTree(copy, copy, { files: [], links: {} })
      files = [...walked.files, ...Object.keys(walked.links)]
    } catch {
      continue
    }
    let nested: string[] = []
    try {
      nested = checkedOutSubmodulePaths(checkout)
    } catch {
      continue
    }
    files = files.filter(
      (path) =>
        !nested.some((entry) => path === entry || path.startsWith(`${entry}/`)) &&
        !checkoutParentIsLink(checkout, path)
    )
    if (files.length === 0) {
      continue
    }
    const listed = git(
      checkout,
      ['check-ignore', '-z', '--stdin'],
      GIT_STATUS_TIMEOUT_MS,
      `${files.join('\0')}\0`
    )
    if (listed.status === 1) {
      continue
    }
    if (!listed.ok) {
      throw new Error(listed.stderr || 'Ignored files could not be listed.')
    }
    for (const path of listed.stdout.split('\0').filter(Boolean)) {
      ignored.push(`${repoPrefix}/${path.replace(/\/+$/, '')}`)
    }
  }
  return ignored
}

function checkoutParentIsLink(checkout: string, relativePath: string): boolean {
  const parts = relativePath.split('/').filter(Boolean)
  let current = checkout
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink()) {
        return true
      }
    } catch {
      return false
    }
  }
  return false
}

function trackedIgnoredPaths(gitRoot: string): string[] {
  return gitPathList(gitRoot, ['ls-files', '-z', '-c', '-i', '--exclude-standard'])
}

function pathIsIgnored(relativePath: string, ignored: string[]): boolean {
  return ignored.some((entry) => relativePath === entry || relativePath.startsWith(`${entry}/`))
}

function localGitFilters(gitRoot: string): string[] {
  const listed = git(gitRoot, ['config', '--show-scope', '--name-only', '--get-regexp', '^(filter|hook|includeif)\\.'])
  // git config exits 1 when no key matches. Any other failure must not be treated as a clean repo.
  if (listed.status === 1) {
    return []
  }
  if (!listed.ok) {
    throw new Error(listed.stderr || 'The repository git config could not be checked for filters, hooks, or includes.')
  }
  return listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('local\t') || line.startsWith('worktree\t'))
    // GIT_SAFE_ARGS turns these four off, and `git lfs install --local` writes them.
    // The match stays case-sensitive: filter.LFS is a different driver.
    // A driver name can contain whitespace, so only these four exact keys are exempt.
    .filter((line) => !/^\w+\tfilter\.lfs\.(clean|smudge|process|required)$/.test(line))
}

function folderIgnoredByGit(gitRoot: string, projectRoot: string): boolean {
  const relativePath = relative(gitRoot, projectRoot).split(sep).join('/')
  if (!relativePath || relativePath.startsWith('..')) {
    return false
  }
  if (git(gitRoot, ['check-ignore', '-q', '--', relativePath]).ok) {
    return true
  }
  if (!existsSync(join(projectRoot, 'package.json'))) {
    return false
  }
  return git(gitRoot, ['check-ignore', '-q', '--', `${relativePath}/package.json`]).ok
}

function isInside(parent: string, child: string): boolean {
  const from = canonicalPath(parent)
  const to = canonicalPath(child)
  const contained = relative(from, to)
  return contained === '' || (contained !== '..' && !contained.startsWith(`..${sep}`) && !isAbsolute(contained))
}

function git(
  repoCwd: string,
  args: string[],
  timeout = 20_000,
  input?: string
): { ok: boolean; stdout: string; stderr: string; missing: boolean; status: number | null } {
  const result = spawnSync('git', ['-C', repoCwd, ...GIT_SAFE_ARGS, ...args], {
    cwd: tmpdir(),
    env: { ...process.env, LC_ALL: 'C', GIT_ALLOW_PROTOCOL: 'none' },
    encoding: 'utf8',
    timeout,
    input,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true
  })
  const stdout = result.stdout ?? ''
  const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code
  return {
    ok: result.status === 0,
    status: result.status,
    // Porcelain -z records can start with a space. Trimming would drop that status byte.
    stdout: args.includes('-z') ? stdout : stdout.trim(),
    stderr:
      errorCode === 'ETIMEDOUT'
        ? `Git took longer than ${timeout / 1000} seconds.`
        : (result.stderr || result.error?.message || '').trim(),
    missing: errorCode === 'ENOENT' || (result.status !== 0 && gitIsMacosStub(result.stderr ?? ''))
  }
}

// macOS ships a /usr/bin/git that only reports that the Command Line Tools are not installed.
function gitIsMacosStub(stderr: string): boolean {
  return /^xcode-select: .*no developer tools were found|^xcrun: error: invalid active developer path/im.test(stderr)
}

function gitFailureIsMissingRepo(stderr: string): boolean {
  const text = stderr.toLowerCase()
  return text.includes('not a git repository') || text.includes('not a git work tree')
}

function gitRootFor(
  projectRoot: string
): { root: string; hasHead: boolean; prefix: string } | null | { missing: true } {
  const inside = git(projectRoot, ['rev-parse', '--is-inside-work-tree'])
  if (inside.missing) {
    return { missing: true }
  }
  if (!inside.ok || inside.stdout !== 'true') {
    if (!inside.ok && inside.stderr && !gitFailureIsMissingRepo(inside.stderr)) {
      throw new Error(inside.stderr)
    }
    return null
  }
  const top = git(projectRoot, ['rev-parse', '--show-toplevel'])
  if (!top.ok || top.stdout.length === 0) {
    throw new Error(top.stderr || 'The git repository root could not be read.')
  }
  const prefix = git(projectRoot, ['rev-parse', '--show-prefix'])
  const head = git(projectRoot, ['rev-parse', '--verify', 'HEAD'])
  const root = canonicalPath(top.stdout)
  return {
    root,
    hasHead: head.ok,
    prefix: prefix.ok ? onDiskRelativePath(root, prefix.stdout.replace(/\/+$/, ''), new Map()) : ''
  }
}

function walkTree(
  root: string,
  current = root,
  found: TreeWalk = { files: [], links: {} },
  strict = false,
  skipPath?: (relativePath: string) => boolean,
  unreadable?: string[]
): TreeWalk {
  let entries
  try {
    entries = readdirSync(current, { withFileTypes: true })
  } catch (error) {
    if (strict) {
      throw error instanceof Error ? error : new Error('The isolated copy could not be read.')
    }
    const relativePath = relative(root, current).split(sep).join('/')
    if (relativePath) {
      unreadable?.push(relativePath)
    }
    return found
  }
  for (const entry of entries) {
    const absolute = join(current, entry.name)
    let stat
    try {
      stat = lstatSync(absolute)
    } catch (error) {
      if (strict) {
        throw error instanceof Error ? error : new Error('The isolated copy could not be read.')
      }
      unreadable?.push(relative(root, absolute).split(sep).join('/'))
      continue
    }
    if ((stat.isDirectory() || stat.isSymbolicLink()) && shouldSkipRunEntry(entry.name)) {
      continue
    }
    if (!stat.isDirectory() && entry.name === '.git') {
      continue
    }
    const relativePath = relative(root, absolute).split(sep).join('/')
    if (skipPath?.(relativePath)) {
      continue
    }
    if (stat.isSymbolicLink()) {
      try {
        found.links[relativePath] = readlinkSync(absolute)
      } catch (error) {
        if (strict) {
          throw error instanceof Error ? error : new Error('The isolated copy could not be read.')
        }
      }
      continue
    }
    if (stat.isDirectory()) {
      walkTree(root, absolute, found, strict, skipPath, unreadable)
      continue
    }
    if (stat.isFile()) {
      found.files.push(relativePath)
    }
  }
  return found
}

function hashFile(path: string, includeMode = true): string | null {
  let fd: number | undefined
  try {
    const hash = createHash('sha256')
    const stat = lstatSync(path)
    if (includeMode) {
      hash.update(`mode:${stat.mode & 0o777}\n`)
    }
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(64 * 1024)
    let bytes = 0
    do {
      bytes = readSync(fd, buffer, 0, buffer.length, null)
      if (bytes > 0) {
        hash.update(buffer.subarray(0, bytes))
      }
    } while (bytes > 0)
    return hash.digest('hex')
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      closeSync(fd)
    }
  }
}

function exactOpenPath(root: string, relativePath: string): string | null {
  return pathExistsExact(root, relativePath) ? join(root, relativePath) : null
}

function sameEntryContent(left: string | null, right: string | null): boolean {
  if (!left && !right) {
    return true
  }
  if (!left || !right) {
    return false
  }
  let leftStat
  let rightStat
  try {
    leftStat = lstatSync(left)
    rightStat = lstatSync(right)
  } catch {
    return false
  }
  if (leftStat.isSymbolicLink() || rightStat.isSymbolicLink()) {
    return leftStat.isSymbolicLink() && rightStat.isSymbolicLink() && readlinkSync(left) === readlinkSync(right)
  }
  if (leftStat.isDirectory() || rightStat.isDirectory()) {
    if (!leftStat.isDirectory() || !rightStat.isDirectory()) {
      return false
    }
    const leftTree = walkTree(left, left, { files: [], links: {} })
    const rightTree = walkTree(right, right, { files: [], links: {} })
    const names = new Set([...leftTree.files, ...rightTree.files, ...Object.keys(leftTree.links), ...Object.keys(rightTree.links)])
    return [...names].every((relativePath) =>
      sameEntryContent(join(left, relativePath), join(right, relativePath))
    )
  }
  if (!leftStat.isFile() || !rightStat.isFile()) {
    return false
  }
  const leftHash = hashFile(left, false)
  const rightHash = hashFile(right, false)
  return Boolean(leftHash && rightHash && leftHash === rightHash)
}

function sameBackupContent(openRoot: string, backupRoot: string, relativePath: string): boolean {
  return sameEntryContent(exactOpenPath(openRoot, relativePath), exactOpenPath(backupRoot, relativePath))
}

function reviewReplacedFileWithFolder(recordCwd: string, relativePath: string): boolean {
  const reviewPath = exactOpenPath(recordCwd, relativePath)
  if (!reviewPath) {
    return false
  }
  try {
    return lstatSync(reviewPath).isDirectory()
  } catch {
    return false
  }
}

function entryMode(path: string): number | null {
  try {
    return lstatSync(path).mode & 0o777
  } catch {
    return null
  }
}

function restoreBackupMode(openRoot: string, backupRoot: string, relativePath: string): void {
  const openPath = exactOpenPath(openRoot, relativePath)
  const backupPath = exactOpenPath(backupRoot, relativePath)
  if (!openPath || !backupPath) {
    return
  }
  try {
    if (!lstatSync(openPath).isFile() || !lstatSync(backupPath).isFile()) {
      return
    }
    const backupMode = entryMode(backupPath)
    if (backupMode !== null && entryMode(openPath) !== backupMode) {
      chmodSync(openPath, backupMode)
    }
  } catch {
    // Keep the restored bytes even if the mode cannot be put back.
  }
}

function isRealFolder(path: string): boolean {
  try {
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

// Accept refuses to replace a folder that holds tool folders or links, and it never writes either one.
// Any such entry found during recovery was therefore added after accept started.
function folderHasLaterEntries(folder: string, knownFolders: string[]): boolean {
  let names: string[] = []
  try {
    names = readdirSync(folder)
  } catch {
    return true
  }
  return names.some((name) => {
    const path = join(folder, name)
    const known = knownFolders.filter((root) => exactEntry(root, name)).map((root) => join(root, name))
    let stat
    try {
      stat = lstatSync(path)
    } catch {
      return true
    }
    if (stat.isDirectory()) {
      const folders = known.filter(isRealFolder)
      return shouldSkipRunEntry(name) || folders.length === 0 || folderHasLaterEntries(path, folders)
    }
    return !stat.isFile() || !known.some((entry) => sameEntryContent(path, entry))
  })
}

function openPathHasLaterContents(
  openRoot: string,
  backupRoot: string,
  relativePath: string,
  runRoot?: string | null
): boolean {
  const openSpelling = caseFoldedRelativePath(openRoot, relativePath)
  if (!openSpelling) {
    return false
  }
  const openPath = join(openRoot, openSpelling)
  if (!isRealFolder(openPath)) {
    return !sameBackupContent(openRoot, backupRoot, relativePath)
  }
  const runSpelling = runRoot ? foldedRunPath(runRoot, openRoot, relativePath) : null
  const known = [join(backupRoot, relativePath)]
  if (runRoot && runSpelling) {
    known.push(join(runRoot, runSpelling))
  }
  return folderHasLaterEntries(openPath, known.filter(isRealFolder))
}

function foldedRunPath(runRoot: string, openRoot: string, relativePath: string): string | null {
  const exact = caseFoldedRelativePath(runRoot, relativePath)
  if (exact) {
    return exact
  }
  const openSpelling = caseFoldedRelativePath(openRoot, relativePath)
  // A case-insensitive project disk can show the run's other spelling under the original name.
  if (!openSpelling || openSpelling === relativePath) {
    return null
  }
  return caseFoldedRelativePath(runRoot, openSpelling)
}

function snapshotTree(root: string, strict = false, skip?: (relativePath: string) => boolean): Record<string, string> {
  const snapshot: Record<string, string> = {}
  for (const relativePath of walkTree(root, root, { files: [], links: {} }, strict, skip).files) {
    if (skip?.(relativePath)) {
      continue
    }
    const hash = hashFile(join(root, relativePath))
    if (!hash) {
      if (strict) {
        throw new Error(`The isolated copy could not read ${relativePath}.`)
      }
      continue
    }
    snapshot[relativePath] = hash
  }
  return snapshot
}

function sameSnapshot(left: Record<string, string>, right: Record<string, string>): boolean {
  const names = new Set([...Object.keys(left), ...Object.keys(right)])
  return [...names].every((path) => left[path] === right[path])
}

function ensureParent(path: string): void {
  mkdirSync(dirname(path), { recursive: true })
}

// Some Node versions make a non-recursive rmSync follow a link to a folder and throw. unlinkSync never follows it.
function removeFileOrLink(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }
}

function removeSymlinkAncestors(root: string, relativePath: string): void {
  const parts = relativePath.split('/').filter(Boolean)
  let current = root
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink()) {
        removeFileOrLink(current)
      }
    } catch {
      return
    }
  }
}

function copyFile(from: string, to: string): void {
  ensureParent(to)
  try {
    if (lstatSync(to).isSymbolicLink() || lstatSync(to).isDirectory()) {
      rmSync(to, { recursive: true, force: true })
    }
  } catch {
    // The destination may not exist yet.
  }
  const temp = join(dirname(to), `.carbonide-copy-${randomUUID()}`)
  try {
    copyFileSync(from, temp)
    try {
      chmodSync(temp, lstatSync(from).mode)
    } catch {
      // Keep the copied bytes even if the mode cannot be restored.
    }
    renameSync(temp, to)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

function resolvedLinkTarget(root: string, relativePath: string, target: string): string {
  return isAbsolute(target) ? resolve(target) : resolve(dirname(join(root, relativePath)), target)
}

function rebaseLinkTarget(sourceRoot: string, destRoot: string, relativePath: string, target: string): string {
  const resolved = resolvedLinkTarget(sourceRoot, relativePath, target)
  const sourceCanonical = canonicalPath(sourceRoot)
  const targetCanonical = canonicalPath(resolved)
  if (!isInside(sourceCanonical, targetCanonical)) {
    throw new Error(`The project link ${relativePath} points outside the opened folder.`)
  }
  const relativeTarget = relative(sourceCanonical, targetCanonical)
  const destTarget = relativeTarget ? join(destRoot, relativeTarget) : destRoot
  const fromDir = dirname(join(destRoot, relativePath))
  return relative(fromDir, destTarget) || '.'
}

function copyLink(fromRoot: string, toRoot: string, relativePath: string): void {
  removeSymlinkAncestors(toRoot, relativePath)
  const to = join(toRoot, relativePath)
  ensureParent(to)
  try {
    rmSync(to, { recursive: true, force: true })
  } catch {
    // Replace any existing path with the isolated link.
  }
  const rebased = rebaseLinkTarget(fromRoot, toRoot, relativePath, readlinkSync(join(fromRoot, relativePath)))
  symlinkSync(rebased, to)
}

function directoryHasUnrelatedFiles(root: string, relativePath: string, deletions: Set<string>): boolean {
  const openPath = join(root, relativePath)
  try {
    const stat = lstatSync(openPath)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return false
    }
  } catch {
    return false
  }
  return directoryHasRemainingEntries(openPath, relativePath, deletions)
}

function directoryHasRemainingEntries(directory: string, relativePath: string, deletions: Set<string>): boolean {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return true
  }
  for (const entry of entries) {
    const childRelative = relativePath ? `${relativePath}/${entry.name}` : entry.name
    const childPath = join(directory, entry.name)
    let stat
    try {
      stat = lstatSync(childPath)
    } catch {
      return true
    }
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      if (shouldSkipRunEntry(entry.name) || directoryHasRemainingEntries(childPath, childRelative, deletions)) {
        return true
      }
      continue
    }
    if (!deletions.has(childRelative)) {
      return true
    }
  }
  return false
}

function destinationIsSafe(root: string, relativePath: string): boolean {
  const parts = relativePath.split('/').filter(Boolean)
  let current = root
  try {
    if (!lstatSync(root).isDirectory() && !lstatSync(canonicalPath(root)).isDirectory()) {
      return false
    }
  } catch {
    return false
  }
  for (const part of parts) {
    const match = exactEntry(current, part)
    if (!match) {
      const folded = join(current, part)
      if (!existsSync(folded)) {
        return true
      }
      const actual = caseInsensitiveMatch(current, part)
      if (!actual) {
        return false
      }
      try {
        if (lstatSync(join(current, actual)).isSymbolicLink()) {
          return false
        }
      } catch {
        return false
      }
      current = join(current, actual)
      continue
    }
    current = join(current, match)
    try {
      if (lstatSync(current).isSymbolicLink()) {
        return false
      }
    } catch {
      return false
    }
  }
  return true
}

function caseSpellingConflict(
  openRoot: string,
  isolatedRoot: string,
  relativePath: string,
  startSnapshot: Record<string, string>,
  reviewed: Record<string, string>
): boolean {
  const parts = relativePath.split('/').filter(Boolean)
  let current = openRoot
  let relative = ''
  for (const part of parts) {
    const exact = exactEntry(current, part)
    if (exact) {
      relative = relative ? `${relative}/${exact}` : exact
      current = join(current, exact)
      continue
    }
    const folded = join(current, part)
    if (!existsSync(folded)) {
      return false
    }
    const actual = caseInsensitiveMatch(current, part)
    if (!actual) {
      return true
    }
    const otherRelative = relative ? `${relative}/${actual}` : actual
    // The review leaves ignored files out, so a name missing from it must also be gone from the isolated copy.
    const renamedAway =
      spellingPresentInSnapshot(startSnapshot, otherRelative) &&
      !spellingPresentInSnapshot(reviewed, otherRelative) &&
      !pathExistsExact(isolatedRoot, otherRelative)
    if (!renamedAway) {
      return true
    }
    relative = otherRelative
    current = join(current, actual)
  }
  return false
}

function directoryEntries(dir: string, listings?: Map<string, string[]>): string[] {
  const cached = listings?.get(dir)
  if (cached) {
    return cached
  }
  const entries = readdirSync(dir)
  listings?.set(dir, entries)
  return entries
}

function exactEntry(dir: string, name: string, listings?: Map<string, string[]>): string | null {
  try {
    return directoryEntries(dir, listings).find((entry) => entry === name) ?? null
  } catch {
    return null
  }
}

function caseInsensitiveMatch(dir: string, name: string, listings?: Map<string, string[]>): string | null {
  try {
    const lower = name.toLowerCase()
    return directoryEntries(dir, listings).find((entry) => entry.toLowerCase() === lower) ?? null
  } catch {
    return null
  }
}

function pathExistsExact(root: string, relativePath: string): boolean {
  const parts = relativePath.split('/').filter(Boolean)
  let current = root
  for (const part of parts) {
    const match = exactEntry(current, part)
    if (!match) {
      return false
    }
    current = join(current, match)
    try {
      if (lstatSync(current).isSymbolicLink()) {
        return false
      }
    } catch {
      return false
    }
  }
  return existsSync(current)
}

function exactSpellingPresent(root: string, relativePath: string): boolean {
  const parts = relativePath.split('/').filter(Boolean)
  let current = root
  for (const [index, part] of parts.entries()) {
    const match = exactEntry(current, part)
    if (!match) {
      return false
    }
    current = join(current, match)
    try {
      const stat = lstatSync(current)
      if (stat.isSymbolicLink() && index < parts.length - 1) {
        return false
      }
    } catch {
      return false
    }
  }
  return parts.length > 0
}

function removeEmptyParents(root: string, relativePath: string): void {
  let current = dirname(join(root, relativePath))
  const resolvedRoot = resolve(root)
  while (resolve(current).startsWith(resolvedRoot) && resolve(current) !== resolvedRoot) {
    try {
      rmdirSync(current)
    } catch {
      return
    }
    current = dirname(current)
  }
}

function removeDestinationPath(root: string, relativePath: string): void {
  rmSync(join(root, relativePath), { recursive: true, force: true })
  removeEmptyParents(root, relativePath)
}

function shortPathList(paths: string[]): string {
  const unique = [...new Set(paths)].sort()
  const shown = unique.slice(0, 5).join(', ')
  return unique.length > 5 ? `${shown} and ${unique.length - 5} more` : shown
}

function skippedPathsWarning(paths: string[]): string | null {
  return paths.length === 0 ? null : `${SKIPPED_PATHS_PREFIX} ${shortPathList(paths)}.`
}

// Snapshots never enter these folders, so a committed file inside one cannot be reviewed or accepted.
function trackedSkippedWarning(gitRoot: string): string | null {
  const paths = gitPathList(gitRoot, ['ls-files', '-z']).filter((path) => pathSkipped(dirname(path)))
  return paths.length === 0
    ? null
    : `${TRACKED_SKIPPED_PREFIX} ${shortPathList(paths)}. The isolated copy has the committed version, and edits to these files are not reviewed or accepted.`
}

function syncTree(from: string, to: string, lenient = false): string[] {
  mkdirSync(to, { recursive: true })
  const skipped: string[] = []
  const unreadable: string[] = []
  const source = walkTree(from, from, { files: [], links: {} }, !lenient, undefined, lenient ? unreadable : undefined)
  skipped.push(...unreadable)
  const sourceFiles = new Set(source.files)
  const sourceLinks = new Set(Object.keys(source.links))
  const destination = walkTree(to)
  for (const relativePath of destination.files) {
    if (!sourceFiles.has(relativePath)) {
      removeDestinationPath(to, relativePath)
    }
  }
  for (const relativePath of Object.keys(destination.links)) {
    if (!sourceLinks.has(relativePath)) {
      removeDestinationPath(to, relativePath)
    }
  }
  for (const relativePath of source.files) {
    removeSymlinkAncestors(to, relativePath)
    const destPath = join(to, relativePath)
    try {
      const stat = lstatSync(destPath)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        removeDestinationPath(to, relativePath)
      }
    } catch {
      // Create the file when the destination path is missing.
    }
    try {
      copyFile(join(from, relativePath), destPath)
    } catch (error) {
      if (!lenient) {
        throw error
      }
      skipped.push(relativePath)
    }
  }
  for (const relativePath of sourceLinks) {
    try {
      copyLink(from, to, relativePath)
    } catch {
      skipped.push(relativePath)
    }
  }
  return skipped
}

function overlayWorkingTree(gitRoot: string, destRoot: string, prefix: string): string[] {
  const skipped: string[] = []
  const listings = new Map<string, string[]>()
  rebaseEscapedLinks(gitRoot, destRoot, skipped)
  if (prefix) {
    matchDiskSpelling(gitRoot, destRoot, prefix, listings)
  }
  copyTrackedWorkingFiles(gitRoot, destRoot, prefix, skipped, listings)
  const status = git(
    gitRoot,
    ['status', '--porcelain', '-z', '-uall', '--no-renames', '--ignore-submodules=dirty'],
    GIT_STATUS_TIMEOUT_MS
  )
  if (!status.ok) {
    throw new Error(status.stderr || 'The working tree could not be read.')
  }
  const entries = status.stdout.split('\0').filter(Boolean)
  for (const entry of entries) {
    const relativePath = entry.slice(3)
    if (!relativePath || pathSkipped(relativePath)) {
      continue
    }
    const diskPath = onDiskRelativePath(gitRoot, relativePath, listings)
    matchDiskSpelling(gitRoot, destRoot, diskPath, listings)
    overlayExistingPath(gitRoot, destRoot, diskPath, skipped)
  }
  copyCheckedOutSubmodules(gitRoot, destRoot, skipped)
  rebaseEscapedLinks(gitRoot, destRoot, skipped)
  return skipped
}

function overlayExistingPath(gitRoot: string, destRoot: string, relativePath: string, skipped: string[]): void {
  const source = join(gitRoot, relativePath)
  try {
    const stat = lstatSync(source)
    if (stat.isFile() || stat.isSymbolicLink()) {
      overlayPath(gitRoot, destRoot, relativePath, skipped)
      return
    }
    if (stat.isDirectory()) {
      if (existsSync(join(source, '.git')) && !isCheckedOutSubmodule(gitRoot, relativePath)) {
        skipped.push(relativePath.replace(/\/+$/, ''))
        return
      }
      removeSymlinkAncestors(destRoot, relativePath)
      const destPath = join(destRoot, relativePath)
      try {
        const destStat = lstatSync(destPath)
        if (!destStat.isDirectory() || destStat.isSymbolicLink()) {
          removeDestinationPath(destRoot, relativePath)
        }
      } catch {
        // Create the folder when the isolated copy does not have it yet.
      }
      mkdirSync(destPath, { recursive: true })
      return
    }
  } catch {
    // A missing path was deleted in the working tree.
  }
  removeDestinationPath(destRoot, relativePath)
}

function isCheckedOutSubmodule(gitRoot: string, relativePath: string): boolean {
  const listed = git(gitRoot, ['ls-files', '-z', '-s', '--', relativePath.replace(/\/+$/, '')])
  if (!listed.ok) {
    return false
  }
  return listed.stdout.split('\0').some((entry) => entry.startsWith('160000 '))
}

function copyTrackedWorkingFiles(
  gitRoot: string,
  destRoot: string,
  prefix: string,
  skipped: string[],
  listings = new Map<string, string[]>()
): void {
  // Git can record the opened folder in another case, and a plain pathspec would then match nothing.
  const args = prefix ? ['ls-files', '-z', '--', `:(icase,literal)${prefix}`] : ['ls-files', '-z']
  const listed = git(gitRoot, args, GIT_STATUS_TIMEOUT_MS)
  if (!listed.ok) {
    throw new Error(listed.stderr || 'The tracked files could not be read.')
  }
  // On a disk that keeps both spellings, the other one is a separate folder outside the opened one.
  const tracked = listed.stdout
    .split('\0')
    .filter((path) => path && (!prefix || insideOpenedFolder(prefix, onDiskRelativePath(gitRoot, path, listings))))
  if (prefix) {
    // The checkout runs without the LFS filter, so LFS files outside the opened folder would stay pointer text.
    tracked.push(...gitPathList(gitRoot, ['ls-files', '-z', '--', ':(attr:filter=lfs)']))
  }
  for (const relativePath of new Set(tracked)) {
    if (pathSkipped(relativePath)) {
      continue
    }
    const source = join(gitRoot, relativePath)
    try {
      if (lstatSync(source).isDirectory()) {
        continue
      }
    } catch {
      // A missing tracked path is removed below.
    }
    const diskPath = onDiskRelativePath(gitRoot, relativePath, listings)
    if (diskPath !== relativePath) {
      matchDiskSpelling(gitRoot, destRoot, diskPath, listings)
    }
    overlayExistingPath(gitRoot, destRoot, diskPath, skipped)
  }
}

// The checkout uses git's spelling even when the project folder was renamed on a disk that ignores case.
// Accept compares exact names, so the isolated copy must start with the project's spelling.
function matchDiskSpelling(
  sourceRoot: string,
  destRoot: string,
  diskPath: string,
  listings: Map<string, string[]>
): void {
  let source = sourceRoot
  let current = destRoot
  for (const part of diskPath.split('/').filter(Boolean)) {
    const wanted = join(current, part)
    let entries: string[] = []
    try {
      entries = readdirSync(current)
    } catch {
      return
    }
    for (const other of entries) {
      if (other === part || other.toLowerCase() !== part.toLowerCase()) {
        continue
      }
      const sameInCopy = !entries.includes(part) && sameDirectoryEntry(join(current, other), wanted)
      // The runs disk can keep both spellings while the project disk has a single entry for them.
      const sameInProject =
        exactEntry(source, part, listings) !== null &&
        exactEntry(source, other, listings) === null &&
        pathPresent(join(source, other))
      if (sameInCopy || sameInProject) {
        mergeSpelling(join(current, other), wanted)
      }
    }
    try {
      if (!lstatSync(wanted).isDirectory()) {
        return
      }
    } catch {
      return
    }
    source = join(source, part)
    current = wanted
  }
}

function mergeSpelling(from: string, to: string): void {
  if (!pathPresent(to) || sameDirectoryEntry(from, to)) {
    const temp = join(dirname(to), `.carbonide-rename-${randomUUID()}`)
    renameSync(from, temp)
    renameSync(temp, to)
    return
  }
  if (lstatSync(from).isDirectory() && lstatSync(to).isDirectory()) {
    for (const name of readdirSync(from)) {
      mergeSpelling(join(from, name), join(to, name))
    }
  }
  rmSync(from, { recursive: true, force: true })
}

// A deleted path keeps git's spelling from the first missing part. On Linux another spelling could be a different file.
function onDiskRelativePath(root: string, relativePath: string, listings: Map<string, string[]>): string {
  const parts = relativePath.split('/').filter(Boolean)
  let current = root
  const resolved: string[] = []
  for (const [index, part] of parts.entries()) {
    const exact = exactEntry(current, part, listings)
    if (!exact && !pathPresent(join(current, part))) {
      resolved.push(...parts.slice(index))
      break
    }
    const name = exact ?? caseInsensitiveMatch(current, part, listings) ?? part
    resolved.push(name)
    current = join(current, name)
  }
  return resolved.join('/')
}

function checkedOutSubmodulePaths(gitRoot: string): string[] {
  const listed = git(gitRoot, ['ls-files', '-z', '-s'])
  if (!listed.ok) {
    throw new Error(listed.stderr || 'The tracked files could not be read.')
  }
  const paths: string[] = []
  for (const entry of listed.stdout.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t')
    if (tab < 0 || !entry.startsWith('160000 ')) {
      continue
    }
    const relativePath = entry.slice(tab + 1).replace(/\/+$/, '')
    if (!relativePath || relativePath === '.' || pathSkipped(relativePath)) {
      continue
    }
    paths.push(relativePath)
  }
  return paths
}

function copyListedCheckout(sourceRoot: string, destRoot: string, skipped: string[], prefix: string): void {
  mkdirSync(destRoot, { recursive: true })
  let listed: string[] = []
  try {
    listed = gitPathList(sourceRoot, ['ls-files', '-z', '-c', '-o', '--exclude-standard'])
  } catch {
    skipped.push(prefix || '.')
    return
  }
  let nested = new Set<string>()
  try {
    nested = new Set(checkedOutSubmodulePaths(sourceRoot))
  } catch {
    skipped.push(prefix || '.')
    return
  }
  for (const relativePath of listed) {
    if (!relativePath || pathSkipped(relativePath) || nested.has(relativePath)) {
      continue
    }
    if ([...nested].some((entry) => relativePath.startsWith(`${entry}/`))) {
      continue
    }
    const source = join(sourceRoot, relativePath)
    const label = prefix ? `${prefix}/${relativePath}` : relativePath
    try {
      const stat = lstatSync(source)
      if (stat.isSymbolicLink()) {
        try {
          copyLink(sourceRoot, destRoot, relativePath)
        } catch {
          skipped.push(label)
        }
        continue
      }
      if (stat.isFile()) {
        copyFile(source, join(destRoot, relativePath))
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      // A tracked file deleted in the working tree is absent from the copy. It was not left out.
      if (code === 'ENOENT') {
        removeDestinationPath(destRoot, relativePath)
        continue
      }
      skipped.push(label)
    }
  }
  for (const relativePath of nested) {
    const source = join(sourceRoot, relativePath)
    try {
      if (!lstatSync(source).isDirectory()) {
        continue
      }
    } catch {
      continue
    }
    const childPrefix = prefix ? `${prefix}/${relativePath}` : relativePath
    copyListedCheckout(source, join(destRoot, relativePath), skipped, childPrefix)
  }
}

function copyCheckedOutSubmodules(gitRoot: string, destRoot: string, skipped: string[]): void {
  for (const relativePath of checkedOutSubmodulePaths(gitRoot)) {
    const source = join(gitRoot, relativePath)
    try {
      if (!lstatSync(source).isDirectory()) {
        continue
      }
    } catch {
      continue
    }
    copyListedCheckout(source, join(destRoot, relativePath), skipped, relativePath)
  }
}

function rebaseEscapedLinks(gitRoot: string, destRoot: string, skipped: string[]): void {
  const links = walkTree(destRoot, destRoot, { files: [], links: {} }, true).links
  for (const [relativePath, target] of Object.entries(links)) {
    if (!isAbsolute(target)) {
      continue
    }
    const resolved = resolvedLinkTarget(destRoot, relativePath, target)
    const linkPath = join(destRoot, relativePath)
    if (isInside(gitRoot, canonicalPath(resolved))) {
      const rebased = rebaseLinkTarget(gitRoot, destRoot, relativePath, target)
      removeFileOrLink(linkPath)
      symlinkSync(rebased, linkPath)
      continue
    }
    removeFileOrLink(linkPath)
    skipped.push(relativePath)
  }
}

function overlayPath(gitRoot: string, destRoot: string, relativePath: string, skipped: string[]): void {
  const source = join(gitRoot, relativePath)
  removeSymlinkAncestors(destRoot, relativePath)
  try {
    const stat = lstatSync(source)
    if (stat.isSymbolicLink()) {
      try {
        copyLink(gitRoot, destRoot, relativePath)
      } catch {
        skipped.push(relativePath)
      }
      return
    }
    if (stat.isFile()) {
      const destPath = join(destRoot, relativePath)
      try {
        const destStat = lstatSync(destPath)
        if (!destStat.isFile() || destStat.isSymbolicLink()) {
          removeDestinationPath(destRoot, relativePath)
        }
      } catch {
        // Create the destination file when it is missing.
      }
      copyFile(source, destPath)
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code && code !== 'ENOENT') {
      skipped.push(relativePath)
    }
  }
}

function changedPaths(
  root: string,
  snapshot: Record<string, string>,
  strict = false,
  skip?: (relativePath: string) => boolean
): string[] {
  return changedPathsFromSnapshots(snapshot, snapshotTree(root, strict, skip))
}

function changedPathsFromSnapshots(snapshot: Record<string, string>, current: Record<string, string>): string[] {
  const names = new Set([...Object.keys(snapshot), ...Object.keys(current)])
  return [...names].filter((path) => snapshot[path] !== current[path]).sort()
}

function linkChanges(root: string, startLinks: Record<string, string>, skip?: (relativePath: string) => boolean): string[] {
  const current = walkTree(root, root, { files: [], links: {} }, true, skip).links
  const names = new Set([...Object.keys(startLinks), ...Object.keys(current)])
  return [...names].filter((path) => startLinks[path] !== current[path]).sort()
}

function worktreePrefix(record: RunRecord): string {
  if (!record.worktreeRoot) {
    return ''
  }
  return relative(record.worktreeRoot, record.cwd).split(sep).join('/')
}

function insideOpenedFolder(prefix: string, path: string): boolean {
  return !prefix || prefix === '.' || path === prefix || path.startsWith(`${prefix}/`)
}

function ignoredEntriesFor(record: RunRecord, root: 'cwd' | 'worktree'): string[] {
  if (record.isolation !== 'worktree' || !record.worktreeRoot) {
    return []
  }
  const repoIgnored = [
    ...ignoredRepoPaths(
      record.worktreeRoot,
      record.gitRoot ?? record.worktreeRoot,
      record.trackedIgnoredAtStart
    ),
    ...submoduleIgnoredRepoPaths(record.gitRoot ?? record.worktreeRoot, record.worktreeRoot)
  ]
  if (root === 'worktree') {
    return [...new Set(repoIgnored)].sort()
  }
  const prefix = worktreePrefix(record)
  if (!prefix || prefix === '.') {
    return [...new Set(repoIgnored)].sort()
  }
  return [...new Set(repoIgnored)]
    .filter((path) => path === prefix || path.startsWith(`${prefix}/`))
    .map((path) => (path === prefix ? '' : path.slice(prefix.length + 1)))
    .filter(Boolean)
    .sort()
}

function repoRelativePath(record: RunRecord, relativePath: string, root: 'cwd' | 'worktree'): string {
  if (root === 'worktree') {
    return relativePath
  }
  const prefix = worktreePrefix(record)
  if (!prefix || prefix === '.') {
    return relativePath
  }
  return `${prefix}/${relativePath}`
}

function deletedPathsStillIgnored(record: RunRecord, paths: string[], root: 'cwd' | 'worktree'): Set<string> {
  if (!record.worktreeRoot || paths.length === 0) {
    return new Set()
  }
  const repoPaths = paths.map((path) => repoRelativePath(record, path, root))
  const listed = git(
    record.worktreeRoot,
    ['check-ignore', '-z', '--stdin', '--no-index'],
    GIT_STATUS_TIMEOUT_MS,
    `${repoPaths.join('\0')}\0`
  )
  // check-ignore exits 1 when none of the paths are ignored.
  if (listed.status === 1) {
    return new Set()
  }
  if (!listed.ok) {
    throw new Error(listed.stderr || 'Ignored files could not be listed.')
  }
  const ignoredRepo = new Set(
    listed.stdout
      .split('\0')
      .filter(Boolean)
      .map((path) => path.replace(/\/+$/, ''))
  )
  return new Set(paths.filter((path, index) => ignoredRepo.has(repoPaths[index] ?? path)))
}

function ignoredChanges(record: RunRecord, paths: string[], root: 'cwd' | 'worktree'): string[] {
  if (record.isolation !== 'worktree' || !record.worktreeRoot || paths.length === 0) {
    return []
  }
  const ignored = root === 'cwd' && record.ignoredFiles ? record.ignoredFiles : ignoredEntriesFor(record, root)
  const kept = new Set(record.keptDeletedPaths ?? [])
  const candidates = paths.filter((path) => pathIsIgnored(path, ignored))
  const deleted = candidates.filter((path) => {
    const base = root === 'cwd' ? record.cwd : record.worktreeRoot
    const snapshot = root === 'cwd' ? record.snapshot : record.worktreeSnapshot
    return Boolean(snapshot?.[path] && base && !pathExistsExact(base, path))
  })
  const stillIgnored = record.keptDeletedPaths && root === 'cwd'
    ? new Set(deleted.filter((path) => !kept.has(path)))
    : deletedPathsStillIgnored(record, deleted, root)
  return candidates.filter((path) => !deleted.includes(path) || stillIgnored.has(path))
}

function keptDeletedPathsFor(record: RunRecord, paths: string[]): string[] {
  const ignored = ignoredEntriesFor(record, 'cwd')
  const deleted = paths.filter(
    (path) => pathIsIgnored(path, ignored) && record.snapshot[path] && !pathExistsExact(record.cwd, path)
  )
  const stillIgnored = deletedPathsStillIgnored(record, deleted, 'cwd')
  return deleted.filter((path) => !stillIgnored.has(path))
}

function visibleChanges(record: RunRecord, paths: string[], root: 'cwd' | 'worktree'): string[] {
  const ignored = new Set(ignoredChanges(record, paths, root))
  return paths.filter((path) => !ignored.has(path))
}

function snapshotRecordTree(record: RunRecord, rootPath: string, root: 'cwd' | 'worktree', strict = false): Record<string, string> {
  if (record.isolation !== 'worktree') {
    return snapshotTree(rootPath, strict)
  }
  const ignored = ignoredEntriesFor(record, root)
  return snapshotTree(rootPath, strict, (relativePath) => pathIsIgnored(relativePath, ignored))
}

function ignoredFilesInCopy(record: RunRecord): string[] {
  if (record.ignoredFiles) {
    return record.ignoredFiles
  }
  if (record.isolation !== 'worktree' || !existsSync(record.cwd)) {
    return []
  }
  return ignoredEntriesFor(record, 'cwd')
}

function extraWorktreeChanges(record: RunRecord): string[] {
  if (!record.worktreeRoot || !record.worktreeSnapshot || !existsSync(record.worktreeRoot)) {
    return []
  }
  const prefix = worktreePrefix(record)
  if (!prefix || prefix === '.') {
    return []
  }
  const ignored = ignoredEntriesFor(record, 'worktree')
  const skipIgnored = (path: string) => pathIsIgnored(path, ignored)
  const outside = changedPaths(record.worktreeRoot, record.worktreeSnapshot, true, skipIgnored).filter(
    (path) => !insideOpenedFolder(prefix, path)
  )
  const linkOutside: string[] = []
  if (record.worktreeStartLinks) {
    const current = walkTree(record.worktreeRoot, record.worktreeRoot, { files: [], links: {} }, true, skipIgnored).links
    const names = new Set([...Object.keys(record.worktreeStartLinks), ...Object.keys(current)])
    for (const path of names) {
      if (!insideOpenedFolder(prefix, path) && record.worktreeStartLinks[path] !== current[path]) {
        linkOutside.push(path)
      }
    }
  }
  return visibleChanges(record, [...new Set([...outside, ...linkOutside])].sort(), 'worktree')
}

function outsideWarning(paths: string[]): string | null {
  if (paths.length === 0) {
    return null
  }
  return `${OUTSIDE_WARNING_PREFIX} ${paths.join(', ')}. Accept is blocked until those edits are restored or discarded.`
}

function mergeWarning(base: string | null, extra: string | null): string | null {
  if (!extra || base?.includes(extra)) {
    return base
  }
  if (!base) {
    return extra
  }
  if (base.includes(OUTSIDE_WARNING_PREFIX)) {
    return `${base.split(OUTSIDE_WARNING_PREFIX)[0]?.trim() ?? ''} ${extra}`.trim()
  }
  return `${base} ${extra}`
}

function writeMeta(runDir: string, record: RunRecord): void {
  const temp = join(runDir, `${META_NAME}.${randomUUID()}.tmp`)
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`)
  renameSync(temp, join(runDir, META_NAME))
}

function isHashMap(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  return Object.values(value).every((entry) => typeof entry === 'string')
}

function readMeta(runsDir: string, folderName: string): RunRecord | null {
  const runDir = join(runsDir, folderName)
  try {
    const raw = JSON.parse(readFileSync(join(runDir, META_NAME), 'utf8')) as Partial<RunRecord>
    if (!raw || typeof raw !== 'object') {
      return null
    }
    if (typeof raw.id !== 'string' || raw.id !== folderName) {
      return null
    }
    if (typeof raw.projectRoot !== 'string' || raw.projectRoot.length === 0) {
      return null
    }
    if (typeof raw.cwd !== 'string' || !isInside(runDir, raw.cwd)) {
      return null
    }
    if (!isAgentRunIsolation(raw.isolation) || !isAgentRunStatus(raw.status)) {
      return null
    }
    if (raw.warning !== null && typeof raw.warning !== 'string') {
      return null
    }
    if (!isHashMap(raw.snapshot)) {
      return null
    }
    if (raw.worktreeSnapshot !== null && raw.worktreeSnapshot !== undefined && !isHashMap(raw.worktreeSnapshot)) {
      return null
    }
    if (raw.isolation === 'worktree') {
      if (typeof raw.worktreeRoot !== 'string' || !isInside(runDir, raw.worktreeRoot)) {
        return null
      }
      if (typeof raw.gitRoot !== 'string' || raw.gitRoot.length === 0) {
        return null
      }
    }
    return {
      id: raw.id,
      projectRoot: raw.projectRoot,
      cwd: raw.cwd,
      isolation: raw.isolation,
      warning: raw.warning ?? null,
      status: raw.status,
      gitRoot: typeof raw.gitRoot === 'string' ? raw.gitRoot : null,
      worktreeRoot: typeof raw.worktreeRoot === 'string' ? raw.worktreeRoot : null,
      snapshot: raw.snapshot,
      worktreeSnapshot: raw.worktreeSnapshot ?? null,
      startLinks: isHashMap(raw.startLinks) ? raw.startLinks : existsSync(raw.cwd) ? walkTree(raw.cwd).links : {},
      worktreeStartLinks: isHashMap(raw.worktreeStartLinks) ? raw.worktreeStartLinks : null,
      canonicalRoot: typeof raw.canonicalRoot === 'string' && raw.canonicalRoot.length > 0
        ? raw.canonicalRoot
        : canonicalPath(raw.projectRoot),
      rootIdentity: isFolderIdentity(raw.rootIdentity) ? raw.rootIdentity : null,
      reviewSnapshot: isHashMap(raw.reviewSnapshot) ? raw.reviewSnapshot : null,
      outsideChanges: Array.isArray(raw.outsideChanges) && raw.outsideChanges.every((path) => typeof path === 'string')
        ? raw.outsideChanges
        : null,
      ignoredFiles: Array.isArray(raw.ignoredFiles) && raw.ignoredFiles.every((path) => typeof path === 'string')
        ? raw.ignoredFiles
        : null,
      ownerPid: typeof raw.ownerPid === 'number' ? raw.ownerPid : null,
      startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : null,
      starting: raw.starting === true,
      settled: raw.settled === 'accepted' || raw.settled === 'discarded' ? raw.settled : null,
      trackedIgnoredAtStart: Array.isArray(raw.trackedIgnoredAtStart) && raw.trackedIgnoredAtStart.every((path) => typeof path === 'string')
        ? raw.trackedIgnoredAtStart
        : [],
      applying: raw.applying === true,
      applyTargets: Array.isArray(raw.applyTargets) && raw.applyTargets.every((path) => typeof path === 'string')
        ? raw.applyTargets
        : [],
      keptDeletedPaths: Array.isArray(raw.keptDeletedPaths) && raw.keptDeletedPaths.every((path) => typeof path === 'string')
        ? raw.keptDeletedPaths
        : null
    }
  } catch {
    return null
  }
}

function runDirFor(runsDir: string, record: RunRecord): string {
  return join(runsDir, record.id)
}

function removeRegisteredWorktree(gitRoot: string, worktreeRoot: string): void {
  git(gitRoot, ['worktree', 'remove', '--force', '--force', worktreeRoot])
  if (existsSync(worktreeRoot)) {
    rmSync(worktreeRoot, { recursive: true, force: true })
    git(gitRoot, ['worktree', 'remove', '--force', '--force', worktreeRoot])
  }
}

function removeWorktree(runsDir: string, record: RunRecord): void {
  const runDir = runDirFor(runsDir, record)
  if (!isInside(runsDir, runDir)) {
    throw new Error('That agent run record is not valid.')
  }
  if (record.isolation === 'worktree' && record.gitRoot && record.worktreeRoot && isInside(runDir, record.worktreeRoot)) {
    removeRegisteredWorktree(record.gitRoot, record.worktreeRoot)
  }
  if (existsSync(record.cwd)) {
    rmSync(record.cwd, { recursive: true, force: true })
  }
  if (!existsSync(runDir)) {
    return
  }
  for (const name of readdirSync(runDir)) {
    if (name === META_NAME) {
      continue
    }
    rmSync(join(runDir, name), { recursive: true, force: true })
  }
  rmSync(join(runDir, META_NAME), { force: true })
  rmSync(runDir, { recursive: true, force: true })
}

function changeKind(record: RunRecord, path: string): AgentRunChange['kind'] {
  const started = record.snapshot[path]
  const reviewed = record.reviewSnapshot?.[path]
  if (started && !reviewed) {
    return 'deleted'
  }
  if (!started && reviewed) {
    return 'added'
  }
  return 'edited'
}

function toSnapshot(record: RunRecord): AgentRunSnapshot {
  let changed: string[] = []
  let ignored: string[] = []
  let warning = record.warning
  if (record.status === 'review' && !record.settled && existsSync(record.cwd)) {
    try {
      const raw = record.reviewSnapshot
        ? changedPathsFromSnapshots(record.snapshot, record.reviewSnapshot)
        : changedPathsFromSnapshots(record.snapshot, snapshotRecordTree(record, record.cwd, 'cwd', true))
      const ignoredSet = new Set(ignoredChanges(record, raw, 'cwd'))
      changed = raw.filter((path) => !ignoredSet.has(path))
      ignored = ignoredFilesInCopy(record)
    } catch {
      changed = []
      warning = mergeWarning(warning, 'The changed files could not be listed.')
    }
  }
  if (record.settled === 'accepted') {
    warning = mergeWarning(warning, 'The edits were applied. The isolated copy still needs to be removed.')
  } else if (record.settled === 'discarded') {
    warning = mergeWarning(warning, 'This run was discarded. The isolated copy still needs to be removed.')
  }
  if (record.status === 'review' && !record.settled && !existsSync(record.cwd)) {
    warning = mergeWarning(warning, 'The isolated copy for this run no longer exists.')
  }
  if (record.status === 'review' && !record.settled) {
    try {
      warning = mergeWarning(warning, ignoredFilesWarning(ignored))
      const outside = record.outsideChanges ?? extraWorktreeChanges(record)
      warning = mergeWarning(warning, outsideWarning(outside))
    } catch {
      warning = mergeWarning(warning, 'The isolated worktree could not be fully read.')
    }
  }
  return {
    id: record.id,
    projectRoot: record.projectRoot,
    canonicalRoot: record.canonicalRoot,
    cwd: record.cwd,
    isolation: record.isolation,
    warning,
    status: record.status,
    changed,
    changes: changed.map((path) => ({ path, kind: changeKind(record, path) })),
    settled: record.settled
  }
}

function openHashExact(root: string, relativePath: string): string | undefined {
  if (!pathExistsExact(root, relativePath)) {
    return undefined
  }
  const path = join(root, relativePath)
  const hash = hashFile(path)
  if (hash) {
    return hash
  }
  try {
    return lstatSync(path).isDirectory() ? undefined : 'unreadable'
  } catch {
    return 'unreadable'
  }
}

function destinationWritable(root: string, relativePath: string, targets: Set<string>): boolean {
  let current = dirname(join(root, relativePath))
  const resolvedRoot = resolve(root)
  while (resolve(current).startsWith(resolvedRoot)) {
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      // Keep walking up until a folder that already exists.
    }
    if (stat?.isDirectory() && !stat.isSymbolicLink()) {
      try {
        accessSync(current, constants.W_OK)
        return true
      } catch {
        return false
      }
    }
    if (stat && !targets.has(relative(root, current).split(sep).join('/'))) {
      return false
    }
    const parent = dirname(current)
    if (parent === current) {
      return false
    }
    current = parent
  }
  return false
}

function backupAcceptTargets(openRoot: string, backupRoot: string, paths: string[]): void {
  rmSync(backupRoot, { recursive: true, force: true })
  mkdirSync(backupRoot, { recursive: true })
  for (const relativePath of paths) {
    // A case-insensitive disk finds Button.tsx when asked for button.tsx. Back up only the exact name.
    if (!pathExistsExact(openRoot, relativePath)) {
      continue
    }
    const source = join(openRoot, relativePath)
    let stat
    try {
      stat = lstatSync(source)
    } catch {
      // A path that does not exist yet is restored by deleting it.
      continue
    }
    const dest = join(backupRoot, relativePath)
    ensureParent(dest)
    if (stat.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), dest)
    } else if (stat.isFile()) {
      copyFile(source, dest)
    } else if (stat.isDirectory()) {
      syncTree(source, dest)
    }
  }
}

// The isolated copy can still change while accept runs. Apply private copies that match the reviewed hashes.
function stageReviewedFiles(
  isolatedRoot: string,
  stagedRoot: string,
  paths: string[],
  reviewed: Record<string, string>
): void {
  rmSync(stagedRoot, { recursive: true, force: true })
  mkdirSync(stagedRoot, { recursive: true })
  for (const relativePath of paths) {
    const staged = join(stagedRoot, relativePath)
    copyFile(join(isolatedRoot, relativePath), staged)
    if (hashFile(staged) !== reviewed[relativePath]) {
      throw new Error(`${relativePath} changed after it was reviewed`)
    }
  }
}

function pathPresent(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function sameDirectoryEntry(left: string, right: string): boolean {
  try {
    const leftStat = lstatSync(left)
    const rightStat = lstatSync(right)
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino
  } catch {
    return false
  }
}

function caseFoldedRelativePath(root: string, relativePath: string): string | null {
  const parts = relativePath.split('/').filter(Boolean)
  let current = root
  const resolved: string[] = []
  for (const [index, part] of parts.entries()) {
    const exact = exactEntry(current, part)
    // Only follow another spelling when this disk treats the requested name as that same entry.
    const name = exact ?? (pathPresent(join(current, part)) ? caseInsensitiveMatch(current, part) : null)
    if (!name) {
      return null
    }
    resolved.push(name)
    current = join(current, name)
    try {
      const stat = lstatSync(current)
      if (stat.isSymbolicLink() && index < parts.length - 1) {
        return null
      }
    } catch {
      return null
    }
  }
  return resolved.length > 0 ? resolved.join('/') : null
}

function spellingPresentInSnapshot(snapshot: Record<string, string>, relativePath: string): boolean {
  return Boolean(snapshot[relativePath]) || Object.keys(snapshot).some((path) => path.startsWith(`${relativePath}/`))
}

function restoreBackupSpelling(
  openRoot: string,
  relativePath: string,
  runRoot?: string | null,
  startSnapshot?: Record<string, string> | null,
  writtenRoot = runRoot
): void {
  const parts = relativePath.split('/').filter(Boolean)
  let current = openRoot
  let relative = ''
  for (const part of parts) {
    if (exactEntry(current, part)) {
      relative = relative ? `${relative}/${part}` : part
      current = join(current, part)
      continue
    }
    const occupant = caseInsensitiveMatch(current, part)
    if (!occupant || occupant === part) {
      return
    }
    const from = join(current, occupant)
    const to = join(current, part)
    let occupantIsDirectory = false
    try {
      occupantIsDirectory = lstatSync(from).isDirectory()
    } catch {
      return
    }
    const occupantRelative = relative ? `${relative}/${occupant}` : occupant
    // A case-sensitive disk can keep button.tsx beside a missing Button.tsx, and a separate Components folder beside an emptied components folder.
    if (!sameDirectoryEntry(from, to)) {
      if (!occupantIsDirectory || pathPresent(to)) {
        return
      }
      const originalRelative = relative ? `${relative}/${part}` : part
      // A folder that already existed under the other spelling is a separate entry, even if the run emptied the original folder.
      if (startSnapshot && spellingPresentInSnapshot(startSnapshot, occupantRelative)) {
        return
      }
      // Rename the other folder only when the run itself moved that folder to the new spelling.
      if (
        runRoot &&
        writtenRoot &&
        (pathExistsExact(runRoot, originalRelative) || !sameEntryContent(from, join(writtenRoot, occupantRelative)))
      ) {
        return
      }
    }
    const temp = join(current, `.carbonide-rename-${randomUUID()}`)
    renameSync(from, temp)
    renameSync(temp, to)
    relative = relative ? `${relative}/${part}` : part
    current = to
  }
}

function occupantDiffersFromRun(openRoot: string, runRoot: string | null | undefined, relativePath: string): boolean {
  if (!runRoot) {
    return false
  }
  const openSpelling = caseFoldedRelativePath(openRoot, relativePath)
  if (!openSpelling || openSpelling === relativePath) {
    return false
  }
  const runSpelling = caseFoldedRelativePath(runRoot, relativePath) ?? caseFoldedRelativePath(runRoot, openSpelling)
  if (!runSpelling) {
    return true
  }
  return !sameEntryContent(join(openRoot, openSpelling), join(runRoot, runSpelling))
}

// writtenRoot holds the bytes accept wrote. The live isolated copy can change after they were staged.
function restoreAcceptTargets(
  openRoot: string,
  backupRoot: string,
  paths: string[],
  runRoot?: string | null,
  startSnapshot?: Record<string, string> | null,
  writtenRoot = runRoot
): string[] {
  const absent = paths.filter((relativePath) => !exactSpellingPresent(backupRoot, relativePath))
  const present = paths.filter((relativePath) => exactSpellingPresent(backupRoot, relativePath))
  const ordered = [
    ...absent.sort((left, right) => right.length - left.length),
    ...present.sort((left, right) => right.length - left.length)
  ]
  for (const relativePath of ordered) {
    if (sameBackupContent(openRoot, backupRoot, relativePath)) {
      restoreBackupMode(openRoot, backupRoot, relativePath)
      continue
    }
    const openPath = join(openRoot, relativePath)
    const backupPath = join(backupRoot, relativePath)
    // Every restore below removes a folder in its way together with everything inside it.
    if (isRealFolder(openPath) && openPathHasLaterContents(openRoot, backupRoot, relativePath, writtenRoot)) {
      continue
    }
    try {
      if (exactSpellingPresent(backupRoot, relativePath)) {
        if (occupantDiffersFromRun(openRoot, writtenRoot, relativePath)) {
          continue
        }
        restoreBackupSpelling(openRoot, relativePath, runRoot, startSnapshot, writtenRoot)
        const parent = dirname(openPath)
        const base = relativePath.split('/').at(-1) ?? relativePath
        // A case-sensitive disk can keep Button.tsx beside button.tsx. Remove the other spelling only when both names are the same file.
        if (!exactEntry(parent, base)) {
          const occupant = caseInsensitiveMatch(parent, base)
          if (occupant && occupant !== base && sameDirectoryEntry(openPath, join(parent, occupant))) {
            rmSync(join(parent, occupant), { recursive: true, force: true })
          }
        }
        const stat = lstatSync(backupPath)
        if (stat.isSymbolicLink()) {
          rmSync(openPath, { recursive: true, force: true })
          ensureParent(openPath)
          symlinkSync(readlinkSync(backupPath), openPath)
        } else if (stat.isDirectory()) {
          rmSync(openPath, { recursive: true, force: true })
          syncTree(backupPath, openPath)
        } else {
          copyFile(backupPath, openPath)
        }
      } else if (pathExistsExact(openRoot, relativePath)) {
        if (writtenRoot) {
          const runPath = exactOpenPath(writtenRoot, relativePath)
          const currentPath = exactOpenPath(openRoot, relativePath)
          if (runPath && currentPath && !sameEntryContent(currentPath, runPath)) {
            continue
          }
        }
        // A case-insensitive disk can still show this name after the original spelling was restored.
        const restoredAlias = present.some((backupPathName) => {
          const backupSpelling = caseFoldedRelativePath(backupRoot, backupPathName)
          return (
            backupSpelling !== null &&
            backupPathName.toLowerCase() === relativePath.toLowerCase() &&
            sameDirectoryEntry(join(openRoot, relativePath), join(openRoot, backupPathName))
          )
        })
        if (restoredAlias) {
          continue
        }
        rmSync(openPath, { recursive: true, force: true })
        removeEmptyParents(openRoot, relativePath)
      }
    } catch {
      // The list below keeps only paths that still differ from the backup.
    }
  }
  return paths.filter((relativePath) => !sameBackupContent(openRoot, backupRoot, relativePath)).sort()
}

const ACCEPT_TEMP_NAME = /^\.carbonide-(?:copy|rename)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function removeAcceptTemps(openRoot: string, paths: string[]): void {
  const folders = new Set<string>([openRoot])
  for (const relativePath of paths) {
    folders.add(dirname(join(openRoot, relativePath)))
  }
  for (const folder of folders) {
    let names: string[] = []
    try {
      names = readdirSync(folder)
    } catch {
      continue
    }
    for (const name of names) {
      if (!ACCEPT_TEMP_NAME.test(name)) {
        continue
      }
      try {
        removeFileOrLink(join(folder, name))
      } catch {
        // A temp file that cannot be removed stays visible in git status.
      }
    }
  }
}

function applyIsolatedFile(
  openRoot: string,
  isolatedPath: string,
  relativePath: string,
  startSnapshot: Record<string, string>,
  reviewed: Record<string, string>
): void {
  const openPath = join(openRoot, relativePath)
  const isolatedHash = hashFile(isolatedPath)
  if (isolatedHash && openHashExact(openRoot, relativePath) === isolatedHash) {
    return
  }
  const parent = dirname(openPath)
  const base = relativePath.split('/').at(-1) ?? relativePath
  const existing = caseInsensitiveMatch(parent, base)
  // On a case-sensitive disk the other spelling is a separate file, and accept deletes it only when the review lists it.
  if (
    existing &&
    existing !== base &&
    !exactEntry(parent, base) &&
    sameDirectoryEntry(join(parent, existing), openPath)
  ) {
    const originalRelative = [...relativePath.split('/').slice(0, -1), existing].join('/')
    const renamedAway =
      spellingPresentInSnapshot(startSnapshot, originalRelative) &&
      !spellingPresentInSnapshot(reviewed, originalRelative)
    if (renamedAway) {
      const temp = join(parent, `.carbonide-rename-${randomUUID()}`)
      renameSync(join(parent, existing), temp)
      copyFile(isolatedPath, openPath)
      removeFileOrLink(temp)
      return
    }
  }
  copyFile(isolatedPath, openPath)
}

export function defaultAgentRunsDir(): string {
  return join(tmpdir(), 'carbonide-agent-runs')
}

export function createAgentRunHost(options: { runsDir?: string } = {}): AgentRunHost {
  let runsDir = options.runsDir ?? defaultAgentRunsDir()
  try {
    mkdirSync(runsDir, { recursive: true, mode: RUNS_DIR_MODE })
    chmodSync(runsDir, RUNS_DIR_MODE)
  } catch {
    // start() reports a folder that cannot be created. Windows may ignore POSIX modes.
  }
  runsDir = canonicalPath(runsDir)
  const runs = new Map<string, RunRecord>()
  const discardWarned = new Set<string>()

  function loadExisting(): void {
    let entries: string[] = []
    try {
      entries = readdirSync(runsDir)
    } catch {
      return
    }
    for (const name of entries) {
      const record = readMeta(runsDir, name)
      if (!record) {
        continue
      }
      if (record.starting) {
        // loadExisting runs once, before this host starts a run. Any unfinished start is from an earlier session.
        try {
          removeWorktree(runsDir, record)
        } catch {
          // Leave a start that cannot be removed. The next launch tries again.
        }
        continue
      }
      if (record.applying) {
        const restored = restoreInterruptedAccept(record)
        if (restored.failed.length === 0 && restored.leftAlone.length === 0) {
          record.applying = false
          record.applyTargets = []
        } else {
          record.warning = mergeWarning(
            record.warning,
            `Accept was interrupted. Original files are in ${backupRootFor(record)}.`
          )
        }
        try {
          writeMeta(join(runsDir, record.id), record)
        } catch {
          // Keep the restored project even if the record cannot be rewritten yet.
        }
      }
      if (record.settled) {
        try {
          removeWorktree(runsDir, record)
        } catch {
          runs.set(record.id, record)
        }
        continue
      }
      let rewritten = false
      // This host has not started a run yet. A saved pid can also be reused, or Windows Fast Startup can keep the old uptime.
      if (record.status === 'running') {
        record.status = 'review'
        rewritten = true
      }
      if (record.status === 'review' && !record.reviewSnapshot && existsSync(record.cwd)) {
        try {
          record.reviewSnapshot = snapshotRecordTree(record, record.cwd, 'cwd', true)
          record.outsideChanges = extraWorktreeChanges(record)
          record.ignoredFiles = ignoredFilesInCopy({ ...record, ignoredFiles: null })
          record.keptDeletedPaths = keptDeletedPathsFor(
            record,
            changedPathsFromSnapshots(record.snapshot, record.reviewSnapshot)
          )
          rewritten = true
        } catch {
          record.reviewSnapshot = null
        }
      }
      if (rewritten) {
        try {
          writeMeta(join(runsDir, record.id), record)
        } catch {
          // Keep the in-memory review state even if the record cannot be rewritten.
        }
      }
      runs.set(record.id, record)
    }
  }

  loadExisting()

  function recordFor(runId: string): RunRecord | null {
    return runs.get(runId) ?? null
  }

  function persist(record: RunRecord): void {
    writeMeta(join(runsDir, record.id), record)
  }

  function backupRootFor(record: RunRecord): string {
    return join(runDirFor(runsDir, record), 'accept-backup')
  }

  function stagedRootFor(record: RunRecord): string {
    return join(runDirFor(runsDir, record), 'accept-staged')
  }

  function restoreInterruptedAccept(record: RunRecord): { failed: string[]; leftAlone: string[] } {
    if (!record.applying || record.applyTargets.length === 0) {
      return { failed: [], leftAlone: [] }
    }
    const backupRoot = backupRootFor(record)
    // The saved path can lead to another project after a link, a move or a mount, and its files can still look like the
    // run's output. Stay marked as interrupted and leave it alone unless it is the folder that accept wrote to.
    if (
      existsSync(record.canonicalRoot) &&
      (canonicalPath(record.canonicalRoot) !== record.canonicalRoot ||
        !isSameFolder(record.canonicalRoot, record.rootIdentity))
    ) {
      return { failed: [...record.applyTargets], leftAlone: [] }
    }
    // Accept removes the backup only after it has finished. A missing folder means there is nothing safe to put back.
    if (!existsSync(backupRoot)) {
      if (existsSync(record.canonicalRoot)) {
        removeAcceptTemps(record.canonicalRoot, record.applyTargets)
      }
      return { failed: [], leftAlone: [] }
    }
    // The drive may be unplugged. Stay marked as interrupted until the project can be checked.
    if (!existsSync(record.canonicalRoot)) {
      return { failed: [...record.applyTargets], leftAlone: [] }
    }
    removeAcceptTemps(record.canonicalRoot, record.applyTargets)
    // Accept writes the staged copies. A run interrupted by an older version has only the isolated copy.
    const stagedRoot = stagedRootFor(record)
    const writtenRoot = existsSync(stagedRoot) ? stagedRoot : record.cwd
    const failed: string[] = []
    const leftAlone: string[] = []
    const restorePaths: string[] = []
    for (const relativePath of [...record.applyTargets].sort((left, right) => right.length - left.length)) {
      const startHash = record.snapshot[relativePath]
      const openFolded = caseFoldedRelativePath(record.canonicalRoot, relativePath)
      const runFolded = existsSync(writtenRoot)
        ? foldedRunPath(writtenRoot, record.canonicalRoot, relativePath)
        : null
      const matchesStart =
        sameBackupContent(record.canonicalRoot, backupRoot, relativePath) ||
        (startHash !== undefined && openHashExact(record.canonicalRoot, relativePath) === startHash)
      let matchesReview = sameEntryContent(
        openFolded ? join(record.canonicalRoot, openFolded) : null,
        runFolded ? join(writtenRoot, runFolded) : null
      )
      if (
        matchesReview &&
        openFolded &&
        isRealFolder(join(record.canonicalRoot, openFolded)) &&
        openPathHasLaterContents(record.canonicalRoot, backupRoot, relativePath, writtenRoot)
      ) {
        matchesReview = false
      }
      // Accept deletes the old spelling before it writes the new one. If it stops between those steps, the original is simply missing.
      // A file the run still has, and the open project no longer has, is a later deletion.
      if (
        !matchesReview &&
        !openFolded &&
        pathPresent(join(backupRoot, relativePath)) &&
        !(existsSync(writtenRoot) && pathExistsExact(writtenRoot, relativePath))
      ) {
        matchesReview = true
      }
      // A run that replaced this file with a folder can leave the path empty, or leave only the run's own nested files.
      if (
        !matchesReview &&
        existsSync(writtenRoot) &&
        reviewReplacedFileWithFolder(writtenRoot, relativePath) &&
        Boolean(record.snapshot[relativePath]) &&
        pathPresent(join(backupRoot, relativePath)) &&
        !openPathHasLaterContents(record.canonicalRoot, backupRoot, relativePath, writtenRoot)
      ) {
        matchesReview = true
      }
      // Accept never writes through a linked folder, so a link above this path was put there afterwards.
      if (relativePath.includes('/') && !destinationIsSafe(record.canonicalRoot, dirname(relativePath))) {
        matchesReview = false
      }
      if (matchesStart) {
        const openPath = exactOpenPath(record.canonicalRoot, relativePath)
        const runPath = existsSync(writtenRoot) ? exactOpenPath(writtenRoot, relativePath) : null
        // Contents already match the start. Put the original mode back only while the file still has the run's mode.
        if (openPath && runPath && entryMode(openPath) === entryMode(runPath)) {
          restoreBackupMode(record.canonicalRoot, backupRoot, relativePath)
        }
        continue
      }
      if (!matchesReview) {
        leftAlone.push(relativePath)
        continue
      }
      if (pathPresent(join(backupRoot, relativePath)) || !record.snapshot[relativePath]) {
        restorePaths.push(relativePath)
      } else {
        // The original was in the start snapshot, so a missing backup must not delete the file.
        leftAlone.push(relativePath)
      }
    }
    if (restorePaths.length > 0) {
      try {
        const unrestored = restoreAcceptTargets(
          record.canonicalRoot,
          backupRoot,
          restorePaths,
          record.cwd,
          record.snapshot,
          writtenRoot
        )
        for (const relativePath of restorePaths) {
          if (unrestored.includes(relativePath)) {
            failed.push(relativePath)
          }
        }
      } catch {
        failed.push(...restorePaths)
      }
    }
    // Restoring a file can also bring back a folder that looked deleted above, so compare both lists again.
    const differsFromBackup = (relativePath: string): boolean =>
      !sameBackupContent(record.canonicalRoot, backupRoot, relativePath)
    const stillFailed = failed.filter(differsFromBackup)
    const stillLeftAlone = leftAlone.filter(differsFromBackup)
    if (stillLeftAlone.length > 0) {
      record.warning = mergeWarning(
        record.warning,
        `Accept was interrupted. Later edits were left in place. Original files are in ${backupRoot}.`
      )
    }
    // A restored file is finished. Checking it again later could undo newer work that matches the run's output.
    record.applyTargets = [...stillFailed, ...stillLeftAlone]
    return { failed: stillFailed, leftAlone: stillLeftAlone }
  }

  function drop(record: RunRecord): void {
    removeWorktree(runsDir, record)
    runs.delete(record.id)
  }

  function cleanupFailedStart(
    runDir: string,
    gitRoot: string | null,
    worktreeRoot: string | null
  ): void {
    if (gitRoot && worktreeRoot) {
      removeRegisteredWorktree(gitRoot, worktreeRoot)
    }
    try {
      rmSync(runDir, { recursive: true, force: true })
    } catch {
      // A runs path that is not a folder must not hide the start error.
    }
  }

  return {
    start: (projectRoot) => {
      const id = randomUUID()
      const runDir = join(runsDir, id)
      const canonicalProject = canonicalPath(projectRoot)
      const rootIdentity = folderIdentity(canonicalProject)
      const probed = gitRootFor(canonicalProject)
      const gitMissing = Boolean(probed && 'missing' in probed)
      const gitInfo = probed && !('missing' in probed) ? probed : null
      let isolation: AgentRunIsolation = 'copy'
      let warning: string | null = gitMissing ? GIT_MISSING_WARNING : NON_GIT_WARNING
      let cwd = join(runDir, 'workspace')
      let gitRoot: string | null = null
      let worktreeRoot: string | null = null
      let skipped: string[] = []

      try {
        mkdirSync(runDir, { recursive: true, mode: RUNS_DIR_MODE })
        try {
          chmodSync(runDir, RUNS_DIR_MODE)
        } catch {
          // Keep going if the platform ignores POSIX modes.
        }
        const ignoredFolder = Boolean(gitInfo?.hasHead && folderIgnoredByGit(gitInfo.root, canonicalProject))
        if (gitInfo?.hasHead && !ignoredFolder) {
          const tree = join(runDir, 'tree')
          gitRoot = gitInfo.root
          worktreeRoot = tree
          cwd = gitInfo.prefix ? join(tree, ...gitInfo.prefix.split('/').filter(Boolean)) : tree
          persist({
            id,
            projectRoot,
            canonicalRoot: canonicalProject,
            rootIdentity,
            cwd,
            isolation: 'worktree',
            warning: null,
            status: 'running',
            gitRoot,
            worktreeRoot,
            snapshot: {},
            worktreeSnapshot: null,
            startLinks: {},
            worktreeStartLinks: null,
            reviewSnapshot: null,
            outsideChanges: null,
            ignoredFiles: null,
            ownerPid: process.pid,
            startedAt: Date.now(),
            starting: true,
            settled: null,
            trackedIgnoredAtStart: [],
            applying: false,
            applyTargets: [],
            keptDeletedPaths: null
          })
          if (localGitFilters(gitInfo.root).length > 0) {
            throw new Error(
              'This repository defines a git filter, hook, or conditional include in its own config, so a run cannot start until that config is removed.'
            )
          }
          const added = git(
            gitInfo.root,
            ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', tree, 'HEAD'],
            120_000
          )
          if (!added.ok) {
            throw new Error(added.stderr || 'The agent worktree could not be created.')
          }
          if (!isInside(tree, cwd)) {
            throw new Error('The agent worktree path is not inside the isolated copy.')
          }
          isolation = 'worktree'
          warning = null
          mkdirSync(cwd, { recursive: true })
          skipped = overlayWorkingTree(gitInfo.root, tree, gitInfo.prefix)
        } else {
          if (ignoredFolder) {
            warning = IGNORED_FOLDER_WARNING
          } else if (gitInfo && !gitInfo.hasHead) {
            warning = NO_COMMITS_WARNING
          }
          persist({
            id,
            projectRoot,
            canonicalRoot: canonicalProject,
            rootIdentity,
            cwd,
            isolation: 'copy',
            warning,
            status: 'running',
            gitRoot: null,
            worktreeRoot: null,
            snapshot: {},
            worktreeSnapshot: null,
            startLinks: {},
            worktreeStartLinks: null,
            reviewSnapshot: null,
            outsideChanges: null,
            ignoredFiles: null,
            ownerPid: process.pid,
            startedAt: Date.now(),
            starting: true,
            settled: null,
            trackedIgnoredAtStart: [],
            applying: false,
            applyTargets: [],
            keptDeletedPaths: null
          })
          mkdirSync(cwd, { recursive: true })
          skipped = syncTree(canonicalProject, cwd, true)
        }

        warning = mergeWarning(warning, skippedPathsWarning(skipped))
        warning = mergeWarning(warning, gitRoot ? trackedSkippedWarning(gitRoot) : null)
        const prefix = gitInfo?.prefix ?? ''
        const record: RunRecord = {
          id,
          projectRoot,
          canonicalRoot: canonicalProject,
          rootIdentity,
          cwd,
          isolation,
          warning,
          status: 'running',
          gitRoot,
          worktreeRoot,
          snapshot: {},
          worktreeSnapshot: null,
          startLinks: walkTree(cwd, cwd, { files: [], links: {} }, true).links,
          worktreeStartLinks:
            worktreeRoot && prefix && prefix !== '.'
              ? walkTree(worktreeRoot, worktreeRoot, { files: [], links: {} }, true).links
              : null,
          reviewSnapshot: null,
          outsideChanges: null,
          ignoredFiles: null,
          ownerPid: process.pid,
          startedAt: Date.now(),
          starting: false,
          settled: null,
          trackedIgnoredAtStart: gitRoot ? trackedIgnoredPaths(gitRoot) : [],
          applying: false,
          applyTargets: [],
          keptDeletedPaths: null
        }
        record.snapshot = snapshotRecordTree(record, cwd, 'cwd', true)
        record.worktreeSnapshot =
          worktreeRoot && prefix && prefix !== '.' ? snapshotRecordTree(record, worktreeRoot, 'worktree', true) : null
        persist(record)
        runs.set(id, record)
        return { ok: true, run: toSnapshot(record) }
      } catch (error) {
        try {
          cleanupFailedStart(runDir, gitRoot, worktreeRoot)
        } catch {
          // Keep the start failure even if the partial run folder cannot be removed.
        }
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'The agent run could not be isolated.'
        }
      }
    },
    stop: (runId) => {
      const record = recordFor(runId)
      if (!record) {
        return { ok: false, error: 'That agent run is not available.' }
      }
      const ownedByOtherLiveProcess = record.status === 'running' && ownerStillRunning(record)
      if (ownedByOtherLiveProcess) {
        return { ok: false, error: 'Another running app instance owns this run.' }
      }
      try {
        record.reviewSnapshot = existsSync(record.cwd) ? snapshotRecordTree(record, record.cwd, 'cwd', true) : null
        record.outsideChanges = extraWorktreeChanges(record)
        record.ignoredFiles = existsSync(record.cwd) ? ignoredFilesInCopy({ ...record, ignoredFiles: null }) : []
        record.keptDeletedPaths = record.reviewSnapshot
          ? keptDeletedPathsFor(record, changedPathsFromSnapshots(record.snapshot, record.reviewSnapshot))
          : []
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'The isolated copy could not be read.'
        }
      }
      record.status = 'review'
      persist(record)
      return { ok: true, run: toSnapshot(record) }
    },
    list: () => [...runs.values()].map(toSnapshot),
    accept: (runId, openRoot) => {
      const record = recordFor(runId)
      if (!record) {
        return { ok: false, error: 'That agent run is not available.' }
      }
      if (record.settled === 'accepted') {
        try {
          drop(record)
          return { ok: true, run: null, changed: [] }
        } catch (error) {
          return {
            ok: false,
            error:
              error instanceof Error
                ? `The edits were applied, but the isolated copy could not be removed: ${error.message}`
                : 'The edits were applied, but the isolated copy could not be removed.'
          }
        }
      }
      if (record.settled === 'discarded') {
        return { ok: false, error: 'This run was discarded. Remove the isolated copy before starting another accept.' }
      }
      if (!openRoot || canonicalPath(openRoot) !== record.canonicalRoot) {
        return { ok: false, error: 'Open the project that this run belongs to before accepting.' }
      }
      // Later checks use lstat, which would see a linked project folder as a link.
      openRoot = record.canonicalRoot
      if (record.applying) {
        const restored = restoreInterruptedAccept(record)
        if (restored.failed.length > 0 || restored.leftAlone.length > 0) {
          const kept = [...restored.failed, ...restored.leftAlone]
          try {
            persist(record)
          } catch {
            // The run stays marked as interrupted even if the record cannot be rewritten.
          }
          return {
            ok: false,
            error: `Accept was interrupted, and these files were not restored: ${kept.join(', ')}. Original files are in ${backupRootFor(record)}.`
          }
        }
        record.applying = false
        record.applyTargets = []
        persist(record)
      }
      // The project may have been cloned again since the run started. Recovery must match the folder this accept writes to.
      record.rootIdentity = folderIdentity(openRoot)
      if (record.status !== 'review') {
        return { ok: false, error: 'Stop this run and review its edits before accepting.' }
      }
      if (!existsSync(record.cwd)) {
        return { ok: false, error: 'The isolated copy for this run no longer exists.' }
      }
      let changed: string[]
      try {
        if (record.isolation === 'worktree') {
          record.ignoredFiles = ignoredEntriesFor(record, 'cwd')
        }
        const isolatedLinks = visibleChanges(
          record,
          linkChanges(record.cwd, record.startLinks, (path) =>
            pathIsIgnored(path, record.ignoredFiles ?? ignoredEntriesFor(record, 'cwd'))
          ),
          'cwd'
        )
        if (isolatedLinks.length > 0) {
          return {
            ok: false,
            error: `This run changed a symbolic link (${isolatedLinks[0]}). Discard it or restore the file before accepting.`
          }
        }
        const current = snapshotRecordTree(record, record.cwd, 'cwd', true)
        const differing = changedPathsFromSnapshots(record.snapshot, current)
        record.keptDeletedPaths = keptDeletedPathsFor(record, differing)
        changed = visibleChanges(record, differing, 'cwd')
        if (!record.reviewSnapshot || !sameSnapshot(current, record.reviewSnapshot)) {
          record.reviewSnapshot = current
          record.outsideChanges = extraWorktreeChanges(record)
          record.ignoredFiles = ignoredFilesInCopy({ ...record, ignoredFiles: null })
          persist(record)
          return {
            ok: false,
            error: 'The isolated edits changed after this run was reviewed. Check the updated list, then accept again.'
          }
        }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'The isolated copy could not be read.'
        }
      }
      let extra: string[]
      try {
        extra = extraWorktreeChanges(record)
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'The isolated worktree could not be read.'
        }
      }
      if (extra.length > 0) {
        return {
          ok: false,
          error: `This run edited files outside the opened folder: ${extra.join(', ')}.`
        }
      }
      // The isolated copy can change from here on, so every decision about what to write or delete uses the review.
      const reviewed = record.reviewSnapshot
      for (const relativePath of changed) {
        if (!destinationIsSafe(openRoot, relativePath)) {
          return {
            ok: false,
            error: `The open project path ${relativePath} is not safe to update.`
          }
        }
        if (caseSpellingConflict(openRoot, record.cwd, relativePath, record.snapshot, reviewed)) {
          return {
            ok: false,
            error: `The open project changed ${relativePath} while this run was isolated.`
          }
        }
        const startHash = record.snapshot[relativePath]
        const openHash = openHashExact(openRoot, relativePath)
        const reviewedHash: string | undefined = reviewed[relativePath]
        if (reviewedHash && openHash === reviewedHash) {
          continue
        }
        if (!reviewedHash &&!openHash && startHash !== undefined && !pathExistsExact(openRoot, relativePath)) {
          continue
        }
        const openMatchesStart = startHash === undefined ? openHash === undefined : openHash === startHash
        if (!openMatchesStart) {
          return {
            ok: false,
            error: `The open project changed ${relativePath} while this run was isolated.`
          }
        }
      }
      const deletions = changed
        .filter((relativePath) => !reviewed[relativePath])
        .sort((left, right) => right.length - left.length)
      const writes = changed.filter((relativePath) => reviewed[relativePath])
      const deletionSet = new Set(deletions)
      for (const relativePath of writes) {
        if (directoryHasUnrelatedFiles(openRoot, relativePath, deletionSet)) {
          return {
            ok: false,
            error: `The open project changed ${relativePath} while this run was isolated.`
          }
        }
      }
      const targets = [...deletions, ...writes]
      const targetSet = new Set(targets)
      for (const relativePath of targets) {
        if (!destinationWritable(openRoot, relativePath, targetSet)) {
          return {
            ok: false,
            error: `Could not apply ${relativePath}: the open project folder is not writable.`
          }
        }
      }
      const stagedRoot = stagedRootFor(record)
      const removeStaged = (): void => {
        try {
          rmSync(stagedRoot, { recursive: true, force: true })
        } catch {
          // The next accept or the run folder cleanup removes it.
        }
      }
      try {
        stageReviewedFiles(
          record.cwd,
          stagedRoot,
          changed.filter((relativePath) => reviewed[relativePath]),
          reviewed
        )
      } catch (error) {
        removeStaged()
        return {
          ok: false,
          error: `The reviewed edits could not be prepared: ${error instanceof Error ? error.message : 'the isolated copy could not be read'}. The open project is unchanged.`
        }
      }
      const backupRoot = backupRootFor(record)
      try {
        backupAcceptTargets(openRoot, backupRoot, targets)
      } catch (error) {
        removeStaged()
        return {
          ok: false,
          error:
            error instanceof Error
              ? `Could not back up the open project before accepting: ${error.message}`
              : 'Could not back up the open project before accepting.'
        }
      }
      record.applying = true
      record.applyTargets = targets
      try {
        persist(record)
      } catch (error) {
        record.applying = false
        record.applyTargets = []
        removeStaged()
        return {
          ok: false,
          error:
            error instanceof Error
              ? `Could not record the accept before writing: ${error.message}`
              : 'Could not record the accept before writing.'
        }
      }
      for (const relativePath of targets) {
        try {
          const openPath = join(openRoot, relativePath)
          if (reviewed[relativePath]) {
            applyIsolatedFile(openRoot, join(stagedRoot, relativePath), relativePath, record.snapshot, reviewed)
          } else if (pathExistsExact(openRoot, relativePath)) {
            removeFileOrLink(openPath)
            removeEmptyParents(openRoot, relativePath)
          }
        } catch (error) {
          // An editor can save one of these files while accept runs, so use the recovery that keeps later edits.
          const recovery = restoreInterruptedAccept(record)
          const unrestored = [...recovery.failed, ...recovery.leftAlone].sort()
          if (unrestored.length === 0) {
            record.applying = false
            record.applyTargets = []
          }
          try {
            persist(record)
          } catch {
            // The next launch checks the project again if the record is stale.
          }
          // A file that was not restored still needs the staged copies for the next recovery.
          if (unrestored.length === 0) {
            removeStaged()
          }
          const restored =
            unrestored.length > 0
              ? ` Could not restore: ${unrestored.join(', ')}. Original files are in ${backupRoot}.`
              : ' The open project is unchanged.'
          return {
            ok: false,
            error:
              error instanceof Error
                ? `Could not apply ${relativePath}: ${error.message}.${restored}`
                : `Could not apply ${relativePath}.${restored}`
          }
        }
      }
      record.applying = false
      record.applyTargets = []
      record.settled = 'accepted'
      try {
        persist(record)
      } catch {
        try {
          rmSync(join(runDirFor(runsDir, record), META_NAME), { force: true })
        } catch {
          // Continue with cleanup even if the record cannot be removed yet.
        }
      }
      try {
        rmSync(backupRoot, { recursive: true, force: true })
      } catch {
        // The run folder cleanup removes the backup when it can.
      }
      try {
        drop(record)
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error
              ? `The edits were applied, but the isolated copy could not be removed: ${error.message}`
              : 'The edits were applied, but the isolated copy could not be removed.'
        }
      }
      return { ok: true, run: null, changed }
    },
    discard: (runId) => {
      const record = recordFor(runId)
      if (!record) {
        return { ok: false, error: 'That agent run is not available.' }
      }
      if (!isInside(runsDir, join(runsDir, record.id)) || !isInside(join(runsDir, record.id), record.cwd)) {
        return { ok: false, error: 'That agent run record is not valid.' }
      }
      if (record.applying) {
        const restored = restoreInterruptedAccept(record)
        const kept = [...restored.failed, ...restored.leftAlone]
        if (kept.length > 0 && !discardWarned.has(record.id)) {
          discardWarned.add(record.id)
          const error = `Accept was interrupted, and these files were not restored: ${kept.join(', ')}. The originals are in ${backupRootFor(record)}. Discard again to delete them.`
          record.warning = mergeWarning(record.warning, error)
          try {
            persist(record)
          } catch {
            // The warning still reaches the caller even if the record cannot be rewritten.
          }
          return { ok: false, error }
        }
        record.applying = false
        record.applyTargets = []
      }
      if (record.settled !== 'accepted') {
        record.settled = 'discarded'
        try {
          persist(record)
        } catch {
          try {
            rmSync(join(runDirFor(runsDir, record), META_NAME), { force: true })
          } catch {
            // Continue with cleanup even if the record cannot be removed yet.
          }
        }
      }
      try {
        drop(record)
        return { ok: true, run: null }
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error
              ? `${record.settled === 'accepted' ? 'The edits were applied' : 'This run was discarded'}, but the isolated copy could not be removed: ${error.message}`
              : `${record.settled === 'accepted' ? 'The edits were applied' : 'This run was discarded'}, but the isolated copy could not be removed.`
        }
      }
    }
  }
}
