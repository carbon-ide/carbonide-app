import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const vanished = new Set<string>()

vi.mock('../../graph/discover', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../graph/discover')>()
  return {
    ...actual,
    readTextResult: (path: string) => {
      if ([...vanished].some((name) => path.endsWith(name))) {
        return { status: 'missing' as const }
      }
      return actual.readTextResult(path)
    },
    probeReadable: (path: string) => {
      if ([...vanished].some((name) => path.endsWith(name))) {
        return { status: 'missing' as const }
      }
      return actual.probeReadable(path)
    }
  }
})

describe('loadProject vanished files', () => {
  it('treats a file deleted between listing and reading as absent', async () => {
    const { loadProject } = await import('./load')
    const root = mkdtempSync(join(tmpdir(), 'carbonide-vanished-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    mkdirSync(join(root, 'app'), { recursive: true })
    mkdirSync(join(root, 'lib'), { recursive: true })
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return null }\n')
    writeFileSync(join(root, 'lib/gone.ts'), 'export function gone() { return 1 }\n')
    vanished.add(`${join('lib', 'gone.ts')}`)
    try {
      const loaded = await loadProject(root)
      expect(loaded.ok).toBe(true)
      if (!loaded.ok) {
        return
      }
      expect(loaded.unreadable).toEqual([])
      expect(loaded.graph.nodes.some((node) => node.file === 'lib/gone.ts')).toBe(false)
      expect(loaded.graph.nodes.some((node) => node.label === 'gone')).toBe(false)
      expect(loaded.graph.nodes.some((node) => node.id === 'route:/')).toBe(true)
    } finally {
      vanished.clear()
    }
  })
})
