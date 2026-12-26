import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { git, initGitProject } from './agent-runs.fixtures'
import { openCheckpoints } from './checkpoints.fixtures'
import { readHistory } from './run-diffs'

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
