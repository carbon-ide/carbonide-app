import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GIT_MISSING_WARNING, IGNORED_FOLDER_WARNING, NON_GIT_WARNING } from '../shared/agent-runs'
import { createAgentRunHost } from './agent-runs'

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } }).trim()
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

function canCreateSymlink(): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'carbonide-symlink-probe-'))
  try {
    symlinkSync(dir, join(dir, 'link'))
    return true
  } catch {
    return false
  } finally {
    rmSync(dir, { recursive: true, force: true })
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

  it('returns an interrupted run for review after a restart', () => {
    const project = initGitProject('reload')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Reload() { return null }\n')

    const restarted = createAgentRunHost({ runsDir })
    const listed = restarted.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]?.status).toBe('review')
    expect(listed[0]?.changed).toContain('app/page.tsx')
    restarted.discard(started.run.id)
  })

  it('isolates a project opened through a symlink', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('linked')
    const link = join(mkdtempSync(join(tmpdir(), 'carbonide-link-')), 'app')
    symlinkSync(project, link)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)

    const started = host.start(link)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.cwd.startsWith(realpathSync(runsDir))).toBe(true)
    expect(started.run.cwd).not.toBe(project)
    expect(started.run.cwd).not.toBe(link)
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Linked() { return null }\n')
    expect(folderBytes(project)).toEqual(before)
    host.stop(started.run.id)
    const accepted = host.accept(started.run.id, link)
    expect(accepted.ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Linked')
  })

  it('refuses accept when the isolated copy is gone', () => {
    const project = initGitProject('missing')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Missing() { return null }\n')
    host.stop(started.run.id)
    rmSync(started.run.cwd, { recursive: true, force: true })

    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    if (accepted.ok) {
      return
    }
    expect(accepted.error).toContain('no longer exists')
    expect(folderBytes(project)).toEqual(before)
    expect(host.discard(started.run.id).ok).toBe(true)
  })

  it('refuses accept when the isolated copy cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('unreadable')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    host.stop(started.run.id)
    chmodSync(started.run.cwd, 0o000)
    try {
      const accepted = host.accept(started.run.id, project)
      expect(accepted.ok).toBe(false)
      expect(folderBytes(project)).toEqual(before)
    } finally {
      chmodSync(started.run.cwd, 0o700)
    }
    host.discard(started.run.id)
  })

  it('keeps nested coverage edits and copies them on accept', () => {
    const project = initGitProject('coverage')
    mkdirSync(join(project, 'app/coverage'), { recursive: true })
    writeFileSync(join(project, 'app/coverage/page.tsx'), 'export default function Coverage() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'coverage'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(
      join(started.run.cwd, 'app/coverage/page.tsx'),
      'export default function Nested() { return null }\n'
    )
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('app/coverage/page.tsx')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/coverage/page.tsx'), 'utf8')).toContain('Nested')
  })

  it('creates the runs folder with owner-only permissions', () => {
    if (process.platform === 'win32') {
      return
    }
    const runsDir = join(mkdtempSync(join(tmpdir(), 'carbonide-mode-')), 'runs')
    createAgentRunHost({ runsDir })
    expect(statSync(runsDir).mode & 0o777).toBe(0o700)
  })

  it('ignores a planted run record whose paths leave the runs folder', () => {
    const project = mkdtempSync(join(tmpdir(), 'carbonide-victim-'))
    writeNextFiles(project, 'safe')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const plantedId = 'planted-run'
    mkdirSync(join(runsDir, plantedId))
    writeFileSync(
      join(runsDir, plantedId, 'run.json'),
      `${JSON.stringify(
        {
          id: plantedId,
          projectRoot: project,
          cwd: project,
          isolation: 'copy',
          warning: null,
          status: 'review',
          snapshot: { 'app/page.tsx': '00' }
        },
        null,
        2
      )}\n`
    )
    const host = createAgentRunHost({ runsDir })
    expect(host.list()).toEqual([])
    expect(host.discard(plantedId).ok).toBe(false)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('safe')
  })

  it('ignores a malformed run record instead of breaking list', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    mkdirSync(join(runsDir, 'broken'))
    writeFileSync(
      join(runsDir, 'broken', 'run.json'),
      `${JSON.stringify({ id: 'broken', cwd: join(runsDir, 'broken', 'workspace') })}\n`
    )
    const host = createAgentRunHost({ runsDir })
    expect(host.list()).toEqual([])
  })

  it('retries accept after a partial copy once the destination is writable', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('partial')
    writeFileSync(join(project, 'app/about.tsx'), 'export default function About() { return null }\n')
    mkdirSync(join(project, 'lib'))
    writeFileSync(join(project, 'lib/value.ts'), 'export const value = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'about'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function First() { return null }\n')
    writeFileSync(join(started.run.cwd, 'lib/value.ts'), 'export const value = 2\n')
    host.stop(started.run.id)
    chmodSync(join(project, 'lib'), 0o555)
    const first = host.accept(started.run.id, project)
    expect(first.ok).toBe(false)
    if (!first.ok) {
      expect(first.error).toContain('not writable')
    }
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).not.toContain('First')
    expect(readFileSync(join(project, 'lib/value.ts'), 'utf8')).toContain('value = 1')
    chmodSync(join(project, 'lib'), 0o755)
    const second = host.accept(started.run.id, project)
    expect(second.ok).toBe(true)
    expect(readFileSync(join(project, 'lib/value.ts'), 'utf8')).toContain('value = 2')
  })

  it('looks up git from a trusted working directory', () => {
    const source = readFileSync(new URL('./agent-runs.ts', import.meta.url), 'utf8')
    expect(source).toContain("spawnSync('git', ['-C', repoCwd, ...GIT_SAFE_ARGS, ...args]")
    expect(source).toContain("'core.fsmonitor=false'")
    expect(source).toContain("'core.hooksPath=/dev/null'")
    expect(source).toContain("'filter.lfs.smudge='")
    expect(source).toContain("'filter.lfs.required=false'")
    expect(source).toContain('cwd: tmpdir()')
    expect(source).toContain("LC_ALL: 'C'")
    expect(source).toContain('GIT_STATUS_TIMEOUT_MS')
    const project = initGitProject('gitcwd')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.isolation).toBe('worktree')
    host.discard(started.run.id)
  })

  it('refuses accept while a run is still running', () => {
    const project = initGitProject('running')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Early() { return null }\n')
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    if (accepted.ok) {
      return
    }
    expect(accepted.error).toContain('review')
    expect(folderBytes(project)).toEqual(before)
    expect(existsSync(started.run.cwd)).toBe(true)
    host.discard(started.run.id)
  })

  it('refuses to drop monorepo edits outside the opened folder', () => {
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-mono-'))
    mkdirSync(join(repo, 'apps/web/app'), { recursive: true })
    mkdirSync(join(repo, 'packages/ui'), { recursive: true })
    writeFileSync(join(repo, 'apps/web/package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(join(repo, 'apps/web/app/page.tsx'), 'export default function Web() { return null }\n')
    writeFileSync(join(repo, 'packages/ui/index.ts'), 'export const ui = 1\n')
    git(repo, ['init'])
    git(repo, ['config', 'user.email', 'carbonide@example.com'])
    git(repo, ['config', 'user.name', 'Carbonide'])
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'init'])
    const project = join(repo, 'apps/web')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.cwd.endsWith(join('apps', 'web')) || started.run.cwd.endsWith('apps/web')).toBe(true)
    writeFileSync(join(started.run.cwd, '../../packages/ui/index.ts'), 'export const ui = 2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.warning).toContain('packages/ui/index.ts')
    expect(stopped.run.warning).toContain('Accept is blocked')
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(repo, 'packages/ui/index.ts'), 'utf8')).toContain('ui = 1')
    host.discard(started.run.id)
  })

  it('refuses accept when a file is replaced with a symlink', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('symlink-file')
    writeFileSync(join(project, 'CLAUDE.md'), 'keep me\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'claude'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'CLAUDE.md'))
    symlinkSync('AGENTS.md', join(started.run.cwd, 'CLAUDE.md'))
    host.stop(started.run.id)
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(project, 'CLAUDE.md'), 'utf8')).toBe('keep me\n')
    expect(lstatSync(join(project, 'CLAUDE.md')).isFile()).toBe(true)
    host.discard(started.run.id)
  })

  it('copies existing symlinks into a non-git isolated folder', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = mkdtempSync(join(tmpdir(), 'carbonide-nongit-link-'))
    writeNextFiles(project, 'plain')
    writeFileSync(join(project, 'AGENTS.md'), 'agents\n')
    symlinkSync('AGENTS.md', join(project, 'CLAUDE.md'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(lstatSync(join(started.run.cwd, 'CLAUDE.md')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(started.run.cwd, 'CLAUDE.md'))).toBe('AGENTS.md')
    host.discard(started.run.id)
  })

  it('applies a case-only rename on accept', () => {
    const project = initGitProject('rename')
    mkdirSync(join(project, 'components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'button'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const original = readFileSync(join(started.run.cwd, 'components/Button.tsx'), 'utf8')
    rmSync(join(started.run.cwd, 'components/Button.tsx'))
    writeFileSync(join(started.run.cwd, 'components/button.tsx'), original)
    host.stop(started.run.id)
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(true)
    expect(existsSync(join(project, 'components/button.tsx'))).toBe(true)
    host.list()
  })

  it('starts a run when a dirty tracked file cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('stale')
    chmodSync(join(project, 'package.json'), 0o000)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    try {
      const started = host.start(project)
      expect(started.ok).toBe(true)
      if (!started.ok) {
        return
      }
      expect(readFileSync(join(started.run.cwd, 'package.json'), 'utf8')).toContain('next')
      host.discard(started.run.id)
      expect(git(project, ['worktree', 'list'])).not.toContain(runsDir)
    } finally {
      chmodSync(join(project, 'package.json'), 0o644)
    }
  })

  it('removes an emptied folder after accept deletes its last file', () => {
    const project = initGitProject('empty')
    mkdirSync(join(project, 'tmp-only'))
    writeFileSync(join(project, 'tmp-only/gone.ts'), 'export const gone = true\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'tmp'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'tmp-only/gone.ts'))
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(existsSync(join(project, 'tmp-only'))).toBe(false)
  })

  it('refuses accept after the open project changed the same file', () => {
    const project = initGitProject('conflict')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Isolated() { return null }\n')
    writeFileSync(join(project, 'app/page.tsx'), 'export default function User() { return null }\n')
    host.stop(started.run.id)
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('User')
    host.discard(started.run.id)
  })

  it('accepts added and deleted files', () => {
    const project = initGitProject('add-delete')
    writeFileSync(join(project, 'app/old.tsx'), 'export default function Old() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'old'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/new.tsx'), 'export default function New() { return null }\n')
    rmSync(join(started.run.cwd, 'app/old.tsx'))
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/new.tsx'), 'utf8')).toContain('New')
    expect(existsSync(join(project, 'app/old.tsx'))).toBe(false)
  })

  it('carries uncommitted edits into the worktree', () => {
    const project = initGitProject('dirty')
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Dirty() { return null }\n')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, 'app/page.tsx'), 'utf8')).toContain('Dirty')
    host.discard(started.run.id)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Dirty')
  })

  it('retries accept after a deletion already succeeded', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('delete-retry')
    writeFileSync(join(project, 'app/about.tsx'), 'export default function About() { return null }\n')
    mkdirSync(join(project, 'lib'))
    writeFileSync(join(project, 'lib/old.ts'), 'export const old = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'about'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'lib/old.ts'))
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Later() { return null }\n')
    host.stop(started.run.id)
    chmodSync(join(project, 'lib'), 0o555)
    const first = host.accept(started.run.id, project)
    expect(first.ok).toBe(false)
    if (!first.ok) {
      expect(first.error).toContain('not writable')
    }
    expect(existsSync(join(project, 'lib/old.ts'))).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).not.toContain('Later')
    chmodSync(join(project, 'lib'), 0o755)
    const second = host.accept(started.run.id, project)
    expect(second.ok).toBe(true)
    expect(existsSync(join(project, 'lib/old.ts'))).toBe(false)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Later')
  })

  it('replaces a directory with a file on accept', () => {
    const project = initGitProject('dir-file')
    mkdirSync(join(project, 'config'))
    writeFileSync(join(project, 'config/value.ts'), 'export const value = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'config'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'config'), { recursive: true, force: true })
    writeFileSync(join(started.run.cwd, 'config'), 'export const value = 2\n')
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'config'), 'utf8')).toContain('value = 2')
  })

  it('keeps a distinct case-variant file when a run only adds the other spelling', () => {
    const probe = mkdtempSync(join(tmpdir(), 'carbonide-case-probe-'))
    writeFileSync(join(probe, 'CaseProbe'), '1')
    if (existsSync(join(probe, 'caseprobe'))) {
      return
    }
    const project = initGitProject('case-add')
    mkdirSync(join(project, 'components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'button'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'components/button.tsx'), 'export function button() { return null }\n')
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'components/Button.tsx'), 'utf8')).toContain('Button')
    expect(readFileSync(join(project, 'components/button.tsx'), 'utf8')).toContain('button')
  })

  it('rebases an absolute project symlink into the isolated copy', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = mkdtempSync(join(tmpdir(), 'carbonide-abs-link-'))
    writeNextFiles(project, 'plain')
    symlinkSync(join(project, 'app/page.tsx'), join(project, 'alias.tsx'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = readFileSync(join(project, 'app/page.tsx'), 'utf8')
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Isolated() { return null }\n')
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toBe(before)
    expect(readlinkSync(join(started.run.cwd, 'alias.tsx')).includes(project)).toBe(false)
    host.discard(started.run.id)
  })

  it('does not write through a committed symlink when the open file replaced it', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('stale-link')
    symlinkSync(join(project, 'app/page.tsx'), join(project, 'alias.tsx'))
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'alias'])
    rmSync(join(project, 'alias.tsx'))
    writeFileSync(join(project, 'alias.tsx'), 'export const alias = 1\n')
    const before = readFileSync(join(project, 'app/page.tsx'), 'utf8')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toBe(before)
    expect(readFileSync(join(started.run.cwd, 'alias.tsx'), 'utf8')).toContain('alias = 1')
    host.discard(started.run.id)
  })

  it('refuses accept after a project symlink is retargeted', () => {
    if (!canCreateSymlink()) {
      return
    }
    const first = initGitProject('canon-a')
    const second = initGitProject('canon-b')
    const link = join(mkdtempSync(join(tmpdir(), 'carbonide-retarget-')), 'app')
    symlinkSync(first, link)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(link)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Moved() { return null }\n')
    host.stop(started.run.id)
    unlinkSync(link)
    symlinkSync(second, link)
    const accepted = host.accept(started.run.id, link)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(second, 'app/page.tsx'), 'utf8')).toContain('canon-b')
    host.discard(started.run.id)
  })

  it('refuses accept when a destination folder is replaced with a symlink', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('dest-link')
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
    writeFileSync(join(outside, 'page.tsx'), readFileSync(join(project, 'app/page.tsx')))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Safe() { return null }\n')
    host.stop(started.run.id)
    rmSync(join(project, 'app'), { recursive: true, force: true })
    symlinkSync(outside, join(project, 'app'))
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(outside, 'page.tsx'), 'utf8')).toContain('dest-link')
    host.discard(started.run.id)
  })

  it('refuses accept when an isolated file cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('unread-file')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/secret.tsx'), 'export default function Secret() { return null }\n')
    chmodSync(join(started.run.cwd, 'app/secret.tsx'), 0o000)
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(false)
    chmodSync(join(started.run.cwd, 'app/secret.tsx'), 0o644)
    host.discard(started.run.id)
  })

  it('lists other runs when one worktree cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('list-safe')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const first = host.start(project)
    const second = host.start(project)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) {
      return
    }
    host.stop(first.run.id)
    host.stop(second.run.id)
    chmodSync(first.run.cwd, 0o000)
    try {
      expect(host.list()).toHaveLength(2)
    } finally {
      chmodSync(first.run.cwd, 0o700)
    }
    host.discard(first.run.id)
    host.discard(second.run.id)
  })

  it('refuses accept when isolated edits change after review', () => {
    const project = initGitProject('review-freeze')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = folderBytes(project)
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Reviewed() { return null }\n')
    host.stop(started.run.id)
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Later() { return null }\n')
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(folderBytes(project)).toEqual(before)
    expect(host.list()[0]?.changed).toContain('app/page.tsx')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Later')
  })

  it('refuses accept when replacing a directory would remove a later open-project file', () => {
    const project = initGitProject('dir-conflict')
    mkdirSync(join(project, 'config'))
    writeFileSync(join(project, 'config/value.ts'), 'export const value = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'config'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'config'), { recursive: true, force: true })
    writeFileSync(join(started.run.cwd, 'config'), 'export const value = 2\n')
    host.stop(started.run.id)
    writeFileSync(join(project, 'config/extra.ts'), 'export const extra = 1\n')
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(project, 'config/value.ts'), 'utf8')).toContain('value = 1')
    expect(readFileSync(join(project, 'config/extra.ts'), 'utf8')).toContain('extra = 1')
    host.discard(started.run.id)
  })

  it('refuses accept while a different project is open', () => {
    const project = initGitProject('owner')
    const other = initGitProject('other')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    host.stop(started.run.id)
    const accepted = host.accept(started.run.id, other)
    expect(accepted.ok).toBe(false)
    host.discard(started.run.id)
  })

  it('accepts edits made in a monorepo subfolder', () => {
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-mono-accept-'))
    mkdirSync(join(repo, 'apps/web/app'), { recursive: true })
    mkdirSync(join(repo, 'packages/ui'), { recursive: true })
    writeFileSync(join(repo, 'apps/web/package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(join(repo, 'apps/web/app/page.tsx'), 'export default function Web() { return null }\n')
    writeFileSync(join(repo, 'packages/ui/index.ts'), 'export const ui = 1\n')
    git(repo, ['init'])
    git(repo, ['config', 'user.email', 'carbonide@example.com'])
    git(repo, ['config', 'user.name', 'Carbonide'])
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'init'])
    const project = join(repo, 'apps/web')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
    expect(readFileSync(join(repo, 'packages/ui/index.ts'), 'utf8')).toContain('ui = 1')
  })

  it('accepts a run recovered after a restart', () => {
    const project = initGitProject('recover')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Recovered() { return null }\n')
    const restarted = createAgentRunHost({ runsDir })
    expect(restarted.list()[0]?.status).toBe('review')
    expect(restarted.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Recovered')
  })

  it('carries an uncommitted rename into the worktree', () => {
    const project = initGitProject('rename-dirty')
    git(project, ['mv', 'app/page.tsx', 'app/home.tsx'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(existsSync(join(started.run.cwd, 'app/home.tsx'))).toBe(true)
    expect(existsSync(join(started.run.cwd, 'app/page.tsx'))).toBe(false)
    host.discard(started.run.id)
  })

  it('starts when the repo has a gitignored link that points outside it', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('ignored-link')
    writeFileSync(join(project, '.gitignore'), '.venv\n')
    git(project, ['add', '.gitignore'])
    git(project, ['commit', '-m', 'ignore'])
    symlinkSync('/usr/bin/python3', join(project, '.venv'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    host.discard(started.run.id)
  })

  it('ignores gitignored monorepo output when accepting opened-folder edits', () => {
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-mono-ignore-'))
    mkdirSync(join(repo, 'apps/web/app'), { recursive: true })
    mkdirSync(join(repo, 'packages/ui'), { recursive: true })
    writeFileSync(join(repo, '.gitignore'), 'packages/ui/dist\n')
    writeFileSync(join(repo, 'apps/web/package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(join(repo, 'apps/web/app/page.tsx'), 'export default function Web() { return null }\n')
    writeFileSync(join(repo, 'packages/ui/index.ts'), 'export const ui = 1\n')
    git(repo, ['init'])
    git(repo, ['config', 'user.email', 'carbonide@example.com'])
    git(repo, ['config', 'user.name', 'Carbonide'])
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'init'])
    const project = join(repo, 'apps/web')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, '../../packages/ui/dist'), { recursive: true })
    writeFileSync(join(started.run.cwd, '../../packages/ui/dist/index.js'), 'built\n')
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.warning ?? '').not.toContain('Accept is blocked')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('starts when node_modules is a symlink and ignores a later node_modules link', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('modules')
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-modules-'))
    symlinkSync(outside, join(project, 'node_modules'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    symlinkSync(outside, join(started.run.cwd, 'node_modules'))
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('lists and copies .claude edits and a mode-only script change', () => {
    if (process.platform === 'win32') {
      return
    }
    const project = initGitProject('claude-mode')
    mkdirSync(join(project, '.claude'))
    writeFileSync(join(project, '.claude/skill.md'), 'old\n')
    writeFileSync(join(project, 'script.sh'), '#!/bin/sh\n')
    chmodSync(join(project, 'script.sh'), 0o644)
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'skill'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, '.claude/skill.md'), 'new\n')
    chmodSync(join(started.run.cwd, 'script.sh'), 0o755)
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('.claude/skill.md')
    expect(stopped.run.changed).toContain('script.sh')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, '.claude/skill.md'), 'utf8')).toBe('new\n')
    expect(statSync(join(project, 'script.sh')).mode & 0o777).toBe(0o755)
  })

  it('starts a worktree even when post-checkout fails', () => {
    if (process.platform === 'win32') {
      return
    }
    const project = initGitProject('hooks')
    mkdirSync(join(project, '.git/hooks'), { recursive: true })
    writeFileSync(join(project, '.git/hooks/post-checkout'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(project, '.git/hooks/post-checkout'), 0o755)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    host.discard(started.run.id)
  })

  it('does not throw when the runs folder cannot be created', () => {
    const project = initGitProject('no-runs')
    const runsDir = join(mkdtempSync(join(tmpdir(), 'carbonide-runs-file-')), 'runs')
    writeFileSync(runsDir, 'not a folder\n')
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(false)
  })

  it('reviews a run whose saved pid is still alive and discards a run whose isolated copy is gone', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('owner-live')
    const realRuns = mkdtempSync(join(tmpdir(), 'carbonide-runs-real-'))
    const linkParent = mkdtempSync(join(tmpdir(), 'carbonide-runs-link-'))
    const runsDir = join(linkParent, 'runs')
    symlinkSync(realRuns, runsDir)
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const metaPath = join(realRuns, started.run.id, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { ownerPid: number; status: string }
    record.ownerPid = process.ppid
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const other = createAgentRunHost({ runsDir })
    expect(other.list()[0]?.status).toBe('review')
    expect(other.stop(started.run.id).ok).toBe(true)
    rmSync(started.run.cwd, { recursive: true, force: true })
    expect(host.discard(started.run.id).ok).toBe(true)
  })

  it('rebases a committed absolute symlink in a git worktree', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('git-abs-link')
    symlinkSync(join(project, 'app/page.tsx'), join(project, 'alias.tsx'))
    git(project, ['add', 'alias.tsx'])
    git(project, ['commit', '-m', 'alias'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const before = readFileSync(join(project, 'app/page.tsx'), 'utf8')
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.isolation).toBe('worktree')
    expect(readlinkSync(join(started.run.cwd, 'alias.tsx')).includes(project)).toBe(false)
    writeFileSync(join(started.run.cwd, 'alias.tsx'), 'export default function Isolated() { return null }\n')
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toBe(before)
    host.discard(started.run.id)
  })

  it('accepts an edit when a clean file mode differs from the fresh checkout', () => {
    if (process.platform === 'win32') {
      return
    }
    const project = initGitProject('filemode')
    git(project, ['config', 'core.filemode', 'false'])
    chmodSync(join(project, 'app/page.tsx'), 0o600)
    expect(git(project, ['status', '--porcelain'])).toBe('')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    host.stop(started.run.id)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('does not block accept when the run creates a gitignored file the project already has', () => {
    const project = initGitProject('ignored-file')
    writeFileSync(join(project, '.gitignore'), '.env.local\n')
    git(project, ['add', '.gitignore'])
    git(project, ['commit', '-m', 'ignore'])
    writeFileSync(join(project, '.env.local'), 'SECRET=open\n')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(existsSync(join(started.run.cwd, '.env.local'))).toBe(false)
    writeFileSync(join(started.run.cwd, '.env.local'), 'SECRET=run\n')
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('app/page.tsx')
    expect(stopped.run.changed).not.toContain('.env.local')
    expect(stopped.run.warning).toContain('.env.local')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, '.env.local'), 'utf8')).toBe('SECRET=open\n')
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('copies an opened folder that the enclosing repository ignores', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-ignored-folder-'))
    writeFileSync(join(root, '.gitignore'), 'playground/\n')
    git(root, ['init'])
    git(root, ['config', 'user.email', 'carbonide@example.com'])
    git(root, ['config', 'user.name', 'Carbonide'])
    git(root, ['add', '.gitignore'])
    git(root, ['commit', '-m', 'ignore'])
    const project = join(root, 'playground')
    mkdirSync(project)
    writeNextFiles(project, 'playground')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.isolation).toBe('copy')
    expect(started.run.warning).toBe(IGNORED_FOLDER_WARNING)
    expect(readFileSync(join(started.run.cwd, 'app/page.tsx'), 'utf8')).toContain('playground')
    host.discard(started.run.id)
  })

  it('does not delete open project files when accept retries after a partial cleanup', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('partial-cleanup')
    const before = folderBytes(project)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/extra.tsx'), 'export default function Extra() { return null }\n')
    host.stop(started.run.id)
    chmodSync(started.run.cwd, 0o555)
    const first = host.accept(started.run.id, project)
    expect(first.ok).toBe(false)
    expect(readFileSync(join(project, 'app/extra.tsx'), 'utf8')).toContain('Extra')
    chmodSync(started.run.cwd, 0o755)
    rmSync(join(started.run.cwd, 'app/page.tsx'), { force: true })
    rmSync(join(started.run.cwd, 'package.json'), { force: true })
    host.accept(started.run.id, project)
    expect(folderBytes(project)).toEqual(before)
    expect(readFileSync(join(project, 'app/extra.tsx'), 'utf8')).toContain('Extra')
    host.discard(started.run.id)
  })

  it('refuses to overwrite an open file it cannot read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('unreadable')
    mkdirSync(join(project, 'data'))
    writeFileSync(join(project, 'data/dev.db'), 'secret\n')
    chmodSync(join(project, 'data/dev.db'), 0o000)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      chmodSync(join(project, 'data/dev.db'), 0o644)
      return
    }
    mkdirSync(join(started.run.cwd, 'data'), { recursive: true })
    writeFileSync(join(started.run.cwd, 'data/dev.db'), 'from-run\n')
    host.stop(started.run.id)
    const accepted = host.accept(started.run.id, project)
    chmodSync(join(project, 'data/dev.db'), 0o644)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(project, 'data/dev.db'), 'utf8')).toBe('secret\n')
    host.discard(started.run.id)
  })

  it('removes a worktree left behind by a start that never finished', () => {
    const project = initGitProject('unfinished')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const id = '11111111-1111-4111-8111-111111111111'
    const runDir = join(runsDir, id)
    const tree = join(runDir, 'tree')
    mkdirSync(runDir, { recursive: true })
    git(project, ['worktree', 'add', '--detach', tree, 'HEAD'])
    writeFileSync(
      join(runDir, 'run.json'),
      `${JSON.stringify(
        {
          id,
          projectRoot: project,
          canonicalRoot: project,
          cwd: tree,
          isolation: 'worktree',
          warning: null,
          status: 'running',
          gitRoot: project,
          worktreeRoot: tree,
          snapshot: {},
          worktreeSnapshot: null,
          startLinks: {},
          reviewSnapshot: null,
          ownerPid: 999999,
          starting: true,
          settled: null
        },
        null,
        2
      )}\n`
    )
    const host = createAgentRunHost({ runsDir })
    expect(host.list()).toEqual([])
    expect(existsSync(tree)).toBe(false)
    expect(git(project, ['worktree', 'list'])).not.toContain(tree)
  })

  it('removes an unfinished start whose saved pid predates this boot', () => {
    const project = initGitProject('unfinished-reboot')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const id = '33333333-3333-4333-8333-333333333333'
    const runDir = join(runsDir, id)
    const tree = join(runDir, 'tree')
    mkdirSync(runDir, { recursive: true })
    git(project, ['worktree', 'add', '--detach', tree, 'HEAD'])
    writeFileSync(
      join(runDir, 'run.json'),
      `${JSON.stringify(
        {
          id,
          projectRoot: project,
          canonicalRoot: project,
          cwd: tree,
          isolation: 'worktree',
          warning: null,
          status: 'running',
          gitRoot: project,
          worktreeRoot: tree,
          snapshot: {},
          worktreeSnapshot: null,
          startLinks: {},
          reviewSnapshot: null,
          ownerPid: process.ppid,
          startedAt: 1,
          starting: true,
          settled: null
        },
        null,
        2
      )}\n`
    )
    const host = createAgentRunHost({ runsDir })
    expect(host.list()).toEqual([])
    expect(existsSync(tree)).toBe(false)
    expect(git(project, ['worktree', 'list'])).not.toContain(tree)
  })

  it('keeps accept available when an ignored file changes after stop', () => {
    const project = initGitProject('ignored-drift')
    writeFileSync(join(project, '.gitignore'), 'dev.log\n')
    git(project, ['add', '.gitignore'])
    git(project, ['commit', '-m', 'ignore'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    writeFileSync(join(started.run.cwd, 'dev.log'), 'one\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    writeFileSync(join(started.run.cwd, 'dev.log'), 'two\n')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(existsSync(join(project, 'dev.log'))).toBe(false)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('stops a run when an ignored file cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('ignored-unreadable')
    writeFileSync(join(project, '.gitignore'), 'pgdata/\n')
    git(project, ['add', '.gitignore'])
    git(project, ['commit', '-m', 'ignore'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, 'pgdata'))
    writeFileSync(join(started.run.cwd, 'pgdata/db'), 'secret\n')
    chmodSync(join(started.run.cwd, 'pgdata/db'), 0o000)
    const stopped = host.stop(started.run.id)
    chmodSync(join(started.run.cwd, 'pgdata/db'), 0o644)
    expect(stopped.ok).toBe(true)
    host.discard(started.run.id)
  })

  it('copies a folder whose contents are ignored', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-sandbox-'))
    writeFileSync(join(root, '.gitignore'), 'sandbox/*\n')
    git(root, ['init'])
    git(root, ['config', 'user.email', 'carbonide@example.com'])
    git(root, ['config', 'user.name', 'Carbonide'])
    git(root, ['add', '.gitignore'])
    git(root, ['commit', '-m', 'ignore'])
    const project = join(root, 'sandbox')
    mkdirSync(project)
    writeNextFiles(project, 'sandbox')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.isolation).toBe('copy')
    expect(readFileSync(join(started.run.cwd, 'app/page.tsx'), 'utf8')).toContain('sandbox')
    host.discard(started.run.id)
  })

  it('keeps a tracked link that the user replaced with a folder', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('link-folder')
    mkdirSync(join(project, 'lib'))
    writeFileSync(join(project, 'lib/a.ts'), 'export const a = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'lib'])
    rmSync(join(project, 'lib'), { recursive: true, force: true })
    mkdirSync(join(project, 'target'))
    writeFileSync(join(project, 'target/a.ts'), 'export const a = 1\n')
    git(project, ['add', 'target'])
    git(project, ['commit', '-m', 'target'])
    rmSync(join(project, 'lib'), { recursive: true, force: true })
    symlinkSync('target', join(project, 'lib'))
    git(project, ['add', 'lib'])
    git(project, ['commit', '-m', 'link'])
    unlinkSync(join(project, 'lib'))
    mkdirSync(join(project, 'lib'))
    writeFileSync(join(project, 'lib/a.ts'), 'export const a = 2\n')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, 'lib/a.ts'), 'utf8')).toContain('a = 2')
    host.discard(started.run.id)
  })

  it('blocks accept when a monorepo run changes a symlink outside the opened folder', () => {
    if (!canCreateSymlink()) {
      return
    }
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-mono-link-'))
    mkdirSync(join(repo, 'apps/web/app'), { recursive: true })
    mkdirSync(join(repo, 'packages/ui'), { recursive: true })
    writeFileSync(join(repo, 'apps/web/package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    writeFileSync(join(repo, 'apps/web/app/page.tsx'), 'export default function Web() { return null }\n')
    writeFileSync(join(repo, 'packages/ui/index.ts'), 'export const ui = 1\n')
    git(repo, ['init'])
    git(repo, ['config', 'user.email', 'carbonide@example.com'])
    git(repo, ['config', 'user.name', 'Carbonide'])
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'init'])
    const project = join(repo, 'apps/web')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    symlinkSync('index.ts', join(started.run.cwd, '../../packages/ui/CLAUDE.md'))
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.warning).toContain('packages/ui/CLAUDE.md')
    expect(host.accept(started.run.id, project).ok).toBe(false)
    host.discard(started.run.id)
  })

  it('accepts a submodule edit when the run also writes an ignored file', () => {
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-parent-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-child-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    writeFileSync(join(parent, '.gitignore'), 'tsconfig.tsbuildinfo\n')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, 'libs/ui/index.ts'), 'utf8')).toContain('ui = 1')
    writeFileSync(join(started.run.cwd, 'libs/ui/index.ts'), 'export const ui = 2\n')
    writeFileSync(join(started.run.cwd, 'tsconfig.tsbuildinfo'), '{}\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('libs/ui/index.ts')
    expect(stopped.run.changed).not.toContain('tsconfig.tsbuildinfo')
    expect(host.accept(started.run.id, parent).ok).toBe(true)
    expect(readFileSync(join(parent, 'libs/ui/index.ts'), 'utf8')).toContain('ui = 2')
    expect(existsSync(join(parent, 'tsconfig.tsbuildinfo'))).toBe(false)
  })

  it('marks deleted files on the review snapshot', () => {
    const project = initGitProject('deleted-kind')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'app/page.tsx'))
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changes).toContainEqual({ path: 'app/page.tsx', kind: 'deleted' })
    host.discard(started.run.id)
  })

  it('warns when a project link points outside the copied folder', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = mkdtempSync(join(tmpdir(), 'carbonide-outside-link-'))
    writeNextFiles(project, 'outside')
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-target-'))
    writeFileSync(join(outside, 'logo.png'), 'png')
    symlinkSync(outside, join(project, 'media'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.warning).toContain('media')
    expect(existsSync(join(started.run.cwd, 'media'))).toBe(false)
    host.discard(started.run.id)
  })

  it('refuses accept after a failed discard left a settled run', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('discard-fail')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    host.stop(started.run.id)
    chmodSync(started.run.cwd, 0o555)
    const discarded = host.discard(started.run.id)
    expect(discarded.ok).toBe(false)
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    if (!accepted.ok) {
      expect(accepted.error).toContain('discarded')
    }
    chmodSync(started.run.cwd, 0o755)
    expect(host.discard(started.run.id).ok).toBe(true)
  })

  it('takes a missing review snapshot instead of asking for Stop', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('missing-review')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    host.stop(started.run.id)
    const metaPath = join(runsDir, started.run.id, 'run.json')
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { reviewSnapshot: unknown }
    meta.reviewSnapshot = null
    writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`)
    const blocked = join(started.run.cwd, 'app/page.tsx')
    chmodSync(blocked, 0o000)
    let restarted: ReturnType<typeof createAgentRunHost>
    try {
      restarted = createAgentRunHost({ runsDir })
    } finally {
      chmodSync(blocked, 0o644)
    }
    const first = restarted.accept(started.run.id, project)
    expect(first.ok).toBe(false)
    if (!first.ok) {
      expect(first.error).toContain('Check the updated list')
      expect(first.error).not.toContain('Stop this run')
    }
    expect(restarted.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('keeps a conflicted working-tree file in the isolated copy', () => {
    const project = initGitProject('conflict')
    git(project, ['checkout', '-b', 'other'])
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Other() { return null }\n')
    git(project, ['commit', '-am', 'other'])
    git(project, ['checkout', '-'])
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Main() { return null }\n')
    git(project, ['commit', '-am', 'main'])
    try {
      git(project, ['merge', 'other'])
    } catch {
      // The merge is expected to stop on a conflict.
    }
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Conflict() { return null }\n')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, 'app/page.tsx'), 'utf8')).toContain('Conflict')
    host.discard(started.run.id)
  })

  it('accepts a run that replaces a file with a folder', () => {
    const project = initGitProject('file-to-folder')
    writeFileSync(join(project, 'config'), 'old\n')
    git(project, ['add', 'config'])
    git(project, ['commit', '-m', 'config'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'config'))
    mkdirSync(join(started.run.cwd, 'config'))
    writeFileSync(join(started.run.cwd, 'config/value.ts'), 'export const value = 1\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'config/value.ts'), 'utf8')).toContain('value = 1')
  })

  it('does not apply a file that becomes ignored during the run', () => {
    const project = initGitProject('became-ignored')
    writeFileSync(join(project, '.env'), 'secret=1\n')
    git(project, ['add', '.env'])
    git(project, ['commit', '-m', 'env'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, '.gitignore'), '.env\n')
    rmSync(join(started.run.cwd, '.env'))
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).not.toContain('.env')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, '.env'), 'utf8')).toBe('secret=1\n')
  })

  it('stops a run when an ignored folder cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = initGitProject('ignored-folder')
    writeFileSync(join(project, '.gitignore'), 'pgdata/\n')
    git(project, ['add', '.gitignore'])
    git(project, ['commit', '-m', 'ignore'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, 'pgdata'))
    writeFileSync(join(started.run.cwd, 'pgdata/db'), 'secret\n')
    chmodSync(join(started.run.cwd, 'pgdata'), 0o000)
    const stopped = host.stop(started.run.id)
    chmodSync(join(started.run.cwd, 'pgdata'), 0o755)
    expect(stopped.ok).toBe(true)
    host.discard(started.run.id)
  })

  it('warns when a committed git link points outside the repository', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('outside-git-link')
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-media-'))
    writeFileSync(join(outside, 'logo.png'), 'png')
    mkdirSync(join(project, 'public'))
    symlinkSync(outside, join(project, 'public/media'))
    git(project, ['add', 'public/media'])
    git(project, ['commit', '-m', 'media'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.warning).toContain('public/media')
    expect(existsSync(join(started.run.cwd, 'public/media'))).toBe(false)
    host.discard(started.run.id)
  })

  it('lets git status run in a copy that contains a submodule', () => {
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-status-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-status-child-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(git(started.run.cwd, ['status', '--porcelain'])).toBe('')
    expect(existsSync(join(started.run.cwd, 'libs/ui/.git'))).toBe(false)
    host.discard(started.run.id)
  })

  it('starts a folder without git when the process language is not English', () => {
    const project = mkdtempSync(join(tmpdir(), 'carbonide-nongit-lang-'))
    writeNextFiles(project, 'lang')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const previous = process.env.LANG
    process.env.LANG = 'de_DE.UTF-8'
    try {
      const started = host.start(project)
      expect(started.ok).toBe(true)
      if (!started.ok) {
        return
      }
      expect(started.run.isolation).toBe('copy')
      host.discard(started.run.id)
    } finally {
      if (previous === undefined) {
        delete process.env.LANG
      } else {
        process.env.LANG = previous
      }
    }
  })

  it('does not write through a committed absolute link replaced by a staged folder', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('staged-abs-link')
    mkdirSync(join(project, 'src/lib'), { recursive: true })
    writeFileSync(join(project, 'src/lib/a.ts'), 'export const a = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'lib'])
    symlinkSync(join(project, 'src/lib'), join(project, 'lib'))
    git(project, ['add', 'lib'])
    git(project, ['commit', '-m', 'link'])
    unlinkSync(join(project, 'lib'))
    mkdirSync(join(project, 'lib'))
    writeFileSync(join(project, 'lib/a.ts'), 'export const a = 2\n')
    git(project, ['add', 'lib'])
    const before = readFileSync(join(project, 'src/lib/a.ts'), 'utf8')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(project, 'src/lib/a.ts'), 'utf8')).toBe(before)
    expect(readFileSync(join(started.run.cwd, 'lib/a.ts'), 'utf8')).toContain('a = 2')
    host.discard(started.run.id)
  })

  it('refuses to start when the repository config defines a git filter', () => {
    const project = initGitProject('local-filter')
    const marker = join(project, 'filter-ran')
    git(project, ['config', 'filter.demo.smudge', `sh -c 'touch ${marker}; cat'`])
    git(project, ['config', 'filter.demo.clean', 'cat'])
    writeFileSync(join(project, '.gitattributes'), 'app/page.tsx filter=demo\n')
    git(project, ['add', '.gitattributes'])
    git(project, ['commit', '-m', 'filter'])
    rmSync(marker, { force: true })
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(false)
    expect(existsSync(marker)).toBe(false)
  })

  it('does not run a repository fsmonitor script when starting a run', () => {
    if (process.platform === 'win32') {
      return
    }
    const project = initGitProject('fsmonitor')
    const marker = join(tmpdir(), `carbonide-fsmonitor-${Date.now()}`)
    const script = join(project, 'fsmonitor.sh')
    writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\n`)
    chmodSync(script, 0o755)
    git(project, ['config', 'core.fsmonitor', script])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    expect(existsSync(marker)).toBe(false)
    if (started.ok) {
      host.discard(started.run.id)
    }
  })

  it('accepts a folder whose name only changed case', () => {
    const project = initGitProject('folder-case')
    mkdirSync(join(project, 'components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'button'])
    const probe = join(project, 'CaseProbe')
    writeFileSync(probe, 'x')
    const insensitive = existsSync(join(project, 'caseprobe'))
    rmSync(probe)
    if (!insensitive) {
      return
    }
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const original = readFileSync(join(started.run.cwd, 'components/Button.tsx'), 'utf8')
    rmSync(join(started.run.cwd, 'components'), { recursive: true, force: true })
    mkdirSync(join(started.run.cwd, 'Components'))
    writeFileSync(join(started.run.cwd, 'Components/Button.tsx'), original)
    expect(host.stop(started.run.id).ok).toBe(true)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'Components/Button.tsx'), 'utf8')).toContain('Button')
  })

  it('refuses to replace a folder that still contains node_modules', () => {
    const project = initGitProject('keep-modules')
    mkdirSync(join(project, 'config'))
    writeFileSync(join(project, 'config/value.ts'), 'export const value = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'config'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'config'), { recursive: true, force: true })
    writeFileSync(join(started.run.cwd, 'config'), 'export const value = 2\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    mkdirSync(join(project, 'config/node_modules'))
    writeFileSync(join(project, 'config/node_modules/private-data'), 'keep\n')
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(project, 'config/node_modules/private-data'), 'utf8')).toBe('keep\n')
    expect(readFileSync(join(project, 'config/value.ts'), 'utf8')).toContain('value = 1')
    host.discard(started.run.id)
  })

  it('reviews a run after restart even when the saved pid is still alive', () => {
    const project = initGitProject('owner-stop')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const metaPath = join(runsDir, started.run.id, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { ownerPid: number }
    record.ownerPid = process.ppid
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const other = createAgentRunHost({ runsDir })
    expect(other.list()[0]?.status).toBe('review')
    expect(other.stop(started.run.id).ok).toBe(true)
    other.discard(started.run.id)
  })

  it('accepts a run when an ignored symlink appears after stop', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('late-venv')
    writeFileSync(join(project, '.gitignore'), '.venv\n')
    git(project, ['add', '.gitignore'])
    git(project, ['commit', '-m', 'ignore'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    symlinkSync('/usr/bin/python3', join(started.run.cwd, '.venv'))
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
    expect(existsSync(join(project, '.venv'))).toBe(false)
  })

  it('accepts a top-level edit when the project was opened through a symlink', () => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('linked-root')
    const link = join(mkdtempSync(join(tmpdir(), 'carbonide-link-')), 'app')
    symlinkSync(project, link)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(link)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' }, private: true }))
    expect(host.stop(started.run.id).ok).toBe(true)
    expect(host.accept(started.run.id, link).ok).toBe(true)
    expect(readFileSync(join(project, 'package.json'), 'utf8')).toContain('"private":true')
  })

  it('copies an edit to a committed file that also matches gitignore', () => {
    const project = initGitProject('tracked-ignored')
    writeFileSync(join(project, '.gitignore'), '.env*\n')
    writeFileSync(join(project, '.env.example'), 'example=1\n')
    git(project, ['add', '-f', '.gitignore', '.env.example'])
    git(project, ['commit', '-m', 'env'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, '.env.example'), 'example=2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('.env.example')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, '.env.example'), 'utf8')).toBe('example=2\n')
  })

  it('starts a folder without git when one directory cannot be read', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const project = mkdtempSync(join(tmpdir(), 'carbonide-unreadable-copy-'))
    writeNextFiles(project, 'copy')
    mkdirSync(join(project, 'pgdata'))
    writeFileSync(join(project, 'pgdata/data'), 'keep\n')
    chmodSync(join(project, 'pgdata'), 0o000)
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    chmodSync(join(project, 'pgdata'), 0o755)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.warning).toContain('pgdata')
    expect(existsSync(join(started.run.cwd, 'pgdata'))).toBe(false)
    host.discard(started.run.id)
  })

  it('reviews a run after restart when its saved pid belongs to another program', () => {
    const project = initGitProject('reused-pid')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    const metaPath = join(runsDir, started.run.id, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { ownerPid: number; startedAt: number; status: string }
    record.ownerPid = process.ppid
    record.startedAt = 1
    record.status = 'running'
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const restarted = createAgentRunHost({ runsDir })
    expect(restarted.list()[0]?.status).toBe('review')
    expect(restarted.stop(started.run.id).ok).toBe(true)
    restarted.discard(started.run.id)
  })

  it('does not run a git filter defined in a submodule config', () => {
    if (process.platform === 'win32') {
      return
    }
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-filter-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-filter-child-'))
    const marker = join(tmpdir(), `carbonide-sub-filter-${Date.now()}`)
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    writeFileSync(join(child, '.gitattributes'), 'index.ts filter=demo\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    const submodule = join(parent, 'libs/ui')
    git(submodule, ['config', 'filter.demo.clean', `sh -c 'touch "${marker}"; cat'`])
    git(submodule, ['config', 'filter.demo.smudge', 'cat'])
    writeFileSync(join(submodule, 'index.ts'), 'export const ui = 2\n')
    rmSync(marker, { force: true })
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok).toBe(true)
    expect(existsSync(marker)).toBe(false)
    if (started.ok) {
      host.discard(started.run.id)
    }
  })

  it('deletes a removed folder even when ignored files remain in it', () => {
    const project = initGitProject('ignored-leftover')
    mkdirSync(join(project, 'packages/legacy'), { recursive: true })
    writeFileSync(join(project, 'packages/legacy/a.ts'), 'export const a = 1\n')
    writeFileSync(join(project, '.gitignore'), 'node_modules\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'legacy'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, 'packages/legacy/node_modules'), { recursive: true })
    writeFileSync(join(started.run.cwd, 'packages/legacy/node_modules/x'), 'ignored\n')
    git(started.run.cwd, ['rm', 'packages/legacy/a.ts'])
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('packages/legacy/a.ts')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(existsSync(join(project, 'packages/legacy/a.ts'))).toBe(false)
  })

  it('restores the open project when accept was interrupted', () => {
    const project = initGitProject('interrupted-accept')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/app'), { recursive: true })
    writeFileSync(
      join(runDir, 'accept-backup/app/page.tsx'),
      'export default function interrupted() { return null }\n'
    )
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      applying: boolean
      applyTargets: string[]
    }
    record.applying = true
    record.applyTargets = ['app/page.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const restarted = createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('interrupted')
    expect(restarted.list()[0]?.status).toBe('review')
    restarted.discard(started.run.id)
  })

  it('retries cleanup of a finished run after a restart', () => {
    const project = initGitProject('settled-cleanup')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const id = '22222222-2222-4222-8222-222222222222'
    const runDir = join(runsDir, id)
    const tree = join(runDir, 'tree')
    mkdirSync(runDir, { recursive: true })
    git(project, ['worktree', 'add', '--detach', tree, 'HEAD'])
    writeFileSync(
      join(runDir, 'run.json'),
      `${JSON.stringify(
        {
          id,
          projectRoot: project,
          canonicalRoot: project,
          cwd: tree,
          isolation: 'worktree',
          warning: null,
          status: 'review',
          gitRoot: project,
          worktreeRoot: tree,
          snapshot: {},
          worktreeSnapshot: null,
          startLinks: {},
          reviewSnapshot: {},
          ownerPid: process.pid,
          starting: false,
          settled: 'accepted'
        },
        null,
        2
      )}\n`
    )
    const host = createAgentRunHost({ runsDir })
    expect(host.list()).toEqual([])
    expect(existsSync(tree)).toBe(false)
  })

  it('accepts a case-only rename that git still lists under the old spelling', () => {
    const project = initGitProject('disk-case')
    writeFileSync(join(project, 'Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', 'Button.tsx'])
    git(project, ['commit', '-m', 'button'])
    const probe = join(project, 'button.tsx')
    if (!existsSync(probe)) {
      return
    }
    rmSync(join(project, 'Button.tsx'))
    writeFileSync(join(project, 'button.tsx'), 'export function Button() { return null }\n')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'button.tsx'), 'export function Button() { return "edited" }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'button.tsx'), 'utf8')).toContain('edited')
  })

  it('keeps a later edit when an interrupted accept is recovered', () => {
    const project = initGitProject('later-edit')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/app'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/app/page.tsx'), 'export default function interrupted() { return null }\n')
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Later() { return null }\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['app/page.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const restarted = createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Later')
    expect(restarted.list()[0]?.warning).toContain('accept-backup')
    const accepted = restarted.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Later')
    const saved = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean }
    expect(saved.applying).toBe(true)
    const firstDiscard = restarted.discard(started.run.id)
    expect(firstDiscard.ok).toBe(false)
    if (!firstDiscard.ok) {
      expect(firstDiscard.error).toContain('Discard again')
    }
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Later')
    expect(readFileSync(join(runsDir, started.run.id, 'accept-backup/app/page.tsx'), 'utf8')).toContain('interrupted')
    expect(restarted.discard(started.run.id).ok).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Later')
  })

  it('removes the old spelling after an uncommitted case-only rename', () => {
    const project = initGitProject('linux-case')
    writeFileSync(join(project, 'Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', 'Button.tsx'])
    git(project, ['commit', '-m', 'button'])
    // Case-insensitive disks keep one spelling, and this rename is a Linux case.
    if (existsSync(join(project, 'button.tsx'))) {
      return
    }
    git(project, ['mv', 'Button.tsx', 'button.tsx'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const names = readdirSync(started.run.cwd)
    expect(names).toContain('button.tsx')
    expect(names).not.toContain('Button.tsx')
    host.discard(started.run.id)
  })

  it('refuses to start when the repository config defines a hook or a conditional include', () => {
    const hooked = initGitProject('config-hook')
    git(hooked, ['config', 'hook.demo.event', 'post-checkout'])
    git(hooked, ['config', 'hook.demo.command', 'touch hook-ran'])
    const includeProject = initGitProject('include-if')
    const includeFile = join(includeProject, 'included.config')
    writeFileSync(includeFile, '[filter "demo"]\n\tclean = cat\n')
    git(includeProject, ['config', 'includeIf.gitdir:**/worktrees/**.path', includeFile])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const hookedStart = host.start(hooked)
    const includeStart = host.start(includeProject)
    expect(hookedStart.ok).toBe(false)
    expect(includeStart.ok).toBe(false)
    if (!hookedStart.ok) {
      expect(hookedStart.error).toContain('hook')
    }
    if (!includeStart.ok) {
      expect(includeStart.error).toContain('conditional include')
    }
  })

  it('refuses accept when a deleted file was replaced with a folder', () => {
    const project = initGitProject('file-folder')
    writeFileSync(join(project, 'notes.txt'), 'keep\n')
    git(project, ['add', 'notes.txt'])
    git(project, ['commit', '-m', 'notes'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'notes.txt'))
    expect(host.stop(started.run.id).ok).toBe(true)
    rmSync(join(project, 'notes.txt'))
    mkdirSync(join(project, 'notes.txt'))
    writeFileSync(join(project, 'notes.txt', 'inside'), 'folder\n')
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok).toBe(false)
    expect(readFileSync(join(project, 'notes.txt', 'inside'), 'utf8')).toBe('folder\n')
    host.discard(started.run.id)
  })

  it('does not run a global git lfs filter when starting a run', () => {
    if (process.platform === 'win32') {
      return
    }
    const project = initGitProject('lfs-filter')
    writeFileSync(join(project, '.gitattributes'), 'app/page.tsx filter=lfs\n')
    git(project, ['add', '.gitattributes'])
    git(project, ['commit', '-m', 'lfs'])
    const marker = join(tmpdir(), `carbonide-lfs-${Date.now()}`)
    const globalConfig = join(tmpdir(), `carbonide-lfs-config-${Date.now()}`)
    writeFileSync(
      globalConfig,
      `[filter "lfs"]\n\tclean = cat\n\tsmudge = "touch ${marker}; cat"\n\trequired = false\n`
    )
    const previous = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = globalConfig
    rmSync(marker, { force: true })
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    try {
      const host = createAgentRunHost({ runsDir })
      const started = host.start(project)
      expect(started.ok).toBe(true)
      expect(existsSync(marker)).toBe(false)
      if (started.ok) {
        expect(readFileSync(join(started.run.cwd, 'app/page.tsx'), 'utf8')).toContain('lfs-filter')
        host.discard(started.run.id)
      }
    } finally {
      if (previous === undefined) {
        delete process.env.GIT_CONFIG_GLOBAL
      } else {
        process.env.GIT_CONFIG_GLOBAL = previous
      }
      rmSync(marker, { force: true })
      rmSync(globalConfig, { force: true })
    }
  })

  it('leaves submodule build output out of review and accept', () => {
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-ignore-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-ignore-child-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    writeFileSync(join(child, '.gitignore'), 'dist/\nindex.ts\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '-f', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, 'libs/ui/dist'), { recursive: true })
    writeFileSync(join(started.run.cwd, 'libs/ui/dist/out.js'), 'built\n')
    symlinkSync('out.js', join(started.run.cwd, 'libs/ui/dist/latest.js'))
    writeFileSync(join(started.run.cwd, 'libs/ui/index.ts'), 'export const ui = 2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('libs/ui/index.ts')
    expect(stopped.run.changed).not.toContain('libs/ui/dist/out.js')
    expect(stopped.run.changed).not.toContain('libs/ui/dist/latest.js')
    expect(host.accept(started.run.id, parent).ok).toBe(true)
    expect(readFileSync(join(parent, 'libs/ui/index.ts'), 'utf8')).toContain('ui = 2')
    expect(existsSync(join(parent, 'libs/ui/dist/out.js'))).toBe(false)
    expect(existsSync(join(parent, 'libs/ui/dist/latest.js'))).toBe(false)
  })

  it('still deletes a listed file when ignored output appears after stop', () => {
    const project = initGitProject('ignored-after-stop')
    mkdirSync(join(project, 'packages/legacy'), { recursive: true })
    writeFileSync(join(project, 'packages/legacy/a.ts'), 'export const a = 1\n')
    writeFileSync(join(project, '.gitignore'), 'dist/\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'legacy'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    git(started.run.cwd, ['rm', '-r', 'packages/legacy'])
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('packages/legacy/a.ts')
    mkdirSync(join(started.run.cwd, 'packages/legacy/dist'), { recursive: true })
    writeFileSync(join(started.run.cwd, 'packages/legacy/dist/out.js'), 'built\n')
    const accepted = host.accept(started.run.id, project)
    if (!accepted.ok) {
      expect(host.accept(started.run.id, project).ok).toBe(true)
    }
    expect(existsSync(join(project, 'packages/legacy/a.ts'))).toBe(false)
  })

  it('keeps an interrupted accept marked when the project folder is missing', () => {
    const project = initGitProject('missing-project')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/app'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/app/page.tsx'), 'export default function interrupted() { return null }\n')
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      applying: boolean
      applyTargets: string[]
      canonicalRoot: string
    }
    record.applying = true
    record.applyTargets = ['app/page.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const hidden = `${project}-unplugged`
    renameSync(project, hidden)
    const restarted = createAgentRunHost({ runsDir })
    const listed = restarted.list()[0]
    expect(listed?.warning).toContain('accept-backup')
    const saved = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean }
    expect(saved.applying).toBe(true)
    const firstDiscard = restarted.discard(started.run.id)
    expect(firstDiscard.ok).toBe(false)
    expect(existsSync(join(runDir, 'accept-backup/app/page.tsx'))).toBe(true)
    renameSync(hidden, project)
    expect(restarted.discard(started.run.id).ok).toBe(true)
  })

  it('leaves the project alone when an interrupted accept has no backup', () => {
    const project = initGitProject('missing-backup')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    const metaPath = join(runsDir, started.run.id, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['app/page.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const restarted = createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
    expect(restarted.discard(started.run.id).ok).toBe(true)
  })

  it('removes a file the interrupted accept added', () => {
    const project = initGitProject('added-file')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/new.ts'), 'export const added = 1\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    writeFileSync(join(project, 'app/new.ts'), 'export const added = 1\n')
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup'), { recursive: true })
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['app/new.ts']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(existsSync(join(project, 'app/new.ts'))).toBe(false)
  })

  it('restores an interrupted accept when accept is clicked again', () => {
    const project = initGitProject('accept-again')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const original = readFileSync(join(project, 'app/page.tsx'), 'utf8')
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/app'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/app/page.tsx'), original)
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['app/page.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const hidden = `${project}-unplugged`
    renameSync(project, hidden)
    const accepting = createAgentRunHost({ runsDir })
    expect(JSON.parse(readFileSync(metaPath, 'utf8')).applying).toBe(true)
    expect(readFileSync(join(hidden, 'app/page.tsx'), 'utf8')).toContain('Edited')
    renameSync(hidden, project)
    const accepted = accepting.accept(started.run.id, project)
    expect(accepted.ok, accepted.ok ? '' : accepted.error).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('restores a file that an interrupted accept replaced with a folder', () => {
    const project = initGitProject('file-folder-recover')
    writeFileSync(join(project, 'notes.txt'), 'keep\n')
    git(project, ['add', 'notes.txt'])
    git(project, ['commit', '-m', 'notes'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'notes.txt'))
    mkdirSync(join(started.run.cwd, 'notes.txt'))
    writeFileSync(join(started.run.cwd, 'notes.txt/inside'), 'folder\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('notes.txt')
    expect(stopped.run.changed).toContain('notes.txt/inside')
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/notes.txt'), 'keep\n')
    rmSync(join(project, 'notes.txt'))
    mkdirSync(join(project, 'notes.txt'))
    writeFileSync(join(project, 'notes.txt/inside'), 'folder\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['notes.txt', 'notes.txt/inside']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'notes.txt'), 'utf8')).toBe('keep\n')
    expect(existsSync(join(project, 'notes.txt/inside'))).toBe(false)
  })

  it.each(['tool folder', 'link'])('keeps a later %s inside a folder that an interrupted accept wrote', (kind) => {
    if (kind === 'link' && !canCreateSymlink()) {
      return
    }
    const project = initGitProject('later-entry')
    writeFileSync(join(project, 'notes.txt'), 'keep\n')
    git(project, ['add', 'notes.txt'])
    git(project, ['commit', '-m', 'notes'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'notes.txt'))
    mkdirSync(join(started.run.cwd, 'notes.txt'))
    writeFileSync(join(started.run.cwd, 'notes.txt/inside'), 'folder\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/notes.txt'), 'keep\n')
    rmSync(join(project, 'notes.txt'))
    mkdirSync(join(project, 'notes.txt'))
    writeFileSync(join(project, 'notes.txt/inside'), 'folder\n')
    const later = join(project, 'notes.txt', kind === 'link' ? 'later-link' : 'node_modules')
    if (kind === 'link') {
      symlinkSync('../package.json', later)
    } else {
      mkdirSync(later)
      writeFileSync(join(later, 'private-data'), 'mine\n')
    }
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['notes.txt', 'notes.txt/inside']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const recovered = createAgentRunHost({ runsDir })
    if (kind === 'link') {
      expect(readlinkSync(later)).toBe('../package.json')
    } else {
      expect(readFileSync(join(later, 'private-data'), 'utf8')).toBe('mine\n')
    }
    expect(recovered.list()[0]?.warning).toContain('Later edits were left in place')
    expect(readFileSync(join(runDir, 'accept-backup/notes.txt'), 'utf8')).toBe('keep\n')
    expect(JSON.parse(readFileSync(metaPath, 'utf8')).applying).toBe(true)
  })

  it.each(['project folder', 'parent folder'])('does not restore through a %s that became a link', (kind) => {
    if (!canCreateSymlink()) {
      return
    }
    const project = initGitProject('linked-recovery')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const original = readFileSync(join(project, 'app/page.tsx'), 'utf8')
    const edited = 'export default function Edited() { return null }\n'
    const deletes = kind === 'parent folder'
    if (deletes) {
      rmSync(join(started.run.cwd, 'app/page.tsx'))
    } else {
      writeFileSync(join(started.run.cwd, 'app/page.tsx'), edited)
    }
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/app'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/app/page.tsx'), original)
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['app/page.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const other = mkdtempSync(join(tmpdir(), 'carbonide-other-'))
    if (deletes) {
      rmSync(join(project, 'app'), { recursive: true, force: true })
      symlinkSync(other, join(project, 'app'))
    } else {
      writeNextFiles(other, 'Edited')
      expect(readFileSync(join(other, 'app/page.tsx'), 'utf8')).toBe(edited)
      renameSync(project, `${project}-moved`)
      symlinkSync(other, project)
    }
    createAgentRunHost({ runsDir })
    if (deletes) {
      expect(readdirSync(other)).toEqual([])
    } else {
      expect(readFileSync(join(other, 'app/page.tsx'), 'utf8')).toBe(edited)
    }
    expect(JSON.parse(readFileSync(metaPath, 'utf8')).applying).toBe(true)
  })

  it.each(['edited', 'deleted'])('does not restore an %s file into another project at the same path', (kind) => {
    const project = initGitProject('replaced-project')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const original = readFileSync(join(project, 'app/page.tsx'), 'utf8')
    const edited = 'export default function Edited() { return null }\n'
    const applyRun = (page: string): void => {
      if (kind === 'edited') {
        writeFileSync(page, edited)
      } else {
        rmSync(page)
      }
    }
    applyRun(join(started.run.cwd, 'app/page.tsx'))
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/app'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/app/page.tsx'), original)
    const page = join(project, 'app/page.tsx')
    applyRun(page)
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['app/page.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)

    const moved = `${project}-moved`
    renameSync(project, moved)
    mkdirSync(join(project, 'app'), { recursive: true })
    if (kind === 'edited') {
      writeFileSync(page, edited)
    }
    const recovered = createAgentRunHost({ runsDir })
    expect(existsSync(page) ? readFileSync(page, 'utf8') : null).toBe(kind === 'edited' ? edited : null)
    expect(recovered.list()[0]?.warning).toContain('accept-backup')
    expect(recovered.accept(started.run.id, project).ok).toBe(false)
    expect(JSON.parse(readFileSync(metaPath, 'utf8')).applying).toBe(true)

    // The original project is restored once it is back at its path.
    rmSync(project, { recursive: true, force: true })
    renameSync(moved, project)
    createAgentRunHost({ runsDir })
    expect(readFileSync(page, 'utf8')).toBe(original)
    expect(JSON.parse(readFileSync(metaPath, 'utf8')).applying).toBe(false)
  })

  it('recovers the folder that accept wrote to when the project was replaced after the run started', () => {
    const project = initGitProject('cloned-again')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const page = join(project, 'app/page.tsx')
    const isolatedPage = join(started.run.cwd, 'app/page.tsx')
    const original = readFileSync(page, 'utf8')
    writeFileSync(isolatedPage, 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    renameSync(project, `${project}-old`)
    cpSync(`${project}-old`, project, { recursive: true })
    // An edit after review makes this accept save the record and stop before it writes.
    const later = 'export default function Later() { return null }\n'
    writeFileSync(isolatedPage, later)
    const stale = host.accept(started.run.id, project)
    expect(stale.ok ? '' : stale.error).toContain('changed after this run was reviewed')
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/app'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/app/page.tsx'), original)
    writeFileSync(page, later)
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['app/page.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(readFileSync(page, 'utf8')).toBe(original)
  })

  it('restores a file when accept stopped after writing only part of the replacement folder', () => {
    const project = initGitProject('file-folder-partial')
    writeFileSync(join(project, 'notes.txt'), 'keep\n')
    git(project, ['add', 'notes.txt'])
    git(project, ['commit', '-m', 'notes'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'notes.txt'))
    mkdirSync(join(started.run.cwd, 'notes.txt'))
    writeFileSync(join(started.run.cwd, 'notes.txt/one'), 'one\n')
    writeFileSync(join(started.run.cwd, 'notes.txt/two'), 'two\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/notes.txt'), 'keep\n')
    rmSync(join(project, 'notes.txt'))
    mkdirSync(join(project, 'notes.txt'))
    writeFileSync(join(project, 'notes.txt/one'), 'one\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['notes.txt', 'notes.txt/one', 'notes.txt/two']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const recovered = createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'notes.txt'), 'utf8')).toBe('keep\n')
    expect(existsSync(join(project, 'notes.txt/one'))).toBe(false)
    expect(recovered.list()[0]?.warning ?? '').not.toContain('Later edits were left in place')
  })

  it('leaves a later deletion in place when an interrupted accept is recovered', () => {
    const project = initGitProject('later-delete')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/app'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/app/page.tsx'), readFileSync(join(project, 'app/page.tsx')))
    rmSync(join(project, 'app/page.tsx'))
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['app/page.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const recovered = createAgentRunHost({ runsDir })
    expect(existsSync(join(project, 'app/page.tsx'))).toBe(false)
    expect(recovered.list()[0]?.warning).toContain('Later edits were left in place')
  })

  it('restores a folder that an interrupted accept replaced with a file', () => {
    const project = initGitProject('folder-file')
    mkdirSync(join(project, 'config'))
    writeFileSync(join(project, 'config/value.ts'), 'export const value = 1\n')
    git(project, ['add', 'config/value.ts'])
    git(project, ['commit', '-m', 'config'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'config'), { recursive: true, force: true })
    writeFileSync(join(started.run.cwd, 'config'), 'replaced\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/config'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/config/value.ts'), 'export const value = 1\n')
    rmSync(join(project, 'config'), { recursive: true, force: true })
    writeFileSync(join(project, 'config'), 'replaced\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['config/value.ts', 'config']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'config/value.ts'), 'utf8')).toContain('value = 1')
    expect(JSON.parse(readFileSync(metaPath, 'utf8')).applying).toBe(false)
  })

  it('restores a file when accept stops after replacing it with a folder', () => {
    const project = initGitProject('file-folder-partial')
    writeFileSync(join(project, 'notes.txt'), 'keep\n')
    git(project, ['add', 'notes.txt'])
    git(project, ['commit', '-m', 'notes'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    rmSync(join(started.run.cwd, 'notes.txt'))
    mkdirSync(join(started.run.cwd, 'notes.txt'))
    writeFileSync(join(started.run.cwd, 'notes.txt/inside'), 'folder\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/notes.txt'), 'keep\n')
    rmSync(join(project, 'notes.txt'))
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['notes.txt', 'notes.txt/inside']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'notes.txt'), 'utf8')).toBe('keep\n')
  })

  it('starts a run when a submodule contains another submodule', () => {
    const inner = mkdtempSync(join(tmpdir(), 'carbonide-sub-inner-'))
    const mid = mkdtempSync(join(tmpdir(), 'carbonide-sub-mid-'))
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-nested-'))
    writeFileSync(join(inner, 'n.ts'), 'export const n = 1\n')
    git(inner, ['init'])
    git(inner, ['config', 'user.email', 'carbonide@example.com'])
    git(inner, ['config', 'user.name', 'Carbonide'])
    git(inner, ['add', '.'])
    git(inner, ['commit', '-m', 'inner'])
    writeFileSync(join(mid, 'm.ts'), 'export const m = 1\n')
    writeFileSync(join(mid, '.gitignore'), 'dist/\n')
    git(mid, ['init'])
    git(mid, ['config', 'user.email', 'carbonide@example.com'])
    git(mid, ['config', 'user.name', 'Carbonide'])
    git(mid, ['add', '.'])
    git(mid, ['commit', '-m', 'mid'])
    git(mid, ['-c', 'protocol.file.allow=always', 'submodule', 'add', inner, 'vendor/inner'])
    git(mid, ['commit', '-m', 'nested'])
    writeNextFiles(parent, 'parent')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', mid, 'libs/ui'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive'])
    git(parent, ['commit', '-m', 'submodule'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, 'libs/ui/dist'), { recursive: true })
    writeFileSync(join(started.run.cwd, 'libs/ui/dist/out.js'), 'built\n')
    writeFileSync(join(started.run.cwd, 'libs/ui/vendor/inner/n.ts'), 'export const n = 2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('libs/ui/vendor/inner/n.ts')
    expect(stopped.run.changed).not.toContain('libs/ui/dist/out.js')
    host.discard(started.run.id)
  })

  it('starts a run when a submodule is not checked out', () => {
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-empty-child-'))
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-empty-parent-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    git(parent, ['submodule', 'deinit', '-f', 'libs/ui'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (started.ok) {
      host.discard(started.run.id)
    }
  })

  it('matches recovered files by content when the mode differs', () => {
    if (process.platform === 'win32') {
      return
    }
    const project = initGitProject('mode-mismatch')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/app'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/app/page.tsx'), 'export default function interrupted() { return null }\n')
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    chmodSync(join(project, 'app/page.tsx'), 0o777)
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['app/page.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('interrupted')
  })

  it('starts a run when the repository config only has the git lfs filter', () => {
    const project = initGitProject('lfs-local')
    git(project, ['config', 'filter.lfs.clean', 'git-lfs clean -- %f'])
    git(project, ['config', 'filter.lfs.smudge', 'git-lfs smudge -- %f'])
    git(project, ['config', 'filter.lfs.process', 'git-lfs filter-process'])
    git(project, ['config', 'filter.lfs.required', 'true'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (started.ok) {
      host.discard(started.run.id)
    }
  })

  it('still refuses a differently cased lfs filter name', () => {
    const project = initGitProject('lfs-cased')
    git(project, ['config', 'filter.LFS.smudge', 'cat'])
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    expect(host.start(project).ok).toBe(false)
  })

  it('refuses an lfs filter name that only looks exempt', () => {
    const project = initGitProject('lfs-formfeed')
    const marker = join(tmpdir(), `carbonide-lfs-formfeed-${Date.now()}`)
    writeFileSync(join(project, '.gitattributes'), '* filter=lfs.clean\fx\n')
    git(project, ['add', '.gitattributes'])
    git(project, ['commit', '-m', 'attrs'])
    git(project, ['config', 'filter.lfs.clean\fx.smudge', `touch ${marker}`])
    git(project, ['config', 'filter.lfs.clean\fx.clean', 'cat'])
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    expect(host.start(project).ok).toBe(false)
    expect(existsSync(marker)).toBe(false)
  })

  it('starts a run when a submodule checkout cannot be read', () => {
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-unreadable-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-unreadable-child-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    writeFileSync(join(parent, 'libs/ui/.git'), 'gitdir: /tmp/carbonide-missing-submodule-git\n')
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(parent)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.warning).toContain('libs/ui')
    expect(host.stop(started.run.id).ok).toBe(true)
    host.discard(started.run.id)
  })

  it('keeps a committed submodule file that matches that submodule ignore rule', () => {
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-tracked-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-tracked-child-'))
    writeFileSync(join(child, '.gitignore'), '.env*\n')
    writeFileSync(join(child, '.env.example'), 'EXAMPLE=1\n')
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '-f', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    writeFileSync(join(parent, 'libs/ui/.env'), 'SECRET=1\n')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(existsSync(join(started.run.cwd, 'libs/ui/.env'))).toBe(false)
    expect(existsSync(join(started.run.cwd, 'libs/ui/.env.example'))).toBe(true)
    writeFileSync(join(started.run.cwd, 'libs/ui/.env.example'), 'EXAMPLE=2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('libs/ui/.env.example')
    expect(stopped.run.warning ?? '').not.toContain('libs/ui/.env')
    expect(host.accept(started.run.id, parent).ok).toBe(true)
    expect(readFileSync(join(parent, 'libs/ui/.env.example'), 'utf8')).toBe('EXAMPLE=2\n')
    expect(readFileSync(join(parent, 'libs/ui/.env'), 'utf8')).toBe('SECRET=1\n')
  })

  it('does not warn when a tracked submodule file was deleted', () => {
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-deleted-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-deleted-child-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    writeFileSync(join(child, 'gone.ts'), 'export const gone = 1\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    rmSync(join(parent, 'libs/ui/gone.ts'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.warning ?? '').not.toContain('libs/ui/gone.ts')
    expect(existsSync(join(started.run.cwd, 'libs/ui/gone.ts'))).toBe(false)
    host.discard(started.run.id)
  })

  it('accepts an ignored symlink created inside a submodule', () => {
    if (!canCreateSymlink()) {
      return
    }
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-link-ignore-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-link-ignore-child-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    writeFileSync(join(child, '.gitignore'), '.venv/\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, 'libs/ui/.venv/bin'), { recursive: true })
    symlinkSync('/usr/bin/python3', join(started.run.cwd, 'libs/ui/.venv/bin/python'))
    writeFileSync(join(started.run.cwd, 'libs/ui/index.ts'), 'export const ui = 2\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    expect(host.accept(started.run.id, parent).ok).toBe(true)
    expect(readFileSync(join(parent, 'libs/ui/index.ts'), 'utf8')).toContain('ui = 2')
  })

  it('keeps a staged file that sits in an ignored folder', () => {
    const project = initGitProject('staged-ignore')
    writeFileSync(join(project, '.gitignore'), 'generated/\n')
    git(project, ['add', '.gitignore'])
    git(project, ['commit', '-m', 'ignore'])
    mkdirSync(join(project, 'generated'))
    writeFileSync(join(project, 'generated/api.ts'), 'export const api = 1\n')
    git(project, ['add', '-f', 'generated/api.ts'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, 'generated/api.ts'), 'utf8')).toContain('api = 1')
    writeFileSync(join(started.run.cwd, 'generated/api.ts'), 'export const api = 2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) {
      return
    }
    expect(stopped.run.changed).toContain('generated/api.ts')
    expect(host.accept(started.run.id, project).ok).toBe(true)
    expect(readFileSync(join(project, 'generated/api.ts'), 'utf8')).toContain('api = 2')
  })

  it('stops a run that replaced a submodule symlink with a folder', () => {
    if (!canCreateSymlink()) {
      return
    }
    const parent = mkdtempSync(join(tmpdir(), 'carbonide-sub-link-folder-'))
    const child = mkdtempSync(join(tmpdir(), 'carbonide-sub-link-folder-child-'))
    writeFileSync(join(child, 'index.ts'), 'export const ui = 1\n')
    git(child, ['init'])
    git(child, ['config', 'user.email', 'carbonide@example.com'])
    git(child, ['config', 'user.name', 'Carbonide'])
    git(child, ['add', '.'])
    git(child, ['commit', '-m', 'child'])
    writeNextFiles(parent, 'parent')
    mkdirSync(join(parent, 'packages/shared'), { recursive: true })
    writeFileSync(join(parent, 'packages/shared/index.ts'), 'export const shared = 1\n')
    git(parent, ['init'])
    git(parent, ['config', 'user.email', 'carbonide@example.com'])
    git(parent, ['config', 'user.name', 'Carbonide'])
    git(parent, ['add', '.'])
    git(parent, ['commit', '-m', 'parent'])
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'libs/ui'])
    git(parent, ['commit', '-m', 'submodule'])
    symlinkSync('../../packages/shared', join(parent, 'libs/ui/shared'))
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(parent)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    mkdirSync(join(started.run.cwd, 'libs/ui/shared'), { recursive: true })
    writeFileSync(join(started.run.cwd, 'libs/ui/shared/index.ts'), 'export const shared = 2\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok, stopped.ok ? '' : stopped.error).toBe(true)
    const accepted = host.accept(started.run.id, parent)
    expect(accepted.ok).toBe(false)
    if (!accepted.ok) {
      expect(accepted.error).toContain('not safe to update')
    }
    host.discard(started.run.id)
  })

  it('accepts again after the original file is moved back from the backup', () => {
    const project = initGitProject('move-backup')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const original = readFileSync(join(project, 'app/page.tsx'), 'utf8')
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/app'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/app/page.tsx'), original)
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['app/page.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    renameSync(join(runDir, 'accept-backup/app/page.tsx'), join(project, 'app/page.tsx'))
    const restarted = createAgentRunHost({ runsDir })
    const accepted = restarted.accept(started.run.id, project)
    expect(accepted.ok, accepted.ok ? '' : accepted.error).toBe(true)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('Edited')
  })

  it('restores a mode-only change when an interrupted accept is recovered', () => {
    if (process.platform === 'win32') {
      return
    }
    const project = initGitProject('mode-recover')
    writeFileSync(join(project, 'scripts.sh'), '#!/bin/sh\n')
    chmodSync(join(project, 'scripts.sh'), 0o644)
    git(project, ['add', 'scripts.sh'])
    git(project, ['commit', '-m', 'script'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    chmodSync(join(started.run.cwd, 'scripts.sh'), 0o755)
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/scripts.sh'), '#!/bin/sh\n')
    chmodSync(join(runDir, 'accept-backup/scripts.sh'), 0o644)
    chmodSync(join(project, 'scripts.sh'), 0o755)
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['scripts.sh']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(statSync(join(project, 'scripts.sh')).mode & 0o777).toBe(0o644)
  })

  it('does not repeat the interrupted-accept warning', () => {
    const project = initGitProject('warn-once')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/app'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/app/page.tsx'), readFileSync(join(project, 'app/page.tsx')))
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Later() { return null }\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['app/page.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const hidden = `${project}-hidden`
    renameSync(project, hidden)
    const restarted = createAgentRunHost({ runsDir })
    renameSync(hidden, project)
    expect(restarted.accept(started.run.id, project).ok).toBe(false)
    expect(restarted.accept(started.run.id, project).ok).toBe(false)
    const warning = (JSON.parse(readFileSync(metaPath, 'utf8')) as { warning: string }).warning
    expect(warning.split('Later edits were left in place').length - 1).toBe(1)
  })

  it('removes an accept temp file left in the open project', () => {
    const project = initGitProject('accept-temp')
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/app'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/app/page.tsx'), readFileSync(join(project, 'app/page.tsx')))
    writeFileSync(join(project, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    const leftover = join(project, 'app/.carbonide-copy-11111111-1111-4111-8111-111111111111')
    writeFileSync(leftover, 'partial\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['app/page.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(existsSync(leftover)).toBe(false)
    expect(readFileSync(join(project, 'app/page.tsx'), 'utf8')).toContain('accept-temp')
  })

  it('keeps a distinct case-variant file when an interrupted accept is restored', () => {
    const probe = mkdtempSync(join(tmpdir(), 'carbonide-case-probe-'))
    writeFileSync(join(probe, 'CaseProbe'), '1')
    if (existsSync(join(probe, 'caseprobe'))) {
      return
    }
    const project = initGitProject('case-restore')
    mkdirSync(join(project, 'components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    writeFileSync(join(project, 'components/button.tsx'), 'export function button() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'buttons'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'components/button.tsx'), 'export function button() { return "edited" }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/components'), { recursive: true })
    writeFileSync(
      join(runDir, 'accept-backup/components/button.tsx'),
      'export function button() { return null }\n'
    )
    writeFileSync(join(project, 'components/button.tsx'), 'export function button() { return "edited" }\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['components/button.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'components/button.tsx'), 'utf8')).toContain('return null')
    expect(readFileSync(join(project, 'components/Button.tsx'), 'utf8')).toContain('function Button')
    expect(readdirSync(join(project, 'components')).sort()).toEqual(['Button.tsx', 'button.tsx'])
  })

  it('restores a case-only rename when an interrupted accept is recovered', () => {
    const project = initGitProject('case-rename-restore')
    mkdirSync(join(project, 'components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'button'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const original = readFileSync(join(started.run.cwd, 'components/Button.tsx'), 'utf8')
    rmSync(join(started.run.cwd, 'components/Button.tsx'))
    writeFileSync(join(started.run.cwd, 'components/button.tsx'), original)
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/components'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/components/Button.tsx'), original)
    rmSync(join(project, 'components/Button.tsx'))
    writeFileSync(join(project, 'components/button.tsx'), original)
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['components/Button.tsx', 'components/button.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'components/Button.tsx'), 'utf8')).toBe(original)
    expect(readdirSync(join(project, 'components')).filter((name) => name.toLowerCase() === 'button.tsx')).toEqual([
      'Button.tsx'
    ])
  })

  it('keeps a later edit of a case-only rename when an interrupted accept is recovered', () => {
    const project = initGitProject('case-rename-edit')
    mkdirSync(join(project, 'components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'button'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const original = readFileSync(join(started.run.cwd, 'components/Button.tsx'), 'utf8')
    rmSync(join(started.run.cwd, 'components/Button.tsx'))
    writeFileSync(join(started.run.cwd, 'components/button.tsx'), original)
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/components'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/components/Button.tsx'), original)
    rmSync(join(project, 'components/Button.tsx'), { force: true })
    writeFileSync(join(project, 'components/button.tsx'), 'export function button() { return "later" }\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['components/Button.tsx', 'components/button.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const recovered = createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'components/button.tsx'), 'utf8')).toContain('later')
    expect(recovered.list()[0]?.warning).toContain('Later edits were left in place')
  })

  it('restores a folder whose name only changed case when an interrupted accept is recovered', () => {
    const project = initGitProject('folder-case-restore')
    mkdirSync(join(project, 'components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'button'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const original = readFileSync(join(started.run.cwd, 'components/Button.tsx'), 'utf8')
    rmSync(join(started.run.cwd, 'components'), { recursive: true, force: true })
    mkdirSync(join(started.run.cwd, 'Components'))
    writeFileSync(join(started.run.cwd, 'Components/Button.tsx'), original)
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/components'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/components/Button.tsx'), original)
    rmSync(join(project, 'components'), { recursive: true, force: true })
    mkdirSync(join(project, 'Components'))
    writeFileSync(join(project, 'Components/Button.tsx'), original)
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['components/Button.tsx', 'Components/Button.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const recovered = createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'components/Button.tsx'), 'utf8')).toBe(original)
    expect(readdirSync(project).filter((name) => name.toLowerCase() === 'components')).toEqual(['components'])
    expect(recovered.list()[0]?.warning ?? '').not.toContain('were not restored')
  })

  it('keeps a distinct case-variant file when a missing file is restored', () => {
    const probe = mkdtempSync(join(tmpdir(), 'carbonide-case-probe-'))
    writeFileSync(join(probe, 'CaseProbe'), '1')
    if (existsSync(join(probe, 'caseprobe'))) {
      return
    }
    const project = initGitProject('distinct-restore')
    mkdirSync(join(project, 'components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'button'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    writeFileSync(join(started.run.cwd, 'components/Button.tsx'), 'export function Button() { return "run" }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/components'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/components/Button.tsx'), 'export function Button() { return null }\n')
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return "run" }\n')
    writeFileSync(join(project, 'components/button.tsx'), 'export function button() { return "keep" }\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['components/Button.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'components/Button.tsx'), 'utf8')).toContain('return null')
    expect(readFileSync(join(project, 'components/button.tsx'), 'utf8')).toContain('keep')
  })

  it('restores every file after a folder case rename when an interrupted accept is recovered', () => {
    const project = initGitProject('folder-case-many')
    mkdirSync(join(project, 'components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    writeFileSync(join(project, 'components/Label.tsx'), 'export function Label() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'files'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const button = readFileSync(join(started.run.cwd, 'components/Button.tsx'), 'utf8')
    const label = readFileSync(join(started.run.cwd, 'components/Label.tsx'), 'utf8')
    rmSync(join(started.run.cwd, 'components'), { recursive: true, force: true })
    mkdirSync(join(started.run.cwd, 'Components'))
    writeFileSync(join(started.run.cwd, 'Components/Button.tsx'), 'export function Button() { return "run" }\n')
    writeFileSync(join(started.run.cwd, 'Components/Label.tsx'), 'export function Label() { return "run" }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/components'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/components/Button.tsx'), button)
    writeFileSync(join(runDir, 'accept-backup/components/Label.tsx'), label)
    rmSync(join(project, 'components'), { recursive: true, force: true })
    mkdirSync(join(project, 'Components'))
    writeFileSync(join(project, 'Components/Button.tsx'), 'export function Button() { return "run" }\n')
    writeFileSync(join(project, 'Components/Label.tsx'), 'export function Label() { return "run" }\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = [
      'components/Button.tsx',
      'components/Label.tsx',
      'Components/Button.tsx',
      'Components/Label.tsx'
    ]
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    const recovered = createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'components/Button.tsx'), 'utf8')).toBe(button)
    expect(readFileSync(join(project, 'components/Label.tsx'), 'utf8')).toBe(label)
    expect(readdirSync(project).filter((name) => name.toLowerCase() === 'components')).toEqual(['components'])
    expect(recovered.list()[0]?.warning ?? '').not.toContain('Later edits were left in place')
  })

  it('restores a folder rename interrupted after the original file was removed', () => {
    const project = initGitProject('folder-case-gap')
    mkdirSync(join(project, 'components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'button'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const original = readFileSync(join(started.run.cwd, 'components/Button.tsx'), 'utf8')
    rmSync(join(started.run.cwd, 'components'), { recursive: true, force: true })
    mkdirSync(join(started.run.cwd, 'Components'))
    writeFileSync(join(started.run.cwd, 'Components/Button.tsx'), original)
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/components'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/components/Button.tsx'), original)
    rmSync(join(project, 'components'), { recursive: true, force: true })
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['components/Button.tsx', 'Components/Button.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'components/Button.tsx'), 'utf8')).toBe(original)
  })

  it('does not rename a separate folder while restoring an emptied folder', () => {
    const probe = mkdtempSync(join(tmpdir(), 'carbonide-case-probe-'))
    writeFileSync(join(probe, 'CaseProbe'), '1')
    if (existsSync(join(probe, 'caseprobe'))) {
      return
    }
    const project = initGitProject('folder-case-separate')
    mkdirSync(join(project, 'components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'button'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const original = readFileSync(join(started.run.cwd, 'components/Button.tsx'), 'utf8')
    rmSync(join(started.run.cwd, 'components'), { recursive: true, force: true })
    mkdirSync(join(started.run.cwd, 'Components'))
    writeFileSync(join(started.run.cwd, 'Components/Button.tsx'), original)
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/components'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/components/Button.tsx'), original)
    rmSync(join(project, 'components'), { recursive: true, force: true })
    mkdirSync(join(project, 'Components'))
    writeFileSync(join(project, 'Components/Other.tsx'), 'export function Other() { return null }\n')
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['components/Button.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'components/Button.tsx'), 'utf8')).toBe(original)
    expect(readFileSync(join(project, 'Components/Other.tsx'), 'utf8')).toContain('Other')
  })

  it('does not rename a sibling folder that the run left in place', () => {
    const probe = mkdtempSync(join(tmpdir(), 'carbonide-case-probe-'))
    writeFileSync(join(probe, 'CaseProbe'), '1')
    if (existsSync(join(probe, 'caseprobe'))) {
      return
    }
    const project = initGitProject('folder-case-sibling')
    mkdirSync(join(project, 'components'))
    mkdirSync(join(project, 'Components'))
    writeFileSync(join(project, 'components/Button.tsx'), 'export function Button() { return null }\n')
    writeFileSync(join(project, 'Components/Other.tsx'), 'export function Other() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'folders'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const original = readFileSync(join(started.run.cwd, 'components/Button.tsx'), 'utf8')
    rmSync(join(started.run.cwd, 'components'), { recursive: true, force: true })
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup/components'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/components/Button.tsx'), original)
    rmSync(join(project, 'components'), { recursive: true, force: true })
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['components/Button.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'components/Button.tsx'), 'utf8')).toBe(original)
    expect(readFileSync(join(project, 'Components/Other.tsx'), 'utf8')).toContain('Other')
  })

  it.skipIf(process.platform === 'win32').each([
    ['is not on the path', null],
    ['is the macOS stub without developer tools', 'xcode-select: note: No developer tools were found, requesting install.'],
    [
      'is the macOS stub with a missing tools folder',
      'xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun'
    ]
  ])('copies the folder when git %s', (_label, message) => {
    const project = mkdtempSync(join(tmpdir(), 'carbonide-no-git-'))
    writeNextFiles(project, 'nogit')
    const bin = mkdtempSync(join(tmpdir(), 'carbonide-no-git-bin-'))
    if (message) {
      writeFileSync(join(bin, 'git'), `#!/bin/sh\necho '${message}' >&2\nexit 1\n`, { mode: 0o755 })
    }
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const previous = process.env.PATH
    process.env.PATH = bin
    try {
      const started = host.start(project)
      expect(started.ok, started.ok ? '' : started.error).toBe(true)
      if (!started.ok) {
        return
      }
      expect(started.run.isolation).toBe('copy')
      expect(started.run.warning).toBe(GIT_MISSING_WARNING)
      expect(folderBytes(started.run.cwd)).toEqual(folderBytes(project))
      expect(host.discard(started.run.id).ok).toBe(true)
    } finally {
      process.env.PATH = previous
    }
  })

  it('warns that committed files in skipped folders are not carried over', () => {
    const project = initGitProject('tracked-skipped')
    mkdirSync(join(project, '.vercel'))
    writeFileSync(join(project, '.vercel/project.json'), '{"projectId":"one"}\n')
    git(project, ['add', '-f', '.vercel/project.json'])
    git(project, ['commit', '-m', 'vercel'])
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(project)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(started.run.warning).toContain('.vercel/project.json')
    writeFileSync(join(started.run.cwd, '.vercel/project.json'), '{"projectId":"two"}\n')
    const stopped = host.stop(started.run.id)
    expect(stopped.ok).toBe(true)
    if (stopped.ok) {
      expect(stopped.run.warning).toContain('.vercel/project.json')
      expect(stopped.run.warning).toContain('not reviewed or accepted')
    }
    host.discard(started.run.id)
  })

  it('copies git lfs files outside the opened monorepo folder', () => {
    const repo = mkdtempSync(join(tmpdir(), 'carbonide-lfs-mono-'))
    const project = join(repo, 'apps/web')
    mkdirSync(project, { recursive: true })
    mkdirSync(join(repo, 'packages/assets'), { recursive: true })
    writeNextFiles(project, 'lfs-mono')
    writeFileSync(join(repo, '.gitattributes'), '*.png filter=lfs\n')
    const logo = join(repo, 'packages/assets/logo.png')
    writeFileSync(logo, 'real image\n')
    // An old timestamp lets git trust its index instead of reading the file again.
    const old = new Date(Date.now() - 60_000)
    utimesSync(logo, old, old)
    git(repo, ['init'])
    git(repo, ['config', 'user.email', 'carbonide@example.com'])
    git(repo, ['config', 'user.name', 'Carbonide'])
    // An installed git-lfs sets filter.lfs.process for the machine. Git prefers it over clean, even when it is empty.
    git(repo, ['-c', 'filter.lfs.clean=echo pointer', 'add', '.'], {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1'
    })
    git(repo, ['commit', '-m', 'init'])
    expect(git(repo, ['show', 'HEAD:packages/assets/logo.png'])).toBe('pointer')
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(project)
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, '../../packages/assets/logo.png'), 'utf8')).toBe('real image\n')
    writeFileSync(join(started.run.cwd, 'app/page.tsx'), 'export default function Edited() { return null }\n')
    expect(host.stop(started.run.id).ok).toBe(true)
    const accepted = host.accept(started.run.id, project)
    expect(accepted.ok, accepted.ok ? '' : accepted.error).toBe(true)
    expect(readFileSync(logo, 'utf8')).toBe('real image\n')
  })

  it('accepts edits under a folder whose case on disk differs from git', () => {
    const base = process.platform === 'linux' ? '/mnt/c/Users/Public' : tmpdir()
    if (!existsSync(base)) {
      return
    }
    const root = mkdtempSync(join(base, 'carbonide-folder-case-'))
    try {
      writeFileSync(join(root, 'CaseProbe'), '1')
      if (!existsSync(join(root, 'caseprobe'))) {
        return
      }
      const project = join(root, 'project')
      mkdirSync(join(project, 'components'), { recursive: true })
      writeNextFiles(project, 'folder-case')
      writeFileSync(join(project, 'components/Button.tsx'), 'export const button = 1\n')
      git(project, ['init'])
      git(project, ['config', 'core.ignoreCase', 'true'])
      git(project, ['config', 'user.email', 'carbonide@example.com'])
      git(project, ['config', 'user.name', 'Carbonide'])
      git(project, ['add', '.'])
      git(project, ['commit', '-m', 'button'])
      renameSync(join(project, 'components'), join(project, 'renaming'))
      renameSync(join(project, 'renaming'), join(project, 'Components'))
      const host = createAgentRunHost({ runsDir: join(root, 'runs') })
      const started = host.start(project)
      expect(started.ok, started.ok ? '' : started.error).toBe(true)
      if (!started.ok) {
        return
      }
      expect(readdirSync(started.run.cwd)).toContain('Components')
      writeFileSync(join(started.run.cwd, 'Components/Button.tsx'), 'export const button = 2\n')
      writeFileSync(join(started.run.cwd, 'Components/New.tsx'), 'export const added = 1\n')
      expect(host.stop(started.run.id).ok).toBe(true)
      const accepted = host.accept(started.run.id, project)
      expect(accepted.ok, accepted.ok ? '' : accepted.error).toBe(true)
      expect(readFileSync(join(project, 'Components/Button.tsx'), 'utf8')).toContain('button = 2')
      expect(readFileSync(join(project, 'Components/New.tsx'), 'utf8')).toContain('added = 1')
      expect(readdirSync(project).filter((name) => name.toLowerCase() === 'components')).toEqual(['Components'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it.each([
    { label: 'the repository root', opened: '', mixedIndex: false, sameDisk: true },
    { label: 'the repository root with runs on another disk', opened: '', mixedIndex: false, sameDisk: false },
    { label: 'a repository that records both spellings', opened: '', mixedIndex: true, sameDisk: true },
    { label: 'both spellings with runs on another disk', opened: '', mixedIndex: true, sameDisk: false },
    { label: 'the renamed folder itself', opened: 'Components', mixedIndex: false, sameDisk: true },
    { label: 'the renamed folder with runs on another disk', opened: 'Components', mixedIndex: false, sameDisk: false }
  ])('matches a renamed folder with a deleted file when opening $label', ({ opened, mixedIndex, sameDisk }) => {
    const base = process.platform === 'linux' ? '/mnt/c/Users/Public' : tmpdir()
    if (!existsSync(base)) {
      return
    }
    const root = mkdtempSync(join(base, 'carbonide-folder-case-'))
    const runsDir = sameDisk ? join(root, 'runs') : mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    try {
      writeFileSync(join(root, 'CaseProbe'), '1')
      if (!existsSync(join(root, 'caseprobe'))) {
        return
      }
      const project = join(root, 'project')
      mkdirSync(join(project, 'components'), { recursive: true })
      writeNextFiles(project, 'folder-case')
      writeFileSync(join(project, 'components/Button.tsx'), 'export const button = 1\n')
      writeFileSync(join(project, 'components/Old.tsx'), 'export const old = 1\n')
      git(project, ['init'])
      git(project, ['config', 'core.ignoreCase', 'true'])
      git(project, ['config', 'user.email', 'carbonide@example.com'])
      git(project, ['config', 'user.name', 'Carbonide'])
      git(project, ['add', '.'])
      if (mixedIndex) {
        const blob = git(project, ['rev-parse', ':components/Button.tsx']).trim()
        git(project, ['update-index', '--force-remove', 'components/Button.tsx'])
        git(project, [
          '-c',
          'core.ignoreCase=false',
          'update-index',
          '--add',
          '--cacheinfo',
          `100644,${blob},Components/Button.tsx`
        ])
        expect(git(project, ['ls-files'])).toContain('Components/Button.tsx')
        expect(git(project, ['ls-files'])).toContain('components/Old.tsx')
      }
      git(project, ['commit', '-m', 'button'])
      renameSync(join(project, 'components'), join(project, 'renaming'))
      renameSync(join(project, 'renaming'), join(project, 'Components'))
      rmSync(join(project, 'Components/Old.tsx'))
      const openRoot = join(project, opened)
      const host = createAgentRunHost({ runsDir })
      const started = host.start(openRoot)
      expect(started.ok, started.ok ? '' : started.error).toBe(true)
      if (!started.ok) {
        return
      }
      const tree = opened ? join(started.run.cwd, '..') : started.run.cwd
      expect(readdirSync(tree).filter((name) => name.toLowerCase() === 'components')).toEqual(['Components'])
      expect(readdirSync(join(tree, 'Components'))).toEqual(['Button.tsx'])
      writeFileSync(join(tree, 'Components/Button.tsx'), 'export const button = 2\n')
      expect(host.stop(started.run.id).ok).toBe(true)
      const accepted = host.accept(started.run.id, openRoot)
      expect(accepted.ok, accepted.ok ? '' : accepted.error).toBe(true)
      expect(readFileSync(join(project, 'Components/Button.tsx'), 'utf8')).toContain('button = 2')
      expect(existsSync(join(project, 'Components/Old.tsx'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(runsDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('keeps separate folders that differ only in case when one of them is opened', () => {
    const project = initGitProject('separate-case')
    writeFileSync(join(project, 'CaseProbe'), '1')
    const ignoresCase = existsSync(join(project, 'caseprobe'))
    rmSync(join(project, 'CaseProbe'))
    if (ignoresCase) {
      return
    }
    mkdirSync(join(project, 'web'))
    mkdirSync(join(project, 'Web'))
    writeFileSync(join(project, 'web/page.tsx'), 'export const lower = 1\n')
    writeFileSync(join(project, 'Web/page.tsx'), 'export const upper = 1\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'both'])
    const host = createAgentRunHost({ runsDir: mkdtempSync(join(tmpdir(), 'carbonide-runs-')) })
    const started = host.start(join(project, 'Web'))
    expect(started.ok, started.ok ? '' : started.error).toBe(true)
    if (!started.ok) {
      return
    }
    expect(readFileSync(join(started.run.cwd, 'page.tsx'), 'utf8')).toContain('upper')
    expect(readFileSync(join(started.run.cwd, '../web/page.tsx'), 'utf8')).toContain('lower')
    host.discard(started.run.id)
  })

  it('restores a case rename when the project disk ignores case and the runs disk does not', () => {
    const parent = '/mnt/c/Users/Public'
    if (!existsSync(parent)) {
      return
    }
    const probe = mkdtempSync(join(parent, 'carbonide-case-probe-'))
    writeFileSync(join(probe, 'CaseProbe'), '1')
    const ignoresCase = existsSync(join(probe, 'caseprobe'))
    rmSync(probe, { recursive: true, force: true })
    if (!ignoresCase) {
      return
    }
    const project = mkdtempSync(join(parent, 'carbonide-git-case-disk-'))
    writeNextFiles(project, 'case-disk')
    git(project, ['init'])
    git(project, ['config', 'user.email', 'carbonide@example.com'])
    git(project, ['config', 'user.name', 'Carbonide'])
    writeFileSync(join(project, 'Button.tsx'), 'export function Button() { return null }\n')
    git(project, ['add', '.'])
    git(project, ['commit', '-m', 'button'])
    const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-runs-'))
    const host = createAgentRunHost({ runsDir })
    const started = host.start(project)
    expect(started.ok).toBe(true)
    if (!started.ok) {
      rmSync(project, { recursive: true, force: true })
      return
    }
    const original = readFileSync(join(started.run.cwd, 'Button.tsx'), 'utf8')
    rmSync(join(started.run.cwd, 'Button.tsx'))
    writeFileSync(join(started.run.cwd, 'button.tsx'), original)
    expect(host.stop(started.run.id).ok).toBe(true)
    const runDir = join(runsDir, started.run.id)
    mkdirSync(join(runDir, 'accept-backup'), { recursive: true })
    writeFileSync(join(runDir, 'accept-backup/Button.tsx'), original)
    rmSync(join(project, 'Button.tsx'), { force: true })
    writeFileSync(join(project, 'button.tsx'), original)
    const metaPath = join(runDir, 'run.json')
    const record = JSON.parse(readFileSync(metaPath, 'utf8')) as { applying: boolean; applyTargets: string[] }
    record.applying = true
    record.applyTargets = ['Button.tsx', 'button.tsx']
    writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`)
    createAgentRunHost({ runsDir })
    expect(readFileSync(join(project, 'Button.tsx'), 'utf8')).toBe(original)
    expect(readdirSync(project).filter((name) => name.toLowerCase() === 'button.tsx')).toEqual(['Button.tsx'])
    rmSync(project, { recursive: true, force: true })
  })
})
