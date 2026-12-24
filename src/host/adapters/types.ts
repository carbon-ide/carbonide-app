import type {
  AdapterCapabilities,
  AdapterEvent,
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
  emit: (event: AdapterEvent) => void
}

export type AdapterSessionHandle = {
  sessionId: string
  cwd: string
  answerPermission: (requestId: string, decision: PermissionDecision) => void
  answerQuestion: (requestId: string, answer: string) => void
  cancel: () => void
}

export type AgentAdapter = {
  provider: AdapterProvider
  capabilities: () => AdapterCapabilities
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
