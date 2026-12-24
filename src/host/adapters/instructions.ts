import { closeSync, fstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { InstructionFile } from '../../shared/adapters'

const ROOT_FILES = ['AGENTS.md', 'CLAUDE.md', 'AGENT.md'] as const
const RULE_DIRS = ['.claude/rules', '.cursor/rules'] as const
const MAX_FILE_BYTES = 256_000
const MAX_FILES = 32

function containedPath(root: string, absolutePath: string): string | null {
  return containedRealPath(root, realpathSync(absolutePath))
}

function containedRealPath(root: string, realPath: string): string | null {
  const realRoot = realpathSync(root)
  const contained = relative(realRoot, realPath)
  if (!contained || contained === '..' || contained.startsWith(`..${sep}`) || isAbsolute(contained)) {
    return null
  }
  return realPath
}

function openedRealPath(fd: number): string {
  try {
    return realpathSync(`/proc/self/fd/${fd}`)
  } catch {
    return realpathSync(`/dev/fd/${fd}`)
  }
}

function readOpenedFile(fd: number, size: number): string {
  const buffer = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const bytes = readSync(fd, buffer, offset, size - offset, offset)
    if (bytes === 0) {
      break
    }
    offset += bytes
  }
  return buffer.subarray(0, offset).toString('utf8')
}

function readBoundedFile(root: string, absolutePath: string): InstructionFile | null {
  let fd: number | undefined
  try {
    fd = openSync(absolutePath, 'r')
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.size <= 0 || opened.size > MAX_FILE_BYTES) {
      return null
    }
    if (!containedRealPath(root, openedRealPath(fd))) {
      return null
    }
    const text = readOpenedFile(fd, opened.size)
    const path = relative(root, absolutePath).replace(/\\/g, '/')
    if (!path || path === '..' || path.startsWith('../')) {
      return null
    }
    return { path, text }
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      closeSync(fd)
    }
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
