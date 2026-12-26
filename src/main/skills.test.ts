import { mkdtempSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../shared/ipc'
import type { SkillsState } from '../shared/skills'
import type { HostRuntime } from './host'
import { registerIpc } from './ipc'
import { declinedSkills, declineSkills, shouldAsk } from './skills'

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>()
}))

vi.mock('electron', () => ({
  BrowserWindow: class {},
  dialog: {},
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, handler)
    }
  }
}))

const folder = (): string => mkdtempSync(join(tmpdir(), 'carbonide-answers-'))
const stateOf = (root: string, fields: Partial<SkillsState> = {}): SkillsState => ({
  root,
  folder: root,
  version: 2,
  offer: 'add',
  changes: [],
  paste: null,
  agentsLocked: null,
  present: [],
  notices: [],
  ...fields
})

describe('the saved answer', () => {
  it('holds per project and per person, also through a link to the project', () => {
    const [gene, teammate, project, other] = [folder(), folder(), folder(), folder()]
    declineSkills(gene, project, 1)
    expect(declinedSkills(gene, project)).toBe(1)
    expect(declinedSkills(gene, other)).toBeNull()
    expect(declinedSkills(teammate, project)).toBeNull()
    const link = join(folder(), 'link')
    symlinkSync(project, link)
    expect(declinedSkills(gene, link)).toBe(1)
    expect(readdirSync(project)).toEqual([])
  })

  it('counts as not given when it cannot be read', () => {
    const [person, project] = [folder(), folder()]
    declineSkills(person, project, 1)
    const [name] = readdirSync(join(person, 'skills'))
    writeFileSync(join(person, 'skills', name ?? ''), 'null')
    expect(declinedSkills(person, project)).toBeNull()
  })

  it('stops the question for good, and an update until the next version', () => {
    const add = stateOf('/a')
    const update = stateOf('/a', { offer: 'update' })
    expect([null, 0, 1, 2].map((declined) => shouldAsk(add, declined))).toEqual([true, false, false, false])
    expect([null, 0, 1, 2].map((declined) => shouldAsk(update, declined))).toEqual([true, true, true, false])
    expect(shouldAsk(stateOf('/a', { offer: 'none' }), null)).toBe(false)
  })
})

describe('skills IPC', () => {
  let person: string
  let root: string
  const host = { getProject: vi.fn(), checkSkills: vi.fn(), addSkills: vi.fn(), removeSkills: vi.fn() }
  const call = (channel: string, ...args: unknown[]): Promise<unknown> | undefined => handlers.get(channel)?.({}, ...args)

  beforeEach(() => {
    vi.resetAllMocks()
    ;[person, root] = [folder(), folder()]
    host.getProject.mockResolvedValue(root)
    host.checkSkills.mockResolvedValue(stateOf(root))
    host.addSkills.mockResolvedValue({ ok: true, changed: ['AGENTS.md'] })
    host.removeSkills.mockResolvedValue({ ok: true, changed: ['AGENTS.md'] })
    registerIpc({ userDataDir: person, host: host as unknown as HostRuntime, getWindow: () => null })
  })

  it('asks until the user says "Not now", and only for an opened project', async () => {
    expect(await call(IPC_CHANNELS.skillsCheck, root)).toMatchObject({ ask: true })
    await call(IPC_CHANNELS.skillsNotNow, '/somewhere/else', 2)
    await call(IPC_CHANNELS.skillsNotNow, root, 'x')
    expect(readdirSync(person)).toEqual([])
    await call(IPC_CHANNELS.skillsNotNow, root, 2)
    expect(await call(IPC_CHANNELS.skillsCheck, root)).toMatchObject({ ask: false, offer: 'add' })
    expect(host.addSkills).not.toHaveBeenCalled()
  })

  it.each([
    ['"Not now"', IPC_CHANNELS.skillsNotNow, 2],
    ['a removal', IPC_CHANNELS.skillsRemove, 0]
  ])('saves %s for the folder that was checked when the project link moves', async (_what, channel, saved) => {
    const other = folder()
    const link = join(folder(), 'link')
    symlinkSync(root, link)
    host.checkSkills.mockResolvedValue(stateOf(link, { folder: root }))
    await call(IPC_CHANNELS.skillsCheck, link)
    unlinkSync(link)
    symlinkSync(other, link)
    await call(channel, link, 2)
    expect(declinedSkills(person, root)).toBe(saved)
    expect(declinedSkills(person, other)).toBeNull()
  })

  it('does not ask again after a removal', async () => {
    await call(IPC_CHANNELS.skillsCheck, root)
    expect(await call(IPC_CHANNELS.skillsRemove, root)).toEqual({ ok: true, changed: ['AGENTS.md'] })
    expect(await call(IPC_CHANNELS.skillsCheck, root)).toMatchObject({ ask: false })
  })

  it('returns a host failure instead of throwing, and passes on no paths that are not text', async () => {
    host.checkSkills.mockRejectedValue(new Error('Host process exited'))
    host.removeSkills.mockRejectedValue(new Error('Host process exited'))
    expect(await call(IPC_CHANNELS.skillsCheck, root)).toBeNull()
    expect(await call(IPC_CHANNELS.skillsRemove, root)).toMatchObject({ ok: false, error: expect.stringContaining('exited') })
    await call(IPC_CHANNELS.skillsAdd, root, [1])
    expect(host.addSkills).toHaveBeenCalledWith(root, [])
  })
})
