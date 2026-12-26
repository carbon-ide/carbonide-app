import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { git, initGitProject } from './agent-runs.fixtures'
import { openCheckpoints } from './checkpoints.fixtures'
import { readDiff, readHistory } from './run-diffs'

describe('the changes since a commit', () => {
  it('do not have git-lfs files that were only downloaded', () => {
    const project = initGitProject('one')
    git(project, ['branch', '-M', 'main'])
    writeFileSync(join(project, '.gitattributes'), '*.png filter=lfs diff=lfs merge=lfs -text\n')
    const images = { 'same ü.png': 'real image\n', 'edited.png': 'another image\n' }
    for (const [name, content] of Object.entries(images)) {
      const hash = createHash('sha256').update(content).digest('hex')
      const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${hash}\nsize ${content.length}\n`
      writeFileSync(join(project, name), pointer)
    }
    // Without git-lfs, git commits the pointers as they are.
    const noLfs = ['process', 'clean', 'smudge'].flatMap((key) => ['-c', `filter.lfs.${key}=`])
    const off = [...noLfs, '-c', 'filter.lfs.required=false']
    git(project, [...off, 'add', '.'])
    git(project, [...off, 'commit', '--quiet', '-m', 'images'])
    for (const [name, content] of Object.entries(images)) {
      writeFileSync(join(project, name), content)
    }

    const { cwd, workspace, checkpoints } = openCheckpoints(project)
    expect(readFileSync(join(cwd, 'same ü.png'), 'utf8')).toBe('real image\n')
    writeFileSync(join(cwd, 'edited.png'), 'a new image\n')
    writeFileSync(join(cwd, 'app/page.tsx'), 'export default 1\n')
    for (const scope of [{ type: 'uncommitted' }, { type: 'branch', base: 'main' }] as const) {
      const changed = readDiff(workspace(), checkpoints, scope)
      expect(changed.ok && changed.files.map(({ path }) => path)).toEqual(['app/page.tsx', 'edited.png'])
    }
  })
})

describe('the commits of a run', () => {
  it.skipIf(process.platform === 'win32')('are read without the program that the project names for signatures', () => {
    const project = initGitProject('one')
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
    writeFileSync(program, `${script.join('\n')}\n`)
    chmodSync(program, 0o755)
    git(project, ['config', 'gpg.program', program])
    git(project, ['config', 'log.showSignature', 'true'])
    git(project, ['commit', '--quiet', '--allow-empty', '-S', '-m', 'Signed'])
    rmSync(ran)

    const history = readHistory(openCheckpoints(project).workspace())
    expect(history).toMatchObject({ ok: true, commits: [{ title: 'Signed' }, { title: 'init' }] })
    expect(history.ok && history.commits[0]?.id).toBe(git(project, ['rev-parse', 'HEAD']))
    expect(existsSync(ran)).toBe(false)
    // Git does run the program for a plain command, so the test proves something.
    git(project, ['log', '-1'])
    expect(existsSync(ran)).toBe(true)
  })
})
