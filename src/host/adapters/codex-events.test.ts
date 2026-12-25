import { describe, expect, it } from 'vitest'
import { itemEvents } from './codex-events'

describe('itemEvents', () => {
  it.each([
    ['started', 'running'],
    ['interacted', 'running'],
    ['completed', 'completed'],
    ['interrupted', 'stopped']
  ])('reports %s subagent activity as %s', (kind, status) => {
    const item = { id: 'i', type: 'subAgentActivity', kind, agentThreadId: 'child' }
    expect(itemEvents('s', item, 'completed')).toEqual([
      { type: 'subagent', sessionId: 's', subagentId: 'child', status, description: null }
    ])
  })
})
