import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { layoutRootAllowed, openProjectPath, type IpcContext } from './ipc'
import { readSettings, rememberOpenedProject } from './persist'

function contextFor(dir: string, openProject: IpcContext['host']['openProject']): IpcContext {
  return {
    userDataDir: dir,
    getWindow: () => null,
    host: {
      start: () => undefined,
      stop: () => undefined,
      heartbeat: async () => ({ at: 1, count: 1 }),
      openProject,
      getProject: async () => null,
      onHeartbeat: () => undefined,
      onProjectChanged: () => undefined,
      getGraph: async () => null,
      onGraphUpdated: () => undefined,
      onGraphFailed: () => undefined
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

  it('still allows the open project when recents could not be saved', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-layout-root-'))
    const context = contextFor(dir, async () => ({ ok: true, root: '/tmp/mini-next' }))
    context.host.getProject = async () => '/tmp/mini-next'

    await expect(layoutRootAllowed(context, '/tmp/mini-next')).resolves.toBe(true)
    await expect(layoutRootAllowed(context, '/etc')).resolves.toBe(false)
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
