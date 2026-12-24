import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NON_GIT_WARNING } from '../shared/agent-runs'
import { createAgentRunHost } from './agent-runs'

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function writeNextFiles(root: string, marker: string): void {
  mkdirSync(join(root, 'app'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
  writeFileSync(join(root, 'app/page.tsx'), `export default function ${marker}() { return null }\n`)
}

function initGitProject(marker: string): string {
  const root = mkdtempSync(join(tmpdir(), `carbonide-git-${marker}-`))
  writeNextFiles(root, marker)
  git(root, ['init'])
  git(root, ['config', 'user.email', 'carbonide@example.com'])
  git(root, ['config', 'user.name', 'Carbonide'])
  git(root, ['add', '.'])
  git(root, ['commit', '-m', 'init'])
  return root
}

function folderBytes(root: string): Record<string, string> {
  return {
    'package.json': readFileSync(join(root, 'package.json'), 'utf8'),
    'app/page.tsx': readFileSync(join(root, 'app/page.tsx'), 'utf8')
  }
}

describe('createAgentRunHost', () => {
  it('keeps a git project edit in the worktree until accept', () => {
    const project = initGitProject('open')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)
    const commits = git(project, ['rev-list', '--count', 'HEAD'])

    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.isolation).toBe('worktree')
    expect(started.run.cwd).not.toBe(project)
    expect(started.run.warning).toBeNull()

    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(folderBytes(project)).toEqual(before)

    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('app/page.tsx')
    expect(folderBytes(project)).toEqual(before)

    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
    expect(existsSync(started.run.cwd)).toBe(false)
    expect(git(project, ['rev-list', '--count', 'HEAD'])).toBe(commits)
    expect(host.list()).toEqual([])
  })

  it('leaves a git project byte-identical after discard and removes the worktree', () => {
    const project = initGitProject('discard')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)

    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Gone() { return null }\n')
    host.stop(started.run.id)
    const discarded = host.discard(started.run.id)
    expect(discarded.ok).toBe(true)
    expect(folderBytes(project)).toEqual(before)
    expect(existsSync(started.run.cwd)).toBe(false)
    expect(host.list()).toEqual([])
  })

  it('gives two runs separate worktrees', () => {
    const project = initGitProject('two')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })

    const first = host.start(project)
    const second = host.start(project)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) {
      return
    }
    expect(first.run.cwd).not.toBe(second.run.cwd)
    writeFileSync(join(first.run.cwd, 'app/page.tsx'), 'export default function First() { return null }\n')
    expect(readFileSync(join(second.run.cwd, 'app/page.tsx'), 'utf8')).toContain('two')
    host.discard(first.run.id)
    host.discard(second.run.id)
  })

  it('warns for a non-git folder and still waits for accept or discard', () => {
    const project = mkdtempSync(join(tmpdir(), 'carbonide-nongit-'))
    writeNextFiles(project, 'plain')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)

    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.isolation).toBe('copy')
    expect(started.run.warning).toBe(NON_GIT_WARNING)
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Copied() { return null }\n')
    expect(folderBytes(project)).toEqual(before)

    host.stop(started.run.id)
    expect(folderBytes(project)).toEqual(before)
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Copied')
  })

  it('leaves the open project unchanged after stop or a simulated crash', () => {
    const project = initGitProject('crash')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)

    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Crash() { return null }\n')
    host.stop(started.run.id)
    expect(folderBytes(project)).toEqual(before)

    const restarted = createAgentRunHost({ runsDir })
    expect(restarted.list()).toHaveLength(1)
    expect(folderBytes(project)).toEqual(before)
    restarted.discard(started.run.id)
    expect(folderBytes(project)).toEqual(before)
  })
})
