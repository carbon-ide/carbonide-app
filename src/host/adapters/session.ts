import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import {
  EMPTY_CAPABILITIES,
  capabilityAllows,
  isAbsoluteAdapterCwd,
  isAdapterProvider,
  isPermissionDecision,
  isPermissionMode,
  isVendorProvider,
  type AdapterAttachment,
  type AdapterDescriptor,
  type AdapterEffort,
  type AdapterEvent,
  type AdapterMcpServers,
  type AdapterProvider,
  type AdapterResumeRequest,
  type AdapterRewindResult,
  type AdapterStartRequest,
  type PermissionDecision,
  type PermissionMode
} from '../../shared/adapters'
import { createFakeAdapter } from './fake'
import { loadProjectInstructions } from './instructions'
import { detectVendorLogin } from './login'
import type { AdapterSessionHandle, AgentAdapter, CommandRunner } from './types'

/** Longer than an adapter's own cancel grace, and shorter than the time the app gives the host to stop. */
const CLOSE_TIMEOUT_MS = 5000

export type SessionHost = {
  list: () => Promise<AdapterDescriptor[]>
  start: (request: AdapterStartRequest) => Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>
  resume: (request: AdapterResumeRequest) => Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>
  cancel: (sessionId: string) => { ok: true } | { ok: false; error: string }
  steer: (
    sessionId: string,
    prompt: string,
    attachments?: AdapterAttachment[]
  ) => { ok: true } | { ok: false; error: string }
  compact: (sessionId: string) => Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>
  rewind: (
    sessionId: string,
    checkpointId: string
  ) => Promise<({ ok: true } & AdapterRewindResult) | { ok: false; error: string }>
  answerPermission: (
    sessionId: string,
    requestId: string,
    decision: PermissionDecision
  ) => { ok: true } | { ok: false; error: string }
  answerQuestion: (
    sessionId: string,
    requestId: string,
    answer: string
  ) => { ok: true } | { ok: false; error: string }
  onEvent: (listener: (event: AdapterEvent) => void) => void
  noteProjectChanged: (paths: string[]) => void
  startedSessionCount: () => number
  /** Cancels every session and lets a rewind finish. Resolves when all are done, or after a few seconds if one is not. */
  close: () => Promise<void>
  stopSessionsIn: (root: string) => void
  nextRunId: () => number
  stopSessionsStartedIn: (marker: number, attemptedRoot: string, keptRoot: string | null) => void
}

type SessionRecord = {
  provider: AdapterProvider
  cwd: string
  canonicalCwd: string
  permissionMode: PermissionMode
  model: string | undefined
  effort?: AdapterEffort
  mcpServers?: AdapterMcpServers
  trustProject?: boolean
}

type Turn = {
  prompt: string
  attachments?: AdapterAttachment[]
  plan?: boolean
  compact?: boolean
}

type LiveSession = SessionRecord & {
  runId: number
  canonicalCwd: string
  handle: AdapterSessionHandle | null
  cancelRequested: boolean
  pendingPermission: string | null
  pendingQuestion: string | null
}

function directoryExists(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function resolvedPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function canonicalDirectory(path: string): string {
  return resolvedPath(path)
}

function cwdBelongsTo(root: string, cwd: string): boolean {
  const contained = relative(resolvedPath(root), cwd)
  return contained === '' || (contained !== '..' && !contained.startsWith(`..${sep}`) && !isAbsolute(contained))
}

function stopLiveSessions(
  sessions: Map<string, LiveSession>,
  match: (live: LiveSession) => boolean
): void {
  for (const live of sessions.values()) {
    if (!match(live)) {
      continue
    }
    live.cancelRequested = true
    live.handle?.cancel()
  }
}

export function createSessionHost(
  options: {
    adapters?: AgentAdapter[]
    env?: NodeJS.ProcessEnv
    run?: CommandRunner
  } = {}
): SessionHost {
  const adapters = new Map<AdapterProvider, AgentAdapter>()
  for (const adapter of options.adapters ?? [createFakeAdapter()]) {
    adapters.set(adapter.provider, adapter)
  }

  const sessions = new Map<string, LiveSession>()
  const records = new Map<string, SessionRecord>()
  const rewinding = new Set<string>()
  const listeners = new Set<(event: AdapterEvent) => void>()
  const idleWaiters = new Set<() => void>()
  let started = 0
  let nextRunId = 1

  function isIdle(): boolean {
    return sessions.size === 0 && rewinding.size === 0
  }

  function notifyIdle(): void {
    if (isIdle()) {
      for (const resolve of idleWaiters) {
        resolve()
      }
      idleWaiters.clear()
    }
  }

  function release(sessionId: string): void {
    sessions.delete(sessionId)
    notifyIdle()
  }

  function publish(event: AdapterEvent): void {
    for (const listener of listeners) {
      listener(event)
    }
  }

  async function prepare(adapter: AgentAdapter | undefined, refresh: boolean): Promise<string | null> {
    try {
      await adapter?.prepare?.({ refresh })
      return null
    } catch (error) {
      return error instanceof Error ? error.message : 'The adapter is not available.'
    }
  }

  /** The reason the adapter's own capabilities rule this turn out, or null when it may run. */
  function unsupported(
    adapter: AgentAdapter,
    record: SessionRecord,
    turn: Turn,
    resuming: boolean
  ): string | null {
    const capabilities = adapter.capabilities()
    if (!isPermissionMode(record.permissionMode) || !capabilityAllows(capabilities, record.permissionMode)) {
      return 'That permission mode is not available for this adapter.'
    }
    if (resuming && !capabilities.resume) {
      return 'This adapter cannot resume a session.'
    }
    if (turn.compact && (!capabilities.compact || !adapter.compact)) {
      return 'This adapter cannot compact a session.'
    }
    if (turn.plan && !capabilities.plans) {
      return 'This adapter cannot plan first.'
    }
    if (turn.attachments?.length && !capabilities.attachments) {
      return 'This adapter cannot take attachments.'
    }
    if (record.mcpServers && Object.keys(record.mcpServers).length > 0 && !capabilities.mcpServers) {
      return 'This adapter cannot use session MCP servers.'
    }
    if (record.effort) {
      const { effort, model } = record
      // With no model named, the vendor's own configuration picks one the host cannot see, so any model may match.
      const candidates = model ? capabilities.models.filter((entry) => entry.id === model) : capabilities.models
      if (!candidates.some((entry) => entry.efforts?.includes(effort))) {
        return model
          ? 'That effort level is not available for this model.'
          : 'That effort level is not available for this adapter.'
      }
    }
    return null
  }

  async function describe(provider: AdapterProvider): Promise<AdapterDescriptor> {
    const adapter = adapters.get(provider)
    const [login, unavailable] = await Promise.all([
      adapter?.login
        ? adapter.login()
        : isVendorProvider(provider)
          ? detectVendorLogin(provider, { env: options.env, run: options.run })
          : null,
      prepare(adapter, true)
    ])
    if (!adapter || unavailable) {
      return {
        provider,
        available: false,
        capabilities: EMPTY_CAPABILITIES,
        login
      }
    }
    return {
      provider,
      available: true,
      capabilities: adapter.capabilities(),
      login
    }
  }

  async function begin(
    record: SessionRecord,
    turn: Turn,
    resumeSessionId?: string
  ): Promise<{ ok: true; sessionId: string } | { ok: false; error: string }> {
    if (!isAdapterProvider(record.provider)) {
      return { ok: false, error: 'Choose a supported adapter.' }
    }
    const adapter = adapters.get(record.provider)
    if (!adapter) {
      return { ok: false, error: 'That adapter is not available yet.' }
    }
    if (!isAbsoluteAdapterCwd(record.cwd) || !directoryExists(record.cwd)) {
      return { ok: false, error: 'The adapter needs an existing run worktree.' }
    }
    const canonicalCwd = canonicalDirectory(record.cwd)
    if (resumeSessionId && record.canonicalCwd !== canonicalCwd) {
      return { ok: false, error: 'That session worktree changed.' }
    }
    const resuming = resumeSessionId !== undefined
    if (!adapter.prepare) {
      const reason = unsupported(adapter, record, turn, resuming)
      if (reason) {
        return { ok: false, error: reason }
      }
    }
    if (typeof turn.prompt !== 'string' || turn.prompt.trim().length === 0) {
      return { ok: false, error: 'Send a prompt before starting the adapter.' }
    }

    const sessionId = resumeSessionId ?? randomUUID()
    if (sessions.has(sessionId)) {
      return { ok: false, error: 'That session is already running.' }
    }
    if (rewinding.has(sessionId)) {
      return { ok: false, error: 'That session is being rewound.' }
    }

    const runId = nextRunId
    nextRunId += 1
    const live: LiveSession = {
      ...record,
      canonicalCwd,
      runId,
      handle: null,
      cancelRequested: false,
      pendingPermission: null,
      pendingQuestion: null
    }
    sessions.set(sessionId, live)
    if (adapter.prepare) {
      // The run is already registered, so closing the project while the vendor answers still stops it.
      const reason = (await prepare(adapter, false)) ?? unsupported(adapter, record, turn, resuming)
      if (reason || live.cancelRequested) {
        release(sessionId)
        return { ok: false, error: reason ?? 'The session was cancelled before it started.' }
      }
    }
    records.set(sessionId, { ...record, canonicalCwd })

    const emitRun = (event: AdapterEvent): void => {
      const current = sessions.get(event.sessionId)
      if (!current || current.runId !== runId) {
        return
      }
      if (event.type === 'permission') {
        current.pendingPermission = event.requestId
      }
      if (event.type === 'question') {
        current.pendingQuestion = event.requestId
      }
      if (event.type === 'request.withdrawn') {
        if (current.pendingPermission === event.requestId) {
          current.pendingPermission = null
        }
        if (current.pendingQuestion === event.requestId) {
          current.pendingQuestion = null
        }
      }
      if (event.type === 'session.ended') {
        release(event.sessionId)
      }
      publish(event)
    }

    const context = {
      sessionId,
      cwd: record.cwd,
      prompt: turn.prompt,
      attachments: turn.attachments,
      plan: turn.plan,
      effort: record.effort,
      mcpServers: record.mcpServers,
      trustProject: record.trustProject,
      permissionMode: record.permissionMode,
      model: record.model ?? null,
      instructions: loadProjectInstructions(record.cwd),
      emit: emitRun
    }

    try {
      started += 1
      emitRun({ type: 'session.started', sessionId, provider: record.provider, cwd: record.cwd })
      const handle =
        turn.compact && adapter.compact
          ? await adapter.compact(context)
          : resuming
            ? await adapter.resume(context)
            : await adapter.start(context)
      const current = sessions.get(sessionId)
      if (!current || current.runId !== runId) {
        handle.cancel()
        return { ok: true, sessionId }
      }
      current.handle = handle
      if (current.cancelRequested) {
        handle.cancel()
      }
      return { ok: true, sessionId }
    } catch (error) {
      const current = sessions.get(sessionId)
      if (current && current.runId === runId) {
        release(sessionId)
        publish({
          type: 'session.ended',
          sessionId,
          reason: 'error',
          error: error instanceof Error ? error.message : 'The adapter could not start.'
        })
      }
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'The adapter could not start.'
      }
    }
  }

  return {
    list: async () => {
      const providers: AdapterProvider[] = ['claude', 'codex', 'cursor', 'fake']
      return Promise.all(providers.map((provider) => describe(provider)))
    },
    start: (request) =>
      begin(
        {
          provider: request.provider,
          cwd: request.cwd,
          canonicalCwd: request.cwd,
          permissionMode: request.permissionMode,
          model: request.model,
          effort: request.effort,
          mcpServers: request.mcpServers,
          trustProject: request.trustProject
        },
        { prompt: request.prompt, attachments: request.attachments, plan: request.plan }
      ),
    resume: async (request) => {
      if (sessions.has(request.sessionId)) {
        return { ok: false, error: 'That session is already running.' }
      }
      const record = records.get(request.sessionId)
      if (!record) {
        return { ok: false, error: 'That session cannot be resumed.' }
      }
      return begin(
        record,
        { prompt: request.prompt, attachments: request.attachments, plan: request.plan },
        request.sessionId
      )
    },
    compact: async (sessionId) => {
      if (sessions.has(sessionId)) {
        return { ok: false, error: 'Wait for the session to finish before compacting it.' }
      }
      const record = records.get(sessionId)
      if (!record) {
        return { ok: false, error: 'That session cannot be compacted.' }
      }
      return begin(record, { prompt: '/compact', compact: true }, sessionId)
    },
    rewind: async (sessionId, checkpointId) => {
      if (sessions.has(sessionId) || rewinding.has(sessionId)) {
        return { ok: false, error: 'Wait for the session to finish before rewinding it.' }
      }
      const record = records.get(sessionId)
      const adapter = record && adapters.get(record.provider)
      if (!record || !adapter?.rewind || !adapter.capabilities().rewind) {
        return { ok: false, error: 'That session cannot be rewound.' }
      }
      if (!directoryExists(record.cwd) || canonicalDirectory(record.cwd) !== record.canonicalCwd) {
        return { ok: false, error: 'That session worktree changed.' }
      }
      rewinding.add(sessionId)
      try {
        return { ok: true, ...(await adapter.rewind({ sessionId, cwd: record.cwd, checkpointId })) }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'The session could not be rewound.'
        }
      } finally {
        rewinding.delete(sessionId)
        notifyIdle()
      }
    },
    steer: (sessionId, prompt, attachments = []) => {
      const live = sessions.get(sessionId)
      if (!live?.handle || live.cancelRequested) {
        return { ok: false, error: 'That session is not running.' }
      }
      const capabilities = adapters.get(live.provider)?.capabilities()
      if (!live.handle.steer || !capabilities?.steer) {
        return { ok: false, error: 'This adapter cannot be steered while it runs.' }
      }
      if (attachments.length > 0 && !capabilities.attachments) {
        return { ok: false, error: 'This adapter cannot take attachments.' }
      }
      if (typeof prompt !== 'string' || prompt.trim().length === 0) {
        return { ok: false, error: 'Send a prompt to steer the session.' }
      }
      try {
        live.handle.steer(prompt, attachments)
        return { ok: true }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'The session could not be steered.'
        }
      }
    },
    cancel: (sessionId) => {
      const live = sessions.get(sessionId)
      if (!live) {
        return { ok: false, error: 'That session is not running.' }
      }
      live.cancelRequested = true
      live.handle?.cancel()
      return { ok: true }
    },
    answerPermission: (sessionId, requestId, decision) => {
      const live = sessions.get(sessionId)
      if (!live) {
        return { ok: false, error: 'That session is not running.' }
      }
      if (!isPermissionDecision(decision)) {
        return { ok: false, error: 'Permission answers must be allow or deny.' }
      }
      if (!live.handle || live.pendingPermission !== requestId) {
        return { ok: false, error: 'That permission request is not waiting for an answer.' }
      }
      live.pendingPermission = null
      live.handle.answerPermission(requestId, decision)
      return { ok: true }
    },
    answerQuestion: (sessionId, requestId, answer) => {
      const live = sessions.get(sessionId)
      if (!live) {
        return { ok: false, error: 'That session is not running.' }
      }
      if (typeof answer !== 'string') {
        return { ok: false, error: 'Question answers must be text.' }
      }
      if (!live.handle || live.pendingQuestion !== requestId) {
        return { ok: false, error: 'That question is not waiting for an answer.' }
      }
      live.pendingQuestion = null
      live.handle.answerQuestion(requestId, answer)
      return { ok: true }
    },
    onEvent: (listener) => {
      listeners.add(listener)
    },
    noteProjectChanged: () => {
      // After git or any other project change, Carbonide marks files and starts no session.
    },
    startedSessionCount: () => started,
    close: async () => {
      stopLiveSessions(sessions, () => true)
      if (isIdle()) {
        return
      }
      await new Promise<void>((resolve) => {
        const finish = (): void => {
          clearTimeout(timer)
          idleWaiters.delete(finish)
          resolve()
        }
        const timer = setTimeout(finish, CLOSE_TIMEOUT_MS)
        idleWaiters.add(finish)
      })
    },
    stopSessionsIn: (root) => {
      stopLiveSessions(sessions, (live) => cwdBelongsTo(root, live.canonicalCwd))
    },
    nextRunId: () => nextRunId,
    stopSessionsStartedIn: (marker, attemptedRoot, keptRoot) => {
      stopLiveSessions(sessions, (live) => {
        if (live.runId < marker || !cwdBelongsTo(attemptedRoot, live.canonicalCwd)) {
          return false
        }
        return !keptRoot || !cwdBelongsTo(keptRoot, live.canonicalCwd)
      })
    }
  }
}
