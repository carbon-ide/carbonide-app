import type { AdapterEvent, AdapterPlanStep, AdapterUsageWindow, SubagentStatus } from '../../shared/adapters'

export type CodexItem = {
  id: string
  type: string
  text?: string
  command?: string
  changes?: Array<{ path?: string }>
  server?: string
  tool?: string
  query?: string
  prompt?: string | null
  receiverThreadIds?: string[]
  agentsStates?: Record<string, { status?: string; message?: string | null } | undefined>
  kind?: string
  agentThreadId?: string
  /** The image an `imageView` looked at. */
  path?: string
  /** The image an `imageGeneration` made. */
  savedPath?: string | null
}

type CodexWindow = { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null }

export type CodexRateLimits = {
  limitId?: string | null
  primary?: CodexWindow | null
  secondary?: CodexWindow | null
}

const AGENT_STATUS: Record<string, SubagentStatus> = {
  pendingInit: 'running',
  running: 'running',
  completed: 'completed',
  errored: 'error',
  notFound: 'error',
  interrupted: 'stopped',
  shutdown: 'stopped'
}

const ACTIVITY_STATUS: Record<string, SubagentStatus> = {
  completed: 'completed',
  interrupted: 'stopped'
}

export function changedPaths(item: CodexItem | undefined): string[] {
  return (item?.changes ?? []).flatMap((change) => (change.path ? [change.path] : []))
}

function subagentEvents(sessionId: string, item: CodexItem): AdapterEvent[] {
  if (item.type === 'subAgentActivity') {
    return item.agentThreadId
      ? [
          {
            type: 'subagent',
            sessionId,
            subagentId: item.agentThreadId,
            status: ACTIVITY_STATUS[item.kind ?? ''] ?? 'running',
            description: null
          }
        ]
      : []
  }
  const agents = new Set([...(item.receiverThreadIds ?? []), ...Object.keys(item.agentsStates ?? {})])
  return [...agents].map((subagentId) => {
    const state = item.agentsStates?.[subagentId]
    return {
      type: 'subagent',
      sessionId,
      subagentId,
      status: AGENT_STATUS[state?.status ?? 'running'] ?? 'running',
      description: state?.message ?? item.prompt ?? null
    }
  })
}

/** Tools are reported when they start. Finished text, plans, and compaction are reported when they complete. */
export function itemEvents(sessionId: string, item: CodexItem, phase: 'started' | 'completed'): AdapterEvent[] {
  if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
    return subagentEvents(sessionId, item)
  }
  if (phase === 'completed') {
    if (item.type === 'agentMessage' && item.text) {
      return [{ type: 'text', sessionId, text: item.text }]
    }
    if (item.type === 'plan' && item.text) {
      return [{ type: 'plan', sessionId, explanation: item.text, steps: [] }]
    }
    const image = item.type === 'imageView' ? item.path : item.type === 'imageGeneration' ? item.savedPath : null
    if (image) {
      return [{ type: 'media', sessionId, path: image }]
    }
    return item.type === 'contextCompaction' ? [{ type: 'compacted', sessionId }] : []
  }
  if (item.type === 'commandExecution') {
    return [{ type: 'tool', sessionId, name: 'Run', target: item.command ?? null }]
  }
  if (item.type === 'fileChange') {
    return [{ type: 'tool', sessionId, name: 'Edit', target: changedPaths(item).join(', ') || null }]
  }
  if (item.type === 'mcpToolCall') {
    return [{ type: 'tool', sessionId, name: item.tool ?? 'MCP tool', target: item.server ?? null }]
  }
  if (item.type === 'webSearch') {
    return [{ type: 'tool', sessionId, name: 'Web search', target: item.query || null }]
  }
  return []
}

export function planSteps(plan: unknown): AdapterPlanStep[] {
  if (!Array.isArray(plan)) {
    return []
  }
  return (plan as Array<{ step?: string; status?: string }>).map((entry) => ({
    step: entry.step ?? '',
    status:
      entry.status === 'completed' ? 'completed' : entry.status === 'inProgress' ? 'in-progress' : 'pending'
  }))
}

export function usageWindows(limits: CodexRateLimits): AdapterUsageWindow[] {
  return (['primary', 'secondary'] as const).flatMap((label) => {
    const window = limits[label]
    if (typeof window?.usedPercent !== 'number') {
      return []
    }
    return [
      {
        label,
        usedPercent: window.usedPercent,
        windowMinutes: window.windowDurationMins ?? null,
        resetsAt: window.resetsAt ?? null
      }
    ]
  })
}
