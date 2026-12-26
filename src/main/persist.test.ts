import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_CHAT_SETTINGS } from '../shared/ipc'
import { readSettings, rememberOpenedProject, updateSettings, writeSettings } from './persist'

describe('persist', () => {
  it('returns defaults when the settings file is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    expect(readSettings(dir)).toEqual({
      theme: 'graphite',
      composer: DEFAULT_CHAT_SETTINGS,
      lastProjectPath: null,
      recentProjects: [],
      windowBounds: null
    })
  })

  it('round-trips window bounds, theme, and last project path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    writeSettings(dir, {
      theme: 'docs',
      composer: DEFAULT_CHAT_SETTINGS,
      lastProjectPath: '/tmp/mini-next',
      recentProjects: ['/tmp/mini-next'],
      windowBounds: { x: 12, y: 24, width: 1400, height: 900 }
    })

    expect(readSettings(dir)).toEqual({
      theme: 'docs',
      composer: DEFAULT_CHAT_SETTINGS,
      lastProjectPath: '/tmp/mini-next',
      recentProjects: ['/tmp/mini-next'],
      windowBounds: { x: 12, y: 24, width: 1400, height: 900 }
    })
  })

  it('ignores a corrupt settings file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    writeFileSync(join(dir, 'carbonide-state.json'), '{nope')
    expect(readSettings(dir).theme).toBe('graphite')
  })

  it('remembers a successful project at the front of recents', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    rememberOpenedProject(dir, '/tmp/one')
    const next = rememberOpenedProject(dir, '/tmp/two')
    expect(next.lastProjectPath).toBe('/tmp/two')
    expect(next.recentProjects).toEqual(['/tmp/two', '/tmp/one'])
  })

  it('updates only the patched chat setting', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    updateSettings(dir, { composer: { followUp: 'steer' } })
    updateSettings(dir, { composer: { liveMarkdown: false } })
    updateSettings(dir, { chat: { lastChoice: { provider: 'codex' } } })
    expect(readSettings(dir).composer).toEqual({ ...DEFAULT_CHAT_SETTINGS, followUp: 'steer', liveMarkdown: false })
  })

  it('keeps the chat preferences when something else is saved, and drops damaged ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    const lastChoice = { provider: 'codex' as const, model: 'gpt', effort: 'high' }
    const custom = { provider: 'claude' as const, id: 'claude-next', label: 'Next' }
    updateSettings(dir, {
      chat: {
        lastChoice,
        projectChoices: { '/tmp/one': { provider: 'claude' }, '/tmp/two': { provider: 'gone' as 'claude' } },
        customModels: [custom, { ...custom, id: '' }]
      }
    })
    rememberOpenedProject(dir, '/tmp/one')
    expect(updateSettings(dir, { theme: 'docs' }).chat).toEqual({
      lastChoice,
      projectChoices: { '/tmp/one': { provider: 'claude' } },
      customModels: [custom]
    })
  })

  it('updates only the patched theme', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-'))
    rememberOpenedProject(dir, '/tmp/one')
    const next = updateSettings(dir, { theme: 'docs' })
    expect(next.theme).toBe('docs')
    expect(next.lastProjectPath).toBe('/tmp/one')
  })
})
