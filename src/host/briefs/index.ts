import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BriefSnapshot, NodeBrief } from '../../shared/briefs'
import type { Graph } from '../../shared/graph'
import { sharedGroupHasFiles } from '../compilers/next/groups'
import { isCode } from '../graph/discover'
import { groupMembers, hashSourceFile, type SourceFileHashes } from '../graph/sourceHash'
import {
  BRIEFS_DIR,
  CARBON_DIR,
  applyDrafts,
  briefPath,
  briefStatus,
  copyDoc,
  fileInputHash,
  getBrief,
  groupInputHash,
  setBrief,
  targetName,
  type AppliedDrafts,
  type Brief,
  type BriefDrafts,
  type BriefTarget
} from './format'
import {
  createGitHistory,
  findGitDir,
  gitHasConflicts,
  gitIgnoresBriefs,
  gitIndexLocked,
  gitOperationInProgress,
  gitPickInProgress,
  gitSignature,
  type FileVersion,
  type PastVersion
} from './git'
import { isSameFile, readAllBriefs, renameBriefCase, updateBriefDoc, type StoredBriefs } from './store'

const CLEANUP_DELAY_MS = 30000
const GIT_POLL_MS = 1000
const LOCK_WAIT_MS = 50
const LOCK_WAITS = 6
const FILES_PER_TURN = 25
const MAX_CACHED_VERSIONS = 5000

export type SaveBriefsRequest = {
  target: BriefTarget
  drafts: BriefDrafts
  /** The code the lines were written for. The code on disk now is used when this is left out. */
  inputHash?: string
}

export type SaveBriefsResult = { ok: true; kept: string[] } | { ok: false; error: string }

export type BriefIndexOptions = {
  root: string
  hostId: string
  /** The graph that is on screen, or null when there is none. */
  graph: () => { graph: Graph; unreadable: readonly string[] } | null
  publish: (snapshot: BriefSnapshot) => void
  /** Called after git finished an update. The caller decides whether the graph has to load first. */
  onGitMoved: () => void
  cleanupDelayMs?: number
  gitPollMs?: number
}

export type BriefIndex = {
  /** `graphLoaded` says whether the newest load of the graph worked. Briefs only move or go after one that did. */
  refresh: (graphLoaded?: boolean) => Promise<void>
  save: (request: SaveBriefsRequest) => Promise<SaveBriefsResult>
  snapshot: () => BriefSnapshot | null
  close: () => void
}

type Source = { status: 'ok'; id: string; text: string } | { status: 'missing' | 'unreadable' }

type ReadSource = (path: string) => Source

type LostBrief = { target: BriefTarget; symbol: string | null; brief: Brief; fileGone: boolean }

type Move = { from: LostBrief; path: string; symbol: string | null; inputHash: string }

type OldVersion = { id: string; hashes: SourceFileHashes | undefined }

/** A file and its places that have no brief yet. */
type OpenFile = { path: string; id: string; hashes: SourceFileHashes; free: Set<string | null> }

type GraphIndex = {
  files: Map<string, Set<string>>
  groups: Map<string, string>
  /** Whether a group that is not in the graph still has files in the project. */
  groupHasFiles: (id: string) => boolean
  unreadable: readonly string[]
}

export function createBriefIndex(options: BriefIndexOptions): BriefIndex {
  const { root } = options
  const cleanupDelayMs = options.cleanupDelayMs ?? CLEANUP_DELAY_MS
  const history = createGitHistory(root)
  /** Text of briefed versions seen while the project is open, so a rename before the first commit is found. */
  const seen = new Map<string, string>()
  /** The newest version of each file with briefs, so code that changed after its brief is found when it moves. */
  const lastSeen = new Map<string, { id: string; text: string }>()
  /** When each brief without code was first seen that way. */
  const lostSince = new Map<string, number>()
  /** When each file and symbol was first seen. Zero means it was there when the project was opened. */
  const places = new Map<string, number>()
  /** Briefs that had already lost their code when the project was opened. */
  let lostBeforeOpen: ReadonlySet<string> | null = null
  const hashes = new Map<string, SourceFileHashes>()
  let gitDir: string | null = null
  let conflicts = false
  let graphLoaded = true
  let latest: BriefSnapshot | null = null
  let latestText = ''
  let closed = false
  let queued = false
  let running: Promise<void> | null = null
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined

  let signature = ''
  let signatureMoved = false
  const pollTimer = setInterval(() => {
    const next = gitDir ? gitSignature(gitDir, conflicts) : ''
    if (next !== signature) {
      signature = next
      signatureMoved = true
      return
    }
    // Wait for one quiet interval, so an update made of several steps is seen as one.
    if (signatureMoved) {
      signatureMoved = false
      options.onGitMoved()
    }
  }, options.gitPollMs ?? GIT_POLL_MS)
  pollTimer.unref?.()

  async function locateGit(): Promise<void> {
    if (gitDir && existsSync(gitDir)) {
      return
    }
    gitDir = await findGitDir(root)
    signature = gitDir ? gitSignature(gitDir, conflicts) : ''
  }

  async function gitBusy(): Promise<boolean> {
    if (!gitDir) {
      return false
    }
    const dir = gitDir
    conflicts = await gitHasConflicts(root)
    const picking = await gitPickInProgress(root, dir)
    // The checks of files come last, so they are as fresh as they can be when the caller writes.
    return conflicts || picking || gitOperationInProgress(dir) || gitIndexLocked(dir)
  }

  /** `git status` and `git commit` hold the index for a moment. That is not worth reporting. */
  async function waitForIndexLock(): Promise<void> {
    for (let turn = 0; turn < LOCK_WAITS && gitDir && gitIndexLocked(gitDir); turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_MS))
    }
  }

  function hashesOf(path: string, id: string, text: string): SourceFileHashes {
    const key = versionKey(path, id)
    const hashed = hashes.get(key) ?? hashSourceFile(path, text)
    hashes.set(key, hashed)
    return hashed
  }

  function refresh(loaded?: boolean): Promise<void> {
    graphLoaded = loaded ?? graphLoaded
    if (closed) {
      return Promise.resolve()
    }
    queued = true
    running ??= run().finally(() => {
      running = null
    })
    return running
  }

  async function run(): Promise<void> {
    while (queued && !closed) {
      queued = false
      try {
        await pass()
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'unknown error'
        publish(latest?.briefs ?? {}, false, [`Briefs could not be read: ${reason}`])
      }
    }
  }

  async function pass(): Promise<void> {
    const shown = options.graph()
    if (!shown) {
      return
    }
    await locateGit()
    await waitForIndexLock()
    const ignored = gitDir !== null && (await gitIgnoresBriefs(root))
    const graph = indexGraph(root, shown.graph, shown.unreadable)
    const readSource = sourceReader(root)
    let stored = readAllBriefs(root)
    const committed = await loadOldVersions(stored, readSource)
    if (closed) {
      return
    }

    const notices: string[] = []
    clearTimeout(cleanupTimer)
    const mayWrite = graphLoaded && !(await gitBusy()) && !closed
    if (mayWrite && followCase(stored, graph, notices)) {
      stored = readAllBriefs(root)
    }
    const now = Date.now()
    const lost = mayWrite ? findLost(stored, graph, readSource) : []
    if (mayWrite) {
      notePlaces(graph, readSource, lostBeforeOpen ? now : 0)
      const before = lostBeforeOpen
      lostBeforeOpen = new Set(lost.map(lostKey).filter((key) => !before || before.has(key)))
    }
    let waiting: readonly LostBrief[] = lost
    if (lost.length > 0) {
      const moves = await findMoves(lost, stored, graph, readSource, committed, now)
      // Git can start an operation at any time, so look again right before writing.
      if ((await gitBusy()) || closed) {
        lostSince.clear()
      } else {
        const moved = applyMoves(moves, notices)
        waiting = lost.filter((item) => !moved.has(item))
        removeOld(waiting, notices, now)
        stored = readAllBriefs(root)
      }
    } else {
      lostSince.clear()
    }
    if (closed) {
      return
    }
    if (mayWrite) {
      rememberFiles(stored, waiting, readSource)
    }

    const briefs = markAll(shown.graph, stored, graph, readSource, committed)
    for (const [path, problem] of stored.problems) {
      notices.push(`${path ? `${BRIEFS_DIR}/${path}` : BRIEFS_DIR} ${problem}. It was left alone.`)
    }
    if (ignored) {
      notices.push(`Git ignores ${CARBON_DIR}/ in this project, so teammates will not get its briefs.`)
    }
    publish(briefs, !(await gitBusy()), notices.sort())
  }

  function publish(briefs: Record<string, NodeBrief>, settled: boolean, notices: string[]): void {
    const next: BriefSnapshot = { root, hostId: options.hostId, settled, briefs, notices }
    const text = JSON.stringify(next)
    if (closed || text === latestText) {
      return
    }
    latest = next
    latestText = text
    options.publish(next)
  }

  /** Hashes of the committed versions that briefs in changed files were written for. */
  async function loadOldVersions(
    stored: StoredBriefs,
    readSource: ReadSource
  ): Promise<ReadonlyMap<string, SourceFileHashes>> {
    const wanted = new Map<string, FileVersion>()
    const referenced = new Set<string>()
    if (hashes.size > MAX_CACHED_VERSIONS) {
      hashes.clear()
    }
    for (const { target, doc } of stored.docs.values()) {
      if (target.kind !== 'file' || !isCode(target.path)) {
        continue
      }
      const source = readSource(target.path)
      for (const brief of [doc.brief, ...doc.symbols.values()]) {
        if (!brief) {
          continue
        }
        referenced.add(brief.inputHash)
        if (source.status === 'ok' && source.id === brief.inputHash) {
          seen.set(source.id, source.text)
        } else {
          wanted.set(versionKey(target.path, brief.inputHash), { id: brief.inputHash, path: target.path })
        }
      }
    }
    for (const id of seen.keys()) {
      if (!referenced.has(id)) {
        seen.delete(id)
      }
    }

    const versions = new Map<string, SourceFileHashes>()
    const committed = await history.committed(wanted.values())
    const texts = await history.read(
      [...wanted].filter(([key, { id }]) => committed.has(id) && !hashes.has(key)).map(([, { id }]) => id)
    )
    for (const [key, { id, path }] of wanted) {
      const text = texts.get(id)
      const known = hashes.get(key)
      if (committed.has(id) && (known || text !== undefined)) {
        versions.set(key, known ?? hashesOf(path, id, text ?? ''))
      }
    }
    return versions
  }

  function markAll(
    graph: Graph,
    stored: StoredBriefs,
    index: GraphIndex,
    readSource: ReadSource,
    committed: ReadonlyMap<string, SourceFileHashes>
  ): Record<string, NodeBrief> {
    const marks: Array<[string, NodeBrief]> = []
    for (const node of graph.nodes) {
      const path = node.file
      if (!path) {
        continue
      }
      const brief = getBrief(storedDoc(stored, { kind: 'file', path }), node.symbol)
      const source: Source = brief ? readSource(path) : { status: 'missing' }
      const status = briefStatus(brief, source.status === 'ok' ? source.id : null, () => {
        const old = brief && committed.get(versionKey(path, brief.inputHash))
        return !!old && source.status === 'ok' && sameCode(old, hashesOf(path, source.id, source.text), node.symbol)
      })
      marks.push([node.id, { status, line: brief?.line ?? null }])
    }
    for (const [id, inputHash] of index.groups) {
      const brief = getBrief(storedDoc(stored, { kind: 'group', id }), null)
      marks.push([id, { status: briefStatus(brief, inputHash), line: brief?.line ?? null }])
    }
    return Object.fromEntries(marks.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
  }

  /**
   * A disk that ignores case still finds a file by its old name after a rename that only changes
   * case. Its briefs are not lost then, but the brief file needs the new name too.
   */
  function followCase(stored: StoredBriefs, graph: GraphIndex, notices: string[]): boolean {
    const unlisted = [...stored.docs.values()].flatMap(({ target }) =>
      target.kind === 'file' && !graph.files.has(target.path) ? [target] : []
    )
    if (unlisted.length === 0) {
      return false
    }
    let renamed = false
    const listed = new Map([...graph.files.keys()].map((path) => [path.toLowerCase(), path]))
    for (const from of unlisted) {
      const path = listed.get(from.path.toLowerCase())
      if (!path || !isSameFile(join(root, from.path), join(root, path))) {
        continue
      }
      const result = renameBriefCase(root, from, { kind: 'file', path })
      if (result.ok) {
        renamed = true
      } else {
        notices.push(result.error)
      }
    }
    return renamed
  }

  /** Briefs whose file, symbol or group is really gone. The disk decides, because the graph can be older. */
  function findLost(stored: StoredBriefs, graph: GraphIndex, readSource: ReadSource): LostBrief[] {
    const lost: LostBrief[] = []
    for (const { target, doc } of stored.docs.values()) {
      if (target.kind === 'group') {
        // A file that cannot be read may belong to the group, or import the files that do.
        const mayExist =
          graph.groups.has(target.id) || graph.unreadable.length > 0 || graph.groupHasFiles(target.id)
        if (doc.brief && !mayExist) {
          lost.push({ target, symbol: null, brief: doc.brief, fileGone: false })
        }
        continue
      }
      const { path } = target
      const source = readSource(path)
      if (source.status === 'unreadable' || isUnreadable(path, graph.unreadable)) {
        continue
      }
      const fileGone = source.status === 'missing'
      if (doc.brief && fileGone) {
        lost.push({ target, symbol: null, brief: doc.brief, fileGone })
      }
      for (const [symbol, brief] of doc.symbols) {
        if (source.status === 'ok') {
          if (graph.files.get(path)?.has(symbol)) {
            continue
          }
          const current = hashesOf(path, source.id, source.text)
          if (current.broken || current.symbols.has(symbol)) {
            continue
          }
        }
        lost.push({ target, symbol, brief, fileGone })
      }
    }
    return lost
  }

  function notePlaces(graph: GraphIndex, readSource: ReadSource, now: number): void {
    const listed = new Set<string>()
    for (const [path, symbols] of graph.files) {
      for (const symbol of [null, ...symbols]) {
        const key = placeKey(path, symbol)
        listed.add(key)
        if (!places.has(key)) {
          places.set(key, now)
        }
      }
    }
    // A place that is really gone is new when it comes back, so a rename can be undone.
    for (const key of places.keys()) {
      if (listed.has(key)) {
        continue
      }
      const split = key.indexOf('\0')
      const [path, symbol] = [key.slice(0, split), key.slice(split + 1)]
      const source = readSource(path)
      if (source.status === 'ok' && symbol) {
        const current = hashesOf(path, source.id, source.text)
        if (!current.broken && !current.symbols.has(symbol)) {
          places.delete(key)
        }
      } else if (source.status === 'missing') {
        places.delete(key)
      }
    }
  }

  /**
   * Code that was there next to the old code is a copy, not the result of a rename. A file that is
   * written first and whose original is removed a moment later still counts as moved.
   */
  async function isNewPlace(move: Move, old: SourceFileHashes | undefined, now: number): Promise<boolean> {
    const key = lostKey(move.from)
    const since = places.get(placeKey(move.path, move.symbol)) ?? now
    if (since === 0 && lostBeforeOpen?.has(key)) {
      return !(await wasThereBefore(move, old))
    }
    return since >= (lostSince.get(key) ?? now) - cleanupDelayMs
  }

  /** Asks git about code that changed while the project was closed. */
  async function wasThereBefore(move: Move, old: SourceFileHashes | undefined): Promise<boolean> {
    const { from, path, symbol } = move
    const oldPath = targetName(from.target)
    if (path === oldPath) {
      return symbol !== null && !!old?.symbols.has(symbol)
    }
    const past = await newestWith(oldPath, from.symbol)
    const content = past && (await history.readAt(past.commit, path))
    return !!content && (symbol === null || !!versionIn(path, content).hashes?.symbols.has(symbol))
  }

  function versionOf(path: string, { id, text }: { id: string; text: string }): OldVersion {
    return { id, hashes: isCode(path) ? hashesOf(path, id, text) : undefined }
  }

  function versionIn(path: string, content: Buffer): OldVersion {
    return versionOf(path, { id: fileInputHash(content), text: content.toString('utf8') })
  }

  /** The newest committed version of a file that has the symbol. Later changes may have removed it. */
  function newestWith(path: string, symbol: string | null): Promise<PastVersion | null> {
    return history.newest(
      path,
      (content) => symbol === null || !!versionIn(path, content).hashes?.symbols.has(symbol)
    )
  }

  /** The new places of the code that a brief had in one old version of its file. */
  async function matchVersion(
    from: LostBrief,
    old: OldVersion,
    open: readonly OpenFile[],
    inputHash: (file: OpenFile) => string,
    now: number
  ): Promise<Move[]> {
    const { symbol } = from
    const matches: Move[] = []
    if (from.fileGone) {
      // The whole file moved, so its symbols keep their names.
      for (const file of open) {
        const same = file.id === old.id || (!!old.hashes && sameCode(old.hashes, file.hashes, null))
        const move: Move = { from, path: file.path, symbol, inputHash: inputHash(file) }
        if (same && file.free.has(symbol) && (await isNewPlace(move, old.hashes, now))) {
          matches.push(move)
        }
      }
    }
    const hash = symbol === null ? undefined : old.hashes?.symbols.get(symbol)
    if (matches.length > 0 || !hash) {
      return matches
    }
    for (const file of open) {
      for (const [name, candidate] of file.hashes.symbols) {
        const move: Move = { from, path: file.path, symbol: name, inputHash: inputHash(file) }
        if (candidate === hash && file.free.has(name) && (await isNewPlace(move, old.hashes, now))) {
          matches.push(move)
        }
      }
    }
    return matches
  }

  /**
   * A moved file often gets other import paths, so it is not the same code as a whole. Its brief
   * follows when every symbol of the file is in the new one. It stays stale, because the file changed.
   */
  async function matchSymbols(
    from: LostBrief,
    old: OldVersion,
    open: readonly OpenFile[],
    now: number
  ): Promise<Move[]> {
    const symbols = [...(old.hashes?.symbols ?? [])]
    const matches: Move[] = []
    for (const file of open) {
      const same = symbols.length > 0 && symbols.every(([name, hash]) => file.hashes.symbols.get(name) === hash)
      const move: Move = { from, path: file.path, symbol: null, inputHash: from.brief.inputHash }
      if (same && file.free.has(null) && (await isNewPlace(move, old.hashes, now))) {
        matches.push(move)
      }
    }
    return matches
  }

  /** The newest version of a file from before a brief lost its code. */
  async function lastVersion(path: string, symbol: string | null): Promise<OldVersion | null> {
    const inMemory = lastSeen.get(path)
    const last = inMemory && versionOf(path, inMemory)
    if (last && (symbol === null || last.hashes?.symbols.has(symbol))) {
      return last
    }
    if (!isCode(path)) {
      return null
    }
    // The code went away while the project was closed.
    const past = await newestWith(path, symbol)
    return past && versionIn(path, past.content)
  }

  /** Remembers the files that have briefs. A file that just lost code keeps its version from before that. */
  function rememberFiles(stored: StoredBriefs, lost: readonly LostBrief[], readSource: ReadSource): void {
    const waiting = new Set(lost.map((item) => targetName(item.target)))
    const briefed = new Set<string>()
    for (const { target } of stored.docs.values()) {
      if (target.kind !== 'file') {
        continue
      }
      const { path } = target
      briefed.add(path)
      const source = readSource(path)
      const last = lastSeen.get(path)
      if (waiting.has(path) || source.status !== 'ok' || last?.id === source.id) {
        continue
      }
      // Half-typed code says little about what was there.
      if (!last || !isCode(path) || !hashesOf(path, source.id, source.text).broken) {
        lastSeen.set(path, { id: source.id, text: source.text })
      }
    }
    for (const path of lastSeen.keys()) {
      if (!briefed.has(path)) {
        lastSeen.delete(path)
      }
    }
  }

  async function findMoves(
    lost: readonly LostBrief[],
    stored: StoredBriefs,
    graph: GraphIndex,
    readSource: ReadSource,
    committed: ReadonlyMap<string, SourceFileHashes>,
    now: number
  ): Promise<Move[]> {
    const fromFiles = lost.filter((item) => item.target.kind === 'file')
    if (fromFiles.length === 0) {
      return []
    }
    /** Files with at least one place that has no brief yet. */
    const open: OpenFile[] = []
    let turn = 0
    for (const [path, symbols] of graph.files) {
      const target: BriefTarget = { kind: 'file', path }
      const doc = storedDoc(stored, target)
      const free = new Set<string | null>([null, ...symbols].filter((symbol) => !getBrief(doc, symbol)))
      if (free.size === 0 || isBlocked(stored, target)) {
        continue
      }
      const source = readSource(path)
      if (source.status === 'ok') {
        open.push({ path, id: source.id, hashes: hashesOf(path, source.id, source.text), free })
      }
      turn += 1
      if (turn % FILES_PER_TURN === 0) {
        await new Promise((resolve) => setImmediate(resolve))
      }
    }

    const moves: Move[] = []
    for (const from of fromFiles) {
      const { symbol, brief } = from
      const path = targetName(from.target)
      const text = seen.get(brief.inputHash)
      const written: OldVersion = {
        id: brief.inputHash,
        hashes:
          committed.get(versionKey(path, brief.inputHash)) ??
          (text === undefined ? undefined : hashesOf(path, brief.inputHash, text))
      }
      let matches = await matchVersion(from, written, open, (file) => file.id, now)
      if (matches.length === 0) {
        // The code changed after the brief was written. The line still belongs to it, but stays stale.
        const last = await lastVersion(path, symbol)
        const versions = last ? [last, written] : [written]
        if (last) {
          matches = await matchVersion(from, last, open, () => brief.inputHash, now)
        }
        for (const version of versions) {
          if (matches.length === 0 && from.fileGone && symbol === null) {
            matches = await matchSymbols(from, version, open, now)
          }
        }
      }
      if (matches.length === 1) {
        moves.push(...matches)
      }
    }
    // Two briefs that fit the same place are as unclear as one brief that fits two.
    const byPlace = groupBy(moves, (move) => placeKey(move.path, move.symbol))
    return [...byPlace.values()].flatMap((group) => (group.length === 1 ? group : []))
  }

  function applyMoves(moves: readonly Move[], notices: string[]): Set<LostBrief> {
    const moved = new Set<LostBrief>()
    for (const [path, group] of groupBy(moves, (move) => move.path)) {
      const placed: LostBrief[] = []
      const result = updateBriefDoc(root, { kind: 'file', path }, (current) => {
        const doc = copyDoc(current)
        for (const { from, symbol, inputHash } of group) {
          if (!getBrief(doc, symbol)) {
            setBrief(doc, symbol, { ...from.brief, inputHash })
            placed.push(from)
          }
        }
        return doc
      })
      if (!result.ok) {
        notices.push(result.error)
        continue
      }
      for (const from of placed) {
        moved.add(from)
      }
    }
    removeBriefs([...moved], notices)
    return moved
  }

  function removeOld(lost: readonly LostBrief[], notices: string[], now: number): void {
    const keys = new Set(lost.map(lostKey))
    for (const key of lostSince.keys()) {
      if (!keys.has(key)) {
        lostSince.delete(key)
      }
    }
    const due: LostBrief[] = []
    let next = Infinity
    for (const item of lost) {
      const since = lostSince.get(lostKey(item)) ?? now
      lostSince.set(lostKey(item), since)
      if (now - since >= cleanupDelayMs) {
        due.push(item)
      } else {
        next = Math.min(next, since + cleanupDelayMs - now)
      }
    }
    removeBriefs(due, notices)
    for (const item of due) {
      lostSince.delete(lostKey(item))
    }
    if (next < Infinity) {
      cleanupTimer = setTimeout(() => void refresh(), next)
      cleanupTimer.unref?.()
    }
  }

  function removeBriefs(items: readonly LostBrief[], notices: string[]): void {
    for (const group of groupBy(items, (item) => briefPath(item.target) ?? '').values()) {
      const target = group[0]?.target
      if (!target) {
        continue
      }
      const result = updateBriefDoc(root, target, (current) => {
        const doc = copyDoc(current)
        for (const { symbol, brief } of group) {
          const existing = getBrief(doc, symbol)
          // Someone may have written a new brief here since it was read.
          if (existing && sameBrief(existing, brief)) {
            setBrief(doc, symbol, null)
          }
        }
        return doc
      })
      if (!result.ok) {
        notices.push(result.error)
      }
    }
  }

  async function save(request: SaveBriefsRequest): Promise<SaveBriefsResult> {
    const { target, drafts } = request
    const shown = options.graph()
    if (closed || !shown) {
      return { ok: false, error: 'Open the project before saving briefs.' }
    }
    if (!briefPath(target)) {
      return { ok: false, error: 'That path cannot have briefs.' }
    }
    await locateGit()
    await waitForIndexLock()
    if ((await gitBusy()) || closed) {
      return { ok: false, error: 'Finish the git operation before saving briefs.' }
    }
    let inputHash: string | undefined
    if (target.kind === 'file') {
      const source = sourceReader(root)(target.path)
      inputHash = source.status === 'ok' ? source.id : undefined
    } else {
      inputHash = indexGraph(root, shown.graph, shown.unreadable).groups.get(target.id)
    }
    if (!inputHash) {
      return { ok: false, error: `${targetName(target)} is not in the project.` }
    }
    const codeHash = request.inputHash ?? inputHash
    let applied: AppliedDrafts | undefined
    const result = updateBriefDoc(root, target, (current) => {
      applied = applyDrafts(current, target, codeHash, drafts)
      return applied.ok ? applied.doc : copyDoc(current)
    })
    if (!result.ok) {
      return result
    }
    if (!applied?.ok) {
      return { ok: false, error: applied?.error ?? 'The briefs could not be saved.' }
    }
    await refresh()
    return { ok: true, kept: applied.kept }
  }

  return {
    refresh,
    save,
    snapshot: () => latest,
    close: () => {
      closed = true
      clearInterval(pollTimer)
      clearTimeout(cleanupTimer)
    }
  }
}

function indexGraph(root: string, graph: Graph, unreadable: readonly string[]): GraphIndex {
  const files = new Map<string, Set<string>>()
  for (const node of graph.nodes) {
    if (!node.file) {
      continue
    }
    const symbols = files.get(node.file) ?? new Set<string>()
    files.set(node.file, symbols)
    if (node.symbol) {
      symbols.add(node.symbol)
    }
  }
  const groups = new Map([...groupMembers(graph)].map(([id, members]) => [id, groupInputHash(members)]))
  return { files, groups, groupHasFiles: (id) => sharedGroupHasFiles(root, graph, id), unreadable }
}

/** Reads each source file at most once, so one pass sees one version of it. */
function sourceReader(root: string): ReadSource {
  const sources = new Map<string, Source>()
  return (path) => {
    let source = sources.get(path)
    if (!source) {
      source = readSourceFile(join(root, path))
      sources.set(path, source)
    }
    return source
  }
}

function readSourceFile(full: string): Source {
  try {
    if (!lstatSync(full).isFile()) {
      return { status: 'unreadable' }
    }
    const bytes = readFileSync(full)
    return { status: 'ok', id: fileInputHash(bytes), text: isCode(full) ? bytes.toString('utf8') : '' }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    return { status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable' }
  }
}

/** The extension decides how the text is parsed. The rest of the path does not matter. */
function versionKey(path: string, id: string): string {
  return `${path.slice(path.lastIndexOf('.'))}:${id}`
}

function sameCode(old: SourceFileHashes, current: SourceFileHashes, symbol: string | null): boolean {
  const before = symbol === null ? old.file : old.symbols.get(symbol)
  const now = symbol === null ? current.file : current.symbols.get(symbol)
  return !!before && before === now
}

function sameBrief(left: Brief, right: Brief): boolean {
  return (
    left.line === right.line &&
    left.inputHash === right.inputHash &&
    left.aiTextHash === right.aiTextHash
  )
}

function storedDoc(stored: StoredBriefs, target: BriefTarget): ReturnType<typeof copyDoc> | undefined {
  return stored.docs.get(briefPath(target) ?? '')?.doc
}

/** The brief file, or a folder above it, was left alone. Its briefs are unknown, not missing. */
function isBlocked(stored: StoredBriefs, target: BriefTarget): boolean {
  const path = briefPath(target)
  return path === null || isUnreadable(path, [...stored.problems.keys()].map((key) => key || '.'))
}

function isUnreadable(path: string, unreadable: readonly string[]): boolean {
  return unreadable.some((entry) => entry === '.' || entry === path || path.startsWith(`${entry}/`))
}

function lostKey(item: LostBrief): string {
  return `${briefPath(item.target)}\0${item.symbol ?? ''}`
}

function placeKey(path: string, symbol: string | null): string {
  return `${path}\0${symbol ?? ''}`
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const list = groups.get(key(item)) ?? []
    list.push(item)
    groups.set(key(item), list)
  }
  return groups
}
