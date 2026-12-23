import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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

  it('ignores a stale layout version', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-layout-stale-'))
    writeLayoutCanvas(root, 'app', { 'cap:pages': [1, 2] })
    const path = join(root, '.carbonide/layout.json')
    writeFileSync(path, JSON.stringify({ version: 2, canvases: { app: { 'cap:pages': [9, 9] } } }))
    expect(readLayout(root).canvases).toEqual({})
  })
})
