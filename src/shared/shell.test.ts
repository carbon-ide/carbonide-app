import { describe, expect, it } from 'vitest'
import {
  APP_NAME,
  GRAPHITE_BACKGROUND,
  isAllowedRendererUrl,
  resolvePreloadPath,
  shouldQuitOnAllWindowsClosed
} from './shell'

describe('shell constants', () => {
  it('exposes the Carbonide app name and graphite background', () => {
    expect(APP_NAME).toBe('Carbonide')
    expect(GRAPHITE_BACKGROUND).toBe('#101114')
  })
})

describe('shouldQuitOnAllWindowsClosed', () => {
  it('quits on Windows and Linux', () => {
    expect(shouldQuitOnAllWindowsClosed('win32')).toBe(true)
    expect(shouldQuitOnAllWindowsClosed('linux')).toBe(true)
  })

  it('keeps the app alive on macOS', () => {
    expect(shouldQuitOnAllWindowsClosed('darwin')).toBe(false)
  })

  it('quits for unknown platforms', () => {
    expect(shouldQuitOnAllWindowsClosed('')).toBe(true)
    expect(shouldQuitOnAllWindowsClosed('freebsd')).toBe(true)
  })
})

describe('resolvePreloadPath', () => {
  it('returns a trimmed preload path', () => {
    expect(resolvePreloadPath('  /tmp/preload.js  ')).toBe('/tmp/preload.js')
  })

  it('rejects an empty preload path', () => {
    expect(() => resolvePreloadPath('')).toThrow('Preload path is required')
    expect(() => resolvePreloadPath('   ')).toThrow('Preload path is required')
  })
})

describe('isAllowedRendererUrl', () => {
  it('allows local file URLs', () => {
    expect(isAllowedRendererUrl('file:///app/out/renderer/index.html')).toBe(true)
  })

  it('allows the Vite dev server origin', () => {
    expect(
      isAllowedRendererUrl('http://localhost:5173/index.html', 'http://localhost:5173')
    ).toBe(true)
  })

  it('blocks unexpected origins and malformed URLs', () => {
    expect(isAllowedRendererUrl('https://example.com', 'http://localhost:5173')).toBe(false)
    expect(isAllowedRendererUrl('http://localhost:5173')).toBe(false)
    expect(isAllowedRendererUrl('not a url', 'http://localhost:5173')).toBe(false)
  })
})
