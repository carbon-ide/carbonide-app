export const FLOW_ROLES = [
  'plain',
  'if',
  'loop',
  'try',
  'return',
  'merge',
  'statement',
  'other'
] as const

export type FlowRole = (typeof FLOW_ROLES)[number]

const ROLE_ALIASES: Record<string, FlowRole> = {
  catch: 'try',
  finally: 'try',
  throw: 'return'
}

export function resolveFlowRole(role?: string | null): FlowRole {
  if (!role) {
    return 'plain'
  }
  const key = role.trim().toLowerCase()
  if ((FLOW_ROLES as readonly string[]).includes(key)) {
    return key as FlowRole
  }
  return ROLE_ALIASES[key] ?? 'other'
}

export function flowRoleLabel(role: FlowRole): string {
  return role === 'plain' ? 'Plain' : role
}
