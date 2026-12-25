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
  mcpHeadersStayPrivate,
  type AdapterAttachment,
  type AdapterCapabilities,
  type AdapterControl,
  type AdapterDescriptor,
  type AdapterEvent,
  type AdapterMcpServers,
  type AdapterProvider,
  type AdapterResumeRequest,
  type AdapterStartRequest,
  type AdapterTurnOptions,
  type PermissionDecision,
  type PermissionMode
} from '../../shared/adapters'
import { createFakeAdapter } from './fake'
import { loadProjectInstructions } from './instructions'
import { detectVendorLogin } from './login'
import type { AdapterSessionHandle, AgentAdapter, CommandRunner, SteerResult } from './types'

export type SessionHost = {
  list: () => Promise<AdapterDescriptor[]>
  start: (request: AdapterStartRequest) => Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>
  resume: (request: AdapterResumeRequest) => Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>
  control: (sessionId: string, control: AdapterControl) => Promise<{ ok: true } | { ok: false; error: string }>
  cancel: (sessionId: string) => { ok: true } | { ok: false; error: string }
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
  steer: (sessionId: string, text: string, attachments?: AdapterAttachment[]) => Promise<SteerResult>
  onEvent: (listener: (event: AdapterEvent) => void) => void
  noteProjectChanged: (paths: string[]) => void
  startedSessionCount: () => number
  close: () => void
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
  mcpServers: AdapterMcpServers | undefined
}

type LiveSession = SessionRecord & {
  runId: number
  canonicalCwd: string
  handle: AdapterSessionHandle | null
  cancelRequested: boolean
  controller: AbortController
  pendingPermissions: Set<string>
  pendingQuestions: Set<string>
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

function liveSession(record: SessionRecord, runId: number): LiveSession {
  return {
    ...record,
    runId,
    handle: null,
    cancelRequested: false,
    controller: new AbortController(),
    pendingPermissions: new Set(),
    pendingQuestions: new Set()
  }
}

function cancelLive(live: LiveSession): void {
  live.cancelRequested = true
  live.controller.abort()
  live.handle?.cancel()
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

const ATTACHMENTS_UNSUPPORTED = 'This adapter does not support attachments.'

function unsupportedOption(
  capabilities: AdapterCapabilities,
  turn: AdapterTurnOptions,
  mcpServers: AdapterMcpServers = {}
): string | null {
  if (turn.effort !== undefined && !capabilities.effort) {
    return 'This adapter cannot change effort.'
  }
  if (turn.attachments?.length && !capabilities.attachments) {
    return ATTACHMENTS_UNSUPPORTED
  }
  if (turn.plan && !capabilities.plans) {
    return 'This adapter cannot plan.'
  }
  if (turn.goal !== undefined && !capabilities.goals) {
    return 'This adapter cannot follow a goal.'
  }
  const servers = Object.entries(mcpServers)
  if (servers.length > 0 && !capabilities.mcpServers) {
    return 'This adapter does not support session MCP servers.'
  }
  const exposed = servers.find(([, server]) => !mcpHeadersStayPrivate(server))
  if (exposed) {
    return `The MCP server "${exposed[0]}" sends headers, so its URL must use https.`
  }
  return null
}

function stopLiveSessions(
  sessions: Map<string, LiveSession>,
  match: (live: LiveSession) => boolean
): void {
  for (const live of sessions.values()) {
    if (!match(live)) {
      continue
    }
    cancelLive(live)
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
  const listeners = new Set<(event: AdapterEvent) => void>()
  let started = 0
  let nextRunId = 1

  function publish(event: AdapterEvent): void {
    for (const listener of listeners) {
      listener(event)
    }
  }

  async function describe(provider: AdapterProvider): Promise<AdapterDescriptor> {
    const adapter = adapters.get(provider)
    if (adapter?.probe) {
      return { provider, ...(await adapter.probe()) }
    }
    const login = adapter?.login
      ? await adapter.login()
      : isVendorProvider(provider)
        ? await detectVendorLogin(provider, { env: options.env, run: options.run })
        : null
    if (!adapter) {
      return {
        provider,
        available: false,
        capabilities: EMPTY_CAPABILITIES,
        login
      }
    }
    if (login?.state === 'ready') {
      // A failed model lookup must not hide the adapter. It keeps the models it already knew.
      await adapter.refreshModels?.().catch(() => undefined)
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
    prompt: string,
    turn: AdapterTurnOptions,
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
    if (
      !isPermissionMode(record.permissionMode) ||
      !capabilityAllows(adapter.capabilities(), record.permissionMode)
    ) {
      return { ok: false, error: 'That permission mode is not available for this adapter.' }
    }
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      return { ok: false, error: 'Send a prompt before starting the adapter.' }
    }
    if (resumeSessionId && !adapter.capabilities().resume) {
      return { ok: false, error: 'This adapter cannot resume a session.' }
    }
    const unsupported = unsupportedOption(adapter.capabilities(), turn, record.mcpServers)
    if (unsupported) {
      return { ok: false, error: unsupported }
    }

    const sessionId = resumeSessionId ?? randomUUID()
    if (sessions.has(sessionId)) {
      return { ok: false, error: 'That session is already running.' }
    }

    const runId = nextRunId
    nextRunId += 1
    const live = liveSession({ ...record, canonicalCwd }, runId)
    sessions.set(sessionId, live)
    records.set(sessionId, { ...record, canonicalCwd })

    const emitRun = (event: AdapterEvent): void => {
      const current = sessions.get(event.sessionId)
      if (!current || current.runId !== runId) {
        return
      }
      if (event.type === 'permission') {
        current.pendingPermissions.add(event.requestId)
      }
      if (event.type === 'question') {
        current.pendingQuestions.add(event.requestId)
      }
      if (event.type === 'request.resolved') {
        current.pendingPermissions.delete(event.requestId)
        current.pendingQuestions.delete(event.requestId)
      }
      if (event.type === 'session.ended') {
        sessions.delete(event.sessionId)
      }
      publish(event)
    }

    const context = {
      sessionId,
      cwd: record.cwd,
      prompt,
      permissionMode: record.permissionMode,
      model: record.model ?? adapter.capabilities().models[0]?.id ?? null,
      instructions: loadProjectInstructions(record.cwd),
      effort: turn.effort,
      attachments: turn.attachments,
      plan: turn.plan,
      goal: turn.goal,
      mcpServers: record.mcpServers,
      signal: live.controller.signal,
      emit: emitRun
    }

    try {
      started += 1
      emitRun({ type: 'session.started', sessionId, provider: record.provider, cwd: record.cwd })
      const handle = resumeSessionId ? await adapter.resume(context) : await adapter.start(context)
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
        sessions.delete(sessionId)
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

  async function runControl(
    sessionId: string,
    control: AdapterControl
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const record = records.get(sessionId)
    const adapter = record && adapters.get(record.provider)
    if (!record || !adapter) {
      return { ok: false, error: 'That session cannot be changed.' }
    }
    const capabilities = adapter.capabilities()
    const supported = {
      compact: capabilities.compact,
      rewind: capabilities.rewind,
      goal: capabilities.goals
    }
    if (!supported[control.type]) {
      return { ok: false, error: 'This adapter does not support that action.' }
    }

    const running = sessions.get(sessionId)
    if (running) {
      if (control.type !== 'goal' || !running.handle?.setGoal) {
        return { ok: false, error: 'Wait for the current turn to finish first.' }
      }
      try {
        await running.handle.setGoal(control.objective)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: errorMessage(error, 'The goal could not be changed.') }
      }
    }
    if (!adapter.control) {
      return { ok: false, error: 'This adapter does not support that action.' }
    }
    if (!directoryExists(record.cwd) || canonicalDirectory(record.cwd) !== record.canonicalCwd) {
      return { ok: false, error: 'That session worktree changed.' }
    }

    // Registering the work blocks a second turn, and lets a project close stop it.
    const live = liveSession(record, nextRunId)
    nextRunId += 1
    sessions.set(sessionId, live)
    try {
      await adapter.control(
        { sessionId, cwd: record.cwd, signal: live.controller.signal, emit: publish },
        control
      )
      return { ok: true }
    } catch (error) {
      return { ok: false, error: errorMessage(error, 'The session could not be changed.') }
    } finally {
      sessions.delete(sessionId)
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
          mcpServers: request.mcpServers
        },
        request.prompt,
        request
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
        { ...record, model: request.model ?? record.model },
        request.prompt,
        request,
        request.sessionId
      )
    },
    control: runControl,
    cancel: (sessionId) => {
      const live = sessions.get(sessionId)
      if (!live) {
        return { ok: false, error: 'That session is not running.' }
      }
      cancelLive(live)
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
      if (!live.handle || !live.pendingPermissions.has(requestId)) {
        return { ok: false, error: 'That permission request is not waiting for an answer.' }
      }
      live.pendingPermissions.delete(requestId)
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
      if (!live.handle || !live.pendingQuestions.has(requestId)) {
        return { ok: false, error: 'That question is not waiting for an answer.' }
      }
      live.pendingQuestions.delete(requestId)
      live.handle.answerQuestion(requestId, answer)
      return { ok: true }
    },
    steer: async (sessionId, text, attachments = []) => {
      const live = sessions.get(sessionId)
      if (!live) {
        return { ok: false, error: 'That session is not running.' }
      }
      if (typeof text !== 'string' || text.trim().length === 0) {
        return { ok: false, error: 'Send a message to steer the session.' }
      }
      const capabilities = adapters.get(live.provider)?.capabilities()
      if (!capabilities?.steer) {
        return { ok: false, error: 'This adapter does not support steering a running session.' }
      }
      if (attachments.length > 0 && !capabilities.attachments) {
        return { ok: false, error: ATTACHMENTS_UNSUPPORTED }
      }
      if (!live.handle?.steer) {
        return { ok: false, error: 'That session cannot be steered yet.' }
      }
      try {
        return await live.handle.steer(text, attachments)
      } catch (error) {
        return { ok: false, error: errorMessage(error, 'The adapter could not be steered.') }
      }
    },
    onEvent: (listener) => {
      listeners.add(listener)
    },
    noteProjectChanged: () => {
      // After git or any other project change, Carbonide marks files and starts no session.
    },
    startedSessionCount: () => started,
    close: () => {
      stopLiveSessions(sessions, () => true)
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
