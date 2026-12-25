import { chmodSync, existsSync, mkdtempSync, readFileSync } from 'node:fs'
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
})
