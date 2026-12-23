import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SKIP_DIRS } from '../project'

export function inventory(root: string): string[] {
  const files: string[] = []
  walk(root, root, files)
  files.sort()
  return files
}

function walk(root: string, dir: string, files: string[]): void {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (shouldSkipDirectory(entry.name, dir === root)) {
        continue
      }
      walk(root, full, files)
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
  return (SKIP_DIRS as readonly string[]).includes(name)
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
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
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
