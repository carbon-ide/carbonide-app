import type {
  AdapterAttachment,
  AdapterCapabilities,
  AdapterEvent,
  AdapterLoginStatus,
  AdapterMcpServers,
  AdapterProvider,
  InstructionFile,
  PermissionDecision,
  PermissionMode
} from '../../shared/adapters'

export type AdapterSessionContext = {
  sessionId: string
  cwd: string
  prompt: string
  permissionMode: PermissionMode
  model: string | null
  instructions: InstructionFile[]
  attachments?: AdapterAttachment[]
  mcpServers?: AdapterMcpServers
  emit: (event: AdapterEvent) => void
}

export type SteerResult = { ok: true } | { ok: false; error: string }

export type AdapterSessionHandle = {
  sessionId: string
  cwd: string
  answerPermission: (requestId: string, decision: PermissionDecision) => void
  answerQuestion: (requestId: string, answer: string) => void
  cancel: () => void
  steer?: (text: string) => Promise<SteerResult>
}

export type AgentAdapter = {
  provider: AdapterProvider
  capabilities: () => AdapterCapabilities
  /** Replaces the vendor command check when the adapter signs in another way. */
  login?: () => Promise<AdapterLoginStatus>
  /** Updates the models in `capabilities`. The session host calls it only when the login is ready. */
  refreshModels?: () => Promise<void>
  start: (context: AdapterSessionContext) => Promise<AdapterSessionHandle>
  resume: (context: AdapterSessionContext) => Promise<AdapterSessionHandle>
}

export type CommandResult = {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  missing: boolean
}

export type CommandRunner = (
  command: string,
  args: string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv }
) => Promise<CommandResult>
