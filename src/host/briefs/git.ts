import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve as resolvePath, win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { BRIEFS_DIR } from './format'

const GIT_TIMEOUT_MS = 30000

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
  return spawn(command, ['-c', 'core.fsmonitor=false', ...args], {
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
  input = ''
): Promise<{ code: number | null; output: Buffer }> {
  return new Promise((resolve) => {
    const child = startGit(root, args)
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
 * Finds old versions of files by blob id. Only versions in the history of HEAD count. A version
 * that was staged but never committed exists in one clone only, and clones must agree.
 */
export function createGitHistory(root: string, timeoutMs = GIT_TIMEOUT_MS): {
  committed: (ids: Iterable<string>) => Promise<ReadonlySet<string>>
  read: (ids: Iterable<string>) => Promise<Map<string, string>>
} {
  let head: string | null = null
  let known = new Map<string, boolean>()
  /** The walk ran out of time for this HEAD. Doing it again would hold up every update of the briefs. */
  let walkFailed = false

  return {
    committed: async (ids) => {
      const wanted = new Set(ids)
      if (wanted.size === 0) {
        return wanted
      }
      const current = await readLine(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      if (!current) {
        return new Set()
      }
      if (current !== head) {
        head = current
        known = new Map()
        walkFailed = false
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
      for (const id of unknown) {
        known.set(id, known.has(id))
      }
      return new Set([...wanted].filter((id) => known.get(id)))
    },
    read: async (ids) => {
      const texts = new Map<string, string>()
      const list = [...new Set(ids)]
      if (list.length === 0) {
        return texts
      }
      const { output } = await runGit(root, ['cat-file', '--batch'], `${list.join('\n')}\n`)
      let offset = 0
      while (offset < output.length) {
        const end = output.indexOf(0x0a, offset)
        if (end < 0) {
          break
        }
        const [id, type, size] = output.toString('utf8', offset, end).split(' ')
        offset = end + 1
        if (size === undefined) {
          continue
        }
        const length = Number(size)
        if (id && type === 'blob' && offset + length <= output.length) {
          texts.set(id, output.toString('utf8', offset, offset + length))
        }
        offset += length + 1
      }
      return texts
    }
  }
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
