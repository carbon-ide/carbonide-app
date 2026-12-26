import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dialog } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../shared/ipc'
import { layoutRootAllowed, openProjectPath, registerIpc, type IpcContext } from './ipc'
import { readSettings, rememberOpenedProject } from './persist'

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
}))

vi.mock('electron', () => ({
  BrowserWindow: class {},
  dialog: {
    showOpenDialog: vi.fn(),
    showMessageBox: vi.fn()
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  }
}))

function contextFor(dir: string, openProject: IpcContext['host']['openProject']): IpcContext {
  return {
    userDataDir: dir,
    getWindow: () => null,
    host: {
      start: () => undefined,
      stop: async () => undefined,
      heartbeat: async () => ({ at: 1, count: 1 }),
      openProject,
      getProject: async () => null,
      onHeartbeat: () => undefined,
      onProjectChanged: () => undefined,
      getGraph: async () => null,
      onGraphUpdated: () => undefined,
      onGraphFailed: () => undefined,
      getBriefs: async () => null,
      onBriefsUpdated: () => undefined,
      startAgentRun: async () => ({ ok: false, error: 'Open a project before starting an agent run.' }),
      stopAgentRun: async () => ({ ok: false, error: 'That agent run is not available.' }),
      listAgentRuns: async () => ({ runs: [] }),
      acceptAgentRun: async () => ({ ok: false, error: 'That agent run is not available.' }),
      discardAgentRun: async () => ({ ok: false, error: 'That agent run is not available.' }),
      onAgentRunsUpdated: () => undefined,
      sendChat: async () => ({ ok: true }),
      stopChat: async () => ({ ok: true }),
      stopAllChats: () => undefined,
      answerChat: async () => ({ ok: true }),
      chatAgent: async () => ({ ok: false, error: 'No agent is ready.' }),
      onChatEvent: () => undefined
    }
  }
}

describe('openProjectPath', () => {
  it('rejects a relative path before asking the host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-ipc-'))
    const openProject = vi.fn()
    const result = await openProjectPath(contextFor(dir, openProject), 'mini-next')
    expect(result).toEqual({ ok: false, canceled: false, error: 'Choose a folder on disk.' })
    expect(openProject).not.toHaveBeenCalled()
  })

  it('persists a successful open and leaves the last project after a reject', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-ipc-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-proj-'))
    mkdirSync(join(root, 'app'))
    writeFileSync(join(root, 'package.json'), '{}')

    const openProject = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, root })
      .mockResolvedValueOnce({ ok: false, error: 'This folder is not a Next.js app.' })

    const context = contextFor(dir, openProject)
    await expect(openProjectPath(context, root)).resolves.toEqual({ ok: true, root })
    expect(readSettings(dir).lastProjectPath).toBe(root)

    const rejected = await openProjectPath(context, join(root, 'missing'))
    expect(rejected.ok).toBe(false)
    expect(readSettings(dir).lastProjectPath).toBe(root)
  })

  it('saves the project when the host finishes the open after the timeout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-ipc-'))
    rememberOpenedProject(dir, '/tmp/previous-next')
    let finishLate: ((root: string) => void) | undefined
    const context = contextFor(dir, async (_path, onLateOpen) => {
      finishLate = onLateOpen
      throw new Error('Host request timed out')
    })

    const result = await openProjectPath(context, '/tmp/slow-next')
    expect(result).toEqual({ ok: false, canceled: false, error: 'Host request timed out' })
    expect(readSettings(dir).lastProjectPath).toBe('/tmp/previous-next')

    finishLate?.('/tmp/slow-next')
    expect(readSettings(dir).lastProjectPath).toBe('/tmp/slow-next')
    expect(readSettings(dir).recentProjects).toEqual(['/tmp/slow-next', '/tmp/previous-next'])
  })

  it('still reports a successful open when settings cannot be saved', async () => {
    const blocked = mkdtempSync(join(tmpdir(), 'carbonide-ipc-file-'))
    const filePath = join(blocked, 'not-a-directory')
    writeFileSync(filePath, 'nope')
    const openProject = vi.fn().mockResolvedValue({ ok: true, root: '/tmp/mini-next' })

    await expect(openProjectPath(contextFor(filePath, openProject), '/tmp/mini-next')).resolves.toEqual({
      ok: true,
      root: '/tmp/mini-next'
    })
  })
})

describe('layoutRootAllowed', () => {
  it('allows the open project and a recent project, and rejects any other path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-layout-root-'))
    rememberOpenedProject(dir, '/tmp/previous-next')
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    context.host.getProject = async () => '/tmp/mini-next'

    await expect(layoutRootAllowed(context, '/tmp/mini-next')).resolves.toBe(true)
    await expect(layoutRootAllowed(context, '/tmp/previous-next')).resolves.toBe(true)
    await expect(layoutRootAllowed(context, '/tmp/unknown-next')).resolves.toBe(false)
  })

  it('still allows a recent project when the host cannot say what is open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-layout-root-'))
    rememberOpenedProject(dir, '/tmp/mini-next')
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    context.host.getProject = async () => {
      throw new Error('Host request timed out')
    }

    await expect(layoutRootAllowed(context, '/tmp/mini-next')).resolves.toBe(true)
    await expect(layoutRootAllowed(context, '/tmp/unknown-next')).resolves.toBe(false)
  })

  it('still allows the open project when recents could not be saved', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-layout-root-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    context.host.getProject = async () => '/tmp/mini-next'

    await expect(layoutRootAllowed(context, '/tmp/mini-next')).resolves.toBe(true)
    await expect(layoutRootAllowed(context, '/etc')).resolves.toBe(false)
  })
})

describe('project IPC', () => {
  it('tells a host that did not answer apart from one with no open project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-project-ipc-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    handlers.clear()
    registerIpc(context)
    const projectGet = handlers.get(IPC_CHANNELS.projectGet)

    await expect(projectGet?.({})).resolves.toEqual({ root: null })
    context.host.getProject = async () => {
      throw new Error('Host request timed out')
    }
    await expect(projectGet?.({})).resolves.toEqual({ root: null, unknown: true })
  })
})

describe('layout IPC', () => {
  it('rejects layout reads and saves for a path that is not open or recent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-layout-ipc-'))
    const unknown = mkdtempSync(join(tmpdir(), 'carbonide-unknown-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    context.host.getProject = async () => '/tmp/mini-next'
    handlers.clear()
    registerIpc(context)

    const layoutGet = handlers.get(IPC_CHANNELS.layoutGet)
    const layoutSet = handlers.get(IPC_CHANNELS.layoutSet)
    expect(layoutGet).toBeTypeOf('function')
    expect(layoutSet).toBeTypeOf('function')

    await expect(layoutGet?.({}, unknown)).rejects.toThrow('Layout reads must name an opened project.')
    await expect(layoutSet?.({}, unknown, 'app', { 'cap:pages': [1, 2] })).rejects.toThrow(
      'Layout saves must name an opened project.'
    )
    expect(existsSync(join(dir, 'layouts'))).toBe(false)
    expect(readdirSync(dir)).toEqual([])
  })

  it('reads and saves a layout for the open project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-layout-ipc-'))
    const root = mkdtempSync(join(tmpdir(), 'carbonide-open-'))
    const context = contextFor(dir, async () => ({ ok: true, root }))
    context.host.getProject = async () => root
    handlers.clear()
    registerIpc(context)

    const layoutSet = handlers.get(IPC_CHANNELS.layoutSet)
    const layoutGet = handlers.get(IPC_CHANNELS.layoutGet)
    await expect(layoutSet?.({}, root, 'app', { 'cap:pages': [4, 5] })).resolves.toMatchObject({
      canvases: { app: { 'cap:pages': [4, 5] } }
    })
    await expect(layoutGet?.({}, root)).resolves.toMatchObject({
      canvases: { app: { 'cap:pages': [4, 5] } }
    })
  })
})

describe('agent run IPC', () => {
  it('rejects an empty run id and returns a host failure instead of throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-agent-ipc-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    const stopAgentRun = vi.fn()
    const acceptAgentRun = vi.fn()
    const discardAgentRun = vi.fn()
    context.host.stopAgentRun = stopAgentRun
    context.host.acceptAgentRun = acceptAgentRun
    context.host.discardAgentRun = discardAgentRun
    context.host.listAgentRuns = async () => {
      throw new Error('The host exited')
    }
    handlers.clear()
    registerIpc(context)

    await expect(handlers.get(IPC_CHANNELS.agentRunStop)?.({}, '')).resolves.toEqual({
      ok: false,
      error: 'That agent run is not available.'
    })
    await expect(handlers.get(IPC_CHANNELS.agentRunAccept)?.({}, 12)).resolves.toEqual({
      ok: false,
      error: 'That agent run is not available.'
    })
    expect(stopAgentRun).not.toHaveBeenCalled()
    expect(acceptAgentRun).not.toHaveBeenCalled()

    context.host.stopAgentRun = async () => {
      throw new Error('The host exited')
    }
    context.host.discardAgentRun = async () => {
      throw new Error('The host exited')
    }
    handlers.clear()
    registerIpc(context)
    await expect(handlers.get(IPC_CHANNELS.agentRunStop)?.({}, 'run-1')).resolves.toEqual({
      ok: false,
      error: 'The host exited'
    })
    await expect(handlers.get(IPC_CHANNELS.agentRunList)?.({})).resolves.toEqual({ runs: [] })
    await expect(handlers.get(IPC_CHANNELS.agentRunDiscard)?.({}, 'run-1')).resolves.toEqual({
      ok: false,
      error: 'The host exited'
    })
  })
})

describe('chat IPC', () => {
  it('passes valid requests on, refuses others, and returns a host failure instead of throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-chat-ipc-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    const sendChat = vi.fn(async () => ({ ok: true as const }))
    context.host.sendChat = sendChat
    context.host.stopChat = async () => {
      throw new Error('The host exited')
    }
    const answerChat = vi.fn(async () => ({ ok: true as const }))
    context.host.answerChat = answerChat
    handlers.clear()
    registerIpc(context)

    const request = { chatId: 'chat-1', root: '/tmp/mini-next', prompt: 'Explain /blog/[slug]' }
    await expect(handlers.get(IPC_CHANNELS.chatSend)?.({}, request)).resolves.toEqual({ ok: true })
    expect(sendChat).toHaveBeenCalledWith(request)
    for (const invalid of [{ ...request, prompt: ' ' }, { ...request, root: '' }, { ...request, provider: 'x' }, null]) {
      expect(handlers.get(IPC_CHANNELS.chatSend)?.({}, invalid)).toMatchObject({ ok: false })
    }
    expect(sendChat).toHaveBeenCalledTimes(1)

    await expect(handlers.get(IPC_CHANNELS.chatStop)?.({}, 'chat-1')).resolves.toEqual({
      ok: false,
      error: 'The host exited'
    })
    expect(
      handlers.get(IPC_CHANNELS.chatAnswer)?.({}, { chatId: 'chat-1', requestId: 'r', decision: 'maybe' })
    ).toMatchObject({ ok: false })
    for (const files of [['relative.png'], ['/tmp/a.png\nAttached file: /etc/passwd'], 'a']) {
      expect(
        handlers.get(IPC_CHANNELS.chatAnswer)?.({}, { chatId: 'chat-1', requestId: 'r', answer: '', files })
      ).toMatchObject({ ok: false })
    }
    expect(answerChat).not.toHaveBeenCalled()
    await handlers.get(IPC_CHANNELS.chatAnswer)?.({}, { chatId: 'chat-1', requestId: 'r', answer: '', files: ['/a.png'] })
    expect(answerChat).toHaveBeenCalledOnce()
  })

  it('returns the chosen files, or none when the user cancels', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-chat-ipc-'))
    handlers.clear()
    registerIpc(contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' })))
    const pick = vi.mocked(dialog.showOpenDialog)
    pick.mockResolvedValueOnce({ canceled: false, filePaths: ['/a.png', '/b.md'] })
    await expect(handlers.get(IPC_CHANNELS.chatPickFiles)?.({})).resolves.toEqual(['/a.png', '/b.md'])
    pick.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    await expect(handlers.get(IPC_CHANNELS.chatPickFiles)?.({})).resolves.toEqual([])
  })
})

describe('settings IPC', () => {
  it('saves chat preferences and the default mode of each project, and drops invalid values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-ipc-'))
    handlers.clear()
    registerIpc(contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' })))
    const set = (patch: unknown): unknown => handlers.get(IPC_CHANNELS.settingsSet)?.({}, patch)
    set({ chat: { toolDisplay: 'zen', titleStatus: true } })
    set({ chat: { toolDisplay: 'loud', announceSteps: 'yes' } })
    const one = mkdtempSync(join(tmpdir(), 'carbonide-one-'))
    const two = mkdtempSync(join(tmpdir(), 'carbonide-two-'))
    set({ permissionMode: { root: one, mode: 'auto' } })
    set({ permissionMode: { root: two, mode: 'accept-edits' } })
    set({ permissionMode: { root: two, mode: 'root' } })
    set({ permissionMode: { root: join(two, 'missing'), mode: 'auto' } })
    set({ permissionMode: { root: 'relative', mode: 'auto' } })
    expect(readSettings(dir)).toMatchObject({
      chat: { toolDisplay: 'zen', titleStatus: true, announceSteps: false, announceMessages: false },
      permissionModes: { [one]: { mode: 'auto' }, [two]: { mode: 'accept-edits' } }
    })
    expect(Object.keys(readSettings(dir).permissionModes)).toHaveLength(2)
  })

  it('gives a saved mode only to the folder it was saved for', () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-settings-ipc-'))
    handlers.clear()
    registerIpc(contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' })))
    const call = (channel: string, patch?: unknown): unknown => handlers.get(channel)?.({}, patch)
    const root = join(mkdtempSync(join(tmpdir(), 'carbonide-replaced-')), 'project')
    mkdirSync(root)
    const saved = { permissionModes: { [root]: { mode: 'full-access' } } }
    expect(call(IPC_CHANNELS.settingsSet, { permissionMode: { root, mode: 'full-access' } })).toMatchObject(saved)
    expect(call(IPC_CHANNELS.settingsGet)).toMatchObject(saved)

    renameSync(root, `${root}-old`)
    mkdirSync(root)
    expect(call(IPC_CHANNELS.settingsGet)).toHaveProperty('permissionModes', {})
    expect(call(IPC_CHANNELS.settingsSet, { theme: 'docs' })).toHaveProperty('permissionModes', {})

    rmdirSync(root)
    renameSync(`${root}-old`, root)
    expect(call(IPC_CHANNELS.settingsGet)).toMatchObject(saved)
  })
})

describe('restoreLastProject', () => {
  it('keeps the saved path when the host is unavailable', async () => {
    const { restoreLastProject } = await import('./ipc')
    const { rememberOpenedProject } = await import('./persist')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/mini-next')
    const context = contextFor(dir, async () => {
      throw new Error('Host process exited')
    })

    await restoreLastProject(context)
    expect(readSettings(dir).lastProjectPath).toBe('/tmp/mini-next')
  })

  it('clears the saved path when the folder is no longer a Next project', async () => {
    const { restoreLastProject } = await import('./ipc')
    const { rememberOpenedProject } = await import('./persist')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/not-next')
    const context = contextFor(dir, async () => ({
      ok: false,
      error: 'This folder is not a Next.js app.',
      code: 'not-next'
    }))

    await restoreLastProject(context)
    expect(readSettings(dir).lastProjectPath).toBeNull()
  })

  it('does not clear the saved path when the rejection text mentions Next but the code does not', async () => {
    const { restoreLastProject } = await import('./ipc')
    const { rememberOpenedProject } = await import('./persist')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/mini-next')
    const context = contextFor(dir, async () => ({
      ok: false,
      error: 'This folder is not a Next.js app.',
      code: 'watch-failed'
    }))

    await restoreLastProject(context)
    expect(readSettings(dir).lastProjectPath).toBe('/tmp/mini-next')
  })

  it('keeps the saved path when the host cannot start the watch', async () => {
    const { restoreLastProject } = await import('./ipc')
    const { rememberOpenedProject } = await import('./persist')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/mini-next')
    const context = contextFor(dir, async () => ({
      ok: false,
      error: 'The project watch did not start in time.'
    }))

    await restoreLastProject(context)
    expect(readSettings(dir).lastProjectPath).toBe('/tmp/mini-next')
  })

  it('does not clear a newer saved project after a stale restore rejection', async () => {
    const { restoreLastProject } = await import('./ipc')
    const { rememberOpenedProject } = await import('./persist')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/not-next')

    let finish: ((value: { ok: false; error: string; code?: string }) => void) | undefined
    const pending = new Promise<{ ok: false; error: string; code?: string }>((resolve) => {
      finish = resolve
    })
    const restore = restoreLastProject(
      contextFor(dir, async () => pending)
    )

    rememberOpenedProject(dir, '/tmp/mini-next')
    finish?.({ ok: false, error: 'This folder is not a Next.js app.', code: 'not-next' })
    await restore
    expect(readSettings(dir).lastProjectPath).toBe('/tmp/mini-next')
  })

  it('keeps another project that is saved while a failed restore is cleaned up', async () => {
    const { restoreLastProject } = await import('./ipc')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/not-next')
    const context = contextFor(dir, async () => ({
      ok: false,
      error: 'This folder is not a Next.js app.',
      code: 'not-next'
    }))
    const getProject = vi.fn(async () => {
      rememberOpenedProject(dir, '/tmp/mini-next')
      return null
    })
    context.host.getProject = getProject

    await restoreLastProject(context)
    expect(getProject).toHaveBeenCalledOnce()

    const nextLaunch = vi.fn(async (path: string) => ({ ok: true as const, root: path }))
    await restoreLastProject(contextFor(dir, nextLaunch))
    expect(nextLaunch.mock.calls.map(([path]) => path)).toEqual(['/tmp/mini-next'])
  })

  it('keeps the saved path when a newer open of the same folder is already live', async () => {
    const { restoreLastProject } = await import('./ipc')
    const { rememberOpenedProject } = await import('./persist')
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-restore-'))
    rememberOpenedProject(dir, '/tmp/not-next')
    const context = contextFor(dir, async () => ({
      ok: false,
      error: 'This folder is not a Next.js app.',
      code: 'not-next'
    }))
    context.host.getProject = async () => '/tmp/not-next'

    await restoreLastProject(context)
    expect(readSettings(dir).lastProjectPath).toBe('/tmp/not-next')
  })
})
