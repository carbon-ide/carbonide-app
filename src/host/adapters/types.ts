import type {
  AdapterAttachment,
  AdapterCapabilities,
  AdapterControl,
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
  effort?: string
  attachments?: AdapterAttachment[]
  plan?: boolean
  goal?: string
  mcpServers?: AdapterMcpServers
  /** Aborts when the session is cancelled, including while it is still starting. */
  signal?: AbortSignal
  emit: (event: AdapterEvent) => void
}

export type AdapterControlContext = {
  sessionId: string
  cwd: string
  signal: AbortSignal
  emit: (event: AdapterEvent) => void
}

export type SteerResult = { ok: true } | { ok: false; error: string }

export type AdapterSessionHandle = {
  sessionId: string
  cwd: string
  answerPermission: (requestId: string, decision: PermissionDecision) => void
  answerQuestion: (requestId: string, answer: string) => void
  steer?: (text: string, attachments: AdapterAttachment[]) => Promise<SteerResult>
  setGoal?: (objective: string | null) => Promise<void>
  cancel: () => void
}

export type AdapterProbe = {
  available: boolean
  capabilities: AdapterCapabilities
  login: AdapterLoginStatus
}

export type AgentAdapter = {
  provider: AdapterProvider
  /** What the adapter supports without asking the vendor. */
  capabilities: () => AdapterCapabilities
  /**
   * Asks the vendor for its models, its login, and the permission modes it allows. The session host
   * then does not call `login` or `refreshModels`.
   */
  probe?: () => Promise<AdapterProbe>
  /** Replaces the vendor command check when the adapter signs in another way. */
  login?: () => Promise<AdapterLoginStatus>
  /** Updates the models in `capabilities`. The session host calls it only when the login is ready. */
  refreshModels?: () => Promise<void>
  start: (context: AdapterSessionContext) => Promise<AdapterSessionHandle>
  resume: (context: AdapterSessionContext) => Promise<AdapterSessionHandle>
  /** Works on a session that has no turn running. */
  control?: (context: AdapterControlContext, control: AdapterControl) => Promise<void>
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
