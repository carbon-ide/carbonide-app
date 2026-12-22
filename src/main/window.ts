import type { BrowserWindowConstructorOptions } from 'electron'
import {
  APP_NAME,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  GRAPHITE_BACKGROUND,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  resolvePreloadPath
} from '../shared/shell'

export function createMainWindowOptions(preloadPath: string): BrowserWindowConstructorOptions {
  return {
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false,
    title: APP_NAME,
    backgroundColor: GRAPHITE_BACKGROUND,
    autoHideMenuBar: true,
    webPreferences: {
      preload: resolvePreloadPath(preloadPath),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false
    }
  }
}
