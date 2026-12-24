import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { InstructionFile } from '../../shared/adapters'

const ROOT_FILES = ['AGENTS.md', 'CLAUDE.md', 'AGENT.md'] as const
const RULE_DIRS = ['.claude/rules', '.cursor/rules'] as const
const MAX_FILE_BYTES = 256_000
const MAX_FILES = 32

function containedPath(root: string, absolutePath: string): string | null {
  const realRoot = realpathSync(root)
  const realPath = realpathSync(absolutePath)
  const contained = relative(realRoot, realPath)
  if (!contained || contained === '..' || contained.startsWith(`..${sep}`) || isAbsolute(contained)) {
    return null
  }
  return realPath
}

function readBoundedFile(root: string, absolutePath: string): InstructionFile | null {
  try {
    const realPath = containedPath(root, absolutePath)
    if (!realPath) {
      return null
    }
    const stat = statSync(realPath)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FILE_BYTES) {
      return null
    }
    const text = readFileSync(realPath, 'utf8')
    const path = relative(root, absolutePath).replace(/\\/g, '/')
    if (!path || path === '..' || path.startsWith('../')) {
      return null
    }
    return { path, text }
  } catch {
    return null
  }
}

function collectRuleFiles(root: string, relativeDir: string, budget: number): InstructionFile[] {
  if (budget <= 0) {
    return []
  }

  const absoluteDir = join(root, relativeDir)
  try {
    if (!containedPath(root, absoluteDir)) {
      return []
    }
  } catch {
    return []
  }

  let entries: string[]
  try {
    entries = readdirSync(absoluteDir)
  } catch {
    return []
  }

  const files: InstructionFile[] = []
  for (const entry of entries.sort()) {
    if (files.length >= budget) {
      break
    }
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
    if (files.length >= MAX_FILES) {
      break
    }
    const loaded = readBoundedFile(cwd, join(cwd, name))
    if (loaded) {
      files.push(loaded)
    }
  }
  for (const dir of RULE_DIRS) {
    if (files.length >= MAX_FILES) {
      break
    }
    files.push(...collectRuleFiles(cwd, dir, MAX_FILES - files.length))
  }
  return files
}
