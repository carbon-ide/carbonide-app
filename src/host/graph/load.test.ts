import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadProject } from './load'
import { structuralNodes } from './routes'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '../../../fixtures')

describe('loadProject', () => {
  it('projects the Stage 2 mini-next fixture', () => {
    const loaded = loadProject(join(fixturesDir, 'mini-next'))
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    const graph = loaded.graph
    const summary = graph.nodes.map((node) => `${node.kind} ${node.id}`).join('\n')

    const home = graph.nodes.find((node) => node.id === 'route:/')
    expect(home?.kind).toBe('route')
    expect(home?.badges).toContain('server')

    expect(graph.nodes.some((node) => node.id === 'route:/blog/[slug]')).toBe(true)
    expect(graph.nodes.some((node) => node.id === 'route:/about')).toBe(true)
    expect(graph.nodes.some((node) => node.id === 'slot:app/@modal')).toBe(true)

    const endpoint = graph.nodes.find((node) => node.id === 'endpoint:/api/hello')
    expect(endpoint?.badges).toContain('GET')
    expect(endpoint?.badges).toContain('POST')

    expect(graph.nodes.some((node) => node.id === 'middleware:middleware.ts')).toBe(true)
    expect(graph.nodes.some((node) => node.id === 'config:next.config.ts')).toBe(true)

    const button = graph.nodes.find((node) => node.id === 'file:components/Button.tsx')
    expect(button?.showOnApp).toBe(true)
    expect(button?.badges).toContain('client')

    expect(
      graph.edges.some(
        (edge) =>
          edge.kind === 'wraps' && edge.from === 'layout:app/layout.tsx' && edge.to === 'route:/'
      )
    ).toBe(true)
    expect(
      graph.edges.some(
        (edge) =>
          edge.kind === 'imports' &&
          edge.from === 'route:/' &&
          edge.to === 'file:components/Button.tsx'
      )
    ).toBe(true)
    expect(
      graph.edges.some(
        (edge) =>
          edge.kind === 'styles' &&
          edge.from === 'file:components/Button.tsx' &&
          edge.to === 'style:components/button.module.css'
      )
    ).toBe(true)
    expect(graph.edges.some((edge) => edge.kind === 'calls' && edge.to.includes(':greet:'))).toBe(
      true
    )
    expect(graph.nodes.some((node) => node.kind === 'function' && node.label === 'Page')).toBe(true)
    expect(graph.nodes.every((node) => node.kind !== 'function' || node.role === '')).toBe(true)
    expect(summary.length).toBeGreaterThan(0)
  })

  it('refuses a project without next', () => {
    const loaded = loadProject(join(fixturesDir, 'not-next'))
    expect(loaded.ok).toBe(false)
    if (loaded.ok) {
      return
    }
    expect(loaded.error).toContain('not a Next.js app')
  })

  it('loads Pages Router index and API files', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-pages-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    mkdirSync(join(root, 'pages/api'), { recursive: true })
    writeFileSync(
      join(root, 'pages/index.tsx'),
      'export default function Home() { return <p>home</p> }\n'
    )
    writeFileSync(
      join(root, 'pages/api/hello.ts'),
      "export function GET() { return new Response('ok') }\n"
    )
    const loaded = loadProject(root)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) {
      return
    }
    expect(loaded.graph.nodes.some((node) => node.id === 'route:/')).toBe(true)
    expect(loaded.graph.nodes.some((node) => node.id === 'endpoint:/api/hello')).toBe(true)
  })

  it('keeps route ids stable after a file rewrite', () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-reload-'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
    mkdirSync(join(root, 'app'), { recursive: true })
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return null }\n')
    const first = loadProject(root)
    writeFileSync(
      join(root, 'app/page.tsx'),
      'export default function Page() { return "saved" }\nexport function extra() { return 1 }\n'
    )
    const second = loadProject(root)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) {
      return
    }
    expect(second.graph.nodes.some((node) => node.id === 'route:/')).toBe(true)
    expect(second.graph.nodes.some((node) => node.label === 'extra')).toBe(true)
  })
})

describe('structuralNodes', () => {
  it('strips route groups and keeps dynamic segments', () => {
    const nodes = structuralNodes(['app/(marketing)/about/page.tsx', 'app/blog/[slug]/page.tsx'])
    expect(nodes.find((node) => node.file.endsWith('about/page.tsx'))?.label).toBe('/about')
    expect(nodes.find((node) => node.file.endsWith('[slug]/page.tsx'))?.label).toBe('/blog/[slug]')
  })
})
