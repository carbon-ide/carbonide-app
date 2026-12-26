import {
  isAbsoluteAttachmentPath,
  isAdapterEvent,
  isAdapterProvider,
  isPermissionDecision,
  isPermissionMode,
  type AdapterEvent,
  type AdapterProvider,
  type PermissionDecision,
  type PermissionMode
} from './adapters'
import { isFolderIdentity, type FolderIdentity } from './folder'

export type ChatSendRequest = {
  /** Made by the sender. Every event of the chat carries it, so a late event of another chat can be ignored. */
  chatId: string
  /** The project the user sees. The host refuses the turn when another one is open by then. */
  root: string
  /** The folder the user sees at `root`. The host refuses the turn when another one is there, or when this is null. */
  folder: FolderIdentity | null
  prompt: string
  /** For the first turn of a chat. Without it the host takes the first vendor with a working login. */
  provider?: AdapterProvider
  /** For this turn. The host refuses a mode the agent does not enforce. Without it the turn is Supervised. */
  permissionMode?: PermissionMode
}

export type ChatAnswerRequest = {
  chatId: string
  requestId: string
} & (
  | { decision: PermissionDecision; /** What the user wrote with a denial. */ feedback?: string }
  /** `files` are absolute paths. The agent gets them in the text of the answer. */
  | { answer: string; files?: string[] }
)

export type ChatResult = { ok: true } | { ok: false; error: string }

/** The agent of a chat, or the one its first turn would use. */
export type ChatAgent = {
  provider: AdapterProvider
  label: string
  /** Only the modes that this agent enforces itself. */
  permissionModes: PermissionMode[]
  /** Whether a turn that ended early can go on in the same conversation. */
  resume: boolean
}

export type ChatAgentResult = { ok: true; agent: ChatAgent } | { ok: false; error: string }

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
  agent: (chatId: string) => Promise<ChatAgentResult>
  /** Lets the user choose files for an answer. Resolves with their paths, or none when the user cancels. */
  pickFiles: () => Promise<string[]>
  onEvent: (listener: (event: ChatEvent) => void) => () => void
}

/** Across all answers to the questions an agent asks together. */
export const MAX_ANSWER_FILES = 100

export const TOO_MANY_FILES = `One set of answers can include up to ${MAX_ANSWER_FILES} files.`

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
    (request.folder === null || isFolderIdentity(request.folder)) &&
    isNonEmptyString(request.prompt) &&
    (request.provider === undefined || isAdapterProvider(request.provider)) &&
    (request.permissionMode === undefined || isPermissionMode(request.permissionMode))
  )
}

/** A line break in a path could pass for a line of the answer, so such a path is not taken. */
function isAnswerFile(value: unknown): value is string {
  return isAbsoluteAttachmentPath(value) && !/[\r\n]/.test(value)
}

export function isChatAnswerRequest(value: unknown): value is ChatAnswerRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as Record<string, unknown>
  if (!isChatId(request.chatId) || !isNonEmptyString(request.requestId)) {
    return false
  }
  if ('decision' in request) {
    return (
      isPermissionDecision(request.decision) &&
      (request.feedback === undefined || typeof request.feedback === 'string')
    )
  }
  const { files } = request
  return (
    typeof request.answer === 'string' && (files === undefined || (Array.isArray(files) && files.every(isAnswerFile)))
  )
}

export function isChatEvent(value: unknown): value is ChatEvent {
  if (!value || typeof value !== 'object') {
    return false
  }
  const { chatId, event } = value as { chatId?: unknown; event?: { type?: unknown } | null }
  return isChatId(chatId) && (event?.type === 'chat.released' || isAdapterEvent(event))
}
