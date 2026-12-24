import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { InstructionFile } from '../../shared/adapters'

const ROOT_FILES = ['AGENTS.md', 'CLAUDE.md', 'AGENT.md'] as const
const RULE_DIRS = ['.claude/rules', '.cursor/rules'] as const
const MAX_FILE_BYTES = 256_000
const MAX_FILES = 32

function readBoundedFile(root: string, absolutePath: string): InstructionFile | null {
  try {
    const stat = statSync(absolutePath)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FILE_BYTES) {
      return null
    }
    const text = readFileSync(absolutePath, 'utf8')
    const path = relative(root, absolutePath).replace(/\\/g, '/')
    if (!path || path.startsWith('..')) {
      return null
    }
    return { path, text }
  } catch {
    return null
  }
}

function collectRuleFiles(root: string, relativeDir: string): InstructionFile[] {
  const absoluteDir = join(root, relativeDir)
  let entries: string[]
  try {
    entries = readdirSync(absoluteDir)
  } catch {
    return []
  }

  const files: InstructionFile[] = []
  for (const entry of entries.sort()) {
    if (!entry.endsWith('.md') && !entry.endsWith('.mdc')) {
      continue
    }
    const loaded = readBoundedFile(root, join(absoluteDir, entry))
    if (loaded) {
      files.push(loaded)
    }
  }
  return files
}

export function loadProjectInstructions(cwd: string): InstructionFile[] {
  const files: InstructionFile[] = []
  for (const name of ROOT_FILES) {
    const loaded = readBoundedFile(cwd, join(cwd, name))
    if (loaded) {
      files.push(loaded)
    }
  }
  for (const dir of RULE_DIRS) {
    files.push(...collectRuleFiles(cwd, dir))
  }
  return files.slice(0, MAX_FILES)
}
