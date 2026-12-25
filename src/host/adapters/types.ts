import type {
  AdapterAttachment,
  AdapterCapabilities,
  AdapterEffort,
  AdapterEvent,
  AdapterLoginStatus,
  AdapterMcpServers,
  AdapterProvider,
  AdapterRewindResult,
  InstructionFile,
  PermissionDecision,
  PermissionMode
} from '../../shared/adapters'

export type AdapterSessionContext = {
  sessionId: string
  cwd: string
  prompt: string
  permissionMode: PermissionMode
  /** Null when the request chose none, so the vendor's own configured model applies. */
  model: string | null
  effort?: AdapterEffort
  attachments?: AdapterAttachment[]
  plan?: boolean
  mcpServers?: AdapterMcpServers
  trustProject?: boolean
  instructions: InstructionFile[]
  emit: (event: AdapterEvent) => void
}

export type AdapterSessionHandle = {
  sessionId: string
  cwd: string
  answerPermission: (requestId: string, decision: PermissionDecision) => void
  answerQuestion: (requestId: string, answer: string) => void
  steer?: (prompt: string, attachments: AdapterAttachment[]) => void
  cancel: () => void
}

export type AdapterRewindRequest = {
  sessionId: string
  cwd: string
  checkpointId: string
}

export type AgentAdapter = {
  provider: AdapterProvider
  capabilities: () => AdapterCapabilities
  start: (context: AdapterSessionContext) => Promise<AdapterSessionHandle>
  resume: (context: AdapterSessionContext) => Promise<AdapterSessionHandle>
  /** Asks the vendor what it supports. `capabilities` is empty until this resolves. */
  prepare?: (options: { refresh: boolean }) => Promise<void>
  login?: () => Promise<AdapterLoginStatus>
  compact?: (context: AdapterSessionContext) => Promise<AdapterSessionHandle>
  rewind?: (request: AdapterRewindRequest) => Promise<AdapterRewindResult>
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
