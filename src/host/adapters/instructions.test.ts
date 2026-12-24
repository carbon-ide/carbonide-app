import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadProjectInstructions } from './instructions'

describe('loadProjectInstructions', () => {
  it('loads root instruction files and rule files from the run worktree', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'carbonide-instructions-'))
    mkdirSync(join(cwd, '.claude/rules'), { recursive: true })
    mkdirSync(join(cwd, '.cursor/rules'), { recursive: true })
    writeFileSync(join(cwd, 'AGENTS.md'), 'Use the brief skills.')
    writeFileSync(join(cwd, 'CLAUDE.md'), 'Keep replies short.')
    writeFileSync(join(cwd, '.claude/rules/briefs.md'), 'Write briefs after edits.')
    writeFileSync(join(cwd, '.cursor/rules/style.mdc'), 'Prefer small diffs.')
    writeFileSync(join(cwd, 'README.md'), 'Not an instruction file.')

    expect(loadProjectInstructions(cwd)).toEqual([
      { path: 'AGENTS.md', text: 'Use the brief skills.' },
      { path: 'CLAUDE.md', text: 'Keep replies short.' },
      { path: '.claude/rules/briefs.md', text: 'Write briefs after edits.' },
      { path: '.cursor/rules/style.mdc', text: 'Prefer small diffs.' }
    ])
  })

  it('returns an empty list when the worktree has no instruction files', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'carbonide-instructions-empty-'))
    expect(loadProjectInstructions(cwd)).toEqual([])
  })
})
