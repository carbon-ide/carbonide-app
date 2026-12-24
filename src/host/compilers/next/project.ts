import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DETECT_CODE, type DetectResult } from '../types'

export type NextProjectCheck = DetectResult

const DEPENDENCY_KEYS = ['dependencies', 'devDependencies', 'peerDependencies'] as const

function hasNextDependency(json: unknown): boolean {
  if (!json || typeof json !== 'object') {
    return false
  }

  const record = json as Record<string, unknown>
  for (const key of DEPENDENCY_KEYS) {
    const group = record[key]
    if (group && typeof group === 'object' && 'next' in (group as Record<string, unknown>)) {
      return true
    }
  }
  return false
}

const MAX_MANIFEST_BYTES = 1_000_000

export function inspectNextProject(root: string): NextProjectCheck {
  const manifest = join(root, 'package.json')
  try {
    const stat = statSync(manifest)
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
      return {
        ok: false,
        code: DETECT_CODE.missingPackageJson,
        error: 'This folder has no package.json. Open a Next.js app.'
      }
    }
  } catch {
    return {
      ok: false,
      code: DETECT_CODE.missingPackageJson,
      error: 'This folder has no package.json. Open a Next.js app.'
    }
  }

  let text: string
  try {
    text = readFileSync(manifest, 'utf8')
  } catch {
    return {
      ok: false,
      code: DETECT_CODE.missingPackageJson,
      error: 'This folder has no package.json. Open a Next.js app.'
    }
  }

  let json: unknown
  try {
    json = JSON.parse(text) as unknown
  } catch {
    return {
      ok: false,
      code: DETECT_CODE.invalidPackageJson,
      error: 'package.json is not valid JSON. Open a Next.js app.'
    }
  }

  if (!hasNextDependency(json)) {
    return {
      ok: false,
      code: DETECT_CODE.notNext,
      error: 'This folder is not a Next.js app. The folder must list next in package.json.'
    }
  }

  return { ok: true }
}

export function isNextProject(root: string): boolean {
  return inspectNextProject(root).ok
}
