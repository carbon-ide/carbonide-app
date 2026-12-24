import { randomUUID } from 'node:crypto'
import {
  HOST_MESSAGE,
  isLayoutPositions,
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
}

const HEARTBEAT_INTERVAL_MS = 1000
const WATCH_READY_TIMEOUT_MS = 4000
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

  let count = 0
  let currentRoot: string | null = null
  let watcher: ProjectWatcher | null = null
  let port: HostPort | null = null
  let projectQueue: Promise<void> = Promise.resolve()
  let graphSnapshot: GraphSnapshot | null = null
  let generation = 0
  let loadSeq = 0
  let publishedSeq = 0
  let watchSeq = 0
  let reloadQueued = false
  let reloadLoop: Promise<void> | null = null
  let reloadRoot: string | null = null
  let reloadWatchSeq = 0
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

  function clearGraph(): void {
    graphSnapshot = null
  }

  function invalidateLoads(): void {
    loadSeq += 1
    reloadQueued = false
    watchSeq += 1
  }

  async function publishGraph(root: string, keepLastOnFailure: boolean): Promise<boolean> {
    const seq = ++loadSeq
    const owner = watchSeq
    const loaded = await load(root)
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
      send({
        type: HOST_MESSAGE.event,
        event: { type: 'graph.failed', payload: { root, error: loaded.error } }
      })
      return false
    }
    if (seq < publishedSeq) {
      return false
    }
    publishedSeq = seq
    generation += 1
    graphSnapshot = { root, generation, hostId, graph: loaded.graph, unreadable: loaded.unreadable }
    send({
      type: HOST_MESSAGE.event,
      event: { type: 'graph.updated', payload: graphSnapshot }
    })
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

  async function awaitReloadFor(root: string): Promise<void> {
    if (reloadLoop && reloadRoot === root && reloadWatchSeq === watchSeq) {
      await reloadLoop
    }
  }

  function watchStillOwns(root: string, expected: ProjectWatcher): boolean {
    return watcher === expected && currentRoot === root && !expected.failed()
  }

  async function runReloadLoop(root: string, owner: number): Promise<void> {
    while (reloadQueued && currentRoot === root && watchSeq === owner) {
      reloadQueued = false
      await publishGraph(root, true)
    }
  }

  async function closeWatcher(): Promise<void> {
    invalidateLoads()
    if (watcher) {
      await watcher.close()
      watcher = null
    }
    currentRoot = null
    clearGraph()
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

    const check = await detect(request.path)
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
    await publishGraph(request.path, false)
    await awaitReloadFor(request.path)
    if (!watchStillOwns(request.path, nextWatcher)) {
      if (watcher === nextWatcher) {
        await closeWatcher()
      }
      await restoreWatch(previousRoot)
      send({
        id: request.id,
        type: 'project.rejected',
        error: 'The project could not be watched.'
      })
      return
    }
    send({ id: request.id, type: 'project.opened', root: request.path })
  }

  async function startWatch(path: string): Promise<ProjectWatcher> {
    const nextWatcher = watch(
      path,
      (paths) => {
        notifyChanged(path, paths, nextWatcher)
      },
      undefined,
      () => {
        if (watcher === nextWatcher) {
          void closeWatcher()
        }
      }
    )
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
    if (watcher !== expectedWatcher || currentRoot !== path) {
      return
    }
    send({
      type: HOST_MESSAGE.event,
      event: { type: 'project.changed', payload: { root: path, paths } }
    })
    scheduleReload(path)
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
      await publishGraph(path, false)
      await awaitReloadFor(path)
      if (!watchStillOwns(path, restored)) {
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
      request.type === 'layout.get'
    ) {
      return true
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
        request.type === 'layout.set'
      ) {
        enqueueProjectWork(() => handleRequest(request))
        return
      }
      void handleRequest(request)
    })
    port.start()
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
