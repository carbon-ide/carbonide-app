export const ADAPTER_PROVIDERS = ['claude', 'codex', 'cursor', 'fake'] as const

export type AdapterProvider = (typeof ADAPTER_PROVIDERS)[number]

export const VENDOR_PROVIDERS = ['claude', 'codex', 'cursor'] as const

export type VendorProvider = (typeof VENDOR_PROVIDERS)[number]

export const PERMISSION_MODES = ['supervised', 'accept-edits', 'auto', 'full-access'] as const

export type PermissionMode = (typeof PERMISSION_MODES)[number]

export const ADAPTER_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export type AdapterEffort = (typeof ADAPTER_EFFORTS)[number]

export type AdapterModel = {
  id: string
  label: string
  /** Effort levels this model accepts. Absent when the model takes none. */
  efforts?: AdapterEffort[]
}

export type AdapterAttachment = {
  name: string
  mediaType: string
  /** File bytes, base64 encoded. */
  data: string
}

export type AdapterMcpServer =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | { type: 'http' | 'sse'; url: string; headers?: Record<string, string> }

export type AdapterMcpServers = Record<string, AdapterMcpServer>

export type AdapterCapabilities = {
  permissionModes: PermissionMode[]
  models: AdapterModel[]
  steer: boolean
  attachments: boolean
  rewind: boolean
  questions: boolean
  resume: boolean
  compact: boolean
  plans: boolean
  subagents: boolean
  mcpServers: boolean
}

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

export type AdapterStartRequest = {
  provider: AdapterProvider
  cwd: string
  prompt: string
  permissionMode: PermissionMode
  model?: string
  effort?: AdapterEffort
  attachments?: AdapterAttachment[]
  /** Plan first. The agent asks for approval before it leaves plan mode. */
  plan?: boolean
  /** Servers for this session only. They are never written to the vendor's config files. */
  mcpServers?: AdapterMcpServers
  /** Set only after the user says they trust the project. Its own settings can run commands without asking. */
  trustProject?: boolean
}

export type AdapterResumeRequest = {
  sessionId: string
  prompt: string
  attachments?: AdapterAttachment[]
  plan?: boolean
}

export type AdapterRewindResult = {
  changed: string[]
  /** Files the vendor could not safely restore. */
  skipped: number
}

export type AdapterQuestionOption = {
  label: string
  description: string
}

export type AdapterSubagentStatus = 'started' | 'completed' | 'failed' | 'stopped'

export type PermissionDecision = 'allow' | 'deny'

export type AdapterEvent =
  | { type: 'session.started'; sessionId: string; provider: AdapterProvider; cwd: string }
  | { type: 'text'; sessionId: string; text: string }
  /** Something the user should know about the session that does not stop it. It comes from the host, not the agent. */
  | { type: 'warning'; sessionId: string; message: string }
  | { type: 'tool'; sessionId: string; name: string; target: string | null; subagentId?: string }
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
      multiSelect?: boolean
    }
  /** The agent took back a permission request or question, so it can no longer be answered. */
  | { type: 'request.withdrawn'; sessionId: string; requestId: string }
  | { type: 'plan'; sessionId: string; plan: string }
  | { type: 'checkpoint'; sessionId: string; checkpointId: string }
  | { type: 'compacted'; sessionId: string; trigger: 'manual' | 'auto' }
  | {
      type: 'subagent'
      sessionId: string
      subagentId: string
      status: AdapterSubagentStatus
      description: string
    }
  | { type: 'session.ended'; sessionId: string; reason: 'completed' | 'cancelled' | 'error'; error?: string }

export const EMPTY_CAPABILITIES: AdapterCapabilities = {
  permissionModes: [],
  models: [],
  steer: false,
  attachments: false,
  rewind: false,
  questions: false,
  resume: false,
  compact: false,
  plans: false,
  subagents: false,
  mcpServers: false
}

export const FAKE_CAPABILITIES: AdapterCapabilities = {
  permissionModes: ['supervised', 'accept-edits', 'auto', 'full-access'],
  models: [{ id: 'fake-model', label: 'Fake model' }],
  steer: false,
  attachments: false,
  rewind: false,
  questions: true,
  resume: true,
  compact: false,
  plans: false,
  subagents: false,
  mcpServers: false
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

export function isAdapterEffort(value: unknown): value is AdapterEffort {
  return typeof value === 'string' && (ADAPTER_EFFORTS as readonly string[]).includes(value)
}

export function isAdapterAttachments(value: unknown): value is AdapterAttachment[] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        !!entry &&
        typeof entry === 'object' &&
        typeof entry.name === 'string' &&
        typeof entry.mediaType === 'string' &&
        typeof entry.data === 'string'
    )
  )
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  )
}

function isAdapterMcpServer(value: unknown): value is AdapterMcpServer {
  if (!value || typeof value !== 'object') {
    return false
  }
  const server = value as AdapterMcpServer
  if (server.type === 'stdio') {
    return (
      typeof server.command === 'string' &&
      server.command.length > 0 &&
      (server.args === undefined ||
        (Array.isArray(server.args) && server.args.every((arg) => typeof arg === 'string'))) &&
      (server.env === undefined || isStringRecord(server.env))
    )
  }
  return (
    (server.type === 'http' || server.type === 'sse') &&
    typeof server.url === 'string' &&
    server.url.length > 0 &&
    (server.headers === undefined || isStringRecord(server.headers))
  )
}

export function isAdapterMcpServers(value: unknown): value is AdapterMcpServers {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every(isAdapterMcpServer)
  )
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
        (model.efforts === undefined ||
          (Array.isArray(model.efforts) && model.efforts.every(isAdapterEffort)))
    ) &&
    typeof capabilities.steer === 'boolean' &&
    typeof capabilities.attachments === 'boolean' &&
    typeof capabilities.rewind === 'boolean' &&
    typeof capabilities.questions === 'boolean' &&
    typeof capabilities.resume === 'boolean' &&
    typeof capabilities.compact === 'boolean' &&
    typeof capabilities.plans === 'boolean' &&
    typeof capabilities.subagents === 'boolean' &&
    typeof capabilities.mcpServers === 'boolean'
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
  if (event.type === 'warning') {
    return typeof event.message === 'string'
  }
  if (event.type === 'tool') {
    return (
      typeof event.name === 'string' &&
      (event.target === null || typeof event.target === 'string') &&
      (event.subagentId === undefined || typeof event.subagentId === 'string')
    )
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
      (event.multiSelect === undefined || typeof event.multiSelect === 'boolean') &&
      (event.options === undefined ||
        (Array.isArray(event.options) &&
          event.options.every(
            (option) =>
              !!option && typeof option.label === 'string' && typeof option.description === 'string'
          )))
    )
  }
  if (event.type === 'request.withdrawn') {
    return typeof event.requestId === 'string' && event.requestId.length > 0
  }
  if (event.type === 'plan') {
    return typeof event.plan === 'string'
  }
  if (event.type === 'checkpoint') {
    return typeof event.checkpointId === 'string' && event.checkpointId.length > 0
  }
  if (event.type === 'compacted') {
    return event.trigger === 'manual' || event.trigger === 'auto'
  }
  if (event.type === 'subagent') {
    return (
      typeof event.subagentId === 'string' &&
      event.subagentId.length > 0 &&
      (event.status === 'started' ||
        event.status === 'completed' ||
        event.status === 'failed' ||
        event.status === 'stopped') &&
      typeof event.description === 'string'
    )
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
