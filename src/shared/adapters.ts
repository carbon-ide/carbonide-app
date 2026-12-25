export const ADAPTER_PROVIDERS = ['claude', 'codex', 'cursor', 'fake'] as const

export type AdapterProvider = (typeof ADAPTER_PROVIDERS)[number]

export const VENDOR_PROVIDERS = ['claude', 'codex', 'cursor'] as const

export type VendorProvider = (typeof VENDOR_PROVIDERS)[number]

export const PERMISSION_MODES = ['supervised', 'accept-edits', 'auto', 'full-access'] as const

export type PermissionMode = (typeof PERMISSION_MODES)[number]

export type AdapterModel = {
  id: string
  label: string
}

export type AdapterCapabilities = {
  permissionModes: PermissionMode[]
  models: AdapterModel[]
  steer: boolean
  attachments: boolean
  rewind: boolean
  questions: boolean
  resume: boolean
  subagents: boolean
  mcpServers: boolean
}

export type AdapterAttachment = {
  name: string
  mimeType: string
  /** Base64 file contents, without a data URL prefix. */
  data: string
}

export type AdapterMcpServer =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | { type: 'http' | 'sse'; url: string; headers?: Record<string, string> }

export type AdapterMcpServers = Record<string, AdapterMcpServer>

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
  attachments?: AdapterAttachment[]
  mcpServers?: AdapterMcpServers
}

export type AdapterResumeRequest = {
  sessionId: string
  prompt: string
  attachments?: AdapterAttachment[]
}

export type SubagentStatus = 'running' | 'completed' | 'error'

export type PermissionDecision = 'allow' | 'deny'

export type AdapterEvent =
  | { type: 'session.started'; sessionId: string; provider: AdapterProvider; cwd: string }
  | { type: 'text'; sessionId: string; text: string }
  | {
      type: 'tool'
      sessionId: string
      /** A later event with the same id replaces this one. Absent when the adapter reports a call once. */
      callId?: string
      name: string
      target: string | null
    }
  | {
      type: 'subagent'
      sessionId: string
      subagentId: string
      status: SubagentStatus
      description: string
    }
  | {
      type: 'permission'
      sessionId: string
      requestId: string
      tool: string
      detail: string
    }
  | { type: 'question'; sessionId: string; requestId: string; prompt: string }
  | { type: 'session.ended'; sessionId: string; reason: 'completed' | 'cancelled' | 'error'; error?: string }

export const EMPTY_CAPABILITIES: AdapterCapabilities = {
  permissionModes: [],
  models: [],
  steer: false,
  attachments: false,
  rewind: false,
  questions: false,
  resume: false,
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
        typeof model.label === 'string'
    ) &&
    typeof capabilities.steer === 'boolean' &&
    typeof capabilities.attachments === 'boolean' &&
    typeof capabilities.rewind === 'boolean' &&
    typeof capabilities.questions === 'boolean' &&
    typeof capabilities.resume === 'boolean' &&
    typeof capabilities.subagents === 'boolean' &&
    typeof capabilities.mcpServers === 'boolean'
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

export function isAdapterAttachments(value: unknown): value is AdapterAttachment[] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry: AdapterAttachment | null) =>
        !!entry &&
        typeof entry === 'object' &&
        typeof entry.name === 'string' &&
        typeof entry.mimeType === 'string' &&
        entry.mimeType.length > 0 &&
        typeof entry.data === 'string' &&
        entry.data.length > 0
    )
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
    /^https?:\/\//.test(server.url) &&
    (server.headers === undefined || isStringRecord(server.headers))
  )
}

export function isAdapterMcpServers(value: unknown): value is AdapterMcpServers {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(value).every(([name, server]) => name.length > 0 && isAdapterMcpServer(server))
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
    return (
      (event.callId === undefined || (typeof event.callId === 'string' && event.callId.length > 0)) &&
      typeof event.name === 'string' &&
      (event.target === null || typeof event.target === 'string')
    )
  }
  if (event.type === 'subagent') {
    return (
      typeof event.subagentId === 'string' &&
      event.subagentId.length > 0 &&
      (event.status === 'running' || event.status === 'completed' || event.status === 'error') &&
      typeof event.description === 'string'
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
    return typeof event.requestId === 'string' && event.requestId.length > 0 && typeof event.prompt === 'string'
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
