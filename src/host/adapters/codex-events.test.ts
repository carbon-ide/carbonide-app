import { describe, expect, it } from 'vitest'
import { itemEvents } from './codex-events'

describe('itemEvents', () => {
  it('reports an image the agent looked at or made', () => {
    const viewed = { id: 'i', type: 'imageView', path: '/tmp/shot.png' }
    const made = { id: 'j', type: 'imageGeneration', savedPath: '/tmp/logo.png' }
    expect(itemEvents('s', viewed, 'completed')).toEqual([{ type: 'media', sessionId: 's', path: '/tmp/shot.png' }])
    expect(itemEvents('s', made, 'completed')).toEqual([{ type: 'media', sessionId: 's', path: '/tmp/logo.png' }])
    expect(itemEvents('s', { ...made, savedPath: null }, 'completed')).toEqual([])
  })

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
