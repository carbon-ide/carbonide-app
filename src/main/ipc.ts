import { BrowserWindow, dialog, ipcMain, type OpenDialogOptions } from 'electron'
import { isAbsolute } from 'node:path'
import {
  IPC_CHANNELS,
  isChatAnswerRequest,
  isChatControlRequest,
  isChatId,
  isChatSendRequest,
  isChatSteerRequest,
  isLayoutPositions,
  isModelChoice,
  isSavedPermissionMode,
  isThemeName,
  parseChatPreferences,
  parseChatSettings,
  readChatView,
  type CarbonideSettings,
  type ChatAgentResult,
  type ChatCatalog,
  type ChatResult,
  type LayoutLoad,
  type ProjectOpenResult,
  type ProjectSnapshot,
  type SettingsPatch
} from '../shared/ipc'
import { isAbsoluteAdapterCwd } from '../shared/adapters'
import { isPreviewRequest, type FilesResult, type PreviewResult } from '../shared/chat'
import { APP_NAME } from '../shared/shell'
import { describeFiles, removeOldAttachments, saveAttachment } from './attachments'
import type { HostRuntime } from './host'
import { readProjectLayout, writeProjectLayoutCanvas } from './layout'
import { forgetLastProject, readSettings, rememberOpenedProject, updateSettings } from './persist'
import { readPreview } from './preview'

export type IpcContext = {
  userDataDir: string
  host: HostRuntime
  getWindow: () => BrowserWindow | null
}

export async function layoutRootAllowed(context: IpcContext, root: string): Promise<boolean> {
  try {
    if ((await context.host.getProject()).root === root) {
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
    return { ok: true, root: result.root, folder: result.folder }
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

  ipcMain.handle(IPC_CHANNELS.projectGet, async (): Promise<ProjectSnapshot> => {
    try {
      return await context.host.getProject()
    } catch {
      return { root: null, unknown: true }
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
    const raw = (patch && typeof patch === 'object' ? patch : {}) as SettingsPatch
    const { theme, chatView, permissionMode } = raw
    if (isThemeName(theme)) {
      nextPatch.theme = theme
    }
    nextPatch.composer = parseChatSettings(raw.composer)
    const chat = parseChatPreferences(raw.chat)
    if (chat) {
      nextPatch.chat = chat
    }
    if (chatView) {
      nextPatch.chatView = readChatView(chatView)
    }
    if (isSavedPermissionMode(permissionMode) && isAbsoluteAdapterCwd(permissionMode.root)) {
      nextPatch.permissionMode = permissionMode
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

  ipcMain.handle(IPC_CHANNELS.chatSteer, (_event, request: unknown) =>
    isChatSteerRequest(request)
      ? chatRequest(() => context.host.steerChat(request))
      : ({ ok: false, error: 'Write a message first.' } satisfies ChatResult)
  )

  ipcMain.handle(IPC_CHANNELS.chatControl, (_event, request: unknown) =>
    isChatControlRequest(request)
      ? chatRequest(() => context.host.controlChat(request))
      : ({ ok: false, error: 'That action is not valid.' } satisfies ChatResult)
  )

  // A failure of these two reaches the renderer, because an empty list would say that there are no skills or agents.
  ipcMain.handle(IPC_CHANNELS.chatCatalog, async (_event, root: unknown): Promise<ChatCatalog> =>
    typeof root === 'string' && root ? context.host.getChatCatalog(root) : { files: [], skills: [] }
  )

  ipcMain.handle(IPC_CHANNELS.chatAgents, () => context.host.listAgents())

  ipcMain.handle(IPC_CHANNELS.filesDescribe, async (_event, paths: unknown): Promise<FilesResult> => {
    const valid = Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : []
    return describeFiles(valid)
  })

  ipcMain.handle(IPC_CHANNELS.filesSave, async (_event, name: unknown, data: unknown): Promise<FilesResult> => {
    if (typeof name !== 'string' || !(data instanceof Uint8Array)) {
      return { files: [], errors: ['That file could not be attached.'] }
    }
    return saveAttachment(context.userDataDir, name, data)
  })

  ipcMain.handle(IPC_CHANNELS.filesPick, async (_event, what: unknown): Promise<FilesResult> => {
    const window = context.getWindow()
    const options: OpenDialogOptions =
      what === 'folder'
        ? { title: 'Attach a folder', properties: ['openDirectory'] }
        : { title: 'Attach files', properties: ['openFile', 'multiSelections'] }
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return describeFiles(result.canceled ? [] : result.filePaths)
  })

  /** The folders of the runs. The host sends the list before the agent of a new run starts. */
  let runFolders: string[] = []
  context.host.onAgentRunsUpdated(({ runs }) => {
    runFolders = runs.map((run) => run.cwd)
  })

  /**
   * The ones of these folders that the user opened as a project, or that a run works in. A preview may follow links to
   * another computer inside them, so the window can only choose among folders that are known here.
   */
  async function openedFolders(folders: string[]): Promise<string[]> {
    const known = new Set([...runFolders, ...readSettings(context.userDataDir).recentProjects])
    if (folders.some((folder) => !known.has(folder))) {
      // The project is missing from the recent ones when the settings could not be saved.
      const project = await context.host.getProject().catch(() => null)
      if (project?.root) {
        known.add(project.root)
      }
    }
    return folders.filter((folder) => known.has(folder))
  }

  ipcMain.handle(IPC_CHANNELS.filesPreview, async (_event, request: unknown): Promise<PreviewResult> => {
    return isPreviewRequest(request)
      ? readPreview({ path: request.path, bases: await openedFolders(request.bases) })
      : { ok: false, error: 'That file could not be opened.' }
  })

  void removeOldAttachments(context.userDataDir)

  ipcMain.handle(IPC_CHANNELS.chatAgent, async (_event, chatId: unknown): Promise<ChatAgentResult> => {
    if (!isChatId(chatId)) {
      return { ok: false, error: 'Open a project first.' }
    }
    try {
      return await context.host.chatAgent(chatId)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'The host could not check the agents.' }
    }
  })

  ipcMain.handle(IPC_CHANNELS.chatPickFiles, async (): Promise<string[]> => {
    const window = context.getWindow()
    const options: OpenDialogOptions = { title: 'Attach files', properties: ['openFile', 'multiSelections'] }
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return result.canceled ? [] : result.filePaths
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
          if (live?.root !== settings.lastProjectPath) {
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
