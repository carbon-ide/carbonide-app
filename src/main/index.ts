import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'
import {
  isAllowedRendererUrl,
  resolveDevRendererUrl,
  shouldQuitOnAllWindowsClosed
} from '../shared/shell'
import { createMainWindowOptions } from './window'

function getDevRendererUrl(): string | undefined {
  return resolveDevRendererUrl(process.env.ELECTRON_RENDERER_URL, app.isPackaged)
}

function loadRenderer(mainWindow: BrowserWindow): void {
  const rendererDevUrl = getDevRendererUrl()

  if (rendererDevUrl) {
    void mainWindow.loadURL(rendererDevUrl)
    return
  }

  void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
}

function createWindow(): void {
  const mainWindow = new BrowserWindow(
    createMainWindowOptions(join(__dirname, '../preload/index.js'))
  )

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler(() => {
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedRendererUrl(url, getDevRendererUrl())) {
      event.preventDefault()
    }
  })

  loadRenderer(mainWindow)
}

app.whenReady().then(() => {
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (shouldQuitOnAllWindowsClosed(process.platform)) {
    app.quit()
  }
})
