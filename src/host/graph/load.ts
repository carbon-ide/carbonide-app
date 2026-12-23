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
    const tsconfig = readText(join(root, 'tsconfig.json')) ?? ''
    return { ok: true, graph: assemble(files, sources, tsconfig) }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'The project graph could not be loaded.'
    }
  }
}
