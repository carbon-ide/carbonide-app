import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const SKIP_DIRS = [
  'node_modules',
  '.git',
  '.next',
  '.carbonide',
  '.claude',
  'dist',
  'coverage',
  'out',
  '.turbo',
  '.vercel'
] as const

export const WATCH_DEBOUNCE_MS = 180

export type NextProjectCheck =
  | { ok: true }
  | { ok: false; error: string }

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
      return { ok: false, error: 'This folder has no package.json. Open a Next.js app.' }
    }
  } catch {
    return { ok: false, error: 'This folder has no package.json. Open a Next.js app.' }
  }

  let text: string
  try {
    text = readFileSync(manifest, 'utf8')
  } catch {
    return { ok: false, error: 'This folder has no package.json. Open a Next.js app.' }
  }

  let json: unknown
  try {
    json = JSON.parse(text) as unknown
  } catch {
    return { ok: false, error: 'package.json is not valid JSON. Open a Next.js app.' }
  }

  if (!hasNextDependency(json)) {
    return {
      ok: false,
      error: 'This folder is not a Next.js app. The folder must list next in package.json.'
    }
  }

  return { ok: true }
}

export function isNextProject(root: string): boolean {
  return inspectNextProject(root).ok
}

export function isSkippedWatchPath(root: string, filePath: string): boolean {
  const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const normalizedPath = filePath.replace(/\\/g, '/').replace(/\/+$/, '')
  if (normalizedPath === normalizedRoot) {
    return false
  }
  if (!normalizedPath.startsWith(`${normalizedRoot}/`)) {
    return true
  }
  const relative = normalizedPath.slice(normalizedRoot.length + 1)
  const segments = relative.split('/').filter(Boolean)
  return segments.some((segment, index) => {
    if ((segment === 'dist' || segment === 'coverage' || segment === 'out') && index > 0) {
      return false
    }
    return (SKIP_DIRS as readonly string[]).includes(segment)
  })
}
