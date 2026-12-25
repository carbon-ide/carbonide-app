import { closeSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CARBON_DIR } from '../briefs/format'
import { SKIP_DIRS } from '../project'

export type Inventory = {
  files: string[]
  unreadable: string[]
}

export type ReadTextResult =
  | { status: 'ok'; text: string }
  | { status: 'missing' }
  | { status: 'unreadable' }

export type ProbeReadableResult =
  | { status: 'ok' }
  | { status: 'missing' }
  | { status: 'unreadable' }

export function inventory(root: string): Inventory {
  const files: string[] = []
  const unreadable: string[] = []
  walk(root, root, files, unreadable)
  files.sort()
  unreadable.sort()
  return { files, unreadable }
}

function walk(root: string, dir: string, files: string[], unreadable: string[]): void {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if (isMissingError(error)) {
      return
    }
    unreadable.push(relativeInventoryPath(root, dir) || '.')
    return
  }

  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (shouldSkipDirectory(entry.name, dir === root)) {
        continue
      }
      walk(root, full, files, unreadable)
      continue
    }
    if (!entry.isFile()) {
      continue
    }
    const rel = relativeInventoryPath(root, full)
    if (!rel || rel.startsWith('.env') || rel.includes('/.env')) {
      continue
    }
    files.push(rel)
  }
}

const ROOT_OUTPUT_DIRS = new Set(['dist', 'coverage', 'out'])

export function shouldSkipDirectory(name: string, atRoot: boolean): boolean {
  if (ROOT_OUTPUT_DIRS.has(name)) {
    return atRoot
  }
  // Not in SKIP_DIRS, because the watcher still follows the briefs at the project root.
  return name === CARBON_DIR || (SKIP_DIRS as readonly string[]).includes(name)
}

export function relativeInventoryPath(
  root: string,
  full: string,
  platform: NodeJS.Platform = process.platform
): string {
  let rel = full.slice(root.length)
  if (platform === 'win32') {
    rel = rel.replace(/\\/g, '/')
  }
  return rel.replace(/^\//, '')
}

export function readText(path: string): string | null {
  const result = readTextResult(path)
  return result.status === 'ok' ? result.text : null
}

export function readTextResult(path: string): ReadTextResult {
  try {
    return { status: 'ok', text: readFileSync(path, 'utf8') }
  } catch (error) {
    if (isMissingError(error)) {
      return { status: 'missing' }
    }
    return { status: 'unreadable' }
  }
}

export function probeReadable(path: string): ProbeReadableResult {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    return { status: 'ok' }
  } catch (error) {
    if (isMissingError(error)) {
      return { status: 'missing' }
    }
    return { status: 'unreadable' }
  } finally {
    if (fd !== undefined) {
      closeSync(fd)
    }
  }
}

export function isCode(path: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(path)
}

export function isStyle(path: string): boolean {
  return path.endsWith('.css') || path.endsWith('.scss') || path.endsWith('.sass')
}

export function isAsset(path: string): boolean {
  return /\.(svg|png|jpg|jpeg|gif|webp|avif|ico)$/.test(path)
}

function isMissingError(error: unknown): boolean {
  const code = errorCode(error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return undefined
  }
  const code = (error as { code: unknown }).code
  return typeof code === 'string' ? code : undefined
}
