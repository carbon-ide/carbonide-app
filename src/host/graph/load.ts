import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { Graph } from '../../shared/graph'
import { inspectNextProject } from '../project'
import { assemble } from './assemble'
import { inventory, isCode, readText } from './discover'

export type LoadProjectResult =
  | { ok: true; graph: Graph }
  | { ok: false; error: string }

export function loadProject(root: string): LoadProjectResult {
  const check = inspectNextProject(root)
  if (!check.ok) {
    return { ok: false, error: check.error }
  }
  try {
    const files = inventory(root)
    const sources: Array<[string, string]> = files
      .filter(isCode)
      .map((path) => [path, readText(join(root, path)) ?? ''])
    const tsconfig = readConfig(root)
    return { ok: true, graph: assemble(files, sources, tsconfig) }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'The project graph could not be loaded.'
    }
  }
}

function readConfig(root: string): string {
  return readRegularText(join(root, 'tsconfig.json')) ?? readRegularText(join(root, 'jsconfig.json')) ?? ''
}

function readRegularText(path: string): string | null {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile()) {
      return null
    }
  } catch {
    return null
  }
  return readText(path)
}
