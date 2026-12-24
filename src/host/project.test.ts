import { describe, expect, it } from 'vitest'
import { isSkippedWatchPath } from './project'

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
