import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const faults = {
  failBackup: false,
  failRenameTo: '' as string,
  failRestore: false
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    copyFileSync: (from: string, to: string) => {
      if (faults.failBackup && String(to).includes('accept-backup')) {
        const error = new Error('ENOSPC') as NodeJS.ErrnoException
        error.code = 'ENOSPC'
        throw error
      }
      return actual.copyFileSync(from, to)
    },
    renameSync: (from: string, to: string) => {
      if (faults.failRenameTo && String(to) === faults.failRenameTo) {
        if (!faults.failRestore) {
          faults.failRenameTo = ''
        }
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
    faults.failRestore = true
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    if (!accepted.ok) {
      expect(accepted.error).toContain('Could not restore')
      expect(accepted.error).toContain('accept-backup')
    }
    faults.failRenameTo = ''
    faults.failRestore = false
    writeFileSync(join(project, 'lib/value.ts'), 'export const value = 1\n')
    rmSync(join(runsDir, started.run.id, 'accept-backup/lib/value.ts'), { force: true })
    expect(host.discard(started.run.id).ok).toBe(true)
    expect(readFileSync(join(project, 'lib/value.ts'), 'utf8')).toContain('value = 1')
  })
})
