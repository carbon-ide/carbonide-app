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
  type AdapterEvent,
  type AdapterMcpServers,
  type AdapterProvider,
  type AdapterResumeRequest,
  type AdapterStartRequest,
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
  steer: (sessionId: string, text: string) => Promise<SteerResult>
  onEvent: (listener: (event: AdapterEvent) => void) => void
  noteProjectChanged: (paths: string[]) => void
  startedSessionCount: () => number
  close: () => void
  /**
   * Cancels every session that works in one of the folders and waits for it to end. Returns false if one is
   * still running after `timeoutMs`. Sessions from `startedBefore` on are left alone.
   */
  stopSessionsIn: (roots: string[], options: { timeoutMs: number; startedBefore?: number }) => Promise<boolean>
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
  const listeners = new Set<(event: AdapterEvent) => void>()
  /** Called after a session is added or has ended. */
  const watchers = new Set<() => void>()
  let started = 0
  let nextRunId = 1

  function sessionsChanged(): void {
    for (const watcher of [...watchers]) {
      watcher()
    }
  }

  function stopSessionsIn(
    roots: string[],
    { timeoutMs, startedBefore = Infinity }: { timeoutMs: number; startedBefore?: number }
  ): Promise<boolean> {
    const matches = (live: LiveSession): boolean =>
      live.runId < startedBefore && roots.some((root) => cwdBelongsTo(root, live.canonicalCwd))
    return new Promise((resolve) => {
      const finish = (ended: boolean): void => {
        clearTimeout(timer)
        watchers.delete(check)
        resolve(ended)
      }
      const check = (): void => {
        // A session that starts while this waits is cancelled too.
        stopLiveSessions(sessions, (live) => !live.cancelRequested && matches(live))
        if (![...sessions.values()].some(matches)) {
          finish(true)
        }
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      watchers.add(check)
      check()
    })
  }

  function publish(event: AdapterEvent): void {
    for (const listener of listeners) {
      listener(event)
    }
  }

  async function describe(provider: AdapterProvider): Promise<AdapterDescriptor> {
    const adapter = adapters.get(provider)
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
    attachments: AdapterAttachment[] | undefined,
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
    if (attachments?.length && !adapter.capabilities().attachments) {
      return { ok: false, error: 'This adapter does not support attachments.' }
    }
    if (Object.keys(record.mcpServers ?? {}).length > 0 && !adapter.capabilities().mcpServers) {
      return { ok: false, error: 'This adapter does not support session MCP servers.' }
    }

    const sessionId = resumeSessionId ?? randomUUID()
    if (sessions.has(sessionId)) {
      return { ok: false, error: 'That session is already running.' }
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
    records.set(sessionId, { ...record, canonicalCwd })
    sessionsChanged()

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
      if (event.type === 'session.ended') {
        sessions.delete(event.sessionId)
        sessionsChanged()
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
      attachments,
      mcpServers: record.mcpServers,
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
        sessionsChanged()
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
          mcpServers: request.mcpServers
        },
        request.prompt,
        request.attachments
      ),
    resume: async (request) => {
      if (sessions.has(request.sessionId)) {
        return { ok: false, error: 'That session is already running.' }
      }
      const record = records.get(request.sessionId)
      if (!record) {
        return { ok: false, error: 'That session cannot be resumed.' }
      }
      return begin(record, request.prompt, request.attachments, request.sessionId)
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
    steer: async (sessionId, text) => {
      const live = sessions.get(sessionId)
      if (!live) {
        return { ok: false, error: 'That session is not running.' }
      }
      if (typeof text !== 'string' || text.trim().length === 0) {
        return { ok: false, error: 'Send a message to steer the session.' }
      }
      if (!adapters.get(live.provider)?.capabilities().steer) {
        return { ok: false, error: 'This adapter does not support steering a running session.' }
      }
      if (!live.handle?.steer) {
        return { ok: false, error: 'That session cannot be steered yet.' }
      }
      return live.handle.steer(text)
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
    stopSessionsIn,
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
