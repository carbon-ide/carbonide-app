import {
  PERMISSION_MODES,
  PERMISSION_MODE_LABELS,
  type AdapterProvider,
  type PermissionDecision,
  type PermissionMode
} from '../../shared/adapters'
import type { ChatAgent, ModelChoice } from '../../shared/chat'
import type { Thread } from '../../shared/threads'
import type { ChatState } from './chatState'

export type ChatReply =
  | { decision: PermissionDecision; feedback?: string }
  | { answer: string; files?: string[] }

/** What the model picker knows about the next message. */
export type ChatTarget = {
  /** Null while no provider is picked, so the host decides. */
  provider: AdapterProvider | null
  /** The agents that can take a message. */
  agents: ChatAgent[]
}

export const NO_TARGET: ChatTarget = { provider: null, agents: [] }

/** What the model picker needs to know about the open thread. */
export type Chat = {
  /** Null while no thread is open. */
  activeId: string | null
  state: ChatState
  /** The model that the user or the host picked for this thread. */
  choice: ModelChoice | null
  /** The choice that was last sent to each provider. */
  sent: NonNullable<Thread['sent']>
  choose: (choice: ModelChoice) => void
  /** Tells the threads which agent the picker chose, so the modes on screen belong to that agent. */
  follow: (target: ChatTarget) => void
}

/** The agent of a provider, or without a provider the one that the host named. Null while it is not known. */
export function agentFor(
  hostAgent: ChatAgent | null,
  agents: ChatAgent[],
  provider: AdapterProvider | null
): ChatAgent | null {
  if (!provider) {
    return hostAgent
  }
  const listed = agents.find((agent) => agent.provider === provider)
  return listed ?? (hostAgent?.provider === provider ? hostAgent : null)
}

/** Supervised while no agent is known, because the rail cannot show a mode then. */
export function effectiveMode(wanted: PermissionMode, agent: ChatAgent | null): PermissionMode | null {
  if (!agent) {
    return 'supervised'
  }
  if (agent.permissionModes.includes(wanted)) {
    return wanted
  }
  return agent.permissionModes.includes('supervised') ? 'supervised' : null
}

/** Only the modes that the agent enforces. */
export function permissionModeOptions(agent: ChatAgent): Array<{ value: PermissionMode; label: string }> {
  return PERMISSION_MODES.filter((mode) => agent.permissionModes.includes(mode)).map((mode) => ({
    value: mode,
    label: PERMISSION_MODE_LABELS[mode]
  }))
}

/** What the user must know before choosing a mode that the agent's own service can weaken. */
export function modeCaution(agent: ChatAgent, mode: PermissionMode | null): string | null {
  // The Cursor SDK does not report the team's setting, so the rail cannot know whether it applies.
  return agent.provider === 'cursor' && mode === 'auto'
    ? 'If your Cursor team turned Auto-review off, Auto can run everything without review or a prompt. Choose Supervised if you need to be asked.'
    : null
}

/** A text after the passages that it is about. */
export function quoted(citations: string[], text: string): string {
  const quotes = citations.map((citation) =>
    citation
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')
  )
  return [...quotes, text].join('\n\n')
}
