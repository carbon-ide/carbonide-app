import {
  isAbsoluteAttachmentPath,
  isAdapterEvent,
  isAdapterProvider,
  isPermissionDecision,
  isPermissionMode,
  isVendorProvider,
  type AdapterCapabilities,
  type AdapterDescriptor,
  type AdapterEvent,
  type AdapterProvider,
  type AdapterUsageWindow,
  type PermissionDecision,
  type PermissionMode
} from './adapters'
import { isFolderIdentity, type FolderIdentity } from './folder'

/**
 * In these modes the user still approves what goes beyond an edit in the run worktree. Auto lets the vendor approve
 * requests instead, and full access asks for nothing.
 */
const CHAT_MODES: PermissionMode[] = ['accept-edits', 'supervised']

/** Whether chat offers a vendor by itself. One that allows only Auto or Full access is skipped. */
export function allowsChat({ permissionModes }: AdapterCapabilities): boolean {
  return CHAT_MODES.some((mode) => permissionModes.includes(mode))
}

/** What the user picked for a thread. Without a model, the vendor's own configuration decides. */
export type ModelChoice = {
  provider: AdapterProvider
  model?: string
  effort?: string
  serviceTier?: string
}

/** A model that the user added because the vendor does not list it. */
export type CustomModel = { provider: AdapterProvider; id: string; label: string }

/** Saved with the app settings. A part is absent until the user sets it. */
export type ChatPreferences = {
  /** For new threads. */
  lastChoice?: ModelChoice
  /** For new threads of one project, by its path. These come before `lastChoice`. */
  projectChoices?: Record<string, ModelChoice>
  customModels?: CustomModel[]
  /** Key combinations such as `Ctrl+Shift+ArrowUp`. */
  effortKeys?: { increase?: string; decrease?: string }
}

export type ChatSendRequest = Partial<ModelChoice> & {
  /** Made by the sender. Every event of the chat carries it, so a late event of another chat can be ignored. */
  chatId: string
  /** The project the user sees. The host refuses the turn when another one is open by then. */
  root: string
  /** The folder the user sees at `root`. The host refuses the turn when another one is there, or when this is null. */
  folder: FolderIdentity | null
  prompt: string
  /** The request that `prompt` goes on with. The agent gets it too when its earlier session cannot be resumed. */
  original?: string
  /**
   * With another provider than before, the chat goes on in a new session. Without one, the chat keeps its provider
   * and model, or takes the first vendor with a working login.
   */
  provider?: AdapterProvider
  /** For this turn. The host refuses a mode the agent does not enforce. Without it the turn is Supervised. */
  permissionMode?: PermissionMode
}

export type ChatLimitsRequest = Pick<ModelChoice, 'provider' | 'model'>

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
  /** Every vendor with its models and login. Asks the vendors again each time, which can take some seconds. */
  options: () => Promise<AdapterDescriptor[]>
  /** The usage limits that apply to a model. Starts no turn. Empty when the vendor reports none. */
  limits: (request: ChatLimitsRequest) => Promise<AdapterUsageWindow[]>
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

function isOptionalText(value: unknown): value is string | undefined {
  return value === undefined || isNonEmptyString(value)
}

export function isModelChoice(value: unknown): value is ModelChoice {
  if (!value || typeof value !== 'object') {
    return false
  }
  const choice = value as ModelChoice
  return (
    isAdapterProvider(choice.provider) &&
    isOptionalText(choice.model) &&
    isOptionalText(choice.effort) &&
    isOptionalText(choice.serviceTier)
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
    (request.folder === null || isFolderIdentity(request.folder)) &&
    isNonEmptyString(request.prompt) &&
    isOptionalText(request.original) &&
    (request.permissionMode === undefined || isPermissionMode(request.permissionMode)) &&
    // A model means nothing without its provider.
    (request.provider === undefined
      ? request.model === undefined && request.effort === undefined && request.serviceTier === undefined
      : isModelChoice(request))
  )
}

/** Keeps what is valid, so one damaged entry does not lose the rest. Undefined when nothing is left. */
export function parseChatPreferences(value: unknown): ChatPreferences | undefined {
  if (!value || typeof value !== 'object') {
    return undefined
  }
  const raw = value as Record<keyof ChatPreferences, unknown>
  const isSaved = (choice: unknown): choice is ModelChoice => isModelChoice(choice) && isVendorProvider(choice.provider)
  const preferences: ChatPreferences = {}
  if (isSaved(raw.lastChoice)) {
    preferences.lastChoice = raw.lastChoice
  }
  if (raw.projectChoices && typeof raw.projectChoices === 'object') {
    preferences.projectChoices = Object.fromEntries(
      Object.entries(raw.projectChoices).filter((entry): entry is [string, ModelChoice] => isSaved(entry[1]))
    )
  }
  if (Array.isArray(raw.customModels)) {
    preferences.customModels = (raw.customModels as Array<Partial<CustomModel> | null>).filter(
      (model): model is CustomModel =>
        isVendorProvider(model?.provider) && isNonEmptyString(model.id) && isNonEmptyString(model.label)
    )
  }
  if (raw.effortKeys && typeof raw.effortKeys === 'object') {
    const { increase, decrease } = raw.effortKeys as { increase?: unknown; decrease?: unknown }
    preferences.effortKeys = {
      ...(isNonEmptyString(increase) ? { increase } : {}),
      ...(isNonEmptyString(decrease) ? { decrease } : {})
    }
  }
  return Object.keys(preferences).length > 0 ? preferences : undefined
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
