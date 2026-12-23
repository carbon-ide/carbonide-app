import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
    const text = readFileSync(layoutPath(root), 'utf8')
    const parsed = JSON.parse(text) as Partial<LayoutFile>
    if (parsed.version !== LAYOUT_VERSION || !parsed.canvases || typeof parsed.canvases !== 'object') {
      return { version: LAYOUT_VERSION, canvases: {} }
    }
    const canvases: LayoutFile['canvases'] = {}
    for (const [key, positions] of Object.entries(parsed.canvases)) {
      if (isLayoutPositions(positions)) {
        canvases[key] = positions
      }
    }
    return { version: LAYOUT_VERSION, canvases }
  } catch {
    return { version: LAYOUT_VERSION, canvases: {} }
  }
}

export function writeLayoutCanvas(root: string, canvas: string, positions: LayoutPositions): LayoutFile {
  const current = readLayout(root)
  current.canvases[canvas] = positions
  mkdirSync(join(root, '.carbonide'), { recursive: true })
  writeFileSync(layoutPath(root), `${JSON.stringify(current, null, 2)}\n`)
  return current
}
