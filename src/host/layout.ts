import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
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
  try {
    return readLayoutStrict(root)
  } catch {
    return { version: LAYOUT_VERSION, canvases: {} }
  }
}

export function writeLayoutCanvas(
  root: string,
  canvas: string,
  positions: LayoutPositions
): LayoutFile {
  const path = layoutPath(root)
  const dir = join(root, '.carbonide')
  mkdirSync(dir, { recursive: true })
  if (lstatSync(dir).isSymbolicLink()) {
    throw new Error('The .carbonide folder must not be a symbolic link.')
  }
  const current = existsSync(path) ? readLayoutStrict(root) : { version: LAYOUT_VERSION, canvases: {} }
  current.canvases[canvas] = positions
  const temp = join(dir, `layout.${randomUUID()}.tmp`)
  writeFileSync(temp, `${JSON.stringify(current, null, 2)}\n`, { flag: 'wx' })
  renameSync(temp, path)
  return current
}

function readLayoutStrict(root: string): LayoutFile {
  const text = readFileSync(layoutPath(root), 'utf8')
  const parsed = JSON.parse(text) as Partial<LayoutFile>
  if (parsed.version !== LAYOUT_VERSION || !parsed.canvases || typeof parsed.canvases !== 'object') {
    throw new Error('The layout file could not be read.')
  }
  const canvases: LayoutFile['canvases'] = {}
  for (const [key, positions] of Object.entries(parsed.canvases)) {
    if (isLayoutPositions(positions)) {
      canvases[key] = positions
    }
  }
  return { version: LAYOUT_VERSION, canvases }
}
