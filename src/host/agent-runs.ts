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
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import {
  NO_COMMITS_WARNING,
  NON_GIT_WARNING,
  type AgentRunIsolation,
  type AgentRunSnapshot,
  type AgentRunStatus
} from '../shared/agent-runs'
import { SKIP_DIRS } from './project'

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
  cwd: string
  isolation: AgentRunIsolation
  warning: string | null
  status: AgentRunStatus
  gitRoot: string | null
  worktreeRoot: string | null
  snapshot: Record<string, string>
}

const META_NAME = 'run.json'
const SKIP = new Set<string>(SKIP_DIRS)

function git(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync('git', args, {
    cwd,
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

function gitRootFor(projectRoot: string): { root: string; hasHead: boolean } | null {
  const inside = git(projectRoot, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok || inside.stdout !== 'true') {
    return null
  }
  const top = git(projectRoot, ['rev-parse', '--show-toplevel'])
  if (!top.ok || top.stdout.length === 0) {
    return null
  }
  const head = git(projectRoot, ['rev-parse', '--verify', 'HEAD'])
  return { root: top.stdout, hasHead: head.ok }
}

function isSkippedName(name: string): boolean {
  return SKIP.has(name)
}

function walkFiles(root: string, current = root, found: string[] = []): string[] {
  let entries
  try {
    entries = readdirSync(current, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (isSkippedName(entry.name)) {
      continue
    }
    const absolute = join(current, entry.name)
    let stat
    try {
      stat = lstatSync(absolute)
    } catch {
      continue
    }
    if (stat.isSymbolicLink()) {
      continue
    }
    if (stat.isDirectory()) {
      walkFiles(root, absolute, found)
      continue
    }
    if (stat.isFile()) {
      found.push(relative(root, absolute).split(sep).join('/'))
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

function snapshotTree(root: string): Record<string, string> {
  const snapshot: Record<string, string> = {}
  for (const relativePath of walkFiles(root)) {
    const hash = hashFile(join(root, relativePath))
    if (hash) {
      snapshot[relativePath] = hash
    }
  }
  return snapshot
}

function ensureParent(path: string): void {
  mkdirSync(dirname(path), { recursive: true })
}

function copyFile(from: string, to: string): void {
  ensureParent(to)
  copyFileSync(from, to)
  try {
    chmodSync(to, lstatSync(from).mode)
  } catch {
    // Keep the copied bytes even if the mode cannot be restored.
  }
}

function removeEmptyParents(root: string, relativePath: string): void {
  let current = dirname(join(root, relativePath))
  while (current.startsWith(root) && current !== root) {
    try {
      const entries = readdirSync(current)
      if (entries.length > 0) {
        return
      }
      rmSync(current, { recursive: false })
    } catch {
      return
    }
    current = dirname(current)
  }
}

function syncTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true })
  const sourceFiles = new Set(walkFiles(from))
  for (const relativePath of sourceFiles) {
    copyFile(join(from, relativePath), join(to, relativePath))
  }
  for (const relativePath of walkFiles(to)) {
    if (!sourceFiles.has(relativePath)) {
      rmSync(join(to, relativePath), { force: true })
      removeEmptyParents(to, relativePath)
    }
  }
}

function changedPaths(root: string, snapshot: Record<string, string>): string[] {
  const current = snapshotTree(root)
  const names = new Set([...Object.keys(snapshot), ...Object.keys(current)])
  return [...names].filter((path) => snapshot[path] !== current[path]).sort()
}

function writeMeta(runDir: string, record: RunRecord): void {
  writeFileSync(join(runDir, META_NAME), `${JSON.stringify(record, null, 2)}\n`)
}

function readMeta(runDir: string): RunRecord | null {
  try {
    const raw = JSON.parse(readFileSync(join(runDir, META_NAME), 'utf8')) as RunRecord
    if (!raw || typeof raw.id !== 'string' || typeof raw.cwd !== 'string') {
      return null
    }
    if (!existsSync(raw.cwd)) {
      return null
    }
    return raw
  } catch {
    return null
  }
}

function runDirFor(record: RunRecord): string {
  return record.worktreeRoot ? dirname(record.worktreeRoot) : dirname(record.cwd)
}

function removeWorktree(record: RunRecord): void {
  if (record.isolation === 'worktree' && record.gitRoot && record.worktreeRoot) {
    const removed = git(record.gitRoot, ['worktree', 'remove', '--force', record.worktreeRoot])
    if (!removed.ok && existsSync(record.worktreeRoot)) {
      rmSync(record.worktreeRoot, { recursive: true, force: true })
      git(record.gitRoot, ['worktree', 'prune'])
    }
  }
  rmSync(runDirFor(record), { recursive: true, force: true })
}

function toSnapshot(record: RunRecord): AgentRunSnapshot {
  return {
    id: record.id,
    projectRoot: record.projectRoot,
    cwd: record.cwd,
    isolation: record.isolation,
    warning: record.warning,
    status: record.status,
    changed: record.status === 'review' ? changedPaths(record.cwd, record.snapshot) : []
  }
}

export function defaultAgentRunsDir(): string {
  return join(tmpdir(), 'carbonide-agent-runs')
}

export function createAgentRunHost(options: { runsDir?: string } = {}): AgentRunHost {
  const runsDir = options.runsDir ?? defaultAgentRunsDir()
  mkdirSync(runsDir, { recursive: true })
  const runs = new Map<string, RunRecord>()

  function loadExisting(): void {
    let entries: string[] = []
    try {
      entries = readdirSync(runsDir)
    } catch {
      return
    }
    for (const name of entries) {
      const record = readMeta(join(runsDir, name))
      if (record) {
        runs.set(record.id, record)
      }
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
    removeWorktree(record)
    runs.delete(record.id)
  }

  return {
    start: (projectRoot) => {
      const id = randomUUID()
      const runDir = join(runsDir, id)
      mkdirSync(runDir, { recursive: true })
      const gitInfo = gitRootFor(projectRoot)
      let isolation: AgentRunIsolation = 'copy'
      let warning: string | null = NON_GIT_WARNING
      let cwd = join(runDir, 'workspace')
      let gitRoot: string | null = null
      let worktreeRoot: string | null = null

      try {
        if (gitInfo?.hasHead) {
          const tree = join(runDir, 'tree')
          const added = git(gitInfo.root, ['worktree', 'add', '--detach', tree, 'HEAD'])
          if (!added.ok) {
            throw new Error(added.stderr || 'The agent worktree could not be created.')
          }
          const relativeProject = relative(gitInfo.root, projectRoot)
          cwd =
            relativeProject === '' || relativeProject === '.'
              ? tree
              : join(tree, relativeProject)
          isolation = 'worktree'
          warning = null
          gitRoot = gitInfo.root
          worktreeRoot = tree
          mkdirSync(cwd, { recursive: true })
          syncTree(projectRoot, cwd)
        } else {
          if (gitInfo && !gitInfo.hasHead) {
            warning = NO_COMMITS_WARNING
          }
          mkdirSync(cwd, { recursive: true })
          syncTree(projectRoot, cwd)
        }
      } catch (error) {
        rmSync(runDir, { recursive: true, force: true })
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'The agent run could not be isolated.'
        }
      }

      const record: RunRecord = {
        id,
        projectRoot,
        cwd,
        isolation,
        warning,
        status: 'running',
        gitRoot,
        worktreeRoot,
        snapshot: snapshotTree(cwd)
      }
      persist(record)
      runs.set(id, record)
      return { ok: true, run: toSnapshot(record) }
    },
    stop: (runId) => {
      const record = recordFor(runId)
      if (!record) {
        return { ok: false, error: 'That agent run is not available.' }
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
      if (!openRoot || openRoot !== record.projectRoot) {
        return { ok: false, error: 'Open the project that this run belongs to before accepting.' }
      }
      if (record.status === 'running') {
        record.status = 'review'
      }
      const changed = changedPaths(record.cwd, record.snapshot)
      for (const relativePath of changed) {
        const openPath = join(openRoot, relativePath)
        const startHash = record.snapshot[relativePath]
        const openHash = existsSync(openPath) ? hashFile(openPath) : undefined
        const openMatchesStart =
          startHash === undefined ? openHash === undefined || openHash === null : openHash === startHash
        if (!openMatchesStart) {
          return {
            ok: false,
            error: `The open project changed ${relativePath} while this run was isolated.`
          }
        }
      }
      for (const relativePath of changed) {
        const isolatedPath = join(record.cwd, relativePath)
        const openPath = join(openRoot, relativePath)
        if (existsSync(isolatedPath) && lstatSync(isolatedPath).isFile()) {
          copyFile(isolatedPath, openPath)
        } else if (existsSync(openPath)) {
          rmSync(openPath, { force: true })
          removeEmptyParents(openRoot, relativePath)
        }
      }
      drop(record)
      return { ok: true, run: null, changed }
    },
    discard: (runId) => {
      const record = recordFor(runId)
      if (!record) {
        return { ok: false, error: 'That agent run is not available.' }
      }
      drop(record)
      return { ok: true, run: null }
    }
  }
}
