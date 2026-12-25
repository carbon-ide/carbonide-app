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
      `#!/bin/sh\ncase "$*" in *rev-list*) echo walk >> '${log}'${slow ? '; exec sleep 20' : ''};; esac\nexec '${real}' "$@"\n`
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

  it('asks once for the changes of a file, also when git never had it or ran out of time', async () => {
    const root = makeProject()
    commitAll(root)
    for (const slow of [false, true]) {
      const walks = noteWalks(slow)
      const history = createGitHistory(root, slow ? 200 : undefined)
      expect(await history.newest('lib/no.ts', () => true)).toBeNull()
      expect(await history.newest('lib/no.ts', () => true)).toBeNull()
      expect(walks()).toBe(1)
    }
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
    expect(past?.content.toString()).toBe(GREET)
    expect(git(root, 'rev-parse', past?.commit ?? '').trim()).toBe(last)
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
    expect((await history.newest(GREET_PATH, () => true))?.content.toString()).toContain('greet')
    await history.committed([{ id: 'a'.repeat(40), path: GREET_PATH }])
    expect(existsSync(ran)).toBe(false)
    // Git does run the program for a plain command, so the test proves something.
    git(root, 'log', '-1')
    expect(existsSync(ran)).toBe(true)
  })
})
