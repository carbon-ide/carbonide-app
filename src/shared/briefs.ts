export const BRIEF_STATUSES = ['missing', 'current', 'stale'] as const

export type BriefStatus = (typeof BRIEF_STATUSES)[number]

export type NodeBrief = {
  status: BriefStatus
  line: string | null
}

export type BriefSnapshot = {
  root: string
  hostId: string
  /** False while git is in the middle of a merge, rebase or cherry-pick. The marks can still change. */
  settled: boolean
  /** Keyed by node id and group id. */
  briefs: Record<string, NodeBrief>
  /** Lines for the console, such as brief files that were left alone. */
  notices: string[]
}

function isNodeBrief(value: unknown): value is NodeBrief {
  if (!value || typeof value !== 'object') {
    return false
  }
  const brief = value as NodeBrief
  return (
    (BRIEF_STATUSES as readonly unknown[]).includes(brief.status) &&
    (brief.line === null || typeof brief.line === 'string')
  )
}

export function isBriefSnapshot(value: unknown): value is BriefSnapshot {
  if (!value || typeof value !== 'object') {
    return false
  }
  const snapshot = value as BriefSnapshot
  return (
    typeof snapshot.root === 'string' &&
    snapshot.root.length > 0 &&
    typeof snapshot.hostId === 'string' &&
    snapshot.hostId.length > 0 &&
    typeof snapshot.settled === 'boolean' &&
    !!snapshot.briefs &&
    typeof snapshot.briefs === 'object' &&
    !Array.isArray(snapshot.briefs) &&
    Object.values(snapshot.briefs).every(isNodeBrief) &&
    Array.isArray(snapshot.notices) &&
    snapshot.notices.every((notice) => typeof notice === 'string')
  )
}
