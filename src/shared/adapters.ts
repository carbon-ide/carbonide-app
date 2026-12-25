export const ADAPTER_PROVIDERS = ['claude', 'codex', 'cursor', 'fake'] as const

export type AdapterProvider = (typeof ADAPTER_PROVIDERS)[number]

export const VENDOR_PROVIDERS = ['claude', 'codex', 'cursor'] as const

export type VendorProvider = (typeof VENDOR_PROVIDERS)[number]

export const PERMISSION_MODES = ['supervised', 'accept-edits', 'auto', 'full-access'] as const

export type PermissionMode = (typeof PERMISSION_MODES)[number]

export type AdapterModel = {
  id: string
  label: string
  efforts?: string[]
  defaultEffort?: string
}

export type AdapterCapabilities = {
  permissionModes: PermissionMode[]
  models: AdapterModel[]
  steer: boolean
  attachments: boolean
  rewind: boolean
  questions: boolean
  resume: boolean
  effort?: boolean
  compact?: boolean
  goals?: boolean
  plans?: boolean
  subagents?: boolean
  usageLimits?: boolean
  mcpServers?: boolean
}

const OPTIONAL_CAPABILITIES = [
  'effort',
  'compact',
  'goals',
  'plans',
  'subagents',
  'usageLimits',
  'mcpServers'
] as const

export type AdapterLoginState = 'ready' | 'missing' | 'unavailable'

export type AdapterLoginStatus = {
  provider: VendorProvider
  state: AdapterLoginState
  hint: string | null
}

export type AdapterDescriptor = {
  provider: AdapterProvider
  available: boolean
  capabilities: AdapterCapabilities
  login: AdapterLoginStatus | null
}

export type InstructionFile = {
  path: string
  text: string
}

export type AdapterAttachment = {
  kind: 'image' | 'file'
  path: string
}

export type AdapterMcpServer =
  | { name: string; command: string; url?: undefined; args?: string[]; env?: Record<string, string> }
  | { name: string; command?: undefined; url: string; headers?: Record<string, string> }

export type AdapterTurnOptions = {
  model?: string
  effort?: string
  attachments?: AdapterAttachment[]
  plan?: boolean
  goal?: string
}

export type AdapterStartRequest = AdapterTurnOptions & {
  provider: AdapterProvider
  cwd: string
  prompt: string
  permissionMode: PermissionMode
  mcpServers?: AdapterMcpServer[]
}

export type AdapterResumeRequest = AdapterTurnOptions & {
  sessionId: string
  prompt: string
}

/** Rewind drops turns from the conversation. It does not change files. */
export type AdapterControl =
  | { type: 'compact' }
  | { type: 'rewind'; turns: number }
  | { type: 'goal'; objective: string | null }

export type AdapterPlanStep = {
  step: string
  status: 'pending' | 'in-progress' | 'completed'
}

export type AdapterUsageWindow = {
  label: string
  usedPercent: number
  windowMinutes: number | null
  /** Unix seconds. */
  resetsAt: number | null
}

export type AdapterQuestionOption = {
  label: string
  description: string
}

export type PermissionDecision = 'allow' | 'deny'

export type AdapterEvent =
  | { type: 'session.started'; sessionId: string; provider: AdapterProvider; cwd: string }
  | { type: 'text'; sessionId: string; text: string }
  | { type: 'tool'; sessionId: string; name: string; target: string | null }
  | {
      type: 'permission'
      sessionId: string
      requestId: string
      tool: string
      detail: string
    }
  | {
      type: 'question'
      sessionId: string
      requestId: string
      prompt: string
      options?: AdapterQuestionOption[]
      secret?: boolean
    }
  /** The vendor withdrew a permission request or question, or a cancel dropped it. It no longer takes an answer. */
  | { type: 'request.resolved'; sessionId: string; requestId: string }
  | { type: 'instructions'; sessionId: string; files: string[] }
  | { type: 'plan'; sessionId: string; explanation: string | null; steps: AdapterPlanStep[] }
  | { type: 'goal'; sessionId: string; objective: string | null; status: string | null }
  | {
      type: 'subagent'
      sessionId: string
      agentId: string
      status: 'running' | 'completed' | 'failed' | 'stopped'
      detail: string | null
    }
  | { type: 'usage-limits'; sessionId: string; windows: AdapterUsageWindow[] }
  | { type: 'compacted'; sessionId: string }
  | { type: 'session.ended'; sessionId: string; reason: 'completed' | 'cancelled' | 'error'; error?: string }

export const EMPTY_CAPABILITIES: AdapterCapabilities = {
  permissionModes: [],
  models: [],
  steer: false,
  attachments: false,
  rewind: false,
  questions: false,
  resume: false
}

export const FAKE_CAPABILITIES: AdapterCapabilities = {
  permissionModes: ['supervised', 'accept-edits', 'auto', 'full-access'],
  models: [{ id: 'fake-model', label: 'Fake model' }],
  steer: false,
  attachments: false,
  rewind: false,
  questions: true,
  resume: true
}

export const VENDOR_LOGIN_HINTS: Record<VendorProvider, string> = {
  claude: 'Sign in with the Claude vendor tool, then try again.',
  codex: 'Run `codex login`, then try again.',
  cursor: 'Sign in with the Cursor vendor tool, then try again.'
}

export function isAdapterProvider(value: unknown): value is AdapterProvider {
  return typeof value === 'string' && (ADAPTER_PROVIDERS as readonly string[]).includes(value)
}

export function isVendorProvider(value: unknown): value is VendorProvider {
  return typeof value === 'string' && (VENDOR_PROVIDERS as readonly string[]).includes(value)
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value)
}

export function isPermissionDecision(value: unknown): value is PermissionDecision {
  return value === 'allow' || value === 'deny'
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  )
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || typeof value === 'number'
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isAdapterAttachment(value: unknown): value is AdapterAttachment {
  if (!value || typeof value !== 'object') {
    return false
  }
  const attachment = value as AdapterAttachment
  return (attachment.kind === 'image' || attachment.kind === 'file') && isAbsoluteAdapterCwd(attachment.path)
}

function isLoopbackUrl(value: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname)
  } catch {
    return false
  }
}

/** Headers often carry credentials, so they may only leave this computer over https. */
export function mcpHeadersStayPrivate(server: AdapterMcpServer): boolean {
  if (server.url === undefined || Object.keys(server.headers ?? {}).length === 0) {
    return true
  }
  return /^https:/i.test(server.url) || isLoopbackUrl(server.url)
}

export function isAdapterMcpServer(value: unknown): value is AdapterMcpServer {
  if (!value || typeof value !== 'object') {
    return false
  }
  const server = value as Record<string, unknown>
  if (typeof server.name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(server.name)) {
    return false
  }
  if (server.command !== undefined) {
    return (
      server.url === undefined &&
      isNonEmptyString(server.command) &&
      (server.args === undefined || isStringArray(server.args)) &&
      (server.env === undefined || isStringRecord(server.env))
    )
  }
  return (
    typeof server.url === 'string' &&
    /^https?:\/\//i.test(server.url) &&
    (server.headers === undefined || isStringRecord(server.headers))
  )
}

export function isAdapterTurnOptions(value: AdapterTurnOptions): boolean {
  return (
    (value.model === undefined || typeof value.model === 'string') &&
    (value.effort === undefined || isNonEmptyString(value.effort)) &&
    (value.attachments === undefined ||
      (Array.isArray(value.attachments) && value.attachments.every(isAdapterAttachment))) &&
    (value.plan === undefined || typeof value.plan === 'boolean') &&
    (value.goal === undefined || isNonEmptyString(value.goal))
  )
}

export function isAdapterControl(value: unknown): value is AdapterControl {
  if (!value || typeof value !== 'object') {
    return false
  }
  const control = value as AdapterControl
  if (control.type === 'compact') {
    return true
  }
  if (control.type === 'rewind') {
    return Number.isInteger(control.turns) && control.turns >= 1
  }
  return control.type === 'goal' && (control.objective === null || isNonEmptyString(control.objective))
}

export function isAdapterCapabilities(value: unknown): value is AdapterCapabilities {
  if (!value || typeof value !== 'object') {
    return false
  }
  const capabilities = value as AdapterCapabilities
  return (
    Array.isArray(capabilities.permissionModes) &&
    capabilities.permissionModes.every(isPermissionMode) &&
    Array.isArray(capabilities.models) &&
    capabilities.models.every(
      (model) =>
        !!model &&
        typeof model === 'object' &&
        typeof model.id === 'string' &&
        model.id.length > 0 &&
        typeof model.label === 'string' &&
        (model.efforts === undefined || isStringArray(model.efforts)) &&
        (model.defaultEffort === undefined || typeof model.defaultEffort === 'string')
    ) &&
    typeof capabilities.steer === 'boolean' &&
    typeof capabilities.attachments === 'boolean' &&
    typeof capabilities.rewind === 'boolean' &&
    typeof capabilities.questions === 'boolean' &&
    typeof capabilities.resume === 'boolean' &&
    OPTIONAL_CAPABILITIES.every(
      (key) => capabilities[key] === undefined || typeof capabilities[key] === 'boolean'
    )
  )
}

export function isAdapterLoginStatus(value: unknown): value is AdapterLoginStatus {
  if (!value || typeof value !== 'object') {
    return false
  }
  const status = value as AdapterLoginStatus
  return (
    isVendorProvider(status.provider) &&
    (status.state === 'ready' || status.state === 'missing' || status.state === 'unavailable') &&
    (status.hint === null || typeof status.hint === 'string')
  )
}

export function isAdapterDescriptor(value: unknown): value is AdapterDescriptor {
  if (!value || typeof value !== 'object') {
    return false
  }
  const descriptor = value as AdapterDescriptor
  return (
    isAdapterProvider(descriptor.provider) &&
    typeof descriptor.available === 'boolean' &&
    isAdapterCapabilities(descriptor.capabilities) &&
    (descriptor.login === null || isAdapterLoginStatus(descriptor.login))
  )
}

export function isAdapterEvent(value: unknown): value is AdapterEvent {
  if (!value || typeof value !== 'object') {
    return false
  }
  const event = value as AdapterEvent
  if (typeof event.sessionId !== 'string' || event.sessionId.length === 0) {
    return false
  }
  if (event.type === 'session.started') {
    return isAdapterProvider(event.provider) && typeof event.cwd === 'string' && event.cwd.length > 0
  }
  if (event.type === 'text') {
    return typeof event.text === 'string'
  }
  if (event.type === 'tool') {
    return typeof event.name === 'string' && (event.target === null || typeof event.target === 'string')
  }
  if (event.type === 'permission') {
    return (
      typeof event.requestId === 'string' &&
      event.requestId.length > 0 &&
      typeof event.tool === 'string' &&
      typeof event.detail === 'string'
    )
  }
  if (event.type === 'question') {
    return (
      typeof event.requestId === 'string' &&
      event.requestId.length > 0 &&
      typeof event.prompt === 'string' &&
      (event.options === undefined ||
        (Array.isArray(event.options) &&
          event.options.every(
            (option) => !!option && typeof option.label === 'string' && typeof option.description === 'string'
          ))) &&
      (event.secret === undefined || typeof event.secret === 'boolean')
    )
  }
  if (event.type === 'request.resolved') {
    return typeof event.requestId === 'string' && event.requestId.length > 0
  }
  if (event.type === 'instructions') {
    return isStringArray(event.files)
  }
  if (event.type === 'plan') {
    return (
      isNullableString(event.explanation) &&
      Array.isArray(event.steps) &&
      event.steps.every(
        (step) =>
          !!step &&
          typeof step.step === 'string' &&
          (step.status === 'pending' || step.status === 'in-progress' || step.status === 'completed')
      )
    )
  }
  if (event.type === 'goal') {
    return isNullableString(event.objective) && isNullableString(event.status)
  }
  if (event.type === 'subagent') {
    return (
      typeof event.agentId === 'string' &&
      event.agentId.length > 0 &&
      ['running', 'completed', 'failed', 'stopped'].includes(event.status) &&
      isNullableString(event.detail)
    )
  }
  if (event.type === 'usage-limits') {
    return (
      Array.isArray(event.windows) &&
      event.windows.every(
        (window) =>
          !!window &&
          typeof window.label === 'string' &&
          typeof window.usedPercent === 'number' &&
          isNullableNumber(window.windowMinutes) &&
          isNullableNumber(window.resetsAt)
      )
    )
  }
  if (event.type === 'compacted') {
    return true
  }
  if (event.type === 'session.ended') {
    return (
      (event.reason === 'completed' || event.reason === 'cancelled' || event.reason === 'error') &&
      (event.error === undefined || typeof event.error === 'string')
    )
  }
  return false
}

export function isAbsoluteAdapterCwd(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value))
}

export function capabilityAllows(capabilities: AdapterCapabilities, mode: PermissionMode): boolean {
  return capabilities.permissionModes.includes(mode)
}
