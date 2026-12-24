import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { inventory, isCode, isStyle, probeReadable, readTextResult } from '../../graph/discover'
import { collectSourceHashes } from '../../graph/sourceHash'
import type { LoadResult } from '../types'
import { assemble } from './assemble'
import { inspectNextProject } from './project'
import { isMdx } from './routes'

export type LoadProjectResult = LoadResult

/** Largest stylesheet or MDX file, in bytes, that a load reads into memory. */
const TEXT_FILE_LIMIT = 1024 * 1024

export async function loadProject(root: string): Promise<LoadProjectResult> {
  const check = inspectNextProject(root)
  if (!check.ok) {
    return { ok: false, error: check.error, code: check.code }
  }
  try {
    const listed = inventory(root)
    const unreadable = new Set(listed.unreadable)
    const files: string[] = []
    const sources: Array<[string, string]> = []
    const texts: Array<[string, string]> = []
    for (const path of listed.files) {
      const full = join(root, path)
      if (!isCode(path)) {
        if (!isTextFile(path) || isOversized(full)) {
          const probe = probeReadable(full)
          if (probe.status === 'missing') {
            continue
          }
          files.push(path)
          if (probe.status === 'unreadable') {
            unreadable.add(path)
          }
          continue
        }
        const read = readTextResult(full)
        if (read.status === 'missing') {
          continue
        }
        files.push(path)
        if (read.status === 'unreadable') {
          unreadable.add(path)
          continue
        }
        texts.push([path, read.text])
        continue
      }
      const read = readTextResult(full)
      if (read.status === 'missing') {
        continue
      }
      files.push(path)
      if (read.status === 'unreadable') {
        unreadable.add(path)
        sources.push([path, ''])
        continue
      }
      sources.push([path, read.text])
      texts.push([path, read.text])
    }
    const tsconfig = readConfig(root, unreadable)
    const graph = assemble(files, sources, tsconfig, texts)
    return {
      ok: true,
      graph,
      unreadable: [...unreadable].sort(),
      hashes: () => collectSourceHashes(graph, new Map(texts))
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'The project graph could not be loaded.'
    }
  }
}

function readConfig(root: string, unreadable: Set<string>): string {
  return (
    readRegularText(root, 'tsconfig.json', unreadable) ??
    readRegularText(root, 'jsconfig.json', unreadable) ??
    ''
  )
}

function readRegularText(root: string, name: string, unreadable: Set<string>): string | null {
  const path = join(root, name)
  try {
    const stat = lstatSync(path)
    if (!stat.isFile()) {
      return null
    }
  } catch (error) {
    if (isMissingError(error)) {
      return null
    }
    unreadable.add(name)
    return null
  }
  const read = readTextResult(path)
  if (read.status === 'ok') {
    return read.text
  }
  if (read.status === 'unreadable') {
    unreadable.add(name)
  }
  return null
}

function isTextFile(path: string): boolean {
  return isStyle(path) || isMdx(path)
}

/** An oversized stylesheet or MDX file stays in the graph without a doc or a source hash. */
function isOversized(path: string): boolean {
  try {
    return lstatSync(path).size > TEXT_FILE_LIMIT
  } catch {
    // The read that follows reports a missing or unreadable file.
    return false
  }
}

function isMissingError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return false
  }
  const code = (error as { code: unknown }).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}
