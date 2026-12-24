import { BrowserWindow, dialog, ipcMain, type OpenDialogOptions } from 'electron'
import { isAbsolute } from 'node:path'
import {
  IPC_CHANNELS,
  isLayoutPositions,
  isThemeName,
  type CarbonideSettings,
  type ProjectOpenResult,
  type SettingsPatch
} from '../shared/ipc'
import { APP_NAME } from '../shared/shell'
import type { HostRuntime } from './host'
import { readSettings, rememberOpenedProject, updateSettings } from './persist'

export type IpcContext = {
  userDataDir: string
  host: HostRuntime
  getWindow: () => BrowserWindow | null
}

function fail(error: string): ProjectOpenResult {
  return { ok: false, canceled: false, error }
}

export async function openProjectPath(
  context: IpcContext,
  path: unknown
): Promise<ProjectOpenResult> {
  if (typeof path !== 'string' || path.trim().length === 0 || !isAbsolute(path)) {
    return fail('Choose a folder on disk.')
  }

  try {
    const result = await context.host.openProject(path)
    if (!result.ok) {
      return fail(result.error)
    }
    try {
      rememberOpenedProject(context.userDataDir, result.root)
    } catch {
      // The host already opened the project. A settings write failure is separate.
    }
    return { ok: true, root: result.root }
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'The host could not open that folder.')
  }
}

export function registerIpc(context: IpcContext): void {
  ipcMain.handle(IPC_CHANNELS.hostHeartbeat, async () => {
    return context.host.heartbeat()
  })

  ipcMain.handle(IPC_CHANNELS.projectOpen, async () => {
    const window = context.getWindow()
    const options: OpenDialogOptions = {
      title: 'Open project',
      properties: ['openDirectory']
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)

    if (result.canceled || result.filePaths.length === 0) {
      return { ok: false, canceled: true } satisfies ProjectOpenResult
    }

    return openProjectPath(context, result.filePaths[0])
  })

  ipcMain.handle(IPC_CHANNELS.projectOpenPath, async (_event, path: unknown) => {
    if (typeof path !== 'string' || !readSettings(context.userDataDir).recentProjects.includes(path)) {
      return fail('Choose a recent project.')
    }
    return openProjectPath(context, path)
  })

  ipcMain.handle(IPC_CHANNELS.projectGet, async () => {
    try {
      return { root: await context.host.getProject() }
    } catch {
      return { root: null }
    }
  })

  ipcMain.handle(IPC_CHANNELS.graphGet, async () => {
    try {
      return await context.host.getGraph()
    } catch {
      return null
    }
  })

  ipcMain.handle(IPC_CHANNELS.layoutGet, async () => {
    return context.host.getLayout()
  })

  ipcMain.handle(
    IPC_CHANNELS.layoutSet,
    async (_event, root: unknown, canvas: unknown, positions: unknown) => {
      if (typeof root !== 'string' || root.length === 0) {
        throw new Error('Layout saves must name the open project.')
      }
      if (typeof canvas !== 'string' || canvas.length === 0 || !isLayoutPositions(positions)) {
        throw new Error('Layout positions were not valid.')
      }
      return context.host.setLayout(root, canvas, positions)
    }
  )

  ipcMain.handle(IPC_CHANNELS.recentsGet, () => {
    return readSettings(context.userDataDir).recentProjects
  })

  ipcMain.handle(IPC_CHANNELS.settingsGet, () => {
    return readSettings(context.userDataDir)
  })

  ipcMain.handle(IPC_CHANNELS.settingsSet, (_event, patch: unknown) => {
    const nextPatch: SettingsPatch = {}
    if (patch && typeof patch === 'object' && isThemeName((patch as SettingsPatch).theme)) {
      nextPatch.theme = (patch as SettingsPatch).theme
    }
    return updateSettings(context.userDataDir, nextPatch)
  })

  ipcMain.handle(IPC_CHANNELS.agentRunStart, async () => {
    try {
      return await context.host.startAgentRun()
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'The host could not start the agent run.'
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunStop, async (_event, runId: unknown) => {
    if (typeof runId !== 'string' || runId.trim().length === 0) {
      return { ok: false, error: 'That agent run is not available.' }
    }
    try {
      return await context.host.stopAgentRun(runId)
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'The host could not stop the agent run.'
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunList, async () => {
    try {
      return await context.host.listAgentRuns()
    } catch {
      return { runs: [] }
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunAccept, async (_event, runId: unknown) => {
    if (typeof runId !== 'string' || runId.trim().length === 0) {
      return { ok: false, error: 'That agent run is not available.' }
    }
    try {
      return await context.host.acceptAgentRun(runId)
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'The host could not accept the agent run.'
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunDiscard, async (_event, runId: unknown) => {
    if (typeof runId !== 'string' || runId.trim().length === 0) {
      return { ok: false, error: 'That agent run is not available.' }
    }
    try {
      return await context.host.discardAgentRun(runId)
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'The host could not discard the agent run.'
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.appAbout, async () => {
    const window = context.getWindow()
    const options = {
      type: 'info' as const,
      title: `About ${APP_NAME}`,
      message: APP_NAME,
      detail: 'Carbonide is a node-and-flow IDE for Next.js apps.\nVersion 0.1.0'
    }
    if (window) {
      await dialog.showMessageBox(window, options)
      return
    }
    await dialog.showMessageBox(options)
  })
}

export function broadcastToWindows(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send(channel, payload)
  }
}

export async function restoreLastProject(context: IpcContext): Promise<CarbonideSettings> {
  const settings = readSettings(context.userDataDir)
  if (settings.lastProjectPath) {
    try {
      const opened = await context.host.openProject(settings.lastProjectPath)
      if (!opened.ok) {
        const latest = readSettings(context.userDataDir)
        if (
          latest.lastProjectPath === settings.lastProjectPath &&
          opened.code === 'not-next'
        ) {
          const live = await context.host.getProject().catch(() => undefined)
          if (live !== settings.lastProjectPath) {
            updateSettings(context.userDataDir, { lastProjectPath: null })
          }
        }
        return readSettings(context.userDataDir)
      }
      try {
        rememberOpenedProject(context.userDataDir, opened.root)
      } catch {
        // Keep the live project even if recents cannot be saved.
      }
    } catch {
      return readSettings(context.userDataDir)
    }
  }
  return readSettings(context.userDataDir)
}
