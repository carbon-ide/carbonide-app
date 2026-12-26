import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { git,initGitProject } from './agent-runs.fixtures'
import { ignoresFolderPermissions, openCheckpoints } from './checkpoints.fixtures'

const PAGE = 'app/page.tsx'

/** A run of a project that has these files too. */
function openWith(files: Record<string, string> = {}) {
  const project = initGitProject('one')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(project, path, '..'), { recursive: true })
    writeFileSync(join(project, path), text)
  }
  git(project, ['add', '.'])
  git(project, ['commit', '--quiet', '--allow-empty', '-m', 'files'])
  const opened = openCheckpoints(project)
  const { cwd, workspace, checkpoints } = opened
  return {
    ...opened,
    project,
    save: (id: string) => expect(checkpoints.save(workspace(), id)).toEqual({ ok: true }),
    restore: (id: string) => checkpoints.restore(workspace(), id),
    write: (path: string, text: string) => writeFileSync(join(cwd, path), text),
    read: (path: string) => readFileSync(join(cwd, path), 'utf8'),
    has: (path: string) => existsSync(join(cwd, path)),
    /** What a restore left next to the isolated copy. */
    leftovers: () => readdirSync(workspace().runDir).filter((name) => name.startsWith('restore-'))
  }
}

describe('a restore', () => {
  it('removes newer files that only a newer rule ignores', () => {
    const { cwd, save, restore, write, read, has, workspace } = openWith({ '.gitignore': '.env\n' })
    save('before')
    appendFileSync(join(cwd, '.gitignore'), '/report/\n')
    mkdirSync(join(cwd, 'report/data'), { recursive: true })
    write('report/data/index.html', 'x\n')
    write('.env', 'KEY=1\n')
    expect(restore('before')).toEqual({ ok: true })
    expect(read('.gitignore')).toBe('.env\n')
    expect(has('report')).toBe(false)
    expect(read('.env')).toBe('KEY=1\n')
    expect(workspace().readTree().files.sort()).toEqual(['.gitignore', PAGE, 'package.json'])
  })

  it('keeps a file that the rules of the checkpoint ignored', () => {
    const { save, restore, write, read, has } = openWith({ '.gitignore': '.env.local\n' })
    write('.env.local', 'KEY=1\n')
    save('before')
    write('.gitignore', '')
    write('new.txt', 'x\n')
    expect(restore('before')).toEqual({ ok: true })
    expect(read('.gitignore')).toBe('.env.local\n')
    expect(read('.env.local')).toBe('KEY=1\n')
    expect(has('new.txt')).toBe(false)
  })

  it('puts back a folder that became a file, also with rules of its own in it', () => {
    const { cwd, save, restore, write, read, leftovers } = openWith({ 'lib/.gitignore': 'x\n', 'lib/a.txt': 'a\n' })
    save('before')
    rmSync(join(cwd, 'lib'), { recursive: true })
    write('lib', 'a file\n')
    expect(restore('before')).toEqual({ ok: true })
    expect([read('lib/.gitignore'), read('lib/a.txt')]).toEqual(['x\n', 'a\n'])
    expect(leftovers()).toEqual([])
  })

  it.skipIf(ignoresFolderPermissions)('changes nothing when one file cannot be written', () => {
    const files = { '.gitignore': '.env\n', 'a.txt': 'a\n', 'locked/b.txt': 'b\n', 'old/c.txt': 'c\n' }
    const { cwd, save, restore, write, read, has, leftovers } = openWith(files)
    save('before')
    write('.gitignore', '.env\nreport\n')
    write('report', 'x\n')
    write('a.txt', 'newer\n')
    chmodSync(join(cwd, 'a.txt'), 0o600)
    write('locked/b.txt', 'newer\n')
    rmSync(join(cwd, 'old'), { recursive: true })
    mkdirSync(join(cwd, 'new'))
    write('new/d.txt', 'd\n')
    chmodSync(join(cwd, 'locked'), 0o555)
    try {
      expect(restore('before')).toMatchObject({ ok: false, error: expect.stringContaining('could not be reverted') })
    } finally {
      chmodSync(join(cwd, 'locked'), 0o755)
    }
    expect(read('.gitignore')).toBe('.env\nreport\n')
    expect([read('report'), read('a.txt'), read('locked/b.txt'), read('new/d.txt')]).toEqual(['x\n', 'newer\n', 'newer\n', 'd\n'])
    expect(statSync(join(cwd, 'a.txt')).mode & 0o777).toBe(0o600)
    expect(has('old')).toBe(false)
    expect(leftovers()).toEqual([])

    expect(restore('before')).toEqual({ ok: true })
    expect([read('a.txt'), read('locked/b.txt'), read('old/c.txt')]).toEqual(['a\n', 'b\n', 'c\n'])
    expect([has('report'), has('new')]).toEqual([false, false])
  })

  it('is refused when a file became a folder with an ignored file in it', () => {
    const { cwd, save, restore, write, read } = openWith({ '.gitignore': '.env\n', config: 'one\n' })
    save('before')
    rmSync(join(cwd, 'config'))
    mkdirSync(join(cwd, 'config/deep'), { recursive: true })
    write('config/deep/.env', 'KEY=1\n')
    write('config/new.txt', 'x\n')
    write(PAGE, 'newer\n')
    expect(restore('before')).toMatchObject({ ok: false, error: expect.stringContaining('config/deep/.env') })
    expect([read('config/deep/.env'), read('config/new.txt'), read(PAGE)]).toEqual(['KEY=1\n', 'x\n', 'newer\n'])

    rmSync(join(cwd, 'config/deep'), { recursive: true })
    expect(restore('before')).toEqual({ ok: true })
    expect(read('config')).toBe('one\n')
  })
})
