import { describe, expect, it } from 'vitest'
import {
  FAKE_CAPABILITIES,
  capabilityAllows,
  isAdapterCapabilities,
  isAdapterDescriptor,
  isAdapterEvent,
  isAdapterProvider,
  isPermissionMode
} from './adapters'

describe('adapter shared types', () => {
  it('accepts the three vendor providers and the fake adapter', () => {
    expect(isAdapterProvider('claude')).toBe(true)
    expect(isAdapterProvider('codex')).toBe(true)
    expect(isAdapterProvider('cursor')).toBe(true)
    expect(isAdapterProvider('fake')).toBe(true)
    expect(isAdapterProvider('acp')).toBe(false)
  })

  it('names only the permission modes the interface knows', () => {
    expect(isPermissionMode('supervised')).toBe(true)
    expect(isPermissionMode('full-access')).toBe(true)
    expect(isPermissionMode('bypass')).toBe(false)
    expect(capabilityAllows(FAKE_CAPABILITIES, 'supervised')).toBe(true)
    expect(
      capabilityAllows({ ...FAKE_CAPABILITIES, permissionModes: ['supervised'] }, 'full-access')
    ).toBe(false)
  })

  it('does not advertise fake steer, attachment, or rewind operations', () => {
    expect(FAKE_CAPABILITIES.steer).toBe(false)
    expect(FAKE_CAPABILITIES.attachments).toBe(false)
    expect(FAKE_CAPABILITIES.rewind).toBe(false)
    expect(FAKE_CAPABILITIES.questions).toBe(true)
    expect(FAKE_CAPABILITIES.resume).toBe(true)
  })

  it('accepts honest capability and event payloads', () => {
    expect(isAdapterCapabilities(FAKE_CAPABILITIES)).toBe(true)
    expect(
      isAdapterDescriptor({
        provider: 'claude',
        available: false,
        capabilities: { ...FAKE_CAPABILITIES, permissionModes: [], models: [] },
        login: { provider: 'claude', state: 'missing', hint: 'Sign in with the Claude vendor tool, then try again.' }
      })
    ).toBe(true)
    expect(
      isAdapterEvent({
        type: 'permission',
        sessionId: 's1',
        requestId: 'p1',
        tool: 'Write',
        detail: 'Write a file'
      })
    ).toBe(true)
    const tool = { type: 'tool', sessionId: 's1', name: 'shell', target: null }
    expect(isAdapterEvent(tool)).toBe(true)
    expect(isAdapterEvent({ ...tool, callId: 'c1' })).toBe(true)
    expect(isAdapterEvent({ ...tool, callId: '' })).toBe(false)
    expect(isAdapterEvent({ type: 'text', sessionId: 's1' })).toBe(false)
  })
})
