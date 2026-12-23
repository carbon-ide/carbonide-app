import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { inspectNextProject, isNextProject, isSkippedWatchPath } from './project'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures')

describe('isNextProject', () => {
  it('accepts the checked-in Next fixture', () => {
    expect(isNextProject(join(fixturesDir, 'mini-next'))).toBe(true)
  })

  it('reads next from dependencies, devDependencies, or peerDependencies', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-next-'))
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { next: '15.0.0' } })
    )
    expect(isNextProject(root)).toBe(true)

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ peerDependencies: { next: '15.0.0' } })
    )
    expect(isNextProject(root)).toBe(true)
  })

  it('rejects a package.json that is not a regular file', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-manifest-dir-'))
    mkdirSync(join(root, 'package.json'))
    expect(inspectNextProject(root)).toEqual({
      ok: false,
      error: 'This folder has no package.json. Open a Next.js app.'
    })
  })

  it('rejects a missing package.json, invalid JSON, and a folder without next', () => {
    const missing = mkdtempSync(join(tmpdir(), 'carbonide-missing-'))
    expect(inspectNextProject(missing)).toEqual({
      ok: false,
      error: 'This folder has no package.json. Open a Next.js app.'
    })

    const invalid = mkdtempSync(join(tmpdir(), 'carbonide-invalid-'))
    writeFileSync(join(invalid, 'package.json'), '{')
    expect(inspectNextProject(invalid).ok).toBe(false)
    expect(inspectNextProject(invalid)).toMatchObject({
      error: 'package.json is not valid JSON. Open a Next.js app.'
    })

    expect(inspectNextProject(join(fixturesDir, 'not-next'))).toEqual({
      ok: false,
      error: 'This folder is not a Next.js app. The folder must list next in package.json.'
    })
  })
})

describe('isSkippedWatchPath', () => {
  it('skips parked inventory directories and keeps source files', () => {
    const root = '/tmp/mini-next'
    expect(isSkippedWatchPath(root, '/tmp/mini-next/app/page.tsx')).toBe(false)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/node_modules/next/index.js')).toBe(true)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/.next/server.js')).toBe(true)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/.git/HEAD')).toBe(true)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/out/bundle.js')).toBe(true)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/app/out/page.tsx')).toBe(false)
    expect(isSkippedWatchPath(root, '/tmp/mini-next/app/coverage/page.tsx')).toBe(false)
  })

  it('does not skip the selected root because an ancestor matches a skipped name', () => {
    const root = '/tmp/out/mini-next'
    expect(isSkippedWatchPath(root, root)).toBe(false)
    expect(isSkippedWatchPath(root, '/tmp/out/mini-next/app/page.tsx')).toBe(false)
    expect(isSkippedWatchPath(root, '/tmp/out/mini-next/out/bundle.js')).toBe(true)
  })
})

describe('inspectNextProject fixture layout', () => {
  it('does not require next.config to treat a folder as Next', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-noconfig-'))
    mkdirSync(join(root, 'app'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    expect(isNextProject(root)).toBe(true)
  })
})
