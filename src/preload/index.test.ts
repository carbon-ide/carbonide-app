import { describe, expect, it, vi } from 'vitest'
import { APP_NAME } from '../shared/shell'

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: vi.fn()
  }
}))

describe('exposeCarbonideApi', () => {
  it('exposes the Carbonide API through the context bridge', async () => {
    const { exposeCarbonideApi } = await import('./index')
    const expose = vi.fn()

    exposeCarbonideApi(true, expose)

    expect(expose).toHaveBeenCalledWith('carbonide', { appName: APP_NAME })
  })

  it('refuses to attach APIs when context isolation is off', async () => {
    const { exposeCarbonideApi } = await import('./index')
    const expose = vi.fn()

    expect(() => exposeCarbonideApi(false, expose)).toThrow(
      'Carbonide requires context isolation'
    )
    expect(expose).not.toHaveBeenCalled()
  })

  it('does not expose APIs outside an Electron preload process', async () => {
    const { contextBridge } = await import('electron')

    await import('./index')

    expect(contextBridge.exposeInMainWorld).not.toHaveBeenCalled()
  })
})
