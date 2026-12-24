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
}

export type AdapterResumeRequest = {
  sessionId: string
  prompt: string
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
  | { type: 'question'; sessionId: string; requestId: string; prompt: string }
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
    typeof capabilities.resume === 'boolean'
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
