import { BrowserWindow, dialog, ipcMain, type OpenDialogOptions } from 'electron'
import { isAbsolute } from 'node:path'
import {
  IPC_CHANNELS,
  isChatAnswerRequest,
  isChatId,
  isChatSendRequest,
  isLayoutPositions,
  isModelChoice,
  isThemeName,
  parseChatPreferences,
  type CarbonideSettings,
  type ChatResult,
  type LayoutLoad,
  type ProjectOpenResult,
  type ProjectSnapshot,
  type SettingsPatch
} from '../shared/ipc'
import {
  SKILLS_CHECK_FAILED,
  isSkillApprovals,
  type SkillsCheck,
  type SkillsRefusal,
  type SkillsResult
} from '../shared/skills'
import { APP_NAME } from '../shared/shell'
import type { HostRuntime } from './host'
import { readProjectLayout, writeProjectLayoutCanvas } from './layout'
import { forgetLastProject, readSettings, rememberOpenedProject, updateSettings } from './persist'
import { declinedSkills, declineSkills, shouldAsk } from './skills'

export type IpcContext = {
  userDataDir: string
  host: HostRuntime
  getWindow: () => BrowserWindow | null
}

export async function layoutRootAllowed(context: IpcContext, root: string): Promise<boolean> {
  try {
    if ((await context.host.getProject()) === root) {
      return true
    }
  } catch {
    // A host that cannot say what is open still leaves recent projects readable.
  }
  return readSettings(context.userDataDir).recentProjects.includes(root)
}

function fail(error: string): ProjectOpenResult {
  return { ok: false, canceled: false, error }
}

function rememberProject(context: IpcContext, root: string): void {
  try {
    rememberOpenedProject(context.userDataDir, root)
  } catch {
    // The host already opened the project. A settings write failure is separate.
  }
}

export async function openProjectPath(
  context: IpcContext,
  path: unknown
): Promise<ProjectOpenResult> {
  if (typeof path !== 'string' || path.trim().length === 0 || !isAbsolute(path)) {
    return fail('Choose a folder on disk.')
  }

  try {
    const result = await context.host.openProject(path, (root) => rememberProject(context, root))
    if (!result.ok) {
      return fail(result.error)
    }
    rememberProject(context, result.root)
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
      return { root: await context.host.getProject() } satisfies ProjectSnapshot
    } catch {
      return { root: null, unknown: true } satisfies ProjectSnapshot
    }
  })

  ipcMain.handle(IPC_CHANNELS.graphGet, async () => {
    try {
      return await context.host.getGraph()
    } catch {
      return null
    }
  })

  ipcMain.handle(IPC_CHANNELS.briefsGet, async () => {
    try {
      return await context.host.getBriefs()
    } catch {
      return null
    }
  })

  /** Every folder that the host checked. "Not now" names one of them, wherever the project path leads by then. */
  const checkedFolders = new Set<string>()

  ipcMain.handle(IPC_CHANNELS.skillsCheck, async (_event, root: unknown): Promise<SkillsCheck | SkillsRefusal | null> => {
    if (typeof root !== 'string') {
      return null
    }
    try {
      const state = await context.host.checkSkills(root)
      if (!state || 'error' in state) {
        return state
      }
      checkedFolders.add(state.folder)
      return { ...state, ask: shouldAsk(state, declinedSkills(context.userDataDir, state.folder)) }
    } catch {
      return { error: SKILLS_CHECK_FAILED }
    }
  })

  const changeSkills = async (
    root: unknown,
    folder: unknown,
    work: (root: string, folder: string) => Promise<SkillsResult>
  ): Promise<SkillsResult> => {
    if (typeof root !== 'string' || typeof folder !== 'string') {
      return { ok: false, changed: [], error: 'Open a project first.' }
    }
    try {
      return await work(root, folder)
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'The host did not answer.'
      return { ok: false, changed: [], error: `It is not known which files were changed: ${reason}` }
    }
  }

  ipcMain.handle(IPC_CHANNELS.skillsAdd, (_event, root: unknown, folder: unknown, changes: unknown) =>
    changeSkills(root, folder, (open, asked) =>
      context.host.addSkills(open, asked, isSkillApprovals(changes) ? changes : [])
    )
  )

  ipcMain.handle(IPC_CHANNELS.skillsRemove, async (_event, root: unknown, folder: unknown, changes: unknown) => {
    const result = await changeSkills(root, folder, (open, asked) =>
      context.host.removeSkills(open, asked, isSkillApprovals(changes) ? changes : [])
    )
    // The host refuses any other folder than the open one, so this is the folder that the files were in.
    if (typeof folder === 'string' && result.ok) {
      // Removing the files says no to adding them. If a teammate adds them again, a later update is still offered.
      try {
        declineSkills(context.userDataDir, folder, 0)
      } catch {
        // The files are gone all the same. The next start then asks once more.
      }
    }
    return result
  })

  ipcMain.handle(IPC_CHANNELS.skillsNotNow, async (_event, folder: unknown, version: unknown): Promise<void> => {
    // Only a project that was open has a checked folder.
    if (typeof folder === 'string' && checkedFolders.has(folder) && typeof version === 'number') {
      declineSkills(context.userDataDir, folder, version)
    }
  })

  ipcMain.handle(IPC_CHANNELS.layoutGet,async (_event, root: unknown): Promise<LayoutLoad> => {
    if (typeof root !== 'string' || root.length === 0) {
      throw new Error('Layout reads must name the project.')
    }
    if (!(await layoutRootAllowed(context, root))) {
      throw new Error('Layout reads must name an opened project.')
    }
    return readProjectLayout(context.userDataDir, root)
  })

  ipcMain.handle(
    IPC_CHANNELS.layoutSet,
    async (_event, root: unknown, canvas: unknown, positions: unknown): Promise<LayoutLoad> => {
      if (typeof root !== 'string' || root.length === 0) {
        throw new Error('Layout saves must name the open project.')
      }
      if (!(await layoutRootAllowed(context, root))) {
        throw new Error('Layout saves must name an opened project.')
      }
      if (typeof canvas !== 'string' || canvas.length === 0 || !isLayoutPositions(positions)) {
        throw new Error('Layout positions were not valid.')
      }
      return writeProjectLayoutCanvas(context.userDataDir, root, canvas, positions)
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
    const chat = parseChatPreferences((patch as SettingsPatch | null)?.chat)
    if (chat) {
      nextPatch.chat = chat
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

  const chatRequest = async (work: () => Promise<ChatResult>): Promise<ChatResult> => {
    try {
      return await work()
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'The host could not answer the chat.' }
    }
  }

  // A host that fails here rejects, so the window can tell that apart from a vendor without models.
  ipcMain.handle(IPC_CHANNELS.chatOptions, () => context.host.chatOptions())

  ipcMain.handle(IPC_CHANNELS.chatLimits, async (_event, request: unknown) =>
    isModelChoice(request) ? context.host.chatLimits(request) : []
  )

  ipcMain.handle(IPC_CHANNELS.chatSend, (_event, request: unknown) =>
    isChatSendRequest(request)
      ? chatRequest(() => context.host.sendChat(request))
      : ({ ok: false, error: 'Open a project and write a message first.' } satisfies ChatResult)
  )

  ipcMain.handle(IPC_CHANNELS.chatStop, (_event, chatId: unknown) =>
    isChatId(chatId)
      ? chatRequest(() => context.host.stopChat(chatId))
      : ({ ok: false, error: 'No turn is running.' } satisfies ChatResult)
  )

  ipcMain.handle(IPC_CHANNELS.chatAnswer, (_event, request: unknown) =>
    isChatAnswerRequest(request)
      ? chatRequest(() => context.host.answerChat(request))
      : ({ ok: false, error: 'That answer is not valid.' } satisfies ChatResult)
  )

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
      const opened = await context.host.openProject(settings.lastProjectPath, (root) =>
        rememberProject(context, root)
      )
      if (!opened.ok) {
        const latest = readSettings(context.userDataDir)
        if (
          latest.lastProjectPath === settings.lastProjectPath &&
          opened.code === 'not-next'
        ) {
          const live = await context.host.getProject().catch(() => undefined)
          if (live !== settings.lastProjectPath) {
            // Another project can be saved while the host answers.
            forgetLastProject(context.userDataDir, settings.lastProjectPath)
          }
        }
        return readSettings(context.userDataDir)
      }
      rememberProject(context, opened.root)
    } catch {
      return readSettings(context.userDataDir)
    }
  }
  return readSettings(context.userDataDir)
}
