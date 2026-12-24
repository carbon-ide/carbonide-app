import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  NO_COMMITS_WARNING,
  NON_GIT_WARNING,
  isAgentRunIsolation,
  isAgentRunStatus,
  type AgentRunIsolation,
  type AgentRunSnapshot,
  type AgentRunStatus
} from '../shared/agent-runs'
import { shouldSkipDirectory } from './graph/discover'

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
    return resolve(path)
  }
}

function isInside(parent: string, child: string): boolean {
  const from = canonicalPath(parent)
  const to = canonicalPath(child)
  const contained = relative(from, to)
  return contained === '' || (contained !== '..' && !contained.startsWith(`..${sep}`) && !isAbsolute(contained))
}

function git(repoCwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync('git', ['-C', repoCwd, ...args], {
    cwd: tmpdir(),
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true
  })
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? '').trim(),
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
    if (stat.isDirectory() && shouldSkipDirectory(entry.name, current === root)) {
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
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return null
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
  copyFileSync(from, to)
  try {
    chmodSync(to, lstatSync(from).mode)
  } catch {
    // Keep the copied bytes even if the mode cannot be restored.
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
    copyLink(from, to, relativePath)
  }
}

function changedPaths(root: string, snapshot: Record<string, string>, strict = false): string[] {
  const current = snapshotTree(root, strict)
  const names = new Set([...Object.keys(snapshot), ...Object.keys(current)])
  return [...names].filter((path) => snapshot[path] !== current[path]).sort()
}

function linkChanges(root: string, startLinks: Record<string, string>): string[] {
  const current = walkTree(root, root, { files: [], links: {} }, true).links
  const names = new Set([...Object.keys(startLinks), ...Object.keys(current)])
  return [...names].filter((path) => startLinks[path] !== current[path]).sort()
}

function extraWorktreeChanges(record: RunRecord): string[] {
  if (!record.worktreeRoot || !record.worktreeSnapshot || !existsSync(record.worktreeRoot)) {
    return []
  }
  const prefix = relative(record.worktreeRoot, record.cwd).split(sep).join('/')
  return changedPaths(record.worktreeRoot, record.worktreeSnapshot, true).filter((path) => {
    if (!prefix || prefix === '.') {
      return false
    }
    return path !== prefix && !path.startsWith(`${prefix}/`)
  })
}

function outsideWarning(paths: string[]): string | null {
  if (paths.length === 0) {
    return null
  }
  return `${OUTSIDE_WARNING_PREFIX} ${paths.join(', ')}. Accept will not copy those edits.`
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
  writeFileSync(join(runDir, META_NAME), `${JSON.stringify(record, null, 2)}\n`)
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
      reviewSnapshot: isHashMap(raw.reviewSnapshot) ? raw.reviewSnapshot : null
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
      git(record.gitRoot, ['worktree', 'prune'])
    }
  }
  rmSync(runDir, { recursive: true, force: true })
}

function toSnapshot(record: RunRecord): AgentRunSnapshot {
  let changed: string[] = []
  if (record.status === 'review' && existsSync(record.cwd)) {
    try {
      changed = changedPaths(record.cwd, record.snapshot, true)
    } catch {
      changed = []
    }
  }
  let warning = record.warning
  if (record.status === 'review' && !existsSync(record.cwd)) {
    warning = mergeWarning(warning, 'The isolated copy for this run no longer exists.')
  }
  if (record.status === 'review') {
    try {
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
  return hashFile(join(root, relativePath)) ?? undefined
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
  const runsDir = options.runsDir ?? defaultAgentRunsDir()
  mkdirSync(runsDir, { recursive: true, mode: RUNS_DIR_MODE })
  try {
    chmodSync(runsDir, RUNS_DIR_MODE)
  } catch {
    // Windows may ignore POSIX modes. The folder is still private to the user profile when main sets it.
  }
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
      if (record.status === 'running') {
        record.status = 'review'
      }
      if (record.status === 'review' && !record.reviewSnapshot && existsSync(record.cwd)) {
        try {
          record.reviewSnapshot = snapshotTree(record.cwd, true)
        } catch {
          record.reviewSnapshot = null
        }
      }
      if (record.status === 'review') {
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
      git(gitRoot, ['worktree', 'prune'])
    }
    rmSync(runDir, { recursive: true, force: true })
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
        if (gitInfo?.hasHead) {
          const tree = join(runDir, 'tree')
          const added = git(gitInfo.root, ['worktree', 'add', '--detach', tree, 'HEAD'])
          if (!added.ok) {
            throw new Error(added.stderr || 'The agent worktree could not be created.')
          }
          gitRoot = gitInfo.root
          worktreeRoot = tree
          cwd = gitInfo.prefix
            ? join(tree, ...gitInfo.prefix.split('/').filter(Boolean))
            : tree
          if (!isInside(tree, cwd)) {
            throw new Error('The agent worktree path is not inside the isolated copy.')
          }
          isolation = 'worktree'
          warning = null
          mkdirSync(cwd, { recursive: true })
          syncTree(gitInfo.root, tree)
        } else {
          if (gitInfo && !gitInfo.hasHead) {
            warning = NO_COMMITS_WARNING
          }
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
          reviewSnapshot: null
        }
        persist(record)
        runs.set(id, record)
        return { ok: true, run: toSnapshot(record) }
      } catch (error) {
        cleanupFailedStart(runDir, gitRoot, worktreeRoot)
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
        const isolatedLinks = linkChanges(record.cwd, record.startLinks)
        if (isolatedLinks.length > 0) {
          return {
            ok: false,
            error: `This run changed a symbolic link (${isolatedLinks[0]}). Discard it or restore the file before accepting.`
          }
        }
        changed = changedPaths(record.cwd, record.snapshot, true)
        if (!record.reviewSnapshot) {
          return { ok: false, error: 'Stop this run and review its edits before accepting.' }
        }
        if (!sameSnapshot(snapshotTree(record.cwd, true), record.reviewSnapshot)) {
          return { ok: false, error: 'The isolated edits changed after this run was reviewed.' }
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
      drop(record)
      return { ok: true, run: null }
    }
  }
}
