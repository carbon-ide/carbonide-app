import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  LAYOUT_VERSION,
  isLayoutPositions,
  type LayoutFile,
  type LayoutPositions
} from '../shared/graph'

export function layoutPath(root: string): string {
  return join(root, '.carbonide', 'layout.json')
}

export function readLayout(root: string): LayoutFile {
  const dir = join(root, '.carbonide')
  const path = layoutPath(root)
  if (!pathExists(path)) {
    return { version: LAYOUT_VERSION, canvases: {} }
  }
  assertLayoutPath(root)
  if (!lstatSync(path).isFile()) {
    throw new Error('The layout file could not be read.')
  }
  const parsed = parseLayout(path)
  if (parsed.version !== LAYOUT_VERSION || !parsed.canvases || typeof parsed.canvases !== 'object') {
    throw new Error('The layout file could not be read.')
  }
  return sanitizeLayout(parsed)
}

export function writeLayoutCanvas(
  root: string,
  canvas: string,
  positions: LayoutPositions
): LayoutFile {
  const path = layoutPath(root)
  const dir = join(root, '.carbonide')
  mkdirSync(dir, { recursive: true })
  assertLayoutPath(root)
  if (pathExists(path) && !lstatSync(path).isFile()) {
    throw new Error('The layout file could not be read.')
  }
  const current = pathExists(path) ? readLayoutStrict(root) : { version: LAYOUT_VERSION, canvases: {} }
  current.canvases[canvas] = positions
  const temp = join(dir, `layout.${randomUUID()}.tmp`)
  writeFileSync(temp, `${JSON.stringify(current, null, 2)}\n`, { flag: 'wx' })
  renameSync(temp, path)
  return current
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return false
    }
    throw error
  }
}

function assertLayoutPath(root: string): void {
  const dir = join(root, '.carbonide')
  const path = layoutPath(root)
  if (pathExists(dir) && lstatSync(dir).isSymbolicLink()) {
    throw new Error('The .carbonide folder must not be a symbolic link.')
  }
  if (pathExists(path) && lstatSync(path).isSymbolicLink()) {
    throw new Error('The layout file must not be a symbolic link.')
  }
}

function parseLayout(path: string): Partial<LayoutFile> {
  const text = readFileSync(path, 'utf8')
  try {
    return JSON.parse(text) as Partial<LayoutFile>
  } catch {
    throw new Error('The layout file could not be read.')
  }
}

function readLayoutStrict(root: string): LayoutFile {
  const parsed = parseLayout(layoutPath(root))
  if (parsed.version !== LAYOUT_VERSION || !parsed.canvases || typeof parsed.canvases !== 'object') {
    throw new Error('The layout file could not be read.')
  }
  return sanitizeLayout(parsed)
}

function sanitizeLayout(parsed: Partial<LayoutFile>): LayoutFile {
  const canvases: LayoutFile['canvases'] = {}
  for (const [key, positions] of Object.entries(parsed.canvases ?? {})) {
    if (isLayoutPositions(positions)) {
      canvases[key] = positions
    }
  }
  return { version: LAYOUT_VERSION, canvases }
}
