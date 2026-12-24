import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import {
  EMPTY_CAPABILITIES,
  capabilityAllows,
  isAbsoluteAdapterCwd,
  isAdapterProvider,
  isPermissionDecision,
  isPermissionMode,
  isVendorProvider,
  type AdapterDescriptor,
  type AdapterEvent,
  type AdapterProvider,
  type AdapterResumeRequest,
  type AdapterStartRequest,
  type PermissionDecision,
  type PermissionMode
} from '../../shared/adapters'
import { createFakeAdapter } from './fake'
import { loadProjectInstructions } from './instructions'
import { detectVendorLogin } from './login'
import type { AdapterSessionHandle, AgentAdapter, CommandRunner } from './types'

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
  onEvent: (listener: (event: AdapterEvent) => void) => void
  noteProjectChanged: (paths: string[]) => void
  startedSessionCount: () => number
  close: () => void
}

type SessionRecord = {
  provider: AdapterProvider
  cwd: string
  permissionMode: PermissionMode
  model: string | undefined
}

type LiveSession = SessionRecord & {
  handle: AdapterSessionHandle
}

function directoryExists(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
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

  function emit(event: AdapterEvent): void {
    for (const listener of listeners) {
      listener(event)
    }
    if (event.type === 'session.ended') {
      sessions.delete(event.sessionId)
    }
  }

  async function describe(provider: AdapterProvider): Promise<AdapterDescriptor> {
    const adapter = adapters.get(provider)
    const login = isVendorProvider(provider)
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

    const sessionId = resumeSessionId ?? randomUUID()
    const context = {
      sessionId,
      cwd: record.cwd,
      prompt,
      permissionMode: record.permissionMode,
      model: record.model ?? adapter.capabilities().models[0]?.id ?? null,
      instructions: loadProjectInstructions(record.cwd),
      emit
    }

    try {
      started += 1
      records.set(sessionId, record)
      emit({ type: 'session.started', sessionId, provider: record.provider, cwd: record.cwd })
      const handle = resumeSessionId ? await adapter.resume(context) : await adapter.start(context)
      sessions.set(sessionId, { ...record, handle })
      return { ok: true, sessionId }
    } catch (error) {
      sessions.delete(sessionId)
      emit({
        type: 'session.ended',
        sessionId,
        reason: 'error',
        error: error instanceof Error ? error.message : 'The adapter could not start.'
      })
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
          permissionMode: request.permissionMode,
          model: request.model
        },
        request.prompt
      ),
    resume: async (request) => {
      if (sessions.has(request.sessionId)) {
        return { ok: false, error: 'That session is already running.' }
      }
      const record = records.get(request.sessionId)
      if (!record) {
        return { ok: false, error: 'That session cannot be resumed.' }
      }
      return begin(record, request.prompt, request.sessionId)
    },
    cancel: (sessionId) => {
      const live = sessions.get(sessionId)
      if (!live) {
        return { ok: false, error: 'That session is not running.' }
      }
      live.handle.cancel()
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
    close: () => {
      for (const live of sessions.values()) {
        live.handle.cancel()
      }
      sessions.clear()
    }
  }
}
