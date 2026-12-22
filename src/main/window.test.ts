import { describe, expect, it } from 'vitest'
import {
  APP_NAME,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  GRAPHITE_BACKGROUND,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH
} from '../shared/shell'
import { createMainWindowOptions } from './window'

describe('createMainWindowOptions', () => {
  it('creates a graphite Carbonide window with a secure renderer', () => {
    const options = createMainWindowOptions('/app/out/preload/index.js')

    expect(options.title).toBe(APP_NAME)
    expect(options.backgroundColor).toBe(GRAPHITE_BACKGROUND)
    expect(options.width).toBe(DEFAULT_WINDOW_WIDTH)
    expect(options.height).toBe(DEFAULT_WINDOW_HEIGHT)
    expect(options.minWidth).toBe(MIN_WINDOW_WIDTH)
    expect(options.minHeight).toBe(MIN_WINDOW_HEIGHT)
    expect(options.show).toBe(false)
    expect(options.webPreferences).toMatchObject({
      preload: '/app/out/preload/index.js',
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false
    })
  })

  it('rejects a missing preload path instead of launching an insecure window', () => {
    expect(() => createMainWindowOptions('')).toThrow('Preload path is required')
  })
})
