import type { AdapterEvent } from '../../shared/adapters'
import type { ModelChoice } from '../../shared/chat'
import type { Thread, ThreadItem } from '../../shared/threads'

export type ChatAsk = Extract<AdapterEvent, { type: 'permission' | 'question' }>

export type ChatAnswer = { decision: 'allow' | 'deny' } | { answer: string }

export type ChatState = {
  items: ThreadItem[]
  /** Requests that wait for an answer from the user. */
  asks: ChatAsk[]
  /** The ids of the requests whose answer is on its way to the host. */
  answering: string[]
  status: 'idle' | 'running' | 'stopping'
  /** The agent did something between two texts, so the next text is a new message. */
  split: boolean
  /** How full the context window was when the vendor last reported it. */
  context: Extract<AdapterEvent, { type: 'context-usage' }> | null
}

export const EMPTY_CHAT: ChatState = {
  items: [],
  asks: [],
  answering: [],
  status: 'idle',
  split: true,
  context: null
}

/** What the model picker needs to know about the open thread. */
export type Chat = {
  /** Null while no thread is open. */
  activeId: string | null
  state: ChatState
  /** The model that the user or the host picked for this thread. */
  choice: ModelChoice | null
  /** The choice that was last sent to each provider. */
  sent: NonNullable<Thread['sent']>
  choose: (choice: ModelChoice) => void
}

export function withItem(state: ChatState, kind: ThreadItem['kind'], text: string): ChatState {
  return { ...state, items: [...state.items, { kind, text }], split: true }
}

export function applyChatEvent(state: ChatState, event: AdapterEvent): ChatState {
  if (event.type === 'text') {
    const last = state.items.at(-1)
    return !state.split && last?.kind === 'agent'
      ? { ...state, items: [...state.items.slice(0, -1), { kind: 'agent', text: last.text + event.text }] }
      : { ...withItem(state, 'agent', event.text), split: false }
  }
  if (event.type === 'plan') {
    // A plan with steps is a progress update that comes again and again. Without steps, it is the answer itself.
    return event.explanation && event.steps.length === 0
      ? withItem(state, 'agent', event.explanation)
      : { ...state, split: true }
  }
  if (event.type === 'warning') {
    return withItem(state, 'note', event.message)
  }
  if (event.type === 'permission' || event.type === 'question') {
    return { ...state, asks: [...state.asks, event], split: true }
  }
  if (event.type === 'request.resolved') {
    return { ...state, asks: state.asks.filter((ask) => ask.requestId !== event.requestId) }
  }
  if (event.type === 'tool') {
    return { ...state, split: true }
  }
  if (event.type === 'context-usage') {
    return { ...state, context: event }
  }
  if (event.type === 'session.started') {
    // A new session starts with an empty window.
    return state.context && state.context.sessionId !== event.sessionId ? { ...state, context: null } : state
  }
  if (event.type === 'session.ended') {
    const ended: ChatState = { ...state, asks: [], status: 'idle', split: true }
    if (event.reason === 'error') {
      return withItem(ended, 'error', event.error ?? 'The agent stopped with an error.')
    }
    return event.reason === 'cancelled' ? withItem(ended, 'note', 'Stopped.') : ended
  }
  return state
}
