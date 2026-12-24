import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import {
  HOST_MESSAGE,
  isAgentRunId,
  isLayoutPositions,
  type AgentRunList,
  type GraphSnapshot,
  type HeartbeatPayload,
  type HostEvent,
  type HostRequest,
  type HostResponse
} from '../shared/ipc'
import { LAYOUT_VERSION, type LayoutFile } from '../shared/graph'
import {
  detectProject,
  loadCompiledProject,
  type GraphCompiler,
  type LoadResult
} from './compilers'
import { createAgentRunHost, type AgentRunHost } from './agent-runs'
import { readLayout, writeLayoutCanvas } from './layout'
import { watchProject, type ProjectChangeListener, type ProjectWatcher } from './watch'

export type HostPort = {
  on(event: 'message', listener: (event: { data: unknown }) => void): void
  start(): void
  postMessage(message: unknown): void
}

export type HostRuntimeOptions = {
  compilers?: readonly GraphCompiler[]
  load?: (root: string) => Promise<LoadResult>
  detect?: (root: string) => ReturnType<typeof detectProject>
  watch?: (
    root: string,
    onChange: ProjectChangeListener,
    debounceMs?: number,
    onError?: (error: Error) => void
  ) => ProjectWatcher
  openTimeoutMs?: number
  detectTimeoutMs?: number
  reloadTimeoutMs?: number
  agentRuns?: AgentRunHost
  runsDir?: string
}

const HEARTBEAT_INTERVAL_MS = 1000
const WATCH_READY_TIMEOUT_MS = 4000
const OPEN_COMPILE_TIMEOUT_MS = 20000
const DETECT_TIMEOUT_MS = 20000
const RELOAD_TIMEOUT_MS = 20000
const EMPTY_LAYOUT: LayoutFile = { version: LAYOUT_VERSION, canvases: {} }

export function createHostRuntime(options: HostRuntimeOptions = {}): {
  attachPort(nextPort: HostPort): void
  handleRequest(request: HostRequest): Promise<void>
  notifyChanged(root: string, paths: string[]): void
  stop(): void
} {
  const compilers = options.compilers
  const load =
    options.load ??
    ((root: string) =>
      compilers ? loadCompiledProject(root, compilers) : loadCompiledProject(root))
  const detect =
    options.detect ??
    ((root: string) => (compilers ? detectProject(root, compilers) : detectProject(root)))
  const watch = options.watch ?? watchProject
  const openTimeoutMs = options.openTimeoutMs ?? OPEN_COMPILE_TIMEOUT_MS
  const detectTimeoutMs = options.detectTimeoutMs ?? DETECT_TIMEOUT_MS
  const reloadTimeoutMs = options.reloadTimeoutMs ?? RELOAD_TIMEOUT_MS
  const agentRuns = options.agentRuns ?? createAgentRunHost({ runsDir: options.runsDir })

  let count = 0
  let currentRoot: string | null = null
  let watcher: ProjectWatcher | null = null
  let port: HostPort | null = null
  let projectQueue: Promise<void> = Promise.resolve()
  let graphSnapshot: GraphSnapshot | null = null
  let generation = 0
  let loadSeq = 0
  let settledSeq = 0
  let watchSeq = 0
  let reloadQueued = false
  let reloadLoop: Promise<void> | null = null
  let reloadRoot: string | null = null
  let reloadWatchSeq = 0
  let closingWatcher: ProjectWatcher | null = null
  let closingRoot: string | null = null
  const watchFailures = new WeakMap<ProjectWatcher, Promise<void>>()
  const resolveWatchFailure = new WeakMap<ProjectWatcher, () => void>()
  const publishListeners = new Set<() => void>()
  const hostId = randomUUID()
  const heartbeatTimer = setInterval(() => {
    count += 1
    send({
      type: HOST_MESSAGE.event,
      event: { type: 'heartbeat', payload: nowHeartbeat() }
    })
  }, HEARTBEAT_INTERVAL_MS)
  heartbeatTimer.unref?.()

  function nowHeartbeat(): HeartbeatPayload {
    return { at: Date.now(), count }
  }

  function send(message: HostResponse | { type: typeof HOST_MESSAGE.event; event: HostEvent }): void {
    port?.postMessage(message)
  }

  function canonicalOpenRoot(): string | null {
    if (!currentRoot) {
      return null
    }
    try {
      return realpathSync(currentRoot)
    } catch {
      return currentRoot
    }
  }

  function runsForOpenProject(): AgentRunList['runs'] {
    const openCanonical = canonicalOpenRoot()
    return agentRuns.list().map((run) => {
      if (currentRoot && openCanonical && run.canonicalRoot === openCanonical) {
        return { ...run, projectRoot: currentRoot }
      }
      return run
    })
  }

  function publishRuns(): AgentRunList {
    const payload = { runs: runsForOpenProject() }
    send({
      type: HOST_MESSAGE.event,
      event: { type: 'agent-run.updated', payload }
    })
    return payload
  }

  function clearGraph(): void {
    graphSnapshot = null
  }

  function invalidateLoads(): void {
    loadSeq += 1
    reloadQueued = false
    watchSeq += 1
  }

  function notePublished(): void {
    for (const listener of publishListeners) {
      listener()
    }
  }

  async function publishGraph(
    root: string,
    keepLastOnFailure: boolean,
    timeoutMs?: number
  ): Promise<boolean> {
    const seq = ++loadSeq
    const owner = watchSeq
    let loaded: LoadResult
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    try {
      loaded = await Promise.race([
        load(root).catch((error: unknown) => ({
          ok: false as const,
          error: error instanceof Error ? error.message : 'The project graph could not be loaded.'
        })),
        ...(timeoutMs
          ? [
              new Promise<LoadResult>((resolve) => {
                timer = setTimeout(() => {
                  timedOut = true
                  resolve({
                    ok: false,
                    error: 'The project graph could not be loaded in time.'
                  })
                }, timeoutMs)
              })
            ]
          : [])
      ])
    } finally {
      if (timer) {
        clearTimeout(timer)
      }
    }
    if (owner !== watchSeq || currentRoot !== root) {
      return false
    }
    if (!loaded.ok) {
      if (seq !== loadSeq) {
        return false
      }
      if (!keepLastOnFailure) {
        clearGraph()
      }
      settledSeq = seq
      if (timedOut) {
        loadSeq += 1
        settledSeq = loadSeq
      }
      send({
        type: HOST_MESSAGE.event,
        event: { type: 'graph.failed', payload: { root, error: loaded.error } }
      })
      return false
    }
    if (seq < settledSeq) {
      return false
    }
    settledSeq = seq
    generation += 1
    graphSnapshot = { root, generation, hostId, graph: loaded.graph, unreadable: loaded.unreadable }
    send({
      type: HOST_MESSAGE.event,
      event: { type: 'graph.updated', payload: graphSnapshot }
    })
    notePublished()
    return true
  }

  function scheduleReload(root: string): void {
    reloadQueued = true
    if (reloadLoop && reloadWatchSeq === watchSeq) {
      return
    }
    const owner = watchSeq
    reloadWatchSeq = owner
    reloadRoot = root
    const loop = runReloadLoop(root, owner).finally(() => {
      if (reloadLoop !== loop) {
        return
      }
      reloadLoop = null
      reloadRoot = null
      if (reloadQueued && currentRoot) {
        scheduleReload(currentRoot)
      }
    })
    reloadLoop = loop
  }

  function watchStillOwns(root: string, expected: ProjectWatcher): boolean {
    return watcher === expected && currentRoot === root && !expected.failed()
  }

  async function runReloadLoop(root: string, owner: number): Promise<void> {
    while (reloadQueued && currentRoot === root && watchSeq === owner) {
      reloadQueued = false
      await publishGraph(root, true, reloadTimeoutMs)
    }
  }

  async function closeWatcher(): Promise<void> {
    invalidateLoads()
    const closing = watcher
    const root = currentRoot
    watcher = null
    currentRoot = null
    clearGraph()
    closingWatcher = closing
    closingRoot = root
    try {
      if (closing) {
        await closing.close()
      }
    } finally {
      if (closingWatcher === closing) {
        closingWatcher = null
        closingRoot = null
      }
    }
  }

  function trackWatchFailure(nextWatcher: ProjectWatcher): void {
    let resolve: () => void = () => undefined
    const failed = new Promise<void>((done) => {
      resolve = done
    })
    watchFailures.set(nextWatcher, failed)
    resolveWatchFailure.set(nextWatcher, resolve)
    if (nextWatcher.failed()) {
      resolve()
    }
  }

  async function publishUntilOwned(
    root: string,
    expected: ProjectWatcher
  ): Promise<'owned' | 'lost' | 'timeout'> {
    const published = publishGraph(root, false)
    const failed = watchFailures.get(expected) ?? Promise.resolve()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), openTimeoutMs)
    })
    let resolvePublished: (() => void) | undefined
    const anyPublished = new Promise<'published'>((resolve) => {
      resolvePublished = () => resolve('published')
    })
    const onPublished = (): void => {
      if (watchStillOwns(root, expected) && graphSnapshot?.root === root) {
        resolvePublished?.()
      }
    }
    publishListeners.add(onPublished)
    if (graphSnapshot?.root === root && watchStillOwns(root, expected)) {
      onPublished()
    }
    try {
      const winner = await Promise.race([
        published.then(() => 'settled' as const),
        anyPublished,
        failed.then(() => 'failed' as const),
        timeout
      ])
      if (winner === 'timeout') {
        return 'timeout'
      }
      if (!watchStillOwns(root, expected)) {
        return 'lost'
      }
      if (winner === 'settled') {
        await published
      }
      return watchStillOwns(root, expected) ? 'owned' : 'lost'
    } finally {
      publishListeners.delete(onPublished)
      if (timer) {
        clearTimeout(timer)
      }
    }
  }

  async function handleRequest(request: HostRequest): Promise<void> {
    if (request.type === 'heartbeat') {
      send({ id: request.id, type: 'heartbeat', payload: nowHeartbeat() })
      return
    }

    if (request.type === 'project.get') {
      send({ id: request.id, type: 'project.state', root: currentRoot })
      return
    }

    if (request.type === 'graph.get') {
      send({ id: request.id, type: 'graph.state', snapshot: graphSnapshot })
      return
    }

    if (request.type === 'layout.get') {
      try {
        send({
          id: request.id,
          type: 'layout.state',
          layout: currentRoot ? readLayout(currentRoot) : EMPTY_LAYOUT
        })
      } catch (error) {
        send({
          id: request.id,
          type: 'layout.rejected',
          error: error instanceof Error ? error.message : 'The layout file could not be read.'
        })
      }
      return
    }

    if (request.type === 'layout.set') {
      if (!currentRoot) {
        send({
          id: request.id,
          type: 'layout.rejected',
          error: 'Open a project before saving layout.'
        })
        return
      }
      if (request.root !== currentRoot) {
        send({
          id: request.id,
          type: 'layout.rejected',
          error: 'The open project changed before the layout could be saved.'
        })
        return
      }
      if (!request.canvas || !isLayoutPositions(request.positions)) {
        send({ id: request.id, type: 'layout.rejected', error: 'Layout positions were not valid.' })
        return
      }
      try {
        const layout = writeLayoutCanvas(currentRoot, request.canvas, request.positions)
        send({ id: request.id, type: 'layout.saved', layout })
      } catch (error) {
        send({
          id: request.id,
          type: 'layout.rejected',
          error: error instanceof Error ? error.message : 'The layout file could not be saved.'
        })
      }
      return
    }

    if (request.type === 'project.close') {
      await closeWatcher()
      send({ id: request.id, type: 'project.closed' })
      return
    }

    if (request.type === 'agent-run.list') {
      try {
        send({ id: request.id, type: 'agent-run.state', runs: runsForOpenProject() })
      } catch (error) {
        send({
          id: request.id,
          type: 'agent-run.rejected',
          error: error instanceof Error ? error.message : 'The agent runs could not be listed.'
        })
      }
      return
    }

    if (request.type === 'agent-run.start') {
      if (!currentRoot) {
        send({
          id: request.id,
          type: 'agent-run.rejected',
          error: 'Open a project before starting an agent run.'
        })
        return
      }
      try {
        const started = agentRuns.start(currentRoot)
        if (!started.ok) {
          send({ id: request.id, type: 'agent-run.rejected', error: started.error })
          return
        }
        publishRuns()
        send({ id: request.id, type: 'agent-run.started', run: started.run })
      } catch (error) {
        send({
          id: request.id,
          type: 'agent-run.rejected',
          error: error instanceof Error ? error.message : 'The agent run could not be started.'
        })
      }
      return
    }

    if (request.type === 'agent-run.stop') {
      try {
        const stopped = agentRuns.stop(request.runId)
        if (!stopped.ok) {
          send({ id: request.id, type: 'agent-run.rejected', error: stopped.error })
          return
        }
        publishRuns()
        send({ id: request.id, type: 'agent-run.updated', run: stopped.run })
      } catch (error) {
        send({
          id: request.id,
          type: 'agent-run.rejected',
          error: error instanceof Error ? error.message : 'The agent run could not be stopped.'
        })
      }
      return
    }

    if (request.type === 'agent-run.accept') {
      try {
        const accepted = agentRuns.accept(request.runId, currentRoot)
        if (!accepted.ok) {
          publishRuns()
          send({ id: request.id, type: 'agent-run.rejected', error: accepted.error })
          return
        }
        publishRuns()
        send({ id: request.id, type: 'agent-run.accepted', changed: accepted.changed })
      } catch (error) {
        send({
          id: request.id,
          type: 'agent-run.rejected',
          error: error instanceof Error ? error.message : 'The agent run could not be accepted.'
        })
      }
      return
    }

    if (request.type === 'agent-run.discard') {
      try {
        const discarded = agentRuns.discard(request.runId)
        if (!discarded.ok) {
          publishRuns()
          send({ id: request.id, type: 'agent-run.rejected', error: discarded.error })
          return
        }
        publishRuns()
        send({ id: request.id, type: 'agent-run.discarded' })
      } catch (error) {
        publishRuns()
        send({
          id: request.id,
          type: 'agent-run.rejected',
          error: error instanceof Error ? error.message : 'The agent run could not be discarded.'
        })
      }
      return
    }

    let check: Awaited<ReturnType<typeof detect>>
    let detectTimer: ReturnType<typeof setTimeout> | undefined
    try {
      check = await Promise.race([
        detect(request.path),
        new Promise<never>((_, reject) => {
          detectTimer = setTimeout(() => {
            reject(new Error('The project could not be opened in time.'))
          }, detectTimeoutMs)
        })
      ])
    } catch (error) {
      send({
        id: request.id,
        type: 'project.rejected',
        error: error instanceof Error ? error.message : 'The project could not be opened.'
      })
      return
    } finally {
      if (detectTimer) {
        clearTimeout(detectTimer)
      }
    }
    if (!check.ok) {
      send({ id: request.id, type: 'project.rejected', error: check.error, code: check.code })
      return
    }

    let nextWatcher: ProjectWatcher
    try {
      nextWatcher = await startWatch(request.path)
    } catch (error) {
      send({
        id: request.id,
        type: 'project.rejected',
        error: error instanceof Error ? error.message : 'The project could not be watched.'
      })
      return
    }

    const previousRoot = currentRoot
    await closeWatcher()
    if (nextWatcher.failed()) {
      await nextWatcher.close()
      await restoreWatch(previousRoot)
      send({
        id: request.id,
        type: 'project.rejected',
        error: 'The project could not be watched.'
      })
      return
    }
    currentRoot = request.path
    watcher = nextWatcher
    const opened = await publishUntilOwned(request.path, nextWatcher)
    if (opened !== 'owned') {
      if (watcher === nextWatcher) {
        await closeWatcher()
      }
      await restoreWatch(previousRoot)
      send({
        id: request.id,
        type: 'project.rejected',
        error:
          opened === 'timeout'
            ? 'The project could not be opened in time.'
            : 'The project could not be watched.'
      })
      return
    }
    send({ id: request.id, type: 'project.opened', root: request.path })
    publishRuns()
  }

  async function startWatch(path: string): Promise<ProjectWatcher> {
    const nextWatcher = watch(
      path,
      (paths) => {
        notifyChanged(path, paths, nextWatcher)
      },
      undefined,
      () => {
        resolveWatchFailure.get(nextWatcher)?.()
        if (watcher === nextWatcher) {
          void closeWatcher()
        }
      }
    )
    trackWatchFailure(nextWatcher)
    try {
      await waitForWatcher(nextWatcher)
      if (nextWatcher.failed()) {
        throw new Error('The project could not be watched.')
      }
      return nextWatcher
    } catch (error) {
      await nextWatcher.close()
      throw error
    }
  }

  function notifyChanged(
    path: string,
    paths: string[],
    expectedWatcher: ProjectWatcher | null = watcher
  ): void {
    const live = watcher === expectedWatcher && currentRoot === path
    const retiring = closingWatcher === expectedWatcher && closingRoot === path
    if (!live && !retiring) {
      return
    }
    send({
      type: HOST_MESSAGE.event,
      event: { type: 'project.changed', payload: { root: path, paths } }
    })
    if (live) {
      scheduleReload(path)
    }
  }

  async function restoreWatch(path: string | null): Promise<void> {
    if (!path) {
      return
    }
    try {
      const restored = await startWatch(path)
      if (restored.failed()) {
        await restored.close()
        return
      }
      currentRoot = path
      watcher = restored
      const restoredOpen = await publishUntilOwned(path, restored)
      if (restoredOpen !== 'owned') {
        if (watcher === restored) {
          await closeWatcher()
        }
      }
    } catch {
      currentRoot = null
      watcher = null
      clearGraph()
    }
  }

  async function waitForWatcher(nextWatcher: ProjectWatcher): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    void nextWatcher.ready.catch(() => undefined)
    try {
      await Promise.race([
        nextWatcher.ready,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('The project watch did not start in time.'))
          }, WATCH_READY_TIMEOUT_MS)
        })
      ])
    } finally {
      if (timer) {
        clearTimeout(timer)
      }
    }
  }

  function enqueueProjectWork(work: () => Promise<void>): void {
    projectQueue = projectQueue.then(work, work)
  }

  function isHostRequest(value: unknown): value is HostRequest {
    if (!value || typeof value !== 'object') {
      return false
    }
    const request = value as HostRequest
    if (typeof request.id !== 'string' || request.id.length === 0) {
      return false
    }
    if (
      request.type === 'heartbeat' ||
      request.type === 'project.get' ||
      request.type === 'project.close' ||
      request.type === 'graph.get' ||
      request.type === 'layout.get' ||
      request.type === 'agent-run.start' ||
      request.type === 'agent-run.list'
    ) {
      return true
    }
    if (
      request.type === 'agent-run.stop' ||
      request.type === 'agent-run.accept' ||
      request.type === 'agent-run.discard'
    ) {
      return isAgentRunId(request.runId)
    }
    if (request.type === 'layout.set') {
      return (
        typeof request.root === 'string' &&
        request.root.length > 0 &&
        typeof request.canvas === 'string' &&
        isLayoutPositions(request.positions)
      )
    }
    return request.type === 'project.open' && typeof request.path === 'string' && request.path.length > 0
  }

  function attachPort(nextPort: HostPort): void {
    port = nextPort
    port.on('message', (event) => {
      const data = event.data as { type?: string; request?: unknown }
      if (data?.type !== HOST_MESSAGE.request || !isHostRequest(data.request)) {
        return
      }
      const request = data.request
      if (
        request.type === 'project.open' ||
        request.type === 'project.close' ||
        request.type === 'project.get' ||
        request.type === 'graph.get' ||
        request.type === 'layout.get' ||
        request.type === 'layout.set' ||
        request.type === 'agent-run.start' ||
        request.type === 'agent-run.stop' ||
        request.type === 'agent-run.list' ||
        request.type === 'agent-run.accept' ||
        request.type === 'agent-run.discard'
      ) {
        enqueueProjectWork(() => handleRequest(request))
        return
      }
      void handleRequest(request)
    })
    port.start()
    try {
      publishRuns()
    } catch {
      // Listing recovered runs must not prevent the host from attaching.
    }
  }

  return {
    attachPort,
    handleRequest,
    notifyChanged: (root, paths) => notifyChanged(root, paths),
    stop: () => {
      clearInterval(heartbeatTimer)
      void closeWatcher()
    }
  }
}
