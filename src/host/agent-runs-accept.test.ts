import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const faults = {
  failBackup: false,
  failRenameTo: '' as string,
  failRestoreTo: '' as string,
  failRestore: false,
  beforeCopy: null as ((to: string) => void) | null
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    copyFileSync: (from: string, to: string) => {
      faults.beforeCopy?.(String(to))
      if (faults.failBackup && String(to).includes('accept-backup')) {
        const error = new Error('ENOSPC') as NodeJS.ErrnoException
        error.code = 'ENOSPC'
        throw error
      }
      return actual.copyFileSync(from, to)
    },
    renameSync: (from: string, to: string) => {
      if (faults.failRenameTo && String(to) === faults.failRenameTo) {
        faults.failRestore = true
        if (!faults.failRestoreTo) {
          faults.failRenameTo = ''
        }
        const error = new Error('ENOSPC') as NodeJS.ErrnoException
        error.code = 'ENOSPC'
        throw error
      }
      if (faults.failRestore && faults.failRestoreTo && String(to) === faults.failRestoreTo) {
        const error = new Error('ENOSPC') as NodeJS.ErrnoException
        error.code = 'ENOSPC'
        throw error
      }
      return actual.renameSync(from, to)
    }
  }
})

import { createAgentRunHost } from './agent-runs'

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function initProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'carbonide-accept-'))
  mkdirSync(join(root, 'app'), { recursive: true })
  mkdirSync(join(root, 'lib'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
  writeFileSync(join(root, 'app/page.tsx'), 'export default function Open() { return null }\n')
  writeFileSync(join(root, 'lib/value.ts'), 'export const value = 1\n')
  git(root, ['init'])
  git(root, ['config', 'user.email', 'carbonide@example.com'])
  git(root, ['config', 'user.name', 'Carbonide'])
  git(root, ['add', '.'])
  git(root, ['commit', '-m', 'init'])
  return root
}

describe('accept rollback', () => {
  beforeEach(() => {
    faults.failBackup = false
    faults.failRenameTo = ''
    faults.failRestoreTo = ''
    faults.failRestore = false
    faults.beforeCopy = null
  })

  it.each([
    ['refuses an edit made just before the reviewed files are copied', 'accept-staged', false, 'Open'],
    ['applies the reviewed bytes when the isolated copy changes during accept', 'accept-backup', true, 'Reviewed']
  ])('%s', (_label, folder, ok, expected) => {
    const project = initProject()
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const isolated = join(started.run.cwd, 'app/page.tsx')
    writeFileSync(isolated, 'export default function Reviewed() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    let wrote = false
    faults.beforeCopy = (to) => {
      if (!wrote && to.includes(folder)) {
        wrote = true
        writeFileSync(isolated, 'export default function Unreviewed() { return null }\n')
      }
    }
    const accepted = host.accept(started.run.id, project)
    faults.beforeCopy = null
    expect(wrote).toBe(true)
    expect(accepted.ok).toBe(ok)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain(`function ${expected}(`)
    if (!ok) {
      host.discard(started.run.id)
    }
  })

  it('keeps an unchanged case-variant file when the isolated copy loses it during accept', () => {
    const project = initProject()
    writeFileSync(join(project, 'lib/Button.tsx'), 'export const upper = 1\n')
    if (existsSync(join(project, 'lib/button.tsx'))) {
      // A disk that ignores case cannot hold both spellings.
      return
    }
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'lib/button.tsx'), 'export const lower = 1\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok && stopped.run.changed).toEqual(['lib/button.tsx'])
    faults.beforeCopy = (to) => {
      if (to.includes('accept-staged')) {
        rmSync(join(started.run.cwd, 'lib/Button.tsx'), { force: true })
      }
    }
    const accepted = host.accept(started.run.id, project)
    expect(existsSync(join(started.run.cwd, 'lib/Button.tsx'))).toBe(false)
    expect(accepted.ok, accepted.ok ? '' : accepted.error).toBe(true)
    expect(readFileSync(join(project, 'lib/Button.tsx'), 'utf8')).toContain('upper')
    expect(readFileSync(join(project, 'lib/button.tsx'), 'utf8')).toContain('lower')
  })

  it('leaves the open project unchanged when a backup copy fails', () => {
    const project = initProject()
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    writeFileSync(join(started.run.cwd, 'lib/value.ts'), 'export const value = 2\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    faults.failBackup = true
    const accepted = host.accept(started.run.id, project)
    faults.failBackup = false
    expect(accepted.ok).toBe(false)
    if (!accepted.ok) {
      expect(accepted.error).toContain('back up')
    }
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Open')
    expect(readFileSync(join(project, 'lib/value.ts'), 'utf8')).toContain('value = 1')
    host.discard(started.run.id)
  })

  it('restores files already written when a later accept write fails', () => {
    const project = initProject()
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    writeFileSync(join(started.run.cwd, 'lib/value.ts'), 'export const value = 2\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    faults.failRenameTo = join(project, 'lib/value.ts')
    const accepted = host.accept(started.run.id, project)
    faults.failRenameTo = ''
    expect(accepted.ok).toBe(false)
    if (!accepted.ok) {
      expect(accepted.error).toContain('The open project is unchanged.')
      expect(accepted.error).not.toContain('Already written')
    }
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Open')
    expect(readFileSync(join(project, 'lib/value.ts'), 'utf8')).toContain('value = 1')
    host.discard(started.run.id)
  })

  it('keeps an edit saved during accept when a later accept write fails', () => {
    const project = initProject()
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const page = join(project, 'app/page.tsx')
    const value = join(project, 'lib/value.ts')
    writeFileSync(join(started.run.cwd, 'app/new.tsx'), 'export const added = 1\n')
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    writeFileSync(join(started.run.cwd, 'lib/value.ts'), 'export const value = 2\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    let saved = false
    faults.beforeCopy = (to) => {
      if (!saved && to.startsWith(join(project, 'lib'))) {
        saved = true
        expect(readFileSync(page, 'utf8')).toContain('Edited')
        writeFileSync(page, 'export default function Later() { return null }\n')
      }
    }
    faults.failRenameTo = value
    const accepted = host.accept(started.run.id, project)
    faults.beforeCopy = null
    expect(saved).toBe(true)
    expect(accepted.ok).toBe(false)
    if (!accepted.ok) {
      expect(accepted.error).toContain('Could not restore: app/page.tsx.')
      expect(accepted.error).not.toContain('The open project is unchanged.')
    }
    expect(readFileSync(page, 'utf8')).toContain('Later')
    expect(readFileSync(value, 'utf8')).toContain('value = 1')
    expect(existsSync(join(project, 'app/new.tsx'))).toBe(false)
    const runDir = join(runsDir, started.run.id)
    expect(JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')).applying).toBe(true)
    expect(readFileSync(join(runDir, 'accept-backup/app/page.tsx'), 'utf8')).toContain('Open')
    expect(host.discard(started.run.id).ok).toBe(false)
    expect(host.discard(started.run.id).ok).toBe(true)
    expect(readFileSync(page, 'utf8')).toContain('Later')
  })

  it.each(['discard', 'restart', 'second restart'])('does not undo work done after a partial rollback on %s', (kind) => {
    const project = initProject()
    writeFileSync(join(project, 'lib/old.ts'), 'export const old = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'old'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const page = join(project, 'app/page.tsx')
    const added = join(project, 'app/new.tsx')
    const value = join(project, 'lib/value.ts')
    const old = join(project, 'lib/old.ts')
    writeFileSync(join(started.run.cwd, 'app/new.tsx'), 'export const added = 1\n')
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    writeFileSync(join(started.run.cwd, 'lib/value.ts'), 'export const value = 2\n')
    rmSync(join(started.run.cwd, 'lib/old.ts'))
    expect(host.stop(started.run.id).ok).toBe(true)
    faults.beforeCopy = (to) => {
      if (to.startsWith(join(project, 'lib'))) {
        faults.beforeCopy = null
        writeFileSync(page, 'export default function Later() { return null }\n')
      }
    }
    faults.failRenameTo = value
    expect(host.accept(started.run.id, project).ok).toBe(false)
    expect(readFileSync(old, 'utf8')).toContain('old = 1')
    expect(readFileSync(value, 'utf8')).toContain('value = 1')
    const metaPath = join(runsDir, started.run.id, 'run.json')
    if (kind === 'second restart') {
      // The app stopped before the rollback was saved, so the first launch finds every target in the record.
      const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applyTargets: string[] }
      record.applyTargets = ['lib/old.ts', 'app/new.tsx', 'app/page.tsx', 'lib/value.ts']
      writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
      createAgentRunHost({ runsDir })
    }

    // The user applies the other edits by hand.
    writeFileSync(added, 'export const added = 1\n')
    writeFileSync(value, 'export const value = 2\n')
    rmSync(old)
    if (kind === 'discard') {
      expect(host.discard(started.run.id).ok).toBe(false)
    } else {
      createAgentRunHost({ runsDir })
    }
    expect(readFileSync(page, 'utf8')).toContain('Later')
    expect(existsSync(added)).toBe(true)
    expect(readFileSync(value, 'utf8')).toContain('value = 2')
    expect(existsSync(old)).toBe(false)
    expect(JSON.parse(readFileSync(metaPath, 'utf8')).applyTargets).toEqual(['app/page.tsx'])
  })

  it('reports an unchanged project when a failed accept had started to replace a folder with a file', () => {
    const project = initProject()
    mkdirSync(join(project, 'config'))
    writeFileSync(join(project, 'config/value.ts'), 'export const config = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'config'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    rmSync(join(started.run.cwd, 'config'), { recursive: true })
    writeFileSync(join(started.run.cwd, 'config'), 'file\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    let folderRemoved = false
    faults.beforeCopy = (to) => {
      if (to.startsWith(join(project, 'app'))) {
        folderRemoved = !existsSync(join(project, 'config'))
      }
    }
    faults.failRenameTo = join(project, 'app/page.tsx')
    const accepted = host.accept(started.run.id, project)
    expect(folderRemoved).toBe(true)
    expect(accepted.ok ? '' : accepted.error).toContain('The open project is unchanged.')
    expect(readFileSync(join(project, 'config/value.ts'), 'utf8')).toContain('config = 1')
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Open')
    expect(host.list()[0]?.warning ?? '').not.toContain('Later edits were left in place')
    expect(JSON.parse(readFileSync(join(runsDir, started.run.id, 'run.json'), 'utf8')).applying).toBe(false)
    expect(host.discard(started.run.id).ok).toBe(true)
  })

  it('removes an added file on rollback when the isolated copy changed after staging', () => {
    const project = initProject()
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const added = join(started.run.cwd, 'app/new.tsx')
    writeFileSync(added, 'export const added = 1\n')
    writeFileSync(join(started.run.cwd, 'lib/value.ts'), 'export const value = 2\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    faults.beforeCopy = (to) => {
      if (to.includes('accept-backup')) {
        writeFileSync(added, 'export const added = 2\n')
      }
    }
    faults.failRenameTo = join(project, 'lib/value.ts')
    const accepted = host.accept(started.run.id, project)
    expect(readFileSync(added, 'utf8')).toContain('added = 2')
    expect(accepted.ok).toBe(false)
    if (!accepted.ok) {
      expect(accepted.error).toContain('The open project is unchanged.')
    }
    expect(existsSync(join(project, 'app/new.tsx'))).toBe(false)
    expect(readFileSync(join(project, 'lib/value.ts'), 'utf8')).toContain('value = 1')
    expect(existsSync(join(runsDir, started.run.id, 'accept-staged'))).toBe(false)
    host.discard(started.run.id)
  })

  it('recovers an interrupted accept after a restart when the isolated copy changed after staging', () => {
    const project = initProject()
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const isolated = join(started.run.cwd, 'app/page.tsx')
    writeFileSync(isolated, 'export default function Reviewed() { return null }\n')
    writeFileSync(join(started.run.cwd, 'lib/value.ts'), 'export const value = 2\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    faults.beforeCopy = (to) => {
      if (to.includes('accept-backup')) {
        writeFileSync(isolated, 'export default function Unreviewed() { return null }\n')
      }
    }
    faults.failRenameTo = join(project, 'lib/value.ts')
    faults.failRestoreTo = join(project, 'app/page.tsx')
    expect(host.accept(started.run.id, project).ok).toBe(false)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Reviewed')
    faults.beforeCopy = null
    faults.failRenameTo = ''
    faults.failRestoreTo = ''
    faults.failRestore = false
    const restarted = createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Open')
    expect(restarted.discard(started.run.id).ok).toBe(true)
  })

  it('restores a file mode when a later accept write fails', () => {
    if (process.platform === 'win32') {
      return
    }
    const project = initProject()
    const originalMode = statSync(join(project, 'app/page.tsx')).mode & 0o777
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    chmodSync(join(started.run.cwd, 'app/page.tsx'), 0o755)
    writeFileSync(join(started.run.cwd, 'lib/value.ts'), 'export const value = 2\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    faults.failRenameTo = join(project, 'lib/value.ts')
    const accepted = host.accept(started.run.id, project)
    faults.failRenameTo = ''
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Open')
    expect(statSync(join(project, 'app/page.tsx')).mode & 0o777).toBe(originalMode)
    host.discard(started.run.id)
  })

  it('names the backup folder when a failed accept cannot restore a file', () => {
    const project = initProject()
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    writeFileSync(join(started.run.cwd, 'lib/value.ts'), 'export const value = 2\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    faults.failRenameTo = join(project, 'lib/value.ts')
    faults.failRestoreTo = join(project, 'app/page.tsx')
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    if (!accepted.ok) {
      expect(accepted.error).toContain('Could not restore')
      expect(accepted.error).toContain('app/page.tsx')
      expect(accepted.error).toContain('accept-backup')
      expect(accepted.error).not.toContain('Could not restore: lib/value.ts')
    }
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
    expect(readFileSync(join(project, 'lib/value.ts'), 'utf8')).toContain('value = 1')
    faults.failRenameTo = ''
    faults.failRestoreTo = ''
    faults.failRestore = false
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Later() { return null }\n')
    const firstDiscard = host.discard(started.run.id)
    expect(firstDiscard.ok).toBe(false)
    if (!firstDiscard.ok) {
      expect(firstDiscard.error).toContain('Discard again')
    }
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Later')
    expect(readFileSync(join(runsDir, started.run.id, 'accept-backup/app/page.tsx'), 'utf8')).toContain('Open')
    expect(host.discard(started.run.id).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Later')
  })
})
