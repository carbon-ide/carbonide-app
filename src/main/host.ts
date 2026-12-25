import { MessageChannelMain, utilityProcess, type MessagePortMain, type UtilityProcess } from 'electron'
import { randomUUID } from 'node:crypto'
import {
  HOST_MESSAGE,
  isBriefSnapshot,
  isAgentRunList,
  isGraphFailedEvent,
  isGraphSnapshot,
  isHeartbeatPayload,
  isProjectChangedEvent,
  type BriefSnapshot,
  type AgentRunActionResult,
  type AgentRunList,
  type AgentRunStartResult,
  type GraphFailedEvent,
  type GraphSnapshot,
  type HeartbeatPayload,
  type HostEvent,
  type HostRequest,
  type HostResponse,
  type ProjectChangedEvent
} from '../shared/ipc'

export type HostChild = {
  postMessage: (message: unknown, transfer?: MessagePortMain[]) => void
  on: (event: 'exit', listener: (code: number) => void) => void
  kill: () => boolean
}

export type HostRuntime = {
  start: () => void
  /** Asks the host to end its agent sessions and exit, and kills it if it does not. Resolves when it is gone. */
  stop: () => Promise<void>
  heartbeat: () => Promise<HeartbeatPayload>
  /** `onLateOpen` runs if the Host finishes this open after the request timed out. */
  openProject: (
    path: string,
    onLateOpen?: (root: string) => void
  ) => Promise<{ ok: true; root: string } | { ok: false; error: string; code?: string }>
  getProject: () => Promise<string | null>
  onHeartbeat: (listener: (payload: HeartbeatPayload) => void) => void
  onProjectChanged: (listener: (event: ProjectChangedEvent) => void) => void
  getGraph: () => Promise<GraphSnapshot | null>
  onGraphUpdated: (listener: (snapshot: GraphSnapshot) => void) => void
  onGraphFailed: (listener: (event: GraphFailedEvent) => void) => void
  getBriefs: () => Promise<BriefSnapshot | null>
  onBriefsUpdated: (listener: (snapshot: BriefSnapshot) => void) => void
  startAgentRun: () => Promise<AgentRunStartResult>
  stopAgentRun: (runId: string) => Promise<AgentRunActionResult>
  listAgentRuns: () => Promise<AgentRunList>
  acceptAgentRun: (runId: string) => Promise<AgentRunActionResult>
  discardAgentRun: (runId: string) => Promise<AgentRunActionResult>
  onAgentRunsUpdated: (listener: (list: AgentRunList) => void) => void
}

type Pending = {
  resolve: (value: HostResponse) => void
  reject: (error: Error) => void
}

const REQUEST_TIMEOUT_MS = 5000
const GRAPH_TIMEOUT_MS = 30000
const AGENT_RUN_TIMEOUT_MS = 240000
const STOP_TIMEOUT_MS = 8000

export function createHostRuntime(options: {
  fork: () => HostChild
  createChannel?: () => { port1: MessagePortMain; port2: MessagePortMain }
}): HostRuntime {
  let child: HostChild | null = null
  let port: MessagePortMain | null = null
  let stopped = false
  let stopping: Promise<void> = Promise.resolve()
  let openRoot: string | null = null
  const pending = new Map<string, Pending>()
  /** Opens that timed out here but that the Host may still finish, by request id. */
  const lateOpens = new Map<string, (root: string) => void>()
  const heartbeatListeners = new Set<(payload: HeartbeatPayload) => void>()
  const changedListeners = new Set<(event: ProjectChangedEvent) => void>()
  const graphUpdatedListeners = new Set<(snapshot: GraphSnapshot) => void>()
  const graphFailedListeners = new Set<(event: GraphFailedEvent) => void>()
  const briefsUpdatedListeners = new Set<(snapshot: BriefSnapshot) => void>()
  const agentRunListeners = new Set<(list: AgentRunList) => void>()

  const createChannel =
    options.createChannel ??
    (() => {
      const channel = new MessageChannelMain()
      return { port1: channel.port1, port2: channel.port2 }
    })

  function rejectPending(error: Error): void {
    for (const waiter of pending.values()) {
      waiter.reject(error)
    }
    pending.clear()
    lateOpens.clear()
  }

  function handleHostMessage(message: unknown): void {
    if (!message || typeof message !== 'object') {
      return
    }

    const envelope = message as Record<string, unknown>
    if (envelope.type === HOST_MESSAGE.event) {
      const event = envelope.event as HostEvent | undefined
      if (event?.type === 'heartbeat' && isHeartbeatPayload(event.payload)) {
        for (const listener of heartbeatListeners) {
          listener(event.payload)
        }
      }
      if (event?.type === 'project.changed' && isProjectChangedEvent(event.payload)) {
        for (const listener of changedListeners) {
          listener(event.payload)
        }
      }
      if (event?.type === 'graph.updated' && isGraphSnapshot(event.payload)) {
        for (const listener of graphUpdatedListeners) {
          listener(event.payload)
        }
      }
      if (event?.type === 'graph.failed' && isGraphFailedEvent(event.payload)) {
        for (const listener of graphFailedListeners) {
          listener(event.payload)
        }
      }
      if (event?.type === 'briefs.updated' && isBriefSnapshot(event.payload)) {
        for (const listener of briefsUpdatedListeners) {
          listener(event.payload)
        }
      }
      if (event?.type === 'agent-run.updated' && isAgentRunList(event.payload)) {
        for (const listener of agentRunListeners) {
          listener(event.payload)
        }
      }
      return
    }

    if (typeof envelope.id === 'string') {
      const waiter = pending.get(envelope.id)
      if (waiter) {
        pending.delete(envelope.id)
        waiter.resolve(envelope as HostResponse)
        return
      }
      const finishLateOpen = lateOpens.get(envelope.id)
      if (finishLateOpen) {
        lateOpens.delete(envelope.id)
        const response = envelope as HostResponse
        // The Host answers opens in order, so a late reply never replaces a newer open.
        if (response.type === 'project.opened') {
          openRoot = response.root
          finishLateOpen(response.root)
        }
      }
    }
  }

  function spawn(): void {
    const nextChild = options.fork()
    const channel = createChannel()
    child = nextChild
    port = channel.port2
    port.on('message', (event) => {
      handleHostMessage(event.data)
    })
    port.start()
    nextChild.postMessage({ type: 'carbonide.host.port' }, [channel.port1])
    nextChild.on('exit', () => {
      if (child !== nextChild) {
        return
      }
      child = null
      port = null
      rejectPending(new Error('Host process exited'))
      if (!stopped) {
        spawn()
        const root = openRoot
        if (root) {
          void openProject(root).catch(() => {
            // openProject already syncs openRoot with the host when it can.
          })
        }
      }
    })
  }

  function timeoutFor(type: HostRequest['type']): number {
    if (type === 'project.open' || type === 'graph.get') {
      return GRAPH_TIMEOUT_MS
    }
    if (
      type === 'agent-run.start' ||
      type === 'agent-run.list' ||
      type === 'agent-run.accept' ||
      type === 'agent-run.discard' ||
      type === 'agent-run.stop'
    ) {
      return AGENT_RUN_TIMEOUT_MS
    }
    return REQUEST_TIMEOUT_MS
  }

  function request(payload: HostRequest): Promise<HostResponse> {
    if (!port) {
      return Promise.reject(new Error('Host process is not running'))
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(payload.id)
        reject(new Error('Host request timed out'))
      }, timeoutFor(payload.type))

      pending.set(payload.id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        }
      })

      port?.postMessage({ type: HOST_MESSAGE.request, request: payload })
    })
  }

  async function readProject(): Promise<string | null> {
    const response = await request({ id: randomUUID(), type: 'project.get' })
    return response.type === 'project.state' ? response.root : null
  }

  async function openProject(
    path: string,
    onLateOpen?: (root: string) => void
  ): Promise<{ ok: true; root: string } | { ok: false; error: string; code?: string }> {
    const id = randomUUID()
    try {
      const response = await request({
        id,
        type: 'project.open',
        path,
        deadline: Date.now() + GRAPH_TIMEOUT_MS
      })
      if (response.type === 'project.opened') {
        openRoot = response.root
        return { ok: true, root: response.root }
      }
      if (response.type === 'project.rejected') {
        try {
          openRoot = await readProject()
        } catch {
          // Keep the remembered root if the host cannot say what is still open.
        }
        return response.code
          ? { ok: false, error: response.error, code: response.code }
          : { ok: false, error: response.error }
      }
      return { ok: false, error: 'Host could not open the project' }
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'Host request timed out') {
        throw error
      }
      lateOpens.set(id, (root) => onLateOpen?.(root))
      try {
        openRoot = await readProject()
      } catch {
        // Keep the remembered root if the follow-up lookup also fails.
      }
      throw error
    }
  }

  return {
    start: () => {
      stopped = false
      if (!child) {
        spawn()
      }
    },
    stop: () => {
      stopped = true
      const ending = child
      child = null
      port = null
      rejectPending(new Error('Host process stopped'))
      if (ending) {
        stopping = new Promise((resolve) => {
          const timer = setTimeout(() => {
            ending.kill()
            resolve()
          }, STOP_TIMEOUT_MS)
          ending.on('exit', () => {
            clearTimeout(timer)
            resolve()
          })
          ending.postMessage({ type: HOST_MESSAGE.shutdown })
        })
      }
      return stopping
    },
    heartbeat: async () => {
      const response = await request({ id: randomUUID(), type: 'heartbeat' })
      if (response.type !== 'heartbeat') {
        throw new Error('Host heartbeat returned an unexpected response')
      }
      return response.payload
    },
    openProject,
    getProject: readProject,
    onHeartbeat: (listener) => {
      heartbeatListeners.add(listener)
    },
    onProjectChanged: (listener) => {
      changedListeners.add(listener)
    },
    getGraph: async () => {
      const response = await request({ id: randomUUID(), type: 'graph.get' })
      return response.type === 'graph.state' ? response.snapshot : null
    },
    onGraphUpdated: (listener) => {
      graphUpdatedListeners.add(listener)
    },
    onGraphFailed: (listener) => {
      graphFailedListeners.add(listener)
    },
    getBriefs: async () => {
      const response = await request({ id: randomUUID(), type: 'briefs.get' })
      return response.type === 'briefs.state' && isBriefSnapshot(response.snapshot) ? response.snapshot : null
    },
    onBriefsUpdated: (listener) => {
      briefsUpdatedListeners.add(listener)
    },
    startAgentRun: async () => {
      const response = await request({ id: randomUUID(), type: 'agent-run.start' })
      if (response.type === 'agent-run.started') {
        return { ok: true, run: response.run }
      }
      if (response.type === 'agent-run.rejected') {
        return { ok: false, error: response.error }
      }
      return { ok: false, error: 'The host could not start the agent run.' }
    },
    stopAgentRun: async (runId) => {
      const response = await request({ id: randomUUID(), type: 'agent-run.stop', runId })
      if (response.type === 'agent-run.updated') {
        return { ok: true, run: response.run }
      }
      if (response.type === 'agent-run.rejected') {
        return { ok: false, error: response.error }
      }
      return { ok: false, error: 'The host could not stop the agent run.' }
    },
    listAgentRuns: async () => {
      const response = await request({ id: randomUUID(), type: 'agent-run.list' })
      if (response.type === 'agent-run.state') {
        return { runs: response.runs }
      }
      return { runs: [] }
    },
    acceptAgentRun: async (runId) => {
      const response = await request({ id: randomUUID(), type: 'agent-run.accept', runId })
      if (response.type === 'agent-run.accepted') {
        return { ok: true, run: null }
      }
      if (response.type === 'agent-run.rejected') {
        return { ok: false, error: response.error }
      }
      return { ok: false, error: 'The host could not accept the agent run.' }
    },
    discardAgentRun: async (runId) => {
      const response = await request({ id: randomUUID(), type: 'agent-run.discard', runId })
      if (response.type === 'agent-run.discarded') {
        return { ok: true, run: null }
      }
      if (response.type === 'agent-run.rejected') {
        return { ok: false, error: response.error }
      }
      return { ok: false, error: 'The host could not discard the agent run.' }
    },
    onAgentRunsUpdated: (listener) => {
      agentRunListeners.add(listener)
    }
  }
}

export function forkUtilityHost(
  modulePath: string,
  runsDir?: string,
  env: NodeJS.ProcessEnv = process.env
): UtilityProcess {
  return utilityProcess.fork(modulePath, [], {
    serviceName: 'Carbonide Host',
    stdio: 'pipe',
    env: runsDir ? { ...env, CARBONIDE_AGENT_RUNS_DIR: runsDir } : env
  })
}
