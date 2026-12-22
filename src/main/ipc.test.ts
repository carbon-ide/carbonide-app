import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { openProjectPath, type IpcContext } from './ipc'
import { readSettings } from './persist'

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
      onProjectChanged: () => undefined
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
})
