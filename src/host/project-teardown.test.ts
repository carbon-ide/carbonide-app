import { describe, expect, it } from 'vitest'
import { outgoingProjectRoot } from './project-teardown'

describe('outgoingProjectRoot', () => {
  it('keeps sessions when the current project is reopened', () => {
    expect(outgoingProjectRoot('/tmp/app', '/tmp/app')).toBeNull()
  })

  it('stops the outgoing project when the root changes', () => {
    expect(outgoingProjectRoot('/tmp/app', '/tmp/other')).toBe('/tmp/app')
  })

  it('stops the lost project when a watch cannot be kept', () => {
    expect(outgoingProjectRoot('/tmp/app', null)).toBe('/tmp/app')
  })

  it('leaves sessions alone when no project was open', () => {
    expect(outgoingProjectRoot(null, '/tmp/app')).toBeNull()
    expect(outgoingProjectRoot(null, null)).toBeNull()
  })

  it('releases only the closed project', () => {
    expect(outgoingProjectRoot('/tmp/app', null)).toBe('/tmp/app')
  })
})
