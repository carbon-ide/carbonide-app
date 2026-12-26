import { randomUUID } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { canMergeLines, countChangedLines, mayHoldAddedLines, mergeLines } from './merge'
import {
  canonicalPath,
  caseInsensitiveMatch,
  copyFile,
  ensureParent,
  exactEntry,
  flushFile,
  flushFolder,
  hashContent,
  hashFile,
  isInside,
  isSameFolder,
  pathPresent,
  removeEmptyParents,
  removeFileOrLink,
  RUN_SKIP_DIRS,
  sameDirectoryEntry,
  writeJson,
  type FolderIdentity
} from './run-files'

/** What Accept needs to know about a run. */
export type AcceptRun = {
  /** The project folder, with every link resolved. */
  root: string
  rootIdentity: FolderIdentity | null
  runDir: string
  /** Backups outlive the run, so this folder is not inside `runDir`. */
  backupRoot: string
  /** Hashes of the files when the run started, and when it was reviewed. */
  started: Record<string, string>
  reviewed: Record<string, string>
}

type PlannedFile = {
  path: string
  /** Hash of the agent's saved version, or null when the agent deleted the file. */
  agent: string | null
  /** Hash the project file has once it is finished, or null when it is gone. */
  result: string | null
  /**
   * Set once the project file has its result, with the hash it had before. A later edit was made on top of the agent's
   * lines, so combining it with the starting file again could insert those lines twice.
   */
  applied: { before: string | null } | null
  /**
   * Set right before the project file is replaced or deleted, with the hash it has then. When it is still set after an
   * interruption, the project file can have its result already.
   */
  writing: { before: string | null } | null
  /** The content the user was told about, when it was unclear if the agent's edit is still in it. */
  asked: { signature: string | null } | null
  /** Name of the temporary file next to the project file. Cleanup removes only this name. */
  temp: string
  /** The plan that saved the agent's version. Each plan has its own folder, so an earlier one stays complete. */
  version: number
  /**
   * The agent's version from an earlier plan, when the project file already has it. The newer version is combined from
   * there. The hash is empty when it is unclear what the project file has, and null when the agent had deleted it.
   * `before` is the hash the project file had before the first version was written. It is missing in an older record, and
   * when someone else had already made the same edit. `shared` means that Accept has not written the file since then.
   * `seen` is the hash the project file had when this was decided, so the same content is not judged again.
   * `own` is the hash of the user's file with the shared edit, right before Accept first wrote a newer version over it.
   */
  base: {
    hash: string | null
    version: number
    before?: string | null
    shared?: boolean
    seen?: string | null
    own?: string | null
  } | null
}

/** A saved version of a file. Without a hash there was no file. */
type Version = { hash: string | undefined; path: string }

export type AcceptBackup = {
  path: string
  file: string
}

/** The saved record of an Accept. It is on the disk before the first project file changes. */
export type AcceptState = {
  /** Every file was applied, so only the run itself still has to be saved as accepted. */
  finished: boolean
  files: PlannedFile[]
  backups: AcceptBackup[]
  left: string[]
  problem: string | null
  /** The isolated copy changed after this plan was made, so the next Accept makes a new one. */
  stale: boolean
  /** New with every save of the whole record. Lines of the progress file with another value are older than the record. */
  progress: string | null
}

type ProjectFile = {
  /** The path as the disk spells it. */
  path: string
  kind: 'absent' | 'file' | 'link' | 'folder'
  /** Hash of the content and mode, or null when no file is there. */
  signature: string | null
}

type Outcome = {
  /** A file to copy, or combined content. Null deletes the project file. */
  source: string | Buffer | null
  mode: number
  result: string | null
  /** True when someone else's change is lost, so it needs a backup first. */
  replaced: boolean
}

export const ACCEPT_STATE_NAME = 'accept.json'
/** One line for each step of a file, so that a step does not rewrite the whole record. */
export const ACCEPT_PROGRESS_NAME = 'accept-progress.jsonl'
const TEMP_NAME = /^\.carbonide-accept-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
/** Larger files are not combined line by line. The agent's version is used, with a backup. */
const MAX_MERGE_BYTES = 16 * 1024 * 1024
const MAX_ATTEMPTS = 20
const LINK_SIGNATURE = 'link:'

export function startCopyRoot(runDir: string): string {
  return join(runDir, 'start')
}

function agentCopyRoot(runDir: string, version: number): string {
  return join(runDir, version === 0 ? 'accept-agent' : `accept-agent-${version}`)
}

function agentCopy(run: AcceptRun, file: PlannedFile): string {
  return join(agentCopyRoot(run.runDir, file.version), file.path)
}

/**
 * The version that both sides are compared with. A project file that was put back to a version without any of the
 * agent's edits uses the starting file, or the edits of the earlier version would look like something the user removed.
 * It is not `certain` when the project file can lack some of the earlier version, so combining from it could lose that.
 */
function startOf(run: AcceptRun, file: PlannedFile, current: ProjectFile): Version & { certain: boolean } {
  const { base } = file
  const started: Version = { hash: run.started[file.path], path: join(startCopyRoot(run.runDir), file.path) }
  if (base === null || current.signature === started.hash || current.signature === base.before) {
    return { ...started, certain: true }
  }
  const earlier: Version = { hash: base.hash ?? undefined, path: join(agentCopyRoot(run.runDir, base.version), file.path) }
  // Without a file, or without an earlier version, nothing is combined. The agent's whole version is used then.
  if (!base.hash || current.kind !== 'file' || current.signature === base.hash || current.signature === base.seen) {
    return { ...earlier, certain: true }
  }
  const edit = findAgentEdit(run, started, earlier, current)
  return edit === 'open' ? { ...started, certain: true } : { ...earlier, certain: edit === 'applied' }
}

/**
 * Returns null when the run has no Accept, and 'damaged' when the content of the record is not valid. Any other read
 * error is 'unreadable', because the record can be fine and readable again at the next launch.
 */
export function readAcceptState(runDir: string): AcceptState | 'damaged' | 'unreadable' | null {
  let content: string
  let progress = ''
  try {
    content = readFileSync(join(runDir, ACCEPT_STATE_NAME), 'utf8')
  } catch (error) {
    return isMissing(error) ? null : 'unreadable'
  }
  try {
    progress = readFileSync(join(runDir, ACCEPT_PROGRESS_NAME), 'utf8')
  } catch (error) {
    // Without this file no step was taken since the last save of the whole record.
    if (!isMissing(error)) {
      return 'unreadable'
    }
  }
  try {
    const raw = JSON.parse(content) as Partial<AcceptState>
    const valid =
      Array.isArray(raw.files) &&
      raw.files.every(
        (file) => isSafePath(file.path) && isHash(file.agent) && isHash(file.result) && TEMP_NAME.test(file.temp)
      ) &&
      Array.isArray(raw.backups) &&
      raw.backups.every(isBackup)
    if (!valid) {
      return 'damaged'
    }
    const state: AcceptState = {
      finished: raw.finished === true,
      files: (raw.files as PlannedFile[]).map((file) => ({
        ...file,
        ...stepOf(file),
        // A record of an older version has neither of these.
        version: isVersion(file.version) ? file.version : 0,
        base:
          file.base && isHash(file.base.hash) && isVersion(file.base.version)
            ? {
                hash: file.base.hash,
                version: file.base.version,
                ...(isHash(file.base.before) ? { before: file.base.before } : {}),
                ...(file.base.shared === true ? { shared: true } : {}),
                ...(isHash(file.base.seen) ? { seen: file.base.seen } : {}),
                ...(isHash(file.base.own) ? { own: file.base.own } : {})
              }
            : null
      })),
      backups: (raw.backups as AcceptBackup[]).map(({ path, file }) => ({ path, file })),
      left: Array.isArray(raw.left) ? raw.left.filter((path) => typeof path === 'string') : [],
      problem: typeof raw.problem === 'string' ? raw.problem : null,
      stale: raw.stale === true,
      progress: typeof raw.progress === 'string' ? raw.progress : null
    }
    addProgress(state, progress)
    return state
  } catch {
    return 'damaged'
  }
}

function isHash(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

function isBackup(backup: Partial<AcceptBackup> | null): backup is AcceptBackup {
  return isSafePath(backup?.path) && isSafePath(backup?.file)
}

function stepOf(file: Partial<PlannedFile>): Pick<PlannedFile, 'applied' | 'writing' | 'asked'> {
  return {
    applied: file.applied && isHash(file.applied.before) ? { before: file.applied.before } : null,
    writing: file.writing && isHash(file.writing.before) ? { before: file.writing.before } : null,
    asked: file.asked && isHash(file.asked.signature) ? { signature: file.asked.signature } : null
  }
}

type ProgressLine = Pick<PlannedFile, 'path' | 'result' | 'applied' | 'writing' | 'asked'> & {
  progress: string | null
  backups: AcceptBackup[]
}

function addProgress(state: AcceptState, content: string): void {
  const files = new Map(state.files.map((file) => [file.path, file]))
  for (const text of content.split('\n').filter(Boolean)) {
    let line: Partial<ProgressLine> | null
    try {
      line = JSON.parse(text) as Partial<ProgressLine> | null
    } catch {
      // The disk was full, or the app stopped, while this line was written. Its step was not taken then.
      continue
    }
    const file = files.get(line?.path ?? '')
    if (!line || !file || line.progress !== state.progress || !isHash(line.result)) {
      continue
    }
    Object.assign(file, { result: line.result, ...stepOf(line) })
    for (const backup of Array.isArray(line.backups) ? line.backups.filter(isBackup) : []) {
      if (!state.backups.some((known) => known.file === backup.file)) {
        state.backups.push({ path: backup.path, file: backup.file })
      }
    }
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/**
 * Lists the backups on the disk, for an Accept whose saved record cannot be read. A backup can be a link to a folder,
 * and the recursive option of readdir would go into it.
 */
export function findBackups(backupRoot: string, folder = ''): AcceptBackup[] {
  let entries
  try {
    entries = readdirSync(join(backupRoot, folder), { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) {
      return []
    }
    throw error
  }
  return entries.flatMap((entry) => {
    const file = folder ? `${folder}/${entry.name}` : entry.name
    // The first folder is the number of the set.
    return entry.isDirectory() ? findBackups(backupRoot, file) : [{ path: file.slice(file.indexOf('/') + 1), file }]
  })
}

function isSafePath(path: unknown): path is string {
  return typeof path === 'string' && path.length > 0 && !isAbsolute(path) && !path.split(/[\\/]/).includes('..')
}

export function saveAcceptState(runDir: string, state: AcceptState): void {
  const progress = randomUUID()
  writeJson(join(runDir, ACCEPT_STATE_NAME), { ...state, progress })
  state.progress = progress
  try {
    rmSync(join(runDir, ACCEPT_PROGRESS_NAME), { force: true })
  } catch {
    // Its lines name the earlier record, so they are ignored.
  }
}

/** Adds the state of one file to the progress file. */
function saveProgress(run: AcceptRun, state: AcceptState, file: PlannedFile): void {
  const { path, result, applied, writing, asked } = file
  const backups = state.backups.filter((backup) => backup.path === path)
  const line: ProgressLine = { progress: state.progress, path, result, applied, writing, asked, backups }
  // It starts on a new line, because an earlier write can have stopped halfway.
  writeFileSync(join(run.runDir, ACCEPT_PROGRESS_NAME), `\n${JSON.stringify(line)}\n`, { flag: 'a' })
}

/** Flushes every folder between `root` and the paths once, so the names of the files in them are on the disk. */
function flushFolders(root: string, paths: string[]): void {
  const folders = new Set(['.'])
  for (const path of paths) {
    for (let folder = dirname(path); !folders.has(folder); folder = dirname(folder)) {
      folders.add(folder)
    }
  }
  for (const folder of folders) {
    flushFolder(join(root, folder))
  }
}

/**
 * Works out every result and saves the plan. It throws, with the project untouched, when a file cannot be applied.
 * The isolated copy can still change, so the agent's files are copied and checked against the review first.
 *
 * `previous` is an unfinished Accept whose isolated copy changed after it was planned. It stays valid until the new plan
 * is saved. `changed` then also has the files of `previous` that the agent put back.
 */
export function planAccept(
  run: AcceptRun,
  isolatedRoot: string,
  changed: string[],
  previous: AcceptState | null = null
): AcceptState {
  if (previous) {
    clearUnwritten(run, previous)
    removeTemps(run, previous)
  }
  const version = (previous?.files ?? []).reduce((next, file) => Math.max(next, file.version + 1), 0)
  const agentRoot = agentCopyRoot(run.runDir, version)
  rmSync(agentRoot, { recursive: true, force: true })
  try {
    const earlier = new Map(previous?.files.map((file) => [file.path, file]))
    // The project can still have a file under a spelling that only the earlier plan gave it.
    const kept = (previous?.files ?? []).flatMap((file) => (file.agent === null ? [] : [[file.path, file.agent]]))
    const earlierRun: AcceptRun = { ...run, reviewed: { ...run.reviewed, ...Object.fromEntries(kept) } }
    const deletions = changed.filter((path) => !run.reviewed[path]).sort((left, right) => right.length - left.length)
    const deleted = new Set(deletions)
    checkSpellings(run.root, changed.filter((path) => !deleted.has(path)))
    const files: PlannedFile[] = []
    for (const path of [...deletions, ...changed.filter((entry) => !deleted.has(entry))]) {
      const agent = run.reviewed[path] ?? null
      const known = earlier.get(path)
      if (known?.agent === agent) {
        files.push(previous?.finished ? asItIs(run, known) : known)
        continue
      }
      const base = known ? baseAfter(earlierRun, known, agent === (run.started[path] ?? null)) : null
      if (base === null && agent === (run.started[path] ?? null)) {
        // The agent put this file back before its edit reached the project.
        continue
      }
      if (agent !== null) {
        copyFile(join(isolatedRoot, path), join(agentRoot, path))
        if (hashFile(join(agentRoot, path)) !== agent) {
          throw new Error(`${path} changed after it was reviewed.`)
        }
        flushFile(join(agentRoot, path))
      }
      const file: PlannedFile = {
        path,
        agent,
        result: null,
        applied: null,
        writing: null,
        asked: null,
        temp: `.carbonide-accept-${randomUUID()}`,
        version,
        base
      }
      const current = readProjectFile(run, file, deleted)
      if (agent !== null || current.signature !== null) {
        file.result = combine(run, file, current).result
        if (file.result !== current.signature && !folderIsWritable(run.root, current.path, deleted)) {
          throw new Error(`Could not apply ${path}: the open project folder is not writable.`)
        }
      }
      files.push(file)
    }
    // Files that are ignored by now are not part of the review any more. The project keeps what it already has of them.
    const listed = new Set(changed)
    for (const file of previous?.files ?? []) {
      if (!listed.has(file.path) && baseAfter(earlierRun, file, true) !== null) {
        files.push(asItIs(run, file))
      }
    }
    const state: AcceptState = {
      finished: false,
      files,
      backups: previous?.backups ?? [],
      left: [],
      problem: null,
      stale: false,
      progress: null
    }
    // The record depends on these copies, so they reach the disk before it does.
    flushFolders(
      agentRoot,
      files.filter((file) => file.agent !== null && file.version === version).map((file) => file.path)
    )
    saveAcceptState(run.runDir, state)
    return state
  } catch (error) {
    rmSync(agentRoot, { recursive: true, force: true })
    throw error
  }
}

/**
 * What a newer version of the agent is combined from, or null when the project file has no version of the agent yet.
 * `takenBack` means that the agent has no edit in this file any more.
 */
function baseAfter(run: AcceptRun, file: PlannedFile, takenBack: boolean): PlannedFile['base'] {
  const written = [file.applied, file.writing].find((step) => step !== null && step.before !== file.result)
  const isUnwritten = !written && takenBack
  if (isUnwritten && (file.base === null || file.base.shared)) {
    // Someone else can have made the same edit. The project file is theirs then, so it stays as it is.
    return null
  }
  // Nothing is written here, so a path that a file or folder still blocks is only empty. A deletion is read like that.
  const current = readProjectFile(run, { ...file, agent: null })
  if (takenBack && current.signature === file.base?.own) {
    // The user put back their file with the shared edit, so it is theirs again.
    return null
  }
  const progress = isUnwritten ? 'open' : progressOf(run, file, current, true)
  if (progress === 'open') {
    if (takenBack && file.base?.shared) {
      // Without the newest version it only has the shared edit, which the user made too.
      return null
    }
    // A file that is back at a version from before the first Accept has no version of the agent any more.
    const isBack = current.signature === file.base?.before || current.signature === (run.started[file.path] ?? null)
    return isBack ? null : file.base
  }
  const hash = progress === 'applied' ? file.agent : ''
  const shared = !written && (file.base === null || file.base.shared === true)
  // The user's own version already had the shared edit, so it is not a version without any edit of the agent.
  const before = shared ? undefined : file.base ? file.base.before : written?.before
  const own = file.base?.shared ? written?.before : file.base?.own
  return {
    hash,
    version: file.version,
    seen: current.signature,
    ...(before === undefined ? {} : { before }),
    ...(own === undefined ? {} : { own }),
    ...(shared ? { shared } : {})
  }
}

/** The file counts as applied with the content it has now. */
function asItIs(run: AcceptRun, file: PlannedFile): PlannedFile {
  const { signature } = readProjectFile(run, file)
  return { ...file, result: signature, applied: file.applied ?? file.writing ?? { before: signature }, writing: null }
}

/** Saves that the isolated copy changed after the plan was made. It throws, with the plan as it was, when it cannot. */
export function markStale(run: AcceptRun, state: AcceptState, problem: string): void {
  const next: AcceptState = { ...state, stale: true, problem, left: [] }
  saveAcceptState(run.runDir, next)
  Object.assign(state, next)
}

/** Forgets what was applied, because another project folder is used from now on. */
export function restartAccept(run: AcceptRun, state: AcceptState): void {
  state.finished = false
  state.files = state.files
    // The agent put these back after their edit was applied. The new folder never had that edit.
    .filter((file) => file.agent !== (run.started[file.path] ?? null))
    .map((file) => ({ ...file, result: file.agent, applied: null, writing: null, base: null }))
  saveAcceptState(run.runDir, state)
}

/** The runs disk can keep names apart that are one name on the project disk. Those files cannot both be written. */
function checkSpellings(root: string, paths: string[]): void {
  const spellings = new Map(paths.map((path) => [path.toLowerCase(), path]))
  for (const path of paths) {
    const parts = path.toLowerCase().split('/')
    // A file can also have the name of a folder that another file needs.
    for (let length = 1; length <= parts.length; length += 1) {
      const other = spellings.get(parts.slice(0, length).join('/'))
      if (other !== undefined && other !== path && ignoresCase(root, dirname(other))) {
        throw new Error(`Could not apply ${path}: this disk cannot keep it next to ${other}.`)
      }
    }
  }
}

/** Looks for an existing entry under another spelling, so nothing has to be written to the project to find out. */
function ignoresCase(root: string, folder: string): boolean {
  let names: string[] = []
  try {
    names = readdirSync(join(root, folder))
  } catch {
    // The folder does not exist yet. It will behave like the one it is created in.
  }
  for (const name of names) {
    const other = name === name.toLowerCase() ? name.toUpperCase() : name.toLowerCase()
    if (other !== name && !names.includes(other)) {
      return pathPresent(join(root, folder, other))
    }
  }
  return folder !== '.' && ignoresCase(root, dirname(folder))
}

/**
 * Applies the plan. It can be called again after any interruption, and files that were already applied stay as they are.
 * `confirmed` means that the user chose Accept, which keeps the files they were asked about.
 */
export function finishAccept(
  run: AcceptRun,
  state: AcceptState,
  confirmed: boolean
): { ok: true } | { ok: false; error: string } {
  if (state.finished && rootIsSame(run)) {
    // The user can have changed the project since then, and that must stay.
    return { ok: true }
  }
  try {
    checkRoot(run)
    clearUnwritten(run, state)
    removeTemps(run, state)
    const unclear = state.files.filter((file) => !applyFile(run, state, file, confirmed))
    if (unclear.length > 0) {
      for (const file of unclear) {
        file.asked = { signature: readProjectFile(run, file).signature }
      }
      const paths = unclear.map((file) => file.path).join(', ')
      const copies = [...new Set(unclear.map((file) => agentCopyRoot(run.runDir, file.version)))].join(' and ')
      throw new Error(
        `The project changed after the edits were applied, and it is not clear if they are still in ${paths}. Check these files, because the next Accept keeps them as they are. The agent's versions are in ${copies}.`
      )
    }
    // After this the isolated copy can be deleted, so a power cut must not take back the new names in the project.
    flushFolders(run.root, state.files.map((file) => file.path))
    state.finished = true
    try {
      saveAcceptState(run.runDir, state)
    } catch {
      // The files are applied either way. Saving the run as accepted is tried next.
    }
    return { ok: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The project could not be updated'
    const problem = message.endsWith('.') ? message : `${message}.`
    state.problem = problem
    state.left = filesLeft(run, state)
    try {
      saveAcceptState(run.runDir, state)
    } catch {
      // The earlier record is still complete enough to finish from.
    }
    return { ok: false, error: problem }
  }
}

export function filesLeft(run: AcceptRun, state: AcceptState): string[] {
  return state.files.filter((file) => !isDone(run, file)).map((file) => file.path)
}

/** The project files that an unfinished Accept changed, apart from those that are back at their starting version. */
export function changedInProject(run: AcceptRun, state: AcceptState): string[] {
  const isChanged = (file: PlannedFile): boolean => {
    const written = file.applied ?? (findTemp(run, file, file.path) === null ? file.writing : null)
    if ((file.base === null || file.base.shared) && (written === null || written.before === file.result)) {
      return false
    }
    try {
      return !rootIsSame(run) || readProjectFile(run, file).signature !== (run.started[file.path] ?? null)
    } catch {
      return true
    }
  }
  return state.files.filter(isChanged).map((file) => file.path)
}

/** A temporary file that is still there was never moved over its project file. This is saved before it is removed. */
function clearUnwritten(run: AcceptRun, state: AcceptState): void {
  const unwritten = state.files.filter((file) => file.writing !== null && findTemp(run, file, file.path) !== null)
  if (unwritten.length === 0) {
    return
  }
  for (const file of unwritten) {
    file.writing = null
  }
  saveAcceptState(run.runDir, state)
}

export function removeTemps(run: AcceptRun, state: AcceptState): void {
  if (!rootIsSame(run)) {
    return
  }
  for (const file of state.files) {
    removeTemp(run, file, file.path)
  }
}

function findTemp(run: AcceptRun, file: PlannedFile, nextTo: string): string | null {
  const parent = dirname(nextTo)
  try {
    const temp = locate(run.root, parent === '.' ? file.temp : `${parent}/${file.temp}`)
    return temp.kind === 'file' ? join(run.root, temp.path) : null
  } catch {
    // Behind a link the file is no longer in the project.
    return null
  }
}

function removeTemp(run: AcceptRun, file: PlannedFile, nextTo: string): void {
  const temp = findTemp(run, file, nextTo)
  try {
    if (temp !== null) {
      removeFileOrLink(temp)
    }
  } catch {
    // A file that cannot be removed is tried again later.
  }
}

export function rootIsSame(run: AcceptRun): boolean {
  return canonicalPath(run.root) === run.root && isSameFolder(run.root, run.rootIdentity)
}

function checkRoot(run: AcceptRun): void {
  if (!rootIsSame(run)) {
    throw new Error(
      existsSync(run.root)
        ? `${run.root} is no longer the folder this run was accepted into.`
        : `The project folder ${run.root} is missing.`
    )
  }
}

/** Also true for a file the user was just asked about, because the next Accept keeps it. */
function isDone(run: AcceptRun, file: PlannedFile): boolean {
  try {
    return rootIsSame(run) && progressOf(run, file, readProjectFile(run, file), true) === 'applied'
  } catch {
    return false
  }
}

type Progress = 'applied' | 'open' | 'unclear'

/** Applied is the result itself, and what someone else made of it later. A file that was put back is open again. */
function progressOf(run: AcceptRun, file: PlannedFile, current: ProjectFile, confirmed: boolean): Progress {
  if (current.signature === file.result) {
    return 'applied'
  }
  const written = file.applied ?? file.writing
  if (
    current.signature === written?.before ||
    current.signature === file.base?.before ||
    current.signature === run.started[file.path]
  ) {
    return 'open'
  }
  // `asked` is only set together with the message that names the file.
  if (confirmed && file.asked !== null && file.asked.signature === current.signature) {
    return 'applied'
  }
  const saved: Version = { hash: file.agent ?? undefined, path: agentCopy(run, file) }
  const start = startOf(run, file, current)
  const edit = written === null ? 'open' : findAgentEdit(run, start, saved, current)
  // The newest edit is not there, and it is unclear if the earlier ones are.
  return edit === 'open' && !start.certain ? 'unclear' : edit
}

/**
 * Compares a file that changed after it was applied with the starting file and the agent's version. Being closer to one
 * of them proves nothing, because git can put back a version from before uncommitted changes that the agent replaced.
 */
function findAgentEdit(run: AcceptRun, from: Version, saved: Version, current: ProjectFile): Progress {
  if (saved.hash === undefined || current.kind !== 'file') {
    return 'unclear'
  }
  const { hash: startHash, path: startPath } = from
  const agentPath = saved.path
  const currentPath = join(run.root, current.path)
  if (hashFile(agentPath) !== saved.hash || (startHash !== undefined && hashFile(startPath) !== startHash)) {
    return 'unclear'
  }
  const paths = startHash === undefined ? [agentPath, currentPath] : [agentPath, currentPath, startPath]
  if (paths.some((path) => lstatSync(path).size > MAX_MERGE_BYTES)) {
    return 'unclear'
  }
  const agent = readFileSync(agentPath)
  const open = readFileSync(currentPath)
  const start = startHash === undefined ? Buffer.alloc(0) : readFileSync(startPath)
  if (startHash !== undefined && agent.equals(start)) {
    // The agent changed only the mode.
    return ((lstatSync(currentPath).mode ^ lstatSync(agentPath).mode) & 0o777) === 0 ? 'applied' : 'open'
  }
  if (![start, agent, open].every(canMergeLines)) {
    return 'unclear'
  }
  const edit = countChangedLines(start, agent)
  const fromStart = countChangedLines(start, open)
  const fromAgent = countChangedLines(agent, open)
  if (edit === null || fromStart === null || fromAgent === null || edit.total === 0) {
    return 'unclear'
  }
  // The counts only add up when every line the agent added is still there. An edit that only removed lines leaves
  // nothing to find, and an older version of those lines can be back.
  if (edit.added > 0 && fromStart.total === edit.total + fromAgent.total) {
    return 'applied'
  }
  // Only a file without any of the agent's edit can be combined again without inserting some of it twice. The counts
  // compare lines in order, so they miss lines that were moved. Different lines in the same place can be a file that
  // was put back, or the agent's lines rewritten, and those must not be replaced.
  const wasPutBack =
    startHash !== undefined &&
    fromAgent.total === edit.total + fromStart.total &&
    !mayHoldAddedLines(start, agent, open) &&
    !mergeLines(start, agent, open).replaced
  return wasPutBack ? 'open' : 'unclear'
}

/** This is on the disk before the project file changes, so it throws when that is not certain. */
function saveWriting(run: AcceptRun, state: AcceptState, file: PlannedFile): void {
  const log = join(run.runDir, ACCEPT_PROGRESS_NAME)
  const isNew = !existsSync(log)
  saveProgress(run, state, file)
  flushFile(log)
  if (isNew) {
    flushFolder(run.runDir)
  }
}

function saveApplied(run: AcceptRun, state: AcceptState, file: PlannedFile, before: string | null): void {
  file.applied = { before }
  file.writing = null
  try {
    // This is not flushed. Without this line the earlier one still says that the file was about to be written.
    saveProgress(run, state, file)
  } catch {
    // The project file is finished either way, and the next save of the whole record includes it.
  }
}

/** Returns false, with the file untouched, when it is unclear if the agent's edit is still in it. */
function applyFile(run: AcceptRun, state: AcceptState, file: PlannedFile, confirmed: boolean): boolean {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    checkRoot(run)
    const current = readProjectFile(run, file)
    const progress = progressOf(run, file, current, confirmed)
    if (progress === 'unclear') {
      return false
    }
    if (progress === 'applied') {
      if (file.result === null && current.kind === 'absent') {
        // An interruption can come between deleting the file and removing the folder it emptied.
        removeEmptyParents(run.root, current.path)
      }
      if (file.applied === null) {
        saveApplied(run, state, file, (file.writing ?? { before: current.signature }).before)
      }
      file.writing = null
      return true
    }
    const target = join(run.root, current.path)
    const temp = join(dirname(target), file.temp)
    const hasChanged = (): boolean => {
      const latest = readProjectFile(run, file)
      return latest.signature !== current.signature || latest.kind !== current.kind || latest.path !== current.path
    }
    try {
      const outcome = combine(run, file, current)
      if (outcome.result !== null && outcome.result === current.signature) {
        file.result = outcome.result
        saveApplied(run, state, file, current.signature)
        return true
      }
      if ((outcome.replaced || mayUndoOwnEdit(run, state, file, current)) && !backUp(run, state, file, current)) {
        continue
      }
      if (outcome.source !== null) {
        writeTemp(temp, outcome.source, outcome.mode)
        // Some disks ignore the mode, so the finished file is recognised by what the disk really kept.
        outcome.result = hashFile(temp)
      }
      file.result = outcome.result
      file.writing = { before: current.signature }
      file.asked = null
      saveWriting(run, state, file)
      checkRoot(run)
      // The project file is read again right before it is replaced.
      if (hasChanged()) {
        continue
      }
      if (outcome.source === null) {
        removeFileOrLink(target)
        removeEmptyParents(run.root, current.path)
        saveApplied(run, state, file, current.signature)
        return true
      }
      if (current.kind === 'folder') {
        removeEmptyFolders(target)
      }
      renameSync(temp, target)
      saveApplied(run, state, file, current.signature)
      return true
    } catch (error) {
      // The file can also disappear while it is being read or copied.
      if (!rootIsSame(run) || !hasChanged()) {
        throw error
      }
    } finally {
      // Without an interruption it is known that the project file was not written, or `applied` is set by now.
      file.writing = null
      removeTemp(run, file, current.path)
    }
  }
  throw new Error(`${file.path} keeps changing.`)
}

/** The three-way rules for one file: how it started, the agent's version, and the project file now. */
function combine(run: AcceptRun, file: PlannedFile, current: ProjectFile): Outcome {
  const { hash: startHash, path: startPath } = startOf(run, file, current)
  const changedByOthers = current.signature !== null && current.signature !== startHash
  if (file.agent === null) {
    return { source: null, mode: 0, result: null, replaced: changedByOthers }
  }
  const agentPath = agentCopy(run, file)
  if (hashFile(agentPath) !== file.agent) {
    throw new Error(`The saved version of ${file.path} is missing or damaged.`)
  }
  const agentMode = lstatSync(agentPath).mode & 0o777
  const agentVersion = { source: agentPath, mode: agentMode, result: file.agent }
  if (!changedByOthers || current.kind !== 'file') {
    return { ...agentVersion, replaced: changedByOthers }
  }

  const currentPath = join(run.root, current.path)
  const agentContent = hashFile(agentPath, null)
  const currentContent = hashFile(currentPath, null)
  // A run saved by an older version has no starting content, and a file that is new on both sides never had one.
  if (startHash === undefined || hashFile(startPath) !== startHash) {
    return { ...agentVersion, replaced: agentContent !== currentContent }
  }
  const startMode = lstatSync(startPath).mode & 0o777
  const currentMode = lstatSync(currentPath).mode & 0o777
  const mode = agentMode === startMode ? currentMode : agentMode
  const modeReplaced = mode !== currentMode && currentMode !== startMode
  const use = (source: string | Buffer, replaced: boolean): Outcome => ({
    source,
    mode,
    result: typeof source === 'string' ? hashFile(source, mode) : hashContent(source, mode),
    replaced: replaced || modeReplaced
  })
  const startContent = hashFile(startPath, null)
  if (currentContent === startContent || currentContent === agentContent) {
    return use(agentPath, false)
  }
  if (agentContent === startContent) {
    return use(currentPath, false)
  }
  const paths = [startPath, agentPath, currentPath]
  if (paths.every((path) => lstatSync(path).size <= MAX_MERGE_BYTES)) {
    const [start, agent, open] = paths.map((path) => readFileSync(path)) as [Buffer, Buffer, Buffer]
    if ([start, agent, open].every(canMergeLines)) {
      const merged = mergeLines(start, agent, open)
      return use(merged.content, merged.replaced)
    }
  }
  return use(agentPath, true)
}

/**
 * True when the agent took back or rewrote some of its earlier edit, and the user can have made that part too. Compared
 * with the agent's earlier version it looks like only the agent's own edit, so `combine` does not see that it is lost.
 */
function mayUndoOwnEdit(run: AcceptRun, state: AcceptState, file: PlannedFile, current: ProjectFile): boolean {
  const { base } = file
  const start: Version = { hash: run.started[file.path], path: join(startCopyRoot(run.runDir), file.path) }
  if (!base?.hash || current.kind !== 'file') {
    return false
  }
  // Without `before` the user had the shared edit, or an older record does not say what they had.
  if (base.before !== undefined && (base.before === null || base.before === start.hash)) {
    return false
  }
  const earlier = startOf(run, file, current)
  if (earlier.hash !== base.hash) {
    return false
  }
  // Everything the user had is already in the backup from before the first version was written.
  const isSaved = state.backups.some(
    (backup) => backup.path === file.path && signatureAt(join(run.backupRoot, backup.file)) === base.before
  )
  if (isSaved) {
    return false
  }
  const agentPath = agentCopy(run, file)
  const paths = start.hash === undefined ? [earlier.path, agentPath] : [earlier.path, agentPath, start.path]
  if (file.agent === null || paths.some((path) => !existsSync(path) || lstatSync(path).size > MAX_MERGE_BYTES)) {
    return true
  }
  const [before, after, started = Buffer.alloc(0)] = paths.map((path) => readFileSync(path)) as [Buffer, Buffer, Buffer?]
  if (![before, after, started].every(canMergeLines)) {
    return true
  }
  const first = countChangedLines(started, before)
  const second = countChangedLines(before, after)
  const both = countChangedLines(started, after)
  // The counts only add up when the newer version still has the whole earlier edit.
  return first === null || second === null || both === null || both.total !== first.total + second.total
}

/** Pass the planned deletions while planning. They are applied first, so they do not stand in the way of a new file. */
function readProjectFile(run: AcceptRun, file: PlannedFile, plannedDeletions?: Set<string>): ProjectFile {
  const found = locate(run.root, file.path)
  const absent: ProjectFile = { path: found.path, kind: 'absent', signature: null }
  // Only a disk that ignores case finds a file under another spelling.
  const otherSpelling = found.kind !== 'absent' && found.path !== file.path
  if (file.agent === null) {
    // The agent kept or wrote the other spelling, or the file made way for a folder. Either way it is already gone.
    if (found.kind === 'folder' || (otherSpelling && run.reviewed[found.path])) {
      return absent
    }
  } else {
    if (found.blockedBy && !plannedDeletions?.has(found.blockedBy)) {
      throw new Error(`Could not apply ${file.path}: ${found.blockedBy} is not a folder in the open project.`)
    }
    if (otherSpelling && found.kind !== 'folder') {
      if (run.reviewed[found.path]) {
        throw new Error(`Could not apply ${file.path}: this disk cannot keep it next to ${found.path}.`)
      }
      if (plannedDeletions?.has(found.path)) {
        return absent
      }
    }
    if (found.kind === 'folder' && holdsOtherFiles(join(run.root, found.path), found.path, plannedDeletions)) {
      throw new Error(`Could not apply ${file.path}: the open project has a folder there with files the run did not change.`)
    }
  }
  if (found.kind === 'absent' || found.kind === 'folder') {
    return { path: found.path, kind: found.kind, signature: null }
  }
  const absolute = join(run.root, found.path)
  if (found.kind === 'link') {
    return { path: found.path, kind: 'link', signature: `${LINK_SIGNATURE}${readlinkSync(absolute)}` }
  }
  const signature = hashFile(absolute)
  if (signature === null) {
    if (!pathPresent(absolute)) {
      return absent
    }
    throw new Error(`${file.path} in the open project could not be read.`)
  }
  return { path: found.path, kind: 'file', signature }
}

/**
 * The review leaves out tool folders by their exact name, but the project disk can find one under another name, here as
 * the entry `found`. Windows also has short names, which only the identity of the entry gives away. The entry can be a
 * file too, such as the .git of a linked worktree or a submodule.
 */
function toolFolderBehind(folder: string, found: string): string | undefined {
  return [...RUN_SKIP_DIRS].find(
    (tool) => found === tool || sameDirectoryEntry(join(folder, found), join(folder, tool))
  )
}

/** Finds a path without ever following a link, and throws when a folder on the way is one. */
function locate(root: string, relativePath: string): Omit<ProjectFile, 'signature'> & { blockedBy: string | null } {
  const parts = relativePath.split('/').filter(Boolean)
  const resolved: string[] = []
  const toolFolderError = (tool: string): Error =>
    new Error(`Could not apply ${relativePath}: it would change ${tool} in the open project.`)
  // Git hooks and config run commands, so no spelling is written, not even on a disk that has no such folder yet.
  // GIT~1 is the usual short name, and git refuses it everywhere as well.
  if (parts.some((part) => ['.git', 'git~1'].includes(part.toLowerCase()))) {
    throw toolFolderError('.git')
  }
  for (const [index, part] of parts.entries()) {
    const folder = join(root, ...resolved)
    const exact = exactEntry(folder, part)
    const name = exact ?? (pathPresent(join(folder, part)) ? (caseInsensitiveMatch(folder, part) ?? part) : null)
    const tool = exact === null && name !== null ? toolFolderBehind(folder, name) : undefined
    if (tool) {
      throw toolFolderError(tool)
    }
    const stat = name === null ? undefined : lstatSync(join(folder, name), { throwIfNoEntry: false })
    if (name === null || !stat) {
      return { path: [...resolved, ...parts.slice(index)].join('/'), kind: 'absent', blockedBy: null }
    }
    resolved.push(name)
    const path = resolved.join('/')
    if (index === parts.length - 1) {
      if (!stat.isFile() && !stat.isDirectory() && !stat.isSymbolicLink()) {
        throw new Error(`The open project path ${path} is not a file.`)
      }
      return { path, kind: stat.isFile() ? 'file' : stat.isDirectory() ? 'folder' : 'link', blockedBy: null }
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`The open project path ${relativePath} is not safe to update, because ${path} is a link.`)
    }
    if (!stat.isDirectory()) {
      return { path: [...resolved, ...parts.slice(index + 1)].join('/'), kind: 'absent', blockedBy: path }
    }
  }
  throw new Error('That project path is empty.')
}

function holdsOtherFiles(folder: string, relativePath: string, plannedDeletions?: Set<string>): boolean {
  return readdirSync(folder, { withFileTypes: true }).some((entry) => {
    const path = `${relativePath}/${entry.name}`
    return entry.isDirectory()
      ? holdsOtherFiles(join(folder, entry.name), path, plannedDeletions)
      : !plannedDeletions?.has(path)
  })
}

// rmdir refuses a folder with a file in it, so a file saved in the meantime is never deleted.
function removeEmptyFolders(folder: string): void {
  for (const name of readdirSync(folder)) {
    removeEmptyFolders(join(folder, name))
  }
  rmdirSync(folder)
}

function folderIsWritable(root: string, relativePath: string, plannedDeletions: Set<string>): boolean {
  let folder = dirname(relativePath)
  while (folder !== '.' && (plannedDeletions.has(folder) || !pathPresent(join(root, folder)))) {
    folder = dirname(folder)
  }
  try {
    accessSync(join(root, folder), constants.W_OK)
    return true
  } catch {
    return false
  }
}

function writeTemp(temp: string, source: string | Buffer, mode: number): void {
  ensureParent(temp)
  if (typeof source === 'string') {
    copyFileSync(source, temp, constants.COPYFILE_EXCL)
  } else {
    writeFileSync(temp, source, { flag: 'wx' })
  }
  flushFile(temp)
  try {
    chmodSync(temp, mode)
  } catch {
    // Keep the content even if this disk cannot store the mode.
  }
}

function signatureAt(path: string): string | null {
  try {
    return lstatSync(path).isSymbolicLink() ? `${LINK_SIGNATURE}${readlinkSync(path)}` : hashFile(path)
  } catch {
    return null
  }
}

/** Copies the project file away, unless the same content has a recorded backup. Returns false when the file changed. */
function backUp(run: AcceptRun, state: AcceptState, file: PlannedFile, current: ProjectFile): boolean {
  const source = join(run.root, current.path)
  // Several versions of one file can need a backup when an Accept is interrupted, so each goes into the first free set.
  for (let set = 1; ; set += 1) {
    const name = `${set}/${file.path}`
    const dest = join(run.backupRoot, name)
    if (pathPresent(dest)) {
      if (signatureAt(dest) !== current.signature) {
        continue
      }
    } else {
      if (setIsBlocked(run.backupRoot, name)) {
        continue
      }
      if (current.kind === 'link') {
        ensureParent(dest)
        symlinkSync((current.signature ?? '').slice(LINK_SIGNATURE.length), dest)
      } else {
        // An interruption must not leave half a copy among the backups, so it is made inside the run's own folder.
        const copy = join(run.runDir, 'accept-backup')
        const { mode } = lstatSync(source)
        copyFile(source, copy)
        // The project file can be back to its earlier content by now, so only the copy itself shows what was saved.
        // Some disks ignore the mode of the copy, so the one of the project file is used.
        if (hashFile(copy, mode) !== current.signature) {
          rmSync(copy, { force: true })
          return false
        }
        flushFile(copy)
        ensureParent(dest)
        renameSync(copy, dest)
      }
    }
    if (state.backups.some((backup) => backup.file === name)) {
      return true
    }
    // The project file is replaced next, so the names of the backup and of its new folders must be on the disk too.
    const runsDir = dirname(dirname(run.backupRoot))
    for (let folder = dirname(dest); isInside(runsDir, folder); folder = dirname(folder)) {
      flushFolder(folder)
    }
    state.backups.push({ path: file.path, file: name })
    return true
  }
}

/** A run can replace a file with a folder, and then the backups of both do not fit into one set. */
function setIsBlocked(backupRoot: string, name: string): boolean {
  let folder = backupRoot
  for (const part of dirname(name).split('/')) {
    folder = join(folder, part)
    const stat = lstatSync(folder, { throwIfNoEntry: false })
    if (!stat?.isDirectory()) {
      return stat !== undefined
    }
  }
  return false
}
