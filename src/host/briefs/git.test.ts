import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveGit } from './git'
import { put } from './testkit'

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
