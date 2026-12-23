import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readLayout, writeLayoutCanvas } from './layout'

describe('layout file', () => {
  it('round-trips positions for a canvas key', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-layout-'))
    writeLayoutCanvas(root, 'app', { 'cap:pages': [12, 34] })
    expect(readLayout(root).canvases.app?.['cap:pages']).toEqual([12, 34])
    expect(readFileSync(join(root, '.carbonide/layout.json'), 'utf8')).toContain('"version": 3')
  })

  it('reports a stale layout version and leaves the file unchanged', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-layout-stale-'))
    writeLayoutCanvas(root, 'app', { 'cap:pages': [1, 2] })
    const path = join(root, '.carbonide/layout.json')
    const stale = JSON.stringify({ version: 2, canvases: { app: { 'cap:pages': [9, 9] } } })
    writeFileSync(path, stale)
    expect(() => readLayout(root)).toThrow(/could not be read/)
    expect(readFileSync(path, 'utf8')).toBe(stale)
  })

  it('refuses to save through a linked .carbonide folder', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-layout-link-'))
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-layout-outside-'))
    symlinkSync(outside, join(root, '.carbonide'))
    expect(() => writeLayoutCanvas(root, 'app', { 'cap:pages': [1, 2] })).toThrow(/symbolic link/)
  })

  it('does not replace an unreadable layout file', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-layout-bad-'))
    mkdirSync(join(root, '.carbonide'))
    const path = join(root, '.carbonide/layout.json')
    writeFileSync(path, '{nope')
    expect(() => writeLayoutCanvas(root, 'app', { 'cap:pages': [1, 2] })).toThrow()
    expect(() => readLayout(root)).toThrow(/could not be read/)
    expect(readFileSync(path, 'utf8')).toBe('{nope')
  })

  it('refuses to read a linked layout file or .carbonide folder', () => {
    const linkedFile = mkdtempSync(join(tmpdir(), 'carbonide-layout-read-link-'))
    const outsideFile = mkdtempSync(join(tmpdir(), 'carbonide-layout-read-outside-'))
    mkdirSync(join(linkedFile, '.carbonide'))
    writeFileSync(
      join(outsideFile, 'layout.json'),
      JSON.stringify({ version: 3, canvases: { app: { 'cap:pages': [9, 9] } } })
    )
    symlinkSync(join(outsideFile, 'layout.json'), join(linkedFile, '.carbonide/layout.json'))
    expect(() => readLayout(linkedFile)).toThrow(/symbolic link/)

    const linkedDir = mkdtempSync(join(tmpdir(), 'carbonide-layout-read-dir-'))
    const outsideDir = mkdtempSync(join(tmpdir(), 'carbonide-layout-read-dir-out-'))
    writeFileSync(
      join(outsideDir, 'layout.json'),
      JSON.stringify({ version: 3, canvases: { app: { 'cap:pages': [8, 8] } } })
    )
    symlinkSync(outsideDir, join(linkedDir, '.carbonide'))
    expect(() => readLayout(linkedDir)).toThrow(/symbolic link/)
  })
})
