import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createGitHistory, resolveGit } from './git'
import { GREET, commitAll, git, makeProject, put } from './testkit'

const GREET_PATH = 'lib/greet.ts'

describe('finding git', () => {
  it('takes git on Windows only from an absolute folder in PATH, never by its bare name', () => {
    const tools = mkdtempSync(join(tmpdir(), 'carbonide-tools-'))
    put(tools, 'git.exe', '')
    expect(resolveGit({ PATH: `.;;bin;"${tools}"` }, 'win32')).toBe(join(tools, 'git.exe'))
    expect(resolveGit({ Path: tools }, 'win32')).toBe(join(tools, 'git.exe'))
    expect(resolveGit({ PATH: '.;;bin' }, 'win32')).toBeNull()
    expect(resolveGit({}, 'linux')).toBe('git')
  })
})

describe.skipIf(process.platform === 'win32')('walking the history', () => {
  const path = process.env.PATH ?? ''

  afterEach(() => {
    process.env.PATH = path
  })

  /** Puts a git first in PATH that notes each walk, and that never finishes one when `slow` is set. */
  function noteWalks(slow: boolean): () => number {
    const real = path.split(delimiter).map((folder) => join(folder, 'git')).find((file) => existsSync(file))
    const tools = mkdtempSync(join(tmpdir(), 'carbonide-git-'))
    const log = join(tools, 'walks')
    put(tools, 'walks', '')
    put(
      tools,
      'git',
      `#!/bin/sh\ncase "$*" in *rev-list*|*--full-history*) echo walk >> '${log}'${slow ? '; exec sleep 20' : ''};; esac\nexec '${real}' "$@"\n`
    )
    chmodSync(join(tools, 'git'), 0o755)
    process.env.PATH = `${tools}${delimiter}${path}`
    return () => readFileSync(log, 'utf8').split('\n').length - 1
  }

  it('does not start for a version this clone does not have', async () => {
    const root = makeProject()
    commitAll(root)
    const walks = noteWalks(false)
    const version = { id: 'a'.repeat(40), path: GREET_PATH }
    expect(await createGitHistory(root).committed([version])).toEqual(new Set())
    expect(walks()).toBe(0)
  })

  it('is not repeated for the same HEAD after it ran out of time', async () => {
    const root = makeProject()
    commitAll(root)
    const id = git(root, 'rev-parse', `HEAD:${GREET_PATH}`).trim()
    const walks = noteWalks(true)
    const history = createGitHistory(root, 200)
    const version = { id, path: GREET_PATH }
    expect(await history.committed([version])).toEqual(new Set())
    expect(await history.committed([version])).toEqual(new Set())
    expect(walks()).toBe(1)

    process.env.PATH = path
    put(root, GREET_PATH, `${GREET}// More\n`)
    commitAll(root)
    expect(await history.committed([version])).toEqual(new Set([id]))
  })

  it('looks for all lost files in one walk, also when git never had them or ran out of time', async () => {
    const root = makeProject()
    commitAll(root)
    const paths = ['lib/no.ts', 'lib/never.ts']
    for (const slow of [false, true]) {
      const walks = noteWalks(slow)
      const history = createGitHistory(root, slow ? 200 : undefined)
      for (const file of [...paths, ...paths]) {
        expect(await history.newest(file, () => true, paths)).toBe(slow ? 'unknown' : null)
      }
      expect(walks()).toBe(1)
    }
  })

  for (const folder of ['', 'packages/web']) {
    it(`finds files that only a merged branch had${folder ? ', in a folder of the repository' : ''}`, async () => {
      const top = makeProject()
      const root = join(top, folder)
      commitAll(top)
      git(top, 'switch', '-q', '-c', 'feature')
      const file = 'lib/[é] "1".ts'
      put(root, file, GREET)
      commitAll(top)
      put(root, file, `${GREET}// More\n`)
      commitAll(top)
      const last = git(top, 'rev-parse', 'HEAD').trim()
      rmSync(join(root, file))
      commitAll(top)
      git(top, 'switch', '-q', 'main')
      git(top, 'merge', '-q', '--no-ff', '--no-edit', 'feature')
      const past = await createGitHistory(root).newest(file, () => true)
      expect(past).toEqual({ commit: last, content: Buffer.from(`${GREET}// More\n`) })
    })
  }

  it('finds a version that only a merge commit removed', async () => {
    const root = makeProject()
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'feature')
    put(root, 'lib/other.ts', 'export const other = 1\n')
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    put(root, 'lib/more.ts', 'export const more = 1\n')
    commitAll(root)
    const last = git(root, 'rev-parse', 'HEAD').trim()
    git(root, 'merge', '-q', '--no-ff', '--no-commit', 'feature')
    rmSync(join(root, GREET_PATH))
    commitAll(root)
    const past = await createGitHistory(root).newest(GREET_PATH, () => true)
    expect(past).toEqual({ commit: last, content: Buffer.from(GREET) })
  })

  it('finds the newest version that is accepted and the last commit that had it', async () => {
    const root = makeProject()
    commitAll(root)
    put(root, 'lib/other.ts', 'export const other = 1\n')
    commitAll(root)
    const last = git(root, 'rev-parse', 'HEAD').trim()
    for (const text of ['export const a = 1\n', 'export const a = 2\n']) {
      put(root, GREET_PATH, text)
      commitAll(root)
    }
    const history = createGitHistory(root)
    const past = await history.newest(GREET_PATH, (content) => content.includes('greet'))
    expect(past).toEqual({ commit: last, content: Buffer.from(GREET) })
    expect(await history.newest(GREET_PATH, (content) => content.includes('never'))).toBeNull()
  })

  it('never runs a program that the config of the project names', async () => {
    const root = makeProject()
    commitAll(root)
    const tools = mkdtempSync(join(tmpdir(), 'carbonide-program-'))
    const ran = join(tools, 'ran')
    const program = join(tools, 'program')
    const script = [
      '#!/bin/sh',
      `echo run >> '${ran}'`,
      'cat > /dev/null',
      "printf '\\n[GNUPG:] SIG_CREATED \\n' >&2",
      "echo '-----BEGIN PGP SIGNATURE-----'",
      "echo '-----END PGP SIGNATURE-----'"
    ]
    put(tools, 'program', `${script.join('\n')}\n`)
    chmodSync(program, 0o755)
    // Windows line endings, so the search for versions that are stored differently runs too.
    put(root, GREET_PATH, GREET.replaceAll('\n', '\r\n'))
    git(root, 'add', '-A')
    git(root, '-c', `gpg.program=${program}`, 'commit', '-q', '-S', '-m', 'Signed')
    rmSync(ran)
    git(root, 'config', 'gpg.program', program)
    git(root, 'config', 'log.showSignature', 'true')
    git(root, 'config', 'filter.x.clean', program)
    put(root, '.gitattributes', '*.ts filter=x\n')
    put(root, GREET_PATH, 'export const changed = 1\n')

    const history = createGitHistory(root)
    const past = await history.newest(GREET_PATH, () => true)
    expect(past).toMatchObject({ content: Buffer.from(GREET.replaceAll('\n', '\r\n')) })
    await history.committed([{ id: 'a'.repeat(40), path: GREET_PATH }])
    expect(existsSync(ran)).toBe(false)
    // Git does run the program for a plain command, so the test proves something.
    git(root, 'log', '-1')
    expect(existsSync(ran)).toBe(true)
  })
})
