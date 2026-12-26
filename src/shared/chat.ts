import {
  isAdapterAttachment,
  isAdapterEvent,
  isAdapterProvider,
  isInlineAttachment,
  isPermissionDecision,
  type AdapterEvent,
  type AdapterModel,
  type AdapterProvider,
  type PermissionDecision
} from './adapters'

/** A file on this computer, named by its absolute path. */
export type ChatAttachment = { kind: 'image' | 'file'; path: string }

/** One message as text, for an agent that does not know it. `context` came from neither the user nor the agent. */
export type ChatMessage = { from: 'user' | 'agent' | 'context'; text: string }

export type ChatSendRequest = {
  /** Made by the sender. Every event of the chat carries it, so a late event of another chat can be ignored. */
  chatId: string
  /** The project the user sees. The host refuses the turn when another one is open by then. */
  root: string
  prompt: string
  /** For the first turn of a chat. Without it the host takes the first vendor with a working login. */
  provider?: AdapterProvider
  /** Null is the vendor's default. Without it a session keeps the model it has. */
  model?: string | null
  attachments?: ChatAttachment[]
  /** The conversation before this prompt. The host passes it on only when it has no session to resume. */
  history?: ChatMessage[]
  /** Text that belongs to this prompt and that the agent has not seen yet. It is always passed on. */
  added?: ChatMessage[]
  /** The run that holds the edits of this chat, for a host that does not know the chat. */
  runId?: string
}

export type ChatAnswerRequest = {
  chatId: string
  requestId: string
} & ({ decision: PermissionDecision } | { answer: string })

export type ChatResult = { ok: true } | { ok: false; error: string }

/** The host forgot the chat, because another folder was opened. It can be behind the same path. */
export type ChatReleasedEvent = { type: 'chat.released' }

/** A turn got its isolated copy. `branch` is the project's branch at that time, or null when it has none. */
export type ChatStartedEvent = {
  type: 'chat.started'
  runId: string
  provider: AdapterProvider
  branch: string | null
}

export type ChatEvent = {
  chatId: string
  event: AdapterEvent | ChatReleasedEvent | ChatStartedEvent
}

/** An agent the user can choose for a chat. */
export type ChatAgent = {
  provider: AdapterProvider
  ready: boolean
  /** Why the agent is not ready. */
  hint: string | null
  models: Pick<AdapterModel, 'id' | 'label'>[]
}

export type ChatApi = {
  /**
   * Resolves when the turn has started. Its output and its end arrive as events. When it is refused, the agent did not
   * get the message, and `session.ended` may already have said why.
   */
  send: (request: ChatSendRequest) => Promise<ChatResult>
  /** Asks the turn to stop. It has stopped when `session.ended` arrives, or when `send` is refused. */
  stop: (chatId: string) => Promise<ChatResult>
  answer: (request: ChatAnswerRequest) => Promise<ChatResult>
  /** Asks every vendor for its login and models, so it can take a few seconds. */
  agents: () => Promise<ChatAgent[]>
  onEvent: (listener: (event: ChatEvent) => void) => () => void
}

export const PROVIDER_LABELS: Record<AdapterProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  fake: 'The test agent'
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isChatId(value: unknown): value is string {
  return isNonEmptyString(value)
}

export function isChatMessages(value: unknown): value is ChatMessage[] {
  return (
    Array.isArray(value) &&
    value.every(
      (message: ChatMessage | null) =>
        !!message &&
        (message.from === 'user' || message.from === 'agent' || message.from === 'context') &&
        typeof message.text === 'string'
    )
  )
}

function isChatAttachments(value: unknown): value is ChatAttachment[] {
  return Array.isArray(value) && value.every((entry) => isAdapterAttachment(entry) && !isInlineAttachment(entry))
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
    (request.provider === undefined || isAdapterProvider(request.provider)) &&
    (request.model === undefined || request.model === null || isNonEmptyString(request.model)) &&
    (request.attachments === undefined || isChatAttachments(request.attachments)) &&
    (request.history === undefined || isChatMessages(request.history)) &&
    (request.added === undefined || isChatMessages(request.added)) &&
    (request.runId === undefined || isNonEmptyString(request.runId))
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

function isChatStartedEvent(value: unknown): value is ChatStartedEvent {
  const event = value as ChatStartedEvent | null | undefined
  return (
    event?.type === 'chat.started' &&
    isNonEmptyString(event.runId) &&
    isAdapterProvider(event.provider) &&
    (event.branch === null || typeof event.branch === 'string')
  )
}

export function isChatEvent(value: unknown): value is ChatEvent {
  if (!value || typeof value !== 'object') {
    return false
  }
  const { chatId, event } = value as { chatId?: unknown; event?: { type?: unknown } | null }
  return isChatId(chatId) && (event?.type === 'chat.released' || isChatStartedEvent(event) || isAdapterEvent(event))
}
