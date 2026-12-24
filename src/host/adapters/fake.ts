import {
  FAKE_CAPABILITIES,
  type AdapterCapabilities,
  type PermissionDecision
} from '../../shared/adapters'
import type { AdapterSessionContext, AdapterSessionHandle, AgentAdapter } from './types'

type FakeSessionState = {
  cancelled: boolean
  cancelWaiters: Array<() => void>
  permission: { requestId: string; resolve: (decision: PermissionDecision) => void } | null
  question: { requestId: string; resolve: (answer: string) => void } | null
}

function onCancel(state: FakeSessionState): Promise<'cancelled'> {
  if (state.cancelled) {
    return Promise.resolve('cancelled')
  }
  return new Promise((resolve) => {
    state.cancelWaiters.push(() => resolve('cancelled'))
  })
}

function markCancelled(state: FakeSessionState): void {
  state.cancelled = true
  for (const waiter of state.cancelWaiters) {
    waiter()
  }
  state.cancelWaiters = []
}

async function runFakeTurn(
  context: AdapterSessionContext,
  state: FakeSessionState,
  turn: number
): Promise<void> {
  context.emit({
    type: 'text',
    sessionId: context.sessionId,
    text: `Working in ${context.cwd}: ${context.prompt}`
  })
  context.emit({
    type: 'tool',
    sessionId: context.sessionId,
    name: 'Read',
    target: 'AGENTS.md'
  })

  if (state.cancelled) {
    return
  }

  if (context.permissionMode === 'supervised' || context.permissionMode === 'accept-edits') {
    const requestId = `${context.sessionId}:${turn}:permission`
    context.emit({
      type: 'permission',
      sessionId: context.sessionId,
      requestId,
      tool: 'Write',
      detail: 'Write a file in the run worktree'
    })
    const decision = await Promise.race([
      new Promise<PermissionDecision>((resolve) => {
        state.permission = { requestId, resolve }
      }),
      onCancel(state)
    ])
    state.permission = null
    if (decision === 'cancelled' || state.cancelled) {
      return
    }
    if (decision === 'deny') {
      context.emit({
        type: 'text',
        sessionId: context.sessionId,
        text: 'Permission denied.'
      })
      return
    }
  }

  if (state.cancelled) {
    return
  }

  const questionId = `${context.sessionId}:${turn}:question`
  context.emit({
    type: 'question',
    sessionId: context.sessionId,
    requestId: questionId,
    prompt: 'Which file should I update?'
  })
  const answer = await Promise.race([
    new Promise<string>((resolve) => {
      state.question = { requestId: questionId, resolve }
    }),
    onCancel(state)
  ])
  state.question = null
  if (answer === 'cancelled' || state.cancelled) {
    return
  }

  const instructionNote =
    context.instructions.length > 0
      ? ` Loaded ${context.instructions.map((file) => file.path).join(', ')}.`
      : ' No project instruction files were found.'
  context.emit({
    type: 'text',
    sessionId: context.sessionId,
    text: `Updated ${answer}.${instructionNote}`
  })
}

async function startSession(
  context: AdapterSessionContext,
  turns: Map<string, number>
): Promise<AdapterSessionHandle> {
  const turn = (turns.get(context.sessionId) ?? 0) + 1
  turns.set(context.sessionId, turn)
  const state: FakeSessionState = {
    cancelled: false,
    cancelWaiters: [],
    permission: null,
    question: null
  }

  void runFakeTurn(context, state, turn).then(
    () => {
      context.emit({
        type: 'session.ended',
        sessionId: context.sessionId,
        reason: state.cancelled ? 'cancelled' : 'completed'
      })
    },
    (error: unknown) => {
      context.emit({
        type: 'session.ended',
        sessionId: context.sessionId,
        reason: 'error',
        error: error instanceof Error ? error.message : 'The fake adapter failed.'
      })
    }
  )

  return {
    sessionId: context.sessionId,
    cwd: context.cwd,
    answerPermission: (requestId, decision) => {
      if (state.permission?.requestId === requestId) {
        state.permission.resolve(decision)
      }
    },
    answerQuestion: (requestId, answer) => {
      if (state.question?.requestId === requestId) {
        state.question.resolve(answer)
      }
    },
    cancel: () => {
      markCancelled(state)
    }
  }
}

export function createFakeAdapter(capabilities: AdapterCapabilities = FAKE_CAPABILITIES): AgentAdapter {
  const turns = new Map<string, number>()
  return {
    provider: 'fake',
    capabilities: () => capabilities,
    start: (context) => startSession(context, turns),
    resume: async (context) => {
      if (!capabilities.resume) {
        throw new Error('The fake adapter cannot resume.')
      }
      return startSession(context, turns)
    }
  }
}
