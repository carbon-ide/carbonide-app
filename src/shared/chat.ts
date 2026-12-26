import {
  isAbsoluteAttachmentPath,
  isAdapterCapabilities,
  isAdapterEvent,
  isAdapterProvider,
  isPermissionDecision,
  type AdapterCapabilities,
  type AdapterDescriptor,
  type AdapterEvent,
  type AdapterProvider,
  type PermissionDecision
} from './adapters'

/** The longest message a user can type, in characters. */
export const MESSAGE_LIMIT = 120_000
/** Quoted files and conversations do not count as typed text, but they still need an end. */
export const CONTEXT_LIMIT = 600_000
/** A paste of this many bytes becomes a text attachment. */
export const LARGE_PASTE_BYTES = 32 * 1024
export const MAX_ATTACHMENTS = 100
const MIB = 1024 * 1024
export const MAX_IMAGE_BYTES = 10 * MIB
export const MAX_IMAGES_BYTES = 80 * MIB
export const MAX_FILE_BYTES = 50 * MIB

const ATTACHMENT_KINDS = ['image', 'video', 'file', 'folder'] as const

export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number]

export type ChatAttachment = { kind: AttachmentKind; path: string }

/** A file or folder on this computer that a message can take along. */
export type ChatFile = ChatAttachment & { name: string; size: number }

export type ChatMessage = {
  prompt: string
  attachments?: ChatAttachment[]
  /** What the context chips stand for. The agent reads it after the prompt. */
  context?: string
}

export type ChatSendRequest = ChatMessage & {
  /** Made by the sender. Every event of the chat carries it, so a late event of another chat can be ignored. */
  chatId: string
  /** The project the user sees. The host refuses the turn when another one is open by then. */
  root: string
  /** For the first turn of a chat. Without it the host takes the first vendor with a working login. */
  provider?: AdapterProvider
  /** Used for this turn and the later ones. It must be a model of the chat's own agent. */
  model?: string
  goal?: string
}

export type ChatSteerRequest = ChatMessage & { chatId: string }

export type ChatControl =
  | { type: 'compact' }
  /** Null clears the goal. */
  | { type: 'goal'; objective: string | null; paused?: boolean }

export type ChatControlRequest = { chatId: string; control: ChatControl }

export type ChatAnswerRequest = {
  chatId: string
  requestId: string
} & ({ decision: PermissionDecision } | { answer: string })

export type ChatResult = { ok: true } | { ok: false; error: string }

/** The host forgot the chat, because another folder was opened. It can be behind the same path. */
export type ChatReleasedEvent = { type: 'chat.released' }

/** Says which agent answers, before a turn starts. */
export type ChatAgentEvent = {
  type: 'chat.agent'
  provider: AdapterProvider
  label: string
  capabilities: AdapterCapabilities
}

export type ChatEvent = {
  chatId: string
  event: AdapterEvent | ChatReleasedEvent | ChatAgentEvent
}

export type ChatSkill = {
  name: string
  description: string
  /** Relative to the project, or absolute when the skill belongs to the user. */
  path: string
}

/** What the composer can mention. Paths are relative to the project, and a folder ends with a slash. */
export type ChatCatalog = { files: string[]; skills: ChatSkill[] }

export type ChatApi = {
  /** Resolves when the turn has started. Its output and its end arrive as events. */
  send: (request: ChatSendRequest) => Promise<ChatResult>
  /** Gives a message to the turn that runs. It is refused when the agent cannot take one now. */
  steer: (request: ChatSteerRequest) => Promise<ChatResult>
  /** Resolves when the work has started. Compacting ends with `session.ended`, like a turn. */
  control: (request: ChatControlRequest) => Promise<ChatResult>
  /** Asks the turn to stop. It has stopped when `session.ended` arrives, or when `send` is refused. */
  stop: (chatId: string) => Promise<ChatResult>
  answer: (request: ChatAnswerRequest) => Promise<ChatResult>
  catalog: (root: string) => Promise<ChatCatalog>
  /** The agents on this computer and their models. This asks each vendor, so it can take a few seconds. */
  agents: () => Promise<AdapterDescriptor[]>
  onEvent: (listener: (event: ChatEvent) => void) => () => void
}

export type PreviewRequest = {
  /** Absolute, or relative to one of `bases`. */
  path: string
  /** The folders the conversation works in. A file outside all of them is marked. */
  bases: string[]
}

export type FilePreview = { path: string; name: string; outside: boolean } & (
  | { kind: 'image' | 'video' | 'pdf'; mimeType: string; data: Uint8Array<ArrayBuffer> }
  | { kind: 'markdown' | 'html' | 'csv' | 'text'; text: string; truncated: boolean }
  | { kind: 'zip'; entries: Array<{ name: string; size: number }>; truncated: boolean }
  | { kind: 'unsupported'; reason: string }
)

export type PreviewResult = { ok: true; preview: FilePreview } | { ok: false; error: string }
export type FilesResult = { files: ChatFile[]; errors: string[] }

export type FilesApi = {
  /** The path of a pasted or dropped file, or an empty string when it exists only in memory. */
  pathFor: (file: File) => string
  describe: (paths: string[]) => Promise<FilesResult>
  /** Saves contents that have no file yet, so the agent can open them by path. */
  save: (name: string, data: Uint8Array) => Promise<FilesResult>
  pick: (what: 'files' | 'folder') => Promise<FilesResult>
  preview: (request: PreviewRequest) => Promise<PreviewResult>
}

export function maxBytes(kind: AttachmentKind): number {
  return kind === 'image' ? MAX_IMAGE_BYTES : kind === 'folder' ? Infinity : MAX_FILE_BYTES
}

/** Why one file cannot be attached, or null. */
export function fileProblem(file: Pick<ChatFile, 'kind' | 'name' | 'size'>): string | null {
  const limit = maxBytes(file.kind)
  return file.size > limit
    ? `${file.name} is too large. ${file.kind === 'image' ? 'Images' : 'Files'} can be up to ${limit / MIB} MiB.`
    : null
}

/** Why a message cannot carry these files, or null. */
export function attachmentsProblem(files: Array<Pick<ChatFile, 'kind' | 'name' | 'size'>>): string | null {
  if (files.length > MAX_ATTACHMENTS) {
    return `A message can have up to ${MAX_ATTACHMENTS} attachments.`
  }
  const single = files.map(fileProblem).find((problem) => problem !== null)
  if (single) {
    return single
  }
  const images = files.reduce((sum, file) => sum + (file.kind === 'image' ? file.size : 0), 0)
  return images > MAX_IMAGES_BYTES ? `The images of a message can be up to ${MAX_IMAGES_BYTES / MIB} MiB together.` : null
}

const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i
const VIDEO_EXTENSIONS = /\.(mp4|m4v|webm|mov|ogv)$/i

export function mediaKind(path: string): 'image' | 'video' | null {
  return IMAGE_EXTENSIONS.test(path) ? 'image' : VIDEO_EXTENSIONS.test(path) ? 'video' : null
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isChatId(value: unknown): value is string {
  return isNonEmptyString(value)
}

function isChatAttachment(value: unknown): value is ChatAttachment {
  const attachment = value as ChatAttachment | null
  return (
    !!attachment &&
    typeof attachment === 'object' &&
    ATTACHMENT_KINDS.includes(attachment.kind) &&
    isAbsoluteAttachmentPath(attachment.path)
  )
}

function isChatMessage({ prompt, attachments, context }: ChatMessage): boolean {
  return (
    isNonEmptyString(prompt) &&
    prompt.length <= MESSAGE_LIMIT &&
    (attachments === undefined ||
      (Array.isArray(attachments) && attachments.length <= MAX_ATTACHMENTS && attachments.every(isChatAttachment))) &&
    (context === undefined || (typeof context === 'string' && context.length <= CONTEXT_LIMIT))
  )
}

export function isChatSendRequest(value: unknown): value is ChatSendRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as ChatSendRequest
  return (
    isChatId(request.chatId) &&
    isNonEmptyString(request.root) &&
    isChatMessage(request) &&
    (request.provider === undefined || isAdapterProvider(request.provider)) &&
    (request.model === undefined || isNonEmptyString(request.model)) &&
    (request.goal === undefined || isNonEmptyString(request.goal))
  )
}

export function isChatSteerRequest(value: unknown): value is ChatSteerRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as ChatSteerRequest
  return isChatId(request.chatId) && isChatMessage(request)
}

export function isChatControlRequest(value: unknown): value is ChatControlRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const { chatId, control } = value as Partial<ChatControlRequest>
  if (!isChatId(chatId) || !control) {
    return false
  }
  return (
    control.type === 'compact' ||
    (control.type === 'goal' &&
      (control.objective === null || isNonEmptyString(control.objective)) &&
      (control.paused === undefined || typeof control.paused === 'boolean'))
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

export function isPreviewRequest(value: unknown): value is PreviewRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as PreviewRequest
  return isNonEmptyString(request.path) && Array.isArray(request.bases) && request.bases.every(isAbsoluteAttachmentPath)
}

function isChatAgentEvent(event: Partial<ChatAgentEvent>): boolean {
  return isAdapterProvider(event.provider) && typeof event.label === 'string' && isAdapterCapabilities(event.capabilities)
}

export function isChatEvent(value: unknown): value is ChatEvent {
  if (!value || typeof value !== 'object') {
    return false
  }
  const { chatId, event } = value as { chatId?: unknown; event?: { type?: unknown } | null }
  if (!isChatId(chatId)) {
    return false
  }
  return event?.type === 'chat.agent'
    ? isChatAgentEvent(event as Partial<ChatAgentEvent>)
    : event?.type === 'chat.released' || isAdapterEvent(event)
}
