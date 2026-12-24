import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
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
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  IGNORED_FOLDER_WARNING,
  NO_COMMITS_WARNING,
  NON_GIT_WARNING,
  ignoredFilesWarning,
  isAgentRunIsolation,
  isAgentRunStatus,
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

type RunRecord = {
  id: string
  projectRoot: string
  canonicalRoot: string
  cwd: string
  isolation: AgentRunIsolation
  warning: string | null
  status: AgentRunStatus
  gitRoot: string | null
  worktreeRoot: string | null
  snapshot: Record<string, string>
  worktreeSnapshot: Record<string, string> | null
  startLinks: Record<string, string>
  reviewSnapshot: Record<string, string> | null
  ownerPid: number | null
  starting: boolean
  settled: 'accepted' | 'discarded' | null
}

type TreeWalk = {
  files: string[]
  links: Record<string, string>
}

const META_NAME = 'run.json'
const RUNS_DIR_MODE = 0o700
const OUTSIDE_WARNING_PREFIX = 'This run also edited files outside the opened folder:'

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

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function shouldSkipRunEntry(name: string): boolean {
  return RUN_SKIP_DIRS.has(name)
}

function pathSkipped(relativePath: string): boolean {
  return relativePath.split('/').some((part) => shouldSkipRunEntry(part))
}

function gitIgnoredPaths(repoCwd: string, paths: string[]): Set<string> {
  const ignored = new Set<string>()
  if (paths.length === 0) {
    return ignored
  }
  const result = spawnSync('git', ['-C', repoCwd, 'check-ignore', '-z', '--stdin'], {
    cwd: tmpdir(),
    encoding: 'utf8',
    input: `${paths.join('\0')}\0`,
    timeout: 20_000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true
  })
  for (const path of (result.stdout ?? '').split('\0')) {
    if (path) {
      ignored.add(path)
    }
  }
  return ignored
}

function folderIgnoredByGit(gitRoot: string, projectRoot: string): boolean {
  const relativePath = relative(gitRoot, projectRoot).split(sep).join('/')
  if (!relativePath || relativePath.startsWith('..')) {
    return false
  }
  return git(gitRoot, ['check-ignore', '-q', '--', relativePath]).ok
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
  timeout = 20_000
): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync('git', ['-C', repoCwd, ...args], {
    cwd: tmpdir(),
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true
  })
  const stdout = result.stdout ?? ''
  return {
    ok: result.status === 0,
    // Porcelain -z records can start with a space. Trimming would drop that status byte.
    stdout: args.includes('-z') ? stdout : stdout.trim(),
    stderr: (result.stderr ?? '').trim()
  }
}

function gitRootFor(projectRoot: string): { root: string; hasHead: boolean; prefix: string } | null {
  const inside = git(projectRoot, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok || inside.stdout !== 'true') {
    return null
  }
  const top = git(projectRoot, ['rev-parse', '--show-toplevel'])
  if (!top.ok || top.stdout.length === 0) {
    return null
  }
  const prefix = git(projectRoot, ['rev-parse', '--show-prefix'])
  const head = git(projectRoot, ['rev-parse', '--verify', 'HEAD'])
  return {
    root: canonicalPath(top.stdout),
    hasHead: head.ok,
    prefix: prefix.ok ? prefix.stdout.replace(/\/+$/, '') : ''
  }
}

function walkTree(root: string, current = root, found: TreeWalk = { files: [], links: {} }, strict = false): TreeWalk {
  let entries
  try {
    entries = readdirSync(current, { withFileTypes: true })
  } catch (error) {
    if (strict) {
      throw error instanceof Error ? error : new Error('The isolated copy could not be read.')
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
      continue
    }
    if ((stat.isDirectory() || stat.isSymbolicLink()) && shouldSkipRunEntry(entry.name)) {
      continue
    }
    if (!stat.isDirectory() && entry.name === '.git') {
      continue
    }
    const relativePath = relative(root, absolute).split(sep).join('/')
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
      walkTree(root, absolute, found, strict)
      continue
    }
    if (stat.isFile()) {
      found.files.push(relativePath)
    }
  }
  return found
}

function hashFile(path: string): string | null {
  let fd: number | undefined
  try {
    const hash = createHash('sha256')
    const stat = lstatSync(path)
    hash.update(`mode:${stat.mode & 0o777}\n`)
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

function snapshotTree(root: string, strict = false): Record<string, string> {
  const snapshot: Record<string, string> = {}
  for (const relativePath of walkTree(root, root, { files: [], links: {} }, strict).files) {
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
  const walked = walkTree(openPath)
  const prefix = relativePath ? `${relativePath}/` : ''
  return [...walked.files, ...Object.keys(walked.links)].some((path) => !deletions.has(`${prefix}${path}`))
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
      return true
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

function exactEntry(dir: string, name: string): string | null {
  try {
    return readdirSync(dir).find((entry) => entry === name) ?? null
  } catch {
    return null
  }
}

function caseInsensitiveMatch(dir: string, name: string): string | null {
  try {
    const lower = name.toLowerCase()
    return readdirSync(dir).find((entry) => entry.toLowerCase() === lower) ?? null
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

function syncTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true })
  const source = walkTree(from, from, { files: [], links: {} }, true)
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
    const destPath = join(to, relativePath)
    try {
      const stat = lstatSync(destPath)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        removeDestinationPath(to, relativePath)
      }
    } catch {
      // Create the file when the destination path is missing.
    }
    copyFile(join(from, relativePath), destPath)
  }
  for (const relativePath of sourceLinks) {
    try {
      copyLink(from, to, relativePath)
    } catch {
      // Skip a link that points outside the copied folder or cannot be recreated.
    }
  }
}

function overlayWorkingTree(gitRoot: string, destRoot: string, prefix: string): void {
  const status = git(gitRoot, ['status', '--porcelain', '-z', '-uall', '--no-renames'])
  if (!status.ok) {
    throw new Error(status.stderr || 'The working tree could not be read.')
  }
  const entries = status.stdout.split('\0').filter(Boolean)
  for (const entry of entries) {
    const relativePath = entry.slice(3)
    if (!relativePath || pathSkipped(relativePath)) {
      continue
    }
    overlayExistingPath(gitRoot, destRoot, relativePath)
  }
  copyTrackedWorkingFiles(gitRoot, destRoot, prefix)
  copyCheckedOutSubmodules(gitRoot, destRoot)
  rebaseEscapedLinks(gitRoot, destRoot)
}

function overlayExistingPath(gitRoot: string, destRoot: string, relativePath: string): void {
  const source = join(gitRoot, relativePath)
  try {
    const stat = lstatSync(source)
    if (stat.isFile() || stat.isSymbolicLink()) {
      overlayPath(gitRoot, destRoot, relativePath)
      return
    }
  } catch {
    // A missing path was deleted in the working tree.
  }
  removeDestinationPath(destRoot, relativePath)
}

function copyTrackedWorkingFiles(gitRoot: string, destRoot: string, prefix: string): void {
  const args = prefix ? ['ls-files', '-z', '--', prefix] : ['ls-files', '-z']
  const listed = git(gitRoot, args)
  if (!listed.ok) {
    throw new Error(listed.stderr || 'The tracked files could not be read.')
  }
  for (const relativePath of listed.stdout.split('\0').filter(Boolean)) {
    if (pathSkipped(relativePath)) {
      continue
    }
    overlayExistingPath(gitRoot, destRoot, relativePath)
  }
}

function copyCheckedOutSubmodules(gitRoot: string, destRoot: string): void {
  const listed = git(gitRoot, ['ls-files', '-z', '-s'])
  if (!listed.ok) {
    throw new Error(listed.stderr || 'The tracked files could not be read.')
  }
  for (const entry of listed.stdout.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t')
    if (tab < 0 || !entry.startsWith('160000 ')) {
      continue
    }
    const relativePath = entry.slice(tab + 1)
    if (!relativePath || pathSkipped(relativePath)) {
      continue
    }
    const source = join(gitRoot, relativePath)
    try {
      if (!lstatSync(source).isDirectory()) {
        continue
      }
    } catch {
      continue
    }
    syncTree(source, join(destRoot, relativePath))
  }
}

function rebaseEscapedLinks(gitRoot: string, destRoot: string): void {
  const links = walkTree(destRoot, destRoot, { files: [], links: {} }, true).links
  for (const [relativePath, target] of Object.entries(links)) {
    if (!isAbsolute(target)) {
      continue
    }
    const resolved = resolvedLinkTarget(destRoot, relativePath, target)
    const linkPath = join(destRoot, relativePath)
    if (isInside(gitRoot, canonicalPath(resolved))) {
      const rebased = rebaseLinkTarget(gitRoot, destRoot, relativePath, target)
      rmSync(linkPath, { force: true })
      symlinkSync(rebased, linkPath)
      continue
    }
    rmSync(linkPath, { force: true })
  }
}

function overlayPath(gitRoot: string, destRoot: string, relativePath: string): void {
  const source = join(gitRoot, relativePath)
  try {
    const stat = lstatSync(source)
    if (stat.isSymbolicLink()) {
      copyLink(gitRoot, destRoot, relativePath)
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
  } catch {
    // Skip a dirty path that disappeared or cannot be read.
  }
}

function changedPaths(root: string, snapshot: Record<string, string>, strict = false): string[] {
  return changedPathsFromSnapshots(snapshot, snapshotTree(root, strict))
}

function changedPathsFromSnapshots(snapshot: Record<string, string>, current: Record<string, string>): string[] {
  const names = new Set([...Object.keys(snapshot), ...Object.keys(current)])
  return [...names].filter((path) => snapshot[path] !== current[path]).sort()
}

function linkChanges(root: string, startLinks: Record<string, string>): string[] {
  const current = walkTree(root, root, { files: [], links: {} }, true).links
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

function ignoredChanges(record: RunRecord, paths: string[], root: 'cwd' | 'worktree'): string[] {
  if (record.isolation !== 'worktree' || !record.worktreeRoot || paths.length === 0) {
    return []
  }
  const prefix = worktreePrefix(record)
  const repoPaths = paths.map((path) => {
    if (root === 'worktree' || !prefix || prefix === '.') {
      return path
    }
    return `${prefix}/${path}`
  })
  const ignored = gitIgnoredPaths(record.worktreeRoot, repoPaths)
  return paths.filter((path, index) => ignored.has(repoPaths[index] ?? path))
}

function visibleChanges(record: RunRecord, paths: string[], root: 'cwd' | 'worktree'): string[] {
  const ignored = new Set(ignoredChanges(record, paths, root))
  return paths.filter((path) => !ignored.has(path))
}

function extraWorktreeChanges(record: RunRecord): string[] {
  if (!record.worktreeRoot || !record.worktreeSnapshot || !existsSync(record.worktreeRoot)) {
    return []
  }
  const prefix = worktreePrefix(record)
  if (!prefix || prefix === '.') {
    return []
  }
  const outside = changedPaths(record.worktreeRoot, record.worktreeSnapshot, true).filter(
    (path) => !insideOpenedFolder(prefix, path)
  )
  return visibleChanges(record, outside, 'worktree')
}

function outsideWarning(paths: string[]): string | null {
  if (paths.length === 0) {
    return null
  }
  return `${OUTSIDE_WARNING_PREFIX} ${paths.join(', ')}. Accept is blocked until those edits are restored or discarded.`
}

function mergeWarning(base: string | null, extra: string | null): string | null {
  if (!extra) {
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
      canonicalRoot: typeof raw.canonicalRoot === 'string' && raw.canonicalRoot.length > 0
        ? raw.canonicalRoot
        : canonicalPath(raw.projectRoot),
      reviewSnapshot: isHashMap(raw.reviewSnapshot) ? raw.reviewSnapshot : null,
      ownerPid: typeof raw.ownerPid === 'number' ? raw.ownerPid : null,
      starting: raw.starting === true,
      settled: raw.settled === 'accepted' || raw.settled === 'discarded' ? raw.settled : null
    }
  } catch {
    return null
  }
}

function runDirFor(runsDir: string, record: RunRecord): string {
  return join(runsDir, record.id)
}

function removeWorktree(runsDir: string, record: RunRecord): void {
  const runDir = runDirFor(runsDir, record)
  if (!isInside(runsDir, runDir)) {
    throw new Error('That agent run record is not valid.')
  }
  if (record.isolation === 'worktree' && record.gitRoot && record.worktreeRoot && isInside(runDir, record.worktreeRoot)) {
    const removed = git(record.gitRoot, ['worktree', 'remove', '--force', record.worktreeRoot])
    if (!removed.ok && existsSync(record.worktreeRoot)) {
      rmSync(record.worktreeRoot, { recursive: true, force: true })
      git(record.gitRoot, ['worktree', 'remove', '--force', record.worktreeRoot])
    }
  }
  rmSync(runDir, { recursive: true, force: true })
}

function toSnapshot(record: RunRecord): AgentRunSnapshot {
  let changed: string[] = []
  let ignored: string[] = []
  if (record.status === 'review' && !record.settled && existsSync(record.cwd)) {
    try {
      const raw = record.reviewSnapshot
        ? changedPathsFromSnapshots(record.snapshot, record.reviewSnapshot)
        : changedPaths(record.cwd, record.snapshot, true)
      ignored = ignoredChanges(record, raw, 'cwd')
      changed = raw.filter((path) => !ignored.includes(path))
    } catch {
      changed = []
    }
  }
  let warning = record.warning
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
      warning = mergeWarning(warning, outsideWarning(extraWorktreeChanges(record)))
    } catch {
      warning = mergeWarning(warning, 'The isolated worktree could not be fully read.')
    }
  }
  return {
    id: record.id,
    projectRoot: record.projectRoot,
    cwd: record.cwd,
    isolation: record.isolation,
    warning,
    status: record.status,
    changed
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

function applyIsolatedFile(
  openRoot: string,
  isolatedRoot: string,
  isolatedPath: string,
  relativePath: string,
  startSnapshot: Record<string, string>
): void {
  const openPath = join(openRoot, relativePath)
  const isolatedHash = hashFile(isolatedPath)
  if (isolatedHash && openHashExact(openRoot, relativePath) === isolatedHash) {
    return
  }
  const parent = dirname(openPath)
  const base = relativePath.split('/').at(-1) ?? relativePath
  const existing = caseInsensitiveMatch(parent, base)
  if (existing && existing !== base) {
    const originalRelative = [...relativePath.split('/').slice(0, -1), existing].join('/')
    const renamedAway =
      Boolean(startSnapshot[originalRelative]) && !pathExistsExact(isolatedRoot, originalRelative)
    if (renamedAway) {
      const temp = join(parent, `.carbonide-rename-${randomUUID()}`)
      renameSync(join(parent, existing), temp)
      copyFile(isolatedPath, openPath)
      rmSync(temp, { force: true })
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
        const ownerAlive =
          typeof record.ownerPid === 'number' && record.ownerPid !== process.pid && processIsAlive(record.ownerPid)
        if (!ownerAlive) {
          try {
            removeWorktree(runsDir, record)
          } catch {
            // Leave a start that cannot be removed. The next launch tries again.
          }
        }
        continue
      }
      if (record.settled) {
        try {
          removeWorktree(runsDir, record)
        } catch {
          runs.set(record.id, record)
        }
        continue
      }
      const ownerAlive =
        typeof record.ownerPid === 'number' && record.ownerPid !== process.pid && processIsAlive(record.ownerPid)
      let rewritten = false
      if (record.status === 'running' && !ownerAlive) {
        record.status = 'review'
        rewritten = true
      }
      if (record.status === 'review' && !record.reviewSnapshot && existsSync(record.cwd)) {
        try {
          record.reviewSnapshot = snapshotTree(record.cwd, true)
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
      git(gitRoot, ['worktree', 'remove', '--force', worktreeRoot])
      if (existsSync(worktreeRoot)) {
        rmSync(worktreeRoot, { recursive: true, force: true })
        git(gitRoot, ['worktree', 'remove', '--force', worktreeRoot])
      }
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
      const gitInfo = gitRootFor(canonicalProject)
      let isolation: AgentRunIsolation = 'copy'
      let warning: string | null = NON_GIT_WARNING
      let cwd = join(runDir, 'workspace')
      let gitRoot: string | null = null
      let worktreeRoot: string | null = null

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
            cwd,
            isolation: 'worktree',
            warning: null,
            status: 'running',
            gitRoot,
            worktreeRoot,
            snapshot: {},
            worktreeSnapshot: null,
            startLinks: {},
            reviewSnapshot: null,
            ownerPid: process.pid,
            starting: true,
            settled: null
          })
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
          overlayWorkingTree(gitInfo.root, tree, gitInfo.prefix)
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
            cwd,
            isolation: 'copy',
            warning,
            status: 'running',
            gitRoot: null,
            worktreeRoot: null,
            snapshot: {},
            worktreeSnapshot: null,
            startLinks: {},
            reviewSnapshot: null,
            ownerPid: process.pid,
            starting: true,
            settled: null
          })
          mkdirSync(cwd, { recursive: true })
          syncTree(canonicalProject, cwd)
        }

        const record: RunRecord = {
          id,
          projectRoot,
          canonicalRoot: canonicalProject,
          cwd,
          isolation,
          warning,
          status: 'running',
          gitRoot,
          worktreeRoot,
          snapshot: snapshotTree(cwd, true),
          worktreeSnapshot: worktreeRoot ? snapshotTree(worktreeRoot, true) : null,
          startLinks: walkTree(cwd, cwd, { files: [], links: {} }, true).links,
          reviewSnapshot: null,
          ownerPid: process.pid,
          starting: false,
          settled: null
        }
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
      try {
        record.reviewSnapshot = existsSync(record.cwd) ? snapshotTree(record.cwd, true) : null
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
      if (record.status !== 'review') {
        return { ok: false, error: 'Stop this run and review its edits before accepting.' }
      }
      if (!existsSync(record.cwd)) {
        return { ok: false, error: 'The isolated copy for this run no longer exists.' }
      }
      let changed: string[]
      try {
        const isolatedLinks = visibleChanges(record, linkChanges(record.cwd, record.startLinks), 'cwd')
        if (isolatedLinks.length > 0) {
          return {
            ok: false,
            error: `This run changed a symbolic link (${isolatedLinks[0]}). Discard it or restore the file before accepting.`
          }
        }
        changed = visibleChanges(record, changedPaths(record.cwd, record.snapshot, true), 'cwd')
        if (!record.reviewSnapshot) {
          return { ok: false, error: 'Stop this run and review its edits before accepting.' }
        }
        const current = snapshotTree(record.cwd, true)
        if (!sameSnapshot(current, record.reviewSnapshot)) {
          record.reviewSnapshot = current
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
      for (const relativePath of changed) {
        if (!destinationIsSafe(openRoot, relativePath)) {
          return {
            ok: false,
            error: `The open project path ${relativePath} is not safe to update.`
          }
        }
        const startHash = record.snapshot[relativePath]
        const openHash = openHashExact(openRoot, relativePath)
        const isolatedHash = pathExistsExact(record.cwd, relativePath)
          ? hashFile(join(record.cwd, relativePath)) ?? undefined
          : undefined
        if (isolatedHash && openHash === isolatedHash) {
          continue
        }
        if (!isolatedHash && !openHash && startHash !== undefined) {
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
        .filter((relativePath) => !pathExistsExact(record.cwd, relativePath))
        .sort((left, right) => right.length - left.length)
      const writes = changed.filter((relativePath) => pathExistsExact(record.cwd, relativePath))
      const deletionSet = new Set(deletions)
      for (const relativePath of writes) {
        if (directoryHasUnrelatedFiles(openRoot, relativePath, deletionSet)) {
          return {
            ok: false,
            error: `The open project changed ${relativePath} while this run was isolated.`
          }
        }
      }
      for (const relativePath of [...deletions, ...writes]) {
        try {
          const isolatedPath = join(record.cwd, relativePath)
          const openPath = join(openRoot, relativePath)
          if (pathExistsExact(record.cwd, relativePath) && lstatSync(isolatedPath).isFile()) {
            applyIsolatedFile(openRoot, record.cwd, isolatedPath, relativePath, record.snapshot)
          } else if (pathExistsExact(openRoot, relativePath)) {
            rmSync(openPath, { force: true })
            removeEmptyParents(openRoot, relativePath)
          }
        } catch (error) {
          return {
            ok: false,
            error:
              error instanceof Error
                ? `Could not apply ${relativePath}: ${error.message}`
                : `Could not apply ${relativePath}.`
          }
        }
      }
      record.settled = 'accepted'
      persist(record)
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
      if (record.settled !== 'accepted') {
        record.settled = 'discarded'
        persist(record)
      }
      drop(record)
      return { ok: true, run: null }
    }
  }
}
