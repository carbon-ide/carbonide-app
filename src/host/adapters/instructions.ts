import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type BigIntStats,
  type Dirent
} from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { InstructionFile } from '../../shared/adapters'

const ROOT_FILES = ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md', 'AGENT.md'] as const
const RULE_DIRS = ['.claude/rules', '.cursor/rules'] as const
const MAX_FILE_BYTES = 256_000
const MAX_FILES = 32
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)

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

function descriptorRealPath(fd: number): string | null {
  if (process.platform !== 'linux') {
    return null
  }
  try {
    return realpathSync(`/proc/self/fd/${fd}`)
  } catch {
    return null
  }
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  if (left.ino === 0n || right.ino === 0n || left.ino !== right.ino) {
    return false
  }
  if (left.dev !== 0n && right.dev !== 0n && left.dev !== right.dev) {
    return false
  }
  return true
}

function openedFileStillNamed(fd: number, opened: BigIntStats, realPath: string): boolean {
  const named = lstatSync(realPath, { bigint: true })
  if (!named.isFile() || named.isSymbolicLink()) {
    return false
  }
  const confirm = openSync(realPath, OPEN_FLAGS)
  try {
    const confirmed = fstatSync(confirm, { bigint: true })
    const current = fstatSync(fd, { bigint: true })
    const again = lstatSync(realPath, { bigint: true })
    return (
      confirmed.isFile() &&
      sameFile(opened, confirmed) &&
      sameFile(current, confirmed) &&
      again.isFile() &&
      !again.isSymbolicLink() &&
      sameFile(confirmed, again)
    )
  } finally {
    closeSync(confirm)
  }
}

function openedFileIsInside(root: string, absolutePath: string, fd: number, opened: BigIntStats): boolean {
  const descriptorPath = descriptorRealPath(fd)
  if (descriptorPath) {
    return containedRealPath(root, descriptorPath) !== null
  }
  const realPath = containedRealPath(root, realpathSync(absolutePath))
  if (!realPath) {
    return false
  }
  return openedFileStillNamed(fd, opened, realPath)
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

/** Reads a small file, or returns null when it is missing, too large, or resolves outside `root`. */
export function readBoundedFile(root: string, absolutePath: string): InstructionFile | null {
  let fd: number | undefined
  try {
    fd = openSync(absolutePath, OPEN_FLAGS)
    const opened = fstatSync(fd, { bigint: true })
    if (!opened.isFile() || opened.size <= 0n || opened.size > BigInt(MAX_FILE_BYTES)) {
      return null
    }
    if (!openedFileIsInside(root, absolutePath, fd, opened)) {
      return null
    }
    const text = readOpenedFile(fd, Number(opened.size))
    if (!openedFileIsInside(root, absolutePath, fd, opened)) {
      return null
    }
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

  let entries: Dirent[]
  try {
    entries = readdirSync(absoluteDir, { withFileTypes: true })
  } catch {
    return []
  }
  entries.sort((left, right) => (left.name < right.name ? -1 : 1))

  const files: InstructionFile[] = []
  for (const { name } of entries.filter((entry) => !entry.isDirectory())) {
    if (files.length >= budget) {
      break
    }
    if (!name.endsWith('.md') && !name.endsWith('.mdc')) {
      continue
    }
    const loaded = readBoundedFile(root, join(absoluteDir, name))
    if (loaded) {
      files.push(loaded)
    }
  }
  // A linked folder does not count as a directory here, so a link back to a parent cannot loop.
  for (const { name } of entries.filter((entry) => entry.isDirectory())) {
    files.push(...collectRuleFiles(root, join(relativeDir, name), budget - files.length))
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
