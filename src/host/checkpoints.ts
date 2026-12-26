import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import type { RunWorkspace } from './agent-runs'
import { copyFile, ensureParent, hashFile, removeEmptyParents, removeFileOrLink, writeJson } from './run-files'
import { git, gitBytes, type GitResult } from './run-git'

const REFS = 'refs/carbonide/checkpoints'
const TIMEOUT_MS = 120_000
/** How many files are read from git at once while a checkpoint is restored. */
const RESTORE_BATCH = 100
/** Only the runs that were used last keep their list of known files. */
const MAX_CACHED = 8
/** Git needs a name for every commit, and the user's own name does not belong on these. */
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Carbonide',
  GIT_AUTHOR_EMAIL: 'carbonide@localhost',
  GIT_COMMITTER_NAME: 'Carbonide',
  GIT_COMMITTER_EMAIL: 'carbonide@localhost'
}

type FileEntry = {
  mode: '100644' | '100755' | '120000'
  oid: string
  /** The exact permissions of a file. Git keeps only whether it can be run. */
  access: number | null
}

export type CheckpointResult = { ok: true } | { ok: false; error: string }

export type Checkpoints = {
  /** Saves the files of a run under a hidden ref, so no branch of the user gets a commit. */
  save: (run: RunWorkspace, id: string) => CheckpointResult
  has: (run: RunWorkspace, id: string) => boolean
  /** Puts the files of the run back as they were. Ignored files and tool folders stay as they are. */
  restore: (run: RunWorkspace, id: string) => CheckpointResult
  /** The commit of a checkpoint, or null when it is gone. */
  commit: (run: RunWorkspace, id: string) => string | null
  /**
   * The files as they are now, as a tree of git. A tree to compare with commits of the user needs `converted`, which
   * applies the project's rules for line endings as a commit would.
   */
  tree: (run: RunWorkspace, converted?: boolean) => string
}

/** The end of a turn is saved next to the checkpoint before it. */
export function endOf(checkpointId: string): string {
  return `${checkpointId}-end`
}

/** Arguments that lead git to the repository that holds the checkpoints of a run. */
export function repositoryArgs(run: RunWorkspace): string[] {
  return run.isolation === 'worktree' ? [] : [`--git-dir=${privateRepository(run)}`]
}

/** A project without git gets a repository of its own inside the run folder, which is deleted with the run. */
function privateRepository(run: RunWorkspace): string {
  return join(run.runDir, 'checkpoints.git')
}

/** Deletes the checkpoints of a run from the user's repository. */
export function removeCheckpointRefs(repository: string, runId: string): void {
  const listed = git(repository, ['for-each-ref', '--format=%(refname)', `${REFS}/${runId}`])
  if (!listed.ok || !listed.stdout) {
    return
  }
  const commands = listed.stdout.split('\n').map((ref) => `delete ${ref}\n`)
  git(repository, ['update-ref', '--stdin'], TIMEOUT_MS, commands.join(''))
}

/** Writes a path the way git does when it has special characters. */
export function quotedPath(path: string): string | null {
  if (!/[\u0000-\u001f\u007f"\\]/.test(path)) {
    return null
  }
  const names: Record<string, string> = {
    '\u0007': '\\a',
    '\b': '\\b',
    '\t': '\\t',
    '\n': '\\n',
    '\u000b': '\\v',
    '\f': '\\f',
    '\r': '\\r',
    '"': '\\"',
    '\\': '\\\\'
  }
  const quoted = [...path].map((char) => {
    const code = char.charCodeAt(0)
    return names[char] ?? (code < 0x20 || code === 0x7f ? `\\${code.toString(8).padStart(3, '0')}` : char)
  })
  return `"${quoted.join('')}"`
}

function check(result: GitResult, fallback: string): string {
  if (!result.ok) {
    throw new Error(result.missing ? 'Git is not installed.' : result.stderr || fallback)
  }
  return result.stdout
}

function reasonOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

/** Git refuses these names, so one such file must not stop the checkpoint of all the others. */
function isGitName(path: string): boolean {
  return path.split('/').some((part) => ['.git', 'git~1'].includes(part.toLowerCase()))
}

export function createCheckpoints(): Checkpoints {
  /** The object of each file that git already has, by the hash of the file. */
  const known = new Map<string, Map<string, string>>()

  function knownObjects(run: RunWorkspace, converted: boolean): Map<string, string> {
    const key = `${run.id}:${converted}`
    const objects = known.get(key) ?? new Map<string, string>()
    known.delete(key)
    known.set(key, objects)
    while (known.size > MAX_CACHED) {
      known.delete([...known.keys()][0]!)
    }
    return objects
  }

  function runGit(run: RunWorkspace, args: string[], input?: string, env?: NodeJS.ProcessEnv): GitResult {
    return git(run.folder, [...repositoryArgs(run), ...args], TIMEOUT_MS, input, env)
  }

  function prepareRepository(run: RunWorkspace): void {
    const repository = privateRepository(run)
    if (run.isolation === 'copy' && !existsSync(repository)) {
      check(git(run.runDir, ['init', '--quiet', '--bare', '--template=', repository]), 'Git could not be prepared.')
    }
  }

  /** Reads the same files as the review of the run, and stores the ones that git does not have yet. */
  function readFiles(run: RunWorkspace, converted: boolean): Map<string, FileEntry> {
    prepareRepository(run)
    const objects = knownObjects(run, converted)
    const walked = run.readTree()
    const files = walked.files
      .filter((path) => !isGitName(path))
      .map((path) => {
        const absolute = join(run.folder, path)
        const hash = hashFile(absolute)
        if (hash === null) {
          throw new Error(`${path} could not be read.`)
        }
        // The rules for line endings depend on the name of the file.
        return { path, key: converted ? `${hash}:${path}` : hash, access: lstatSync(absolute).mode & 0o777 }
      })
    const missing = [...new Map(files.filter(({ key }) => !objects.has(key)).map((file) => [file.key, file])).values()]
    if (missing.length > 0) {
      const args = ['hash-object', '-w', '--stdin-paths', ...(converted ? [] : ['--no-filters'])]
      const names = missing.map(({ path }) => quotedPath(path) ?? path)
      const ids = check(runGit(run, args, `${names.join('\n')}\n`), 'The files could not be saved.').split('\n')
      missing.forEach(({ key }, index) => objects.set(key, ids[index]!))
    }
    const entries = new Map<string, FileEntry>()
    for (const { path, key, access } of files) {
      entries.set(path, { mode: access & 0o111 ? '100755' : '100644', oid: objects.get(key)!, access })
    }
    for (const [path, target] of Object.entries(walked.links)) {
      if (isGitName(path)) {
        continue
      }
      const key = `link:${target}`
      if (!objects.has(key)) {
        objects.set(key, check(runGit(run, ['hash-object', '-w', '--stdin'], target), 'A link could not be saved.'))
      }
      entries.set(path, { mode: '120000', oid: objects.get(key)!, access: null })
    }
    return entries
  }

  function writeTree(run: RunWorkspace, entries: Map<string, FileEntry>): string {
    // An index of its own, so the one of the worktree and what is staged there do not change.
    const env = { GIT_INDEX_FILE: join(run.runDir, `checkpoint-${randomUUID()}.index`) }
    try {
      const lines = [...entries].map(([path, { mode, oid }]) => `${mode} ${oid}\t${path}\0`)
      check(
        runGit(run, ['update-index', '-z', '--index-info'], lines.join(''), env),
        'The files could not be saved.'
      )
      return check(runGit(run, ['write-tree'], undefined, env), 'The files could not be saved.')
    } finally {
      rmSync(env.GIT_INDEX_FILE, { force: true })
    }
  }

  function currentTree(run: RunWorkspace, converted: boolean): { tree: string; entries: Map<string, FileEntry> } {
    for (let attempt = 0; ; attempt += 1) {
      const entries = readFiles(run, converted)
      try {
        return { tree: writeTree(run, entries), entries }
      } catch (error) {
        // Git can have cleaned up an object that no checkpoint used, so everything is stored again once.
        known.delete(`${run.id}:${converted}`)
        if (attempt > 0) {
          throw error
        }
      }
    }
  }

  function accessFile(run: RunWorkspace, id: string): string {
    return join(run.runDir, 'checkpoints', `${id}.json`)
  }

  function commitOf(run: RunWorkspace, id: string): string | null {
    if (run.isolation === 'copy' && !existsSync(privateRepository(run))) {
      return null
    }
    const found = runGit(run, ['rev-parse', '--verify', '--quiet', `${REFS}/${run.id}/${id}^{commit}`])
    return found.ok && found.stdout ? found.stdout : null
  }

  function readCheckpoint(run: RunWorkspace, id: string, commit: string): Map<string, FileEntry> {
    let access: Record<string, number> = {}
    try {
      access = JSON.parse(readFileSync(accessFile(run, id), 'utf8')) as Record<string, number>
    } catch {
      // Git still says which files can be run.
    }
    const listed = check(runGit(run, ['ls-tree', '-r', '-z', commit]), 'The checkpoint could not be read.')
    const entries = new Map<string, FileEntry>()
    for (const line of listed.split('\0').filter(Boolean)) {
      const tab = line.indexOf('\t')
      const [mode, , oid] = line.slice(0, tab).split(' ') as [FileEntry['mode'], string, string]
      const path = line.slice(tab + 1)
      const saved = access[path]
      entries.set(path, {
        mode,
        oid,
        access: mode === '120000' ? null : typeof saved === 'number' ? saved : mode === '100755' ? 0o755 : 0o644
      })
    }
    return entries
  }

  /** Writes the objects to a folder first, so a read that fails changes no file of the run. */
  function stageObjects(run: RunWorkspace, oids: string[], folder: string): void {
    mkdirSync(folder, { recursive: true })
    for (let start = 0; start < oids.length; start += RESTORE_BATCH) {
      const batch = oids.slice(start, start + RESTORE_BATCH)
      const output = gitBytes(run.folder, [...repositoryArgs(run), 'cat-file', '--batch'], `${batch.join('\n')}\n`)
      let offset = 0
      for (const oid of batch) {
        const headerEnd = output?.indexOf('\n', offset) ?? -1
        const header = headerEnd < 0 ? '' : output!.toString('utf8', offset, headerEnd)
        const size = Number(/^[0-9a-f]+ blob (\d+)$/.exec(header)?.[1] ?? NaN)
        if (!output || Number.isNaN(size)) {
          throw new Error('A file of the checkpoint could not be read.')
        }
        writeFileSync(join(folder, oid), output.subarray(headerEnd + 1, headerEnd + 1 + size))
        offset = headerEnd + 1 + size + 1
      }
    }
  }

  /** The first entry in a folder that a restore would have to delete without having a copy of it. */
  function keptEntry(run: RunWorkspace, folder: string, current: Map<string, FileEntry>): string | null {
    for (const entry of readdirSync(join(run.folder, folder), { withFileTypes: true })) {
      const path = `${folder}/${entry.name}`
      const kept = entry.isDirectory() ? keptEntry(run, path, current) : current.has(path) ? null : path
      if (kept) {
        return kept
      }
    }
    return null
  }

  function applyCheckpoint(run: RunWorkspace, id: string, commit: string): void {
    const target = readCheckpoint(run, id, commit)
    const { entries: current } = currentTree(run, false)
    const same = (left: FileEntry | undefined, right: FileEntry | undefined): boolean =>
      left?.mode === right?.mode && left?.oid === right?.oid && left?.access === right?.access
    const changed = [...target].filter(([path, entry]) => !same(current.get(path), entry))
    const removed = [...current.keys()].filter((path) => !target.has(path))
    for (const [path] of changed) {
      const stat = lstatSync(join(run.folder, path), { throwIfNoEntry: false })
      const kept = stat?.isDirectory() ? keptEntry(run, path, current) : null
      if (kept) {
        throw new Error(`${path} was a file, and now it is a folder with the ignored file ${kept}. Move that file first.`)
      }
    }
    const staging = join(run.runDir, `restore-${randomUUID()}`)
    try {
      stageObjects(run, [...new Set(changed.map(([, { oid }]) => oid))], staging)
      for (const path of removed) {
        removeFileOrLink(join(run.folder, path))
        removeEmptyParents(run.folder, path)
      }
      for (const [path, { mode, oid, access }] of changed) {
        const absolute = join(run.folder, path)
        removeLinkedParents(run.folder, path)
        if (mode === '120000') {
          rmSync(absolute, { recursive: true, force: true })
          ensureParent(absolute)
          symlinkSync(readFileSync(join(staging, oid), 'utf8'), absolute)
        } else {
          copyFile(join(staging, oid), absolute)
          chmodSync(absolute, access ?? 0o644)
        }
      }
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  }

  return {
    save: (run, id) => {
      try {
        const { tree, entries } = currentTree(run, false)
        const commit = check(
          runGit(run, ['commit-tree', tree, '-m', 'Carbonide checkpoint'], undefined, IDENTITY),
          'The checkpoint could not be saved.'
        )
        const access = [...entries].flatMap(([path, entry]) => (entry.access === null ? [] : [[path, entry.access]]))
        mkdirSync(join(run.runDir, 'checkpoints'), { recursive: true })
        writeJson(accessFile(run, id), Object.fromEntries(access))
        check(runGit(run, ['update-ref', `${REFS}/${run.id}/${id}`, commit]), 'The checkpoint could not be saved.')
        return { ok: true }
      } catch (error) {
        return { ok: false, error: reasonOf(error, 'The checkpoint could not be saved.') }
      }
    },
    has: (run, id) => commitOf(run, id) !== null,
    restore: (run, id) => {
      const commit = commitOf(run, id)
      if (commit === null) {
        return { ok: false, error: 'The checkpoint of this message no longer exists, so no file was changed.' }
      }
      try {
        applyCheckpoint(run, id, commit)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: `The files could not be reverted: ${reasonOf(error, 'they could not be read.')}` }
      }
    },
    commit: commitOf,
    tree: (run, converted = false) => currentTree(run, converted).tree
  }
}

/** A file is never written through a link, because that can lead out of the isolated copy. */
function removeLinkedParents(root: string, path: string): void {
  let current = root
  for (const part of path.split('/').slice(0, -1)) {
    current = join(current, part)
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      removeFileOrLink(current)
    }
  }
}
