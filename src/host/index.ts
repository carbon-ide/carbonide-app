import { randomUUID } from 'node:crypto'
import {
  HOST_MESSAGE,
  isAdapterHostRequest,
  isLayoutPositions,
  type GraphSnapshot,
  type HeartbeatPayload,
  type HostEvent,
  type HostRequest,
  type HostResponse
} from '../shared/ipc'
import { LAYOUT_VERSION, type LayoutFile } from '../shared/graph'
import { FAKE_CAPABILITIES } from '../shared/adapters'
import { createChildAdapter } from './adapters/child'
import { createFakeAdapter } from './adapters/fake'
import { handleAdapterRequest } from './adapters/requests'
import { createSessionHost } from './adapters/session'
import { loadProject } from './graph/load'
import { readLayout, writeLayoutCanvas } from './layout'
import { inspectNextProject } from './project'
import { outgoingProjectRoot, shouldStopSessionsOnWatchFault } from './project-teardown'
import { watchProject, type ProjectWatcher } from './watch'

type HostPort = {
  on(event: 'message', listener: (event: { data: unknown }) => void): void
  start(): void
  postMessage(message: unknown): void
}

const HEARTBEAT_INTERVAL_MS = 1000
const WATCH_READY_TIMEOUT_MS = 4000
const EMPTY_LAYOUT: LayoutFile = { version: LAYOUT_VERSION, canvases: {} }

let count = 0
let currentRoot: string | null = null
let pendingOpenRoot: string | null = null
let deferredWatchFault: string | null = null
let watcher: ProjectWatcher | null = null
let port: HostPort | null = null
let projectQueue: Promise<void> = Promise.resolve()
let graphSnapshot: GraphSnapshot | null = null
let generation = 0
const hostId = randomUUID()
const harnessChildPath = process.env.CARBONIDE_HARNESS_CHILD
const sessions = createSessionHost({
  adapters: [
    harnessChildPath
      ? createChildAdapter({
          provider: 'fake',
          capabilities: FAKE_CAPABILITIES,
          modulePath: harnessChildPath
        })
      : createFakeAdapter()
  ]
})
sessions.onEvent((event) => {
  send({
    type: HOST_MESSAGE.event,
    event: { type: 'adapter.event', payload: event }
  })
})

function nowHeartbeat(): HeartbeatPayload {
  return { at: Date.now(), count }
}

function send(message: HostResponse | { type: typeof HOST_MESSAGE.event; event: HostEvent }): void {
  port?.postMessage(message)
}

function clearGraph(): void {
  graphSnapshot = null
}

function publishGraph(root: string, keepLastOnFailure: boolean): boolean {
  const loaded = loadProject(root)
  if (!loaded.ok) {
    if (!keepLastOnFailure) {
      clearGraph()
    }
    send({
      type: HOST_MESSAGE.event,
      event: { type: 'graph.failed', payload: { root, error: loaded.error } }
    })
    return false
  }
  generation += 1
  graphSnapshot = { root, generation, hostId, graph: loaded.graph, unreadable: loaded.unreadable }
  send({
    type: HOST_MESSAGE.event,
    event: { type: 'graph.updated', payload: graphSnapshot }
  })
  return true
}

async function closeWatcher(): Promise<void> {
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

  if (isAdapterHostRequest(request)) {
    send(await handleAdapterRequest(sessions, request))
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
      send({ id: request.id, type: 'layout.rejected', error: 'Open a project before saving layout.' })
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
    const releasedRoot = outgoingProjectRoot(currentRoot, null)
    await closeWatcher()
    if (releasedRoot) {
      sessions.stopSessionsIn(releasedRoot)
    }
    send({ id: request.id, type: 'project.closed' })
    return
  }

  const check = inspectNextProject(request.path)
  if (!check.ok) {
    send({ id: request.id, type: 'project.rejected', error: check.error })
    return
  }

  pendingOpenRoot = request.path
  deferredWatchFault = null
  try {
    let nextWatcher: ProjectWatcher
    try {
      nextWatcher = await startWatch(request.path)
    } catch (error) {
      const failedDuringOpen = deferredWatchFault
      if (failedDuringOpen) {
        await closeWatcher()
        sessions.stopSessionsIn(failedDuringOpen)
      }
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
      const lostRoot = outgoingProjectRoot(previousRoot, currentRoot)
      if (lostRoot) {
        sessions.stopSessionsIn(lostRoot)
      }
      send({
        id: request.id,
        type: 'project.rejected',
        error: 'The project could not be watched.'
      })
      return
    }
    const outgoing = outgoingProjectRoot(previousRoot, request.path)
    if (outgoing) {
      sessions.stopSessionsIn(outgoing)
    }
    currentRoot = request.path
    watcher = nextWatcher
    publishGraph(request.path, false)
    send({ id: request.id, type: 'project.opened', root: request.path })
  } finally {
    pendingOpenRoot = null
    deferredWatchFault = null
  }
}

async function startWatch(path: string): Promise<ProjectWatcher> {
  const nextWatcher = watchProject(
    path,
    (paths) => {
      if (watcher !== nextWatcher || currentRoot !== path) {
        return
      }
      send({
        type: HOST_MESSAGE.event,
        event: { type: 'project.changed', payload: { root: path, paths } }
      })
      publishGraph(path, true)
      sessions.noteProjectChanged(paths)
    },
    undefined,
    () => {
      if (watcher === nextWatcher) {
        const failedRoot = outgoingProjectRoot(currentRoot, null)
        if (failedRoot && !shouldStopSessionsOnWatchFault(failedRoot, pendingOpenRoot)) {
          deferredWatchFault = failedRoot
          return
        }
        void closeWatcher().then(() => {
          if (failedRoot) {
            sessions.stopSessionsIn(failedRoot)
          }
        })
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
    publishGraph(path, false)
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
  if (isAdapterHostRequest(request)) {
    return true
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

process.parentPort?.on('message', (event) => {
  const [nextPort] = event.ports
  if (nextPort) {
    attachPort(nextPort as HostPort)
  }
})

setInterval(() => {
  count += 1
  send({
    type: HOST_MESSAGE.event,
    event: { type: 'heartbeat', payload: nowHeartbeat() }
  })
}, HEARTBEAT_INTERVAL_MS)
