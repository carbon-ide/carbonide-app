import {
  isAdapterEvent,
  isAdapterProvider,
  isPermissionDecision,
  type AdapterEvent,
  type AdapterProvider,
  type PermissionDecision
} from './adapters'

export type ChatSendRequest = {
  /** Made by the sender. Every event of the chat carries it, so a late event of another chat can be ignored. */
  chatId: string
  /** The project the user sees. The host refuses the turn when another one is open by then. */
  root: string
  prompt: string
  /** For the first turn of a chat. Without it the host takes the first vendor with a working login. */
  provider?: AdapterProvider
}

export type ChatAnswerRequest = {
  chatId: string
  requestId: string
} & ({ decision: PermissionDecision } | { answer: string })

export type ChatResult = { ok: true } | { ok: false; error: string }

/** The host forgot the chat, because another folder was opened. It can be behind the same path. */
export type ChatReleasedEvent = { type: 'chat.released' }

export type ChatEvent = {
  chatId: string
  event: AdapterEvent | ChatReleasedEvent
}

export type ChatApi = {
  /** Resolves when the turn has started. Its output and its end arrive as events. */
  send: (request: ChatSendRequest) => Promise<ChatResult>
  /** Asks the turn to stop. It has stopped when `session.ended` arrives, or when `send` is refused. */
  stop: (chatId: string) => Promise<ChatResult>
  answer: (request: ChatAnswerRequest) => Promise<ChatResult>
  onEvent: (listener: (event: ChatEvent) => void) => () => void
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isChatId(value: unknown): value is string {
  return isNonEmptyString(value)
}

export function isChatSendRequest(value: unknown): value is ChatSendRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as ChatSendRequest
  return (
    isChatId(request.chatId) &&
    isNonEmptyString(request.root) &&
    isNonEmptyString(request.prompt) &&
    (request.provider === undefined || isAdapterProvider(request.provider))
  )
}

export function isChatAnswerRequest(value: unknown): value is ChatAnswerRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as { chatId?: unknown; requestId?: unknown; decision?: unknown; answer?: unknown }
  return (
    isChatId(request.chatId) &&
    isNonEmptyString(request.requestId) &&
    ('decision' in request ? isPermissionDecision(request.decision) : typeof request.answer === 'string')
  )
}

export function isChatEvent(value: unknown): value is ChatEvent {
  if (!value || typeof value !== 'object') {
    return false
  }
  const { chatId, event } = value as { chatId?: unknown; event?: { type?: unknown } | null }
  return isChatId(chatId) && (event?.type === 'chat.released' || isAdapterEvent(event))
}
