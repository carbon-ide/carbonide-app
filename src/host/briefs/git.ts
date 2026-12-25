import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve as resolvePath, win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { BRIEFS_DIR, fileInputHash } from './format'

const GIT_TIMEOUT_MS = 30000
/** Windows limits the length of a command line. */
const PATHS_PER_COMMAND = 100
const BLOBS_PER_READ = 100
/** Versions of one file to look through for code that is gone, and how many of them to read at once. */
const MAX_FILE_VERSIONS = 100
const VERSIONS_PER_READ = 10

/** A version of a file by the hash its briefs have. The path is where the briefs say it is. */
export type FileVersion = { id: string; path: string }

/** A committed version of a file, and the last commit that still had it. */
export type PastVersion = { commit: string; content: Buffer }

/** The versions of a file, newest first, by a name git knows, and the content of the ones read so far. */
type FileVersions = { list: Array<{ commit: string; name: string }>; contents: Array<Buffer | undefined> }

/** Files and folders git keeps in the git directory until the operation is finished or aborted. */
const OPERATION_MARKERS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
  'sequencer'
]

/**
 * Windows looks for a bare command name in the working folder before `PATH`, and that folder is the
 * opened project. So git is looked up here, only in absolute `PATH` folders. Null when it is not there.
 */
export function resolveGit(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform !== 'win32') {
    return 'git'
  }
  for (const entry of (env.PATH ?? env.Path ?? '').split(';')) {
    const folder = entry.trim().replace(/^"(.*)"$/, '$1')
    if (!win32.isAbsolute(folder)) {
      continue
    }
    for (const name of ['git.exe', 'git.com']) {
      if (existsSync(join(folder, name))) {
        return join(folder, name)
      }
    }
  }
  return null
}

function startGit(
  root: string,
  args: readonly string[],
  timeoutMs = GIT_TIMEOUT_MS
): ReturnType<typeof spawn> | null {
  const command = resolveGit()
  if (!command) {
    return null
  }
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' }
  // These would point git at another repository than the opened project.
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) {
    delete env[name]
  }
  // Both settings can make git run a program, and the opened project has its own git config.
  return spawn(command, ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', ...args], {
    cwd: root,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: timeoutMs,
    windowsHide: true
  })
}

/** Runs a git command that only reads. The code is null when git could not run or was stopped. */
function runGit(
  root: string,
  args: readonly string[],
  input = '',
  timeoutMs = GIT_TIMEOUT_MS
): Promise<{ code: number | null; output: Buffer }> {
  return new Promise((resolve) => {
    const child = startGit(root, args, timeoutMs)
    if (!child) {
      resolve({ code: null, output: Buffer.alloc(0) })
      return
    }
    const chunks: Buffer[] = []
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.on('error', () => resolve({ code: null, output: Buffer.alloc(0) }))
    child.on('close', (code) => resolve({ code, output: Buffer.concat(chunks) }))
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(input)
  })
}

async function readLine(root: string, args: readonly string[]): Promise<string | null> {
  const { code, output } = await runGit(root, args)
  return code === 0 ? output.toString('utf8').replace(/\r?\n$/, '') : null
}

/** The git directory of this checkout. A worktree has its own. Null when the project does not use git. */
export async function findGitDir(root: string): Promise<string | null> {
  return (await readLine(root, ['rev-parse', '--absolute-git-dir'])) ?? findGitDirOnDisk(root)
}

/** Git may be missing or refuse to run. The project can still be in the middle of an operation. */
function findGitDirOnDisk(root: string): string | null {
  for (let folder = root; ; folder = dirname(folder)) {
    const entry = join(folder, '.git')
    try {
      const link = statSync(entry).isFile() ? /^gitdir: (.+)/.exec(readFileSync(entry, 'utf8')) : null
      const gitDir = link?.[1] ? resolvePath(folder, link[1].trim()) : entry
      if (existsSync(join(gitDir, 'HEAD'))) {
        return gitDir
      }
    } catch {
      // No git directory here, so look in the folder above.
    }
    if (dirname(folder) === folder) {
      return null
    }
  }
}

export function gitOperationInProgress(gitDir: string): boolean {
  return OPERATION_MARKERS.some((name) => existsSync(join(gitDir, name)))
}

/** Conflicts anywhere in the checkout. `merge --squash` and `stash pop` leave no other trace. */
export async function gitHasConflicts(root: string): Promise<boolean> {
  const { code, output } = await runGit(root, ['ls-files', '--unmerged', '-z', '--', ':/'])
  return code === 0 && output.length > 0
}

/** The reftable format keeps these refs in its tables, so there is no file to look for. */
export async function gitPickInProgress(root: string, gitDir: string): Promise<boolean> {
  if (!existsSync(join(gitDir, 'reftable'))) {
    return false
  }
  for (const name of ['CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    if (await readLine(root, ['rev-parse', '--verify', '--quiet', name])) {
      return true
    }
  }
  return false
}

/** Git holds this lock while it updates the index and the files of a checkout. */
export function gitIndexLocked(gitDir: string): boolean {
  return existsSync(join(gitDir, 'index.lock'))
}

/**
 * Changes when an operation starts or ends, and when HEAD moves for any reason. Conflicts are
 * resolved in the index only, so the index counts while there are any.
 */
export function gitSignature(gitDir: string, conflicts: boolean): string {
  const files = ['logs/HEAD', 'reftable/tables.list', ...(conflicts ? ['index'] : [])]
  const stamps = files.map((name) => {
    try {
      const stat = statSync(join(gitDir, name))
      return `${stat.mtimeMs}:${stat.size}`
    } catch {
      // A repository without commits has no log yet, and only one ref format has tables.
      return ''
    }
  })
  return [gitOperationInProgress(gitDir), gitIndexLocked(gitDir), ...stamps].join('|')
}

export async function gitIgnoresBriefs(root: string): Promise<boolean> {
  const { code } = await runGit(root, ['check-ignore', '-q', '--', `${BRIEFS_DIR}/files/probe.ts.json`])
  return code === 0
}

/**
 * Finds old versions of files by the hash their briefs have. Only versions in the history of HEAD
 * count. A version that was staged but never committed exists in one clone only, and clones must agree.
 */
export function createGitHistory(root: string, timeoutMs = GIT_TIMEOUT_MS): {
  committed: (versions: Iterable<FileVersion>) => Promise<ReadonlySet<string>>
  read: (ids: Iterable<string>) => Promise<Map<string, string>>
  /**
   * The newest committed version of a file that `accept` takes, or null when there is none.
   * `unknown` means git could not go through the history. The files in `others` are looked up in the
   * same walk, so asking for them later costs nothing.
   */
  newest: (
    path: string,
    accept: (content: Buffer) => boolean,
    others?: readonly string[]
  ) => Promise<PastVersion | null | 'unknown'>
  readAt: (commit: string, path: string) => Promise<Buffer | null>
} {
  /** The blobs of versions that git stores under another id than the brief has. */
  const blobs = new Map<string, string>()
  let head: string | null = null
  let known = new Map<string, boolean>()
  /** The walk ran out of time for this HEAD. Doing it again would hold up every update of the briefs. */
  let walkFailed = false
  /** Kept for this HEAD, also when git never had the file, because finding that out reads every commit. */
  let versions = new Map<string, FileVersions>()
  let versionsFailed = false

  /** Forgets what was found for another HEAD. Null when there are no commits. */
  async function currentHead(): Promise<string | null> {
    const current = await readLine(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    if (current && current !== head) {
      head = current
      known = new Map()
      walkFailed = false
      versions = new Map()
      versionsFailed = false
    }
    return current
  }

  /** Null when git could not tell. */
  async function versionsOf(
    current: string,
    path: string,
    others: readonly string[]
  ): Promise<FileVersions | null> {
    if (!versions.has(path) && !versionsFailed) {
      const paths = [...new Set([path, ...others])].filter((name) => !versions.has(name))
      const found = await findVersions(root, current, paths, timeoutMs)
      versionsFailed = !found
      for (const [name, list] of found ?? []) {
        versions.set(name, { list, contents: [] })
      }
    }
    return versions.get(path) ?? null
  }

  async function readAt(commit: string, path: string): Promise<Buffer | null> {
    const name = `${commit}:./${path}`
    return (await readBlobs(root, [name])).get(name) ?? null
  }

  return {
    committed: async (versions) => {
      const list = [...versions]
      const wanted = new Set(list.map(({ id }) => id))
      if (wanted.size === 0) {
        return wanted
      }
      const current = await currentHead()
      if (!current) {
        return new Set()
      }
      const unknown = new Set([...wanted].filter((id) => !known.has(id)))
      // An id that is not in this clone would make the walk go through the whole history for nothing.
      const local = unknown.size > 0 && !walkFailed ? await findLocal(root, unknown) : new Set<string>()
      if (local.size > 0) {
        const { found, complete } = await findInHistory(root, current, local, timeoutMs)
        walkFailed = !complete
        for (const id of found) {
          known.set(id, true)
        }
      }
      const rest = list.filter(({ id }) => unknown.has(id) && !known.has(id))
      if (rest.length > 0 && !walkFailed) {
        const { found, complete } = await findStoredDifferently(root, current, rest, timeoutMs)
        walkFailed = !complete
        for (const [id, blob] of found) {
          blobs.set(id, blob)
          known.set(id, true)
        }
      }
      for (const id of unknown) {
        known.set(id, known.has(id))
      }
      return new Set([...wanted].filter((id) => known.get(id)))
    },
    read: async (ids) => {
      const list = [...new Set(ids)]
      const contents = await readBlobs(root, list.map((id) => blobs.get(id) ?? id))
      return new Map(
        list.flatMap((id): Array<[string, string]> => {
          const content = contents.get(blobs.get(id) ?? id)
          return content ? [[id, content.toString('utf8')]] : []
        })
      )
    },
    newest: async (path, accept, others = []) => {
      const current = await currentHead()
      if (!current) {
        return null
      }
      const found = await versionsOf(current, path, others)
      if (!found) {
        return 'unknown'
      }
      const { list, contents } = found
      for (const [position, { commit }] of list.entries()) {
        if (position >= contents.length) {
          const names = list.slice(position, position + VERSIONS_PER_READ).map(({ name }) => name)
          const read = await readBlobs(root, names)
          contents.push(...names.map((name) => read.get(name)))
        }
        const content = contents[position]
        if (content && accept(content)) {
          return { commit, content }
        }
      }
      return null
    },
    readAt
  }
}

/**
 * The versions of files in the history of a commit, newest first, each with the last commit that had
 * it. One walk finds them for all files, because it often reads every commit. Null when it failed.
 */
async function findVersions(
  root: string,
  head: string,
  paths: readonly string[],
  timeoutMs: number
): Promise<Map<string, FileVersions['list']> | null> {
  // Git lists files by their path in the repository, and the project can be a folder in it.
  const prefix = await readLine(root, ['rev-parse', '--show-prefix'])
  if (prefix === null) {
    return null
  }
  const found = new Map(paths.map((path) => [path, [{ commit: head, name: `${head}:./${path}` }]]))
  const wanted = paths.filter((path) => !path.includes('\n'))
  if (wanted.length === 0) {
    return found
  }
  const { code, output } = await runGit(
    root,
    [
      '--literal-pathspecs',
      // The user's settings must not change what is listed.
      ...['log.showRoot=true', 'log.follow=false', 'diff.relative=false'].flatMap((setting) => ['-c', setting]),
      'log',
      // Without this, git skips a merged branch that added a file and removed it again.
      '--full-history',
      '--format=%H %P',
      '--raw',
      '-c',
      '-z',
      '--no-abbrev',
      '--no-renames',
      '--stdin',
      head
    ],
    `--\n${wanted.join('\n')}\n`,
    timeoutMs
  )
  if (code !== 0) {
    return null
  }
  const seen = new Set<string>()
  const add = (path: string, commit: string | undefined, blob: string | undefined): void => {
    const list = found.get(path)
    const key = `${blob}:${path}`
    if (!list || !commit || !blob || /^0+$/.test(blob) || seen.has(key) || list.length >= MAX_FILE_VERSIONS) {
      return
    }
    seen.add(key)
    list.push({ commit, name: blob })
  }
  let commit = ''
  let parents: string[] = []
  const tokens = output.toString('utf8').split('\0')
  for (let position = 0; position < tokens.length; position += 1) {
    for (const line of (tokens[position] ?? '').split('\n')) {
      if (/^[0-9a-f]{40,}/.test(line)) {
        ;[commit = '', ...parents] = line.trim().split(' ')
        continue
      }
      // One colon, mode and id for each parent, then the mode and id in the commit, and a status.
      const colons = /^:+/.exec(line)?.[0].length ?? 0
      if (colons === 0) {
        continue
      }
      position += 1
      const file = tokens[position] ?? ''
      const path = file.startsWith(prefix) ? file.slice(prefix.length) : ''
      const blobs = line.slice(colons).split(' ').slice(colons + 1, 2 * colons + 2)
      add(path, commit, blobs[colons])
      // This commit ended the versions its parents had.
      for (const [index, parent] of parents.entries()) {
        add(path, parent, index < colons ? blobs[index] : undefined)
      }
    }
  }
  return found
}

/** Reads blobs by id or by another name git knows, such as `HEAD:./path`. Names without a blob are left out. */
async function readBlobs(root: string, names: readonly string[]): Promise<Map<string, Buffer>> {
  const blobs = new Map<string, Buffer>()
  const list = [...new Set(names)].filter((name) => !name.includes('\n'))
  if (list.length === 0) {
    return blobs
  }
  const { output } = await runGit(root, ['cat-file', '--batch'], `${list.join('\n')}\n`)
  let offset = 0
  // Git answers in the order of the names, with one line and then the content if there is any.
  for (const name of list) {
    const end = output.indexOf(0x0a, offset)
    if (end < 0) {
      break
    }
    const header = /^[0-9a-f]+ (\w+) (\d+)$/.exec(output.toString('utf8', offset, end))
    offset = end + 1
    if (!header) {
      continue
    }
    const length = Number(header[2])
    if (header[1] === 'blob' && offset + length <= output.length) {
      blobs.set(name, output.subarray(offset, offset + length))
    }
    offset += length + 1
  }
  return blobs
}

/**
 * A brief's hash is the SHA-1 blob id of the text with plain line endings, so every clone gets the
 * same one. Git has another id for that text when it was committed with Windows line endings, or
 * when the repository uses SHA-256. Those versions are found by hashing what git stored for the file.
 */
async function findStoredDifferently(
  root: string,
  head: string,
  versions: readonly FileVersion[],
  timeoutMs: number
): Promise<{ found: Map<string, string>; complete: boolean }> {
  const found = new Map<string, string>()
  let paths = [...new Set(versions.map(({ path }) => path))]
  if (head.length === 40) {
    const names = new Map(paths.map((path) => [path, `${head}:./${path}`]))
    const now = await readBlobs(root, [...names.values()])
    paths = paths.filter((path) => now.get(names.get(path) ?? '')?.includes('\r\n'))
  }
  const ids = new Set(versions.map(({ id }) => id))
  for (let start = 0; start < paths.length; start += PATHS_PER_COMMAND) {
    const { code, output } = await runGit(
      root,
      [
        '--literal-pathspecs',
        'log',
        '--format=',
        '--raw',
        '--no-abbrev',
        '--no-renames',
        '-m',
        head,
        '--',
        ...paths.slice(start, start + PATHS_PER_COMMAND)
      ],
      '',
      timeoutMs
    )
    if (code !== 0) {
      return { found, complete: false }
    }
    // `:<old mode> <new mode> <old id> <new id> <status>`, newest first. A deleted file has no new id.
    const stored = [...output.toString('utf8').matchAll(/^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) /gm)]
      .map((match) => match[1] ?? '')
      .filter((id) => !/^0*$/.test(id))
    const unread = [...new Set(stored)]
    for (let read = 0; read < unread.length && found.size < ids.size; read += BLOBS_PER_READ) {
      for (const [blob, content] of await readBlobs(root, unread.slice(read, read + BLOBS_PER_READ))) {
        const id = fileInputHash(content)
        if (ids.has(id) && !found.has(id)) {
          found.set(id, blob)
        }
      }
    }
  }
  return { found, complete: true }
}

async function findLocal(root: string, ids: ReadonlySet<string>): Promise<Set<string>> {
  const { output } = await runGit(root, ['cat-file', '--batch-check'], `${[...ids].join('\n')}\n`)
  const lines = output.toString('utf8').split('\n').map((line) => line.split(' '))
  return new Set(lines.flatMap(([id, type]) => (id && type === 'blob' && ids.has(id) ? [id] : [])))
}

function findInHistory(
  root: string,
  head: string,
  ids: ReadonlySet<string>,
  timeoutMs: number
): Promise<{ found: Set<string>; complete: boolean }> {
  return new Promise((resolve) => {
    const child = startGit(root, ['rev-list', '--objects', '--no-object-names', head], timeoutMs)
    const found = new Set<string>()
    if (!child) {
      resolve({ found, complete: false })
      return
    }
    let code: number | null = null
    child.stdin?.on('error', () => undefined)
    child.stdin?.end()
    child.on('error', () => resolve({ found, complete: false }))
    if (!child.stdout) {
      return
    }
    const lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => {
      if (ids.has(line)) {
        found.add(line)
        if (found.size === ids.size) {
          child.kill()
        }
      }
    })
    const linesDone = new Promise<void>((done) => lines.once('close', done))
    child.on('close', (exitCode) => {
      code = exitCode
      void linesDone.then(() => resolve({ found, complete: code === 0 || found.size === ids.size }))
    })
  })
}
