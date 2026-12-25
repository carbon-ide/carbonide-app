import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { backupsOf, newProject, readTree, startRun, stopRun, writeFiles, type StartedRun } from './accept.fixtures'
import { createAgentRunHost, type AgentRunHost } from './agent-runs'
import { canCreateSymlink } from './agent-runs.fixtures'
import { disk } from './disk.fixtures'

vi.mock('node:fs', async (original) => (await import('./disk.fixtures')).watchDisk(await original()))

const LINES = ['one', 'two', 'three', 'four', 'five', 'six']
const text = (changes: Record<number, string> = {}): string =>
  LINES.map((line, index) => `${changes[index + 1] ?? line}\n`).join('')

const FINISHED = {
  'package.json': '{}\n',
  'app/parts.txt': text({ 1: 'agent', 4: 'other' }),
  'app/same.txt': text({ 2: 'agent' }),
  'new/deep/file.txt': 'added\n',
  'swap/inside.txt': 'folder\n',
  'logo.png': 'agent\0',
  'untouched.txt': 'other\n'
}
const REPLACED = [text({ 2: 'other' }), 'gone, other\n', 'other\0'].sort()

/** A run with every kind of change, in a project that someone else changed too. */
function prepare(): StartedRun & { project: string } {
  const project = newProject({
    'app/parts.txt': text(),
    'app/same.txt': text(),
    'gone.txt': 'gone\n',
    'old/only.txt': 'old\n',
    swap: 'file\n',
    'logo.png': 'start\0',
    'untouched.txt': 'start\n'
  })
  const run = startRun(project)
  for (const path of ['gone.txt', 'old', 'swap']) {
    rmSync(join(run.cwd, path), { recursive: true })
  }
  writeFiles(run.cwd, {
    'app/parts.txt': text({ 1: 'agent' }),
    'app/same.txt': text({ 2: 'agent' }),
    'new/deep/file.txt': 'added\n',
    'swap/inside.txt': 'folder\n',
    'logo.png': 'agent\0'
  })
  writeFiles(project, {
    'app/parts.txt': text({ 4: 'other' }),
    'app/same.txt': text({ 2: 'other' }),
    'gone.txt': 'gone, other\n',
    'logo.png': 'other\0',
    'untouched.txt': 'other\n'
  })
  stopRun(run)
  return { ...run, project }
}

/** Stops the app at one disk change. Nothing after it reaches the disk, not even cleanup. */
function crashAt(change: number, work: () => unknown): boolean {
  let count = 0
  let crashed = false
  disk.before = () => {
    crashed ||= count === change
    count += 1
    if (crashed) {
      throw new Error('The app stopped.')
    }
  }
  try {
    work()
  } catch {
    // The app is gone at this point, so nothing can handle the error.
  } finally {
    disk.before = null
  }
  return crashed
}

/** The next launch finishes a recorded Accept. One without a record never changed the project, so Accept is clicked again. */
function finish(run: StartedRun & { project: string }, unchanged: Record<string, string>): AgentRunHost {
  const host = createAgentRunHost({ runsDir: run.runsDir })
  if (host.list().some((entry) => !entry.settled)) {
    expect(readTree(run.project)).toEqual(unchanged)
    expect(host.accept(run.id, run.project)).toMatchObject({ ok: true })
  }
  return host
}

describe('an interrupted accept', () => {
  afterEach(() => {
    disk.before = null
  })

  it('ends with the same files and backups when it stops before, during or after any write', () => {
    let change = 0
    for (; change < 1000; change += 1) {
      const run = prepare()
      const before = readTree(run.project)
      if (!crashAt(change, () => run.host.accept(run.id, run.project))) {
        break
      }
      const host = finish(run, before)
      expect(readTree(run.project), `stopped at change ${change}`).toEqual(FINISHED)
      expect(existsSync(join(run.project, 'old'))).toBe(false)
      expect(backupsOf(run).sort(), `stopped at change ${change}`).toEqual(REPLACED)
      expect(host.list()[0]?.warning).toContain('app/same.txt, gone.txt, logo.png')
      expect(existsSync(run.cwd)).toBe(false)
    }
    // Fewer stops would mean that the writes are no longer covered.
    expect(change).toBeGreaterThan(60)
  }, 60_000)

  it('ends with the same files when finishing is interrupted as well', () => {
    let stoppedTwice = 0
    for (let first = 20; first < 200; first += 13) {
      for (let second = 0; second < 100; second += 9) {
        const run = prepare()
        const before = readTree(run.project)
        if (!crashAt(first, () => run.host.accept(run.id, run.project))) {
          break
        }
        stoppedTwice += crashAt(second, () => createAgentRunHost({ runsDir: run.runsDir })) ? 1 : 0
        finish(run, before)
        expect(readTree(run.project), `stopped at ${first}, then at ${second}`).toEqual(FINISHED)
        expect(backupsOf(run).sort(), `stopped at ${first}, then at ${second}`).toEqual(REPLACED)
      }
    }
    expect(stoppedTwice).toBeGreaterThan(20)
  }, 60_000)

  it('combines what someone else saves before it is finished', () => {
    let edited = 0
    for (let change = 0; change < 1000; change += 3) {
      const run = prepare()
      if (!crashAt(change, () => run.host.accept(run.id, run.project))) {
        break
      }
      const recordPath = join(run.runsDir, run.id, 'run.json')
      if (!existsSync(recordPath) || JSON.parse(readFileSync(recordPath, 'utf8')).settled) {
        // This Accept was already complete, so a later edit has nothing to do with it.
        continue
      }
      edited += 1
      const parts = join(run.project, 'app/parts.txt')
      writeFileSync(parts, readFileSync(parts, 'utf8').replace('six', 'later'))
      writeFileSync(join(run.project, 'app/same.txt'), text({ 2: 'later' }))
      writeFiles(run.project, { 'gone.txt': 'created again\n' })
      rmSync(join(run.project, 'new'), { recursive: true, force: true })
      finish(run, readTree(run.project))
      expect(readTree(run.project), `stopped at change ${change}`).toEqual({
        ...FINISHED,
        'app/parts.txt': text({ 1: 'agent', 4: 'other', 6: 'later' })
      })
      expect(backupsOf(run, 'app/same.txt')).toContain(text({ 2: 'later' }))
      expect(backupsOf(run, 'gone.txt')).toContain('created again\n')
    }
    expect(edited).toBeGreaterThan(15)
  }, 60_000)

  function failAt(run: StartedRun & { project: string }, path: string): string {
    disk.before = (target, operation) => {
      if (operation === 'renameSync' && target === join(run.project, path)) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      }
    }
    const accepted = run.host.accept(run.id, run.project)
    disk.before = null
    expect(accepted.ok).toBe(false)
    return accepted.ok ? '' : accepted.error
  }

  it('keeps the run, says what is left, and finishes on the next Accept when the disk is full', () => {
    const run = prepare()
    const error = failAt(run, 'app/same.txt')
    expect(error).toContain('no space left')
    expect(error).toContain('Still to apply: app/same.txt, logo.png, new/deep/file.txt, swap/inside.txt.')
    expect(error).toContain('replaced other changes in app/same.txt, gone.txt.')
    expect(error).toContain(join(run.runsDir, 'backups', run.id))
    expect(existsSync(run.cwd)).toBe(true)
    expect(run.host.list()[0]?.warning).toContain('Accept is not finished')
    expect(Object.keys(readTree(run.project)).filter((path) => path.includes('.carbonide-'))).toEqual([])

    const accepted = run.host.accept(run.id, run.project)
    expect(accepted).toMatchObject({ ok: true })
    expect(readTree(run.project)).toEqual(FINISHED)
    // The message about the interruption goes away with it.
    expect(run.host.list()[0]?.warning).not.toContain('not finished')
  })

  it('waits for a project folder that is missing at the next launch', () => {
    const run = prepare()
    failAt(run, 'app/same.txt')
    const away = `${run.project}-away`
    renameSync(run.project, away)
    const host = createAgentRunHost({ runsDir: run.runsDir })
    expect(host.list()[0]).toMatchObject({ projectMissing: true, settled: null })
    expect(host.list()[0]?.warning).toContain('is missing')
    renameSync(away, run.project)
    createAgentRunHost({ runsDir: run.runsDir })
    expect(readTree(run.project)).toEqual(FINISHED)
  })

  it('warns before each new set of backups is deleted, and then discards', () => {
    const run = prepare()
    failAt(run, 'app/same.txt')
    // The failed Accept named the first backups. Another try makes a new one that nobody was told about.
    writeFileSync(join(run.project, 'gone.txt'), 'created again\n')
    disk.before = (target, operation) => {
      if (operation === 'renameSync' && target === join(run.project, 'app/same.txt')) {
        throw new Error('ENOSPC')
      }
    }
    const host = createAgentRunHost({ runsDir: run.runsDir })
    disk.before = null
    const first = host.discard(run.id)
    expect(first.ok ? '' : first.error).toContain('gone.txt')
    expect(backupsOf(run, 'gone.txt').sort()).toEqual(['created again\n', 'gone, other\n'])
    expect(host.discard(run.id)).toEqual({ ok: true, run: null })
    expect(backupsOf(run)).toEqual([])
  })

  it('discards at once when every backup was already named', () => {
    const run = prepare()
    expect(failAt(run, 'app/same.txt')).toContain('gone.txt')
    expect(run.host.discard(run.id)).toEqual({ ok: true, run: null })
    expect(run.host.list()).toEqual([])
  })

  it.runIf(canCreateSymlink()).each(['project folder', 'folder inside it'])(
    'does not write, delete or clean up through a %s that became a link',
    (kind) => {
      const run = prepare()
      // Stops with the temporary file of app/parts.txt still there.
      let stopped = false
      disk.before = (target, operation) => {
        stopped ||= operation === 'renameSync' && target === join(run.project, 'app/parts.txt')
        if (stopped) {
          throw new Error('The app stopped.')
        }
      }
      expect(() => run.host.accept(run.id, run.project)).not.toThrow()
      disk.before = null
      expect(stopped).toBe(true)

      const linked = kind === 'project folder' ? run.project : join(run.project, 'app')
      const outside = `${run.project}-outside`
      renameSync(linked, outside)
      writeFiles(outside, { 'only-here.txt': 'mine\n' })
      symlinkSync(outside, linked)
      const before = readTree(outside)
      expect(Object.keys(before).some((path) => path.includes('.carbonide-accept-'))).toBe(true)

      const host = createAgentRunHost({ runsDir: run.runsDir })
      expect(readTree(outside)).toEqual(before)
      expect(host.accept(run.id, run.project).ok).toBe(false)
      expect(readTree(outside)).toEqual(before)
      while (!host.discard(run.id).ok) {
        // The first Discard names the backups.
      }
      expect(readTree(outside)).toEqual(before)
    }
  )

  it('removes only the temporary files that the run recorded', () => {
    const run = prepare()
    let stopped = false
    disk.before = (target, operation) => {
      stopped ||= operation === 'renameSync' && target === join(run.project, 'app/parts.txt')
      if (stopped) {
        throw new Error('The app stopped.')
      }
    }
    run.host.accept(run.id, run.project)
    disk.before = null
    const foreign = '.carbonide-accept-11111111-1111-4111-8111-111111111111'
    writeFileSync(join(run.project, 'app', foreign), 'another run\n')
    createAgentRunHost({ runsDir: run.runsDir })
    expect(readTree(run.project)).toEqual({ ...FINISHED, [`app/${foreign}`]: 'another run\n' })
  })

  it('ignores a planted record that points outside the project', () => {
    const run = prepare()
    const victim = `${run.project}-victim`
    mkdirSync(victim)
    writeFileSync(join(victim, 'file.txt'), 'mine\n')
    const planted = {
      files: [
        {
          path: `../${victim.split('/').at(-1)}/file.txt`,
          agent: null,
          result: null,
          // A valid name, so only the path can be the reason to refuse the record.
          temp: '.carbonide-accept-11111111-1111-4111-8111-111111111111'
        }
      ],
      backups: [],
      left: [],
      problem: null
    }
    writeFileSync(join(run.runsDir, run.id, 'accept.json'), JSON.stringify(planted))
    createAgentRunHost({ runsDir: run.runsDir })
    expect(readFileSync(join(victim, 'file.txt'), 'utf8')).toBe('mine\n')
  })
})
