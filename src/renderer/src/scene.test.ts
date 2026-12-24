import { describe, expect, it } from 'vitest'
import type { Graph, GraphNode } from '../../shared/graph'
import { ROOT_FEATURE, Scene } from './scene'

function node(partial: Partial<GraphNode> & Pick<GraphNode, 'id' | 'kind' | 'label'>): GraphNode {
  return {
    role: '',
    file: null,
    snippet: '',
    badges: [],
    parent: null,
    showOnApp: true,
    ...partial
  }
}

function fixtureGraph(): Graph {
  return {
    nodes: [
      node({ id: 'layout:app/layout.tsx', kind: 'layout', label: 'layout /', file: 'app/layout.tsx' }),
      node({ id: 'route:/', kind: 'route', label: '/', file: 'app/page.tsx' }),
      node({
        id: 'route:/about',
        kind: 'route',
        label: '/about',
        file: 'app/(marketing)/about/page.tsx'
      }),
      node({
        id: 'route:/blog/[slug]',
        kind: 'route',
        label: '/blog/[slug]',
        file: 'app/blog/[slug]/page.tsx'
      }),
      node({ id: 'slot:app/@modal', kind: 'slot', label: '@modal', file: 'app/@modal/page.tsx' }),
      node({
        id: 'endpoint:/api/hello',
        kind: 'endpoint',
        label: '/api/hello',
        file: 'app/api/hello/route.ts'
      }),
      node({
        id: 'middleware:middleware.ts',
        kind: 'middleware',
        label: 'middleware',
        file: 'middleware.ts'
      }),
      node({
        id: 'file:app/page.tsx',
        kind: 'module',
        label: 'page.tsx',
        file: 'app/page.tsx',
        showOnApp: false
      }),
      node({
        id: 'file:components/Button.tsx',
        kind: 'module',
        label: 'Button.tsx',
        file: 'components/Button.tsx',
        showOnApp: true
      }),
      node({
        id: 'file:lib/greet.ts',
        kind: 'module',
        label: 'greet.ts',
        file: 'lib/greet.ts',
        showOnApp: true
      }),
      node({
        id: 'fn:app/page.tsx::Page:0',
        kind: 'function',
        label: 'Page',
        file: 'app/page.tsx',
        parent: 'file:app/page.tsx',
        showOnApp: false
      }),
      node({
        id: 'fn:lib/greet.ts::greet:0',
        kind: 'function',
        label: 'greet',
        file: 'lib/greet.ts',
        parent: 'file:lib/greet.ts',
        showOnApp: false
      })
    ],
    edges: [
      { kind: 'wraps', from: 'layout:app/layout.tsx', to: 'route:/', label: '' },
      { kind: 'calls', from: 'fn:app/page.tsx::Page:0', to: 'fn:lib/greet.ts::greet:0', label: '' },
      { kind: 'contains', from: 'file:app/page.tsx', to: 'fn:app/page.tsx::Page:0', label: '' }
    ]
  }
}

describe('Scene', () => {
  it('shows capabilities on the App canvas', () => {
    const scene = new Scene(fixtureGraph())
    const ids = scene.visibleIds()
    expect(ids).toContain('cap:pages')
    expect(ids).toContain('cap:api')
    expect(ids).toContain('cap:shared')
    expect(ids).not.toContain('endpoint:/api/hello')
    expect(ids.some((id) => id.startsWith('file:'))).toBe(false)
  })

  it('drills Pages to features, then to the home route', () => {
    const scene = new Scene(fixtureGraph())
    scene.drill('cap:pages')
    expect(scene.focus()).toEqual({ type: 'cap', cap: 'pages' })
    const feats = scene.visibleIds()
    expect(feats).toContain('feat:pages:blog')
    expect(feats).toContain(`feat:pages:${ROOT_FEATURE}`)
    expect(feats).toContain('feat:pages:about')

    scene.drill(`feat:pages:${ROOT_FEATURE}`)
    expect(scene.visibleIds()).toContain('route:/')
    expect(scene.crumbs().map((crumb) => crumb.label)).toEqual(['App', 'Pages', ROOT_FEATURE])
  })

  it('opens file symbols and focuses a function without flow cards', () => {
    const scene = new Scene(fixtureGraph())
    scene.drill('cap:pages')
    scene.drill(`feat:pages:${ROOT_FEATURE}`)
    scene.drill('route:/')
    expect(scene.focus().type).toBe('file')
    const symbols = scene.visibleIds()
    expect(symbols).toContain('fn:app/page.tsx::Page:0')
    expect(symbols.every((id) => scene.node(id)?.kind !== undefined)).toBe(true)

    scene.drill('fn:app/page.tsx::Page:0')
    expect(scene.focus().type).toBe('symbol')
    expect(scene.visibleIds()).toContain('fn:app/page.tsx::Page:0')
    expect(scene.visibleIds()).toContain('fn:lib/greet.ts::greet:0')
    scene.jump(0)
    expect(scene.focus()).toEqual({ type: 'app' })
  })

  it('groups API and Shared features', () => {
    const scene = new Scene(fixtureGraph())
    scene.drill('cap:api')
    expect(scene.visibleIds()).toContain('feat:api:hello')
    expect(scene.visibleIds()).not.toContain('endpoint:/api/hello')
    scene.jump(0)
    scene.drill('cap:shared')
    expect(scene.visibleIds()).toContain('feat:shared:components')
    expect(scene.visibleIds()).toContain('feat:shared:lib')
  })

  it('keeps a saved position when a node disappears and returns', () => {
    const scene = new Scene(fixtureGraph())
    scene.drill('cap:pages')
    scene.drill(`feat:pages:${ROOT_FEATURE}`)
    scene.ensureLayout()
    scene.commitDrag('route:/', [40, 80])
    const graph = fixtureGraph()
    scene.replaceGraph({
      nodes: graph.nodes.filter((item) => item.id !== 'route:/'),
      edges: graph.edges.filter((edge) => edge.from !== 'route:/' && edge.to !== 'route:/')
    })
    scene.replaceGraph(graph)
    scene.ensureLayout()
    expect(scene.positions['route:/']).toEqual([40, 80])
  })

  it('does not reserve layout space for a node that is no longer in the graph', () => {
    const scene = new Scene(fixtureGraph())
    scene.drill('cap:pages')
    scene.drill(`feat:pages:${ROOT_FEATURE}`)
    scene.ensureLayout()
    const parked = scene.positions['route:/']
    expect(parked).toBeDefined()
    const graph = fixtureGraph()
    scene.replaceGraph({
      nodes: graph.nodes.filter((item) => item.id !== 'route:/'),
      edges: graph.edges.filter((edge) => edge.from !== 'route:/' && edge.to !== 'route:/')
    })
    scene.replaceGraph({
      nodes: [
        ...graph.nodes.filter((item) => item.id !== 'route:/'),
        node({
          id: 'layout:app/template.tsx',
          kind: 'layout',
          label: 'template /',
          file: 'app/template.tsx'
        })
      ],
      edges: graph.edges.filter((edge) => edge.from !== 'route:/' && edge.to !== 'route:/')
    })
    scene.ensureLayout()
    expect(scene.positions['route:/']).toEqual(parked)
    expect(scene.positions['layout:app/template.tsx']).toEqual(parked)
  })

  it('moves a card that took a parked slot when the original node returns', () => {
    const scene = new Scene(fixtureGraph())
    scene.drill('cap:pages')
    scene.drill(`feat:pages:${ROOT_FEATURE}`)
    scene.ensureLayout()
    const parked = scene.positions['route:/']
    expect(parked).toBeDefined()
    const graph = fixtureGraph()
    scene.replaceGraph({
      nodes: graph.nodes.filter((item) => item.id !== 'route:/'),
      edges: graph.edges.filter((edge) => edge.from !== 'route:/' && edge.to !== 'route:/')
    })
    const withTemplate: Graph = {
      nodes: [
        ...graph.nodes.filter((item) => item.id !== 'route:/'),
        node({
          id: 'layout:app/template.tsx',
          kind: 'layout',
          label: 'template /',
          file: 'app/template.tsx'
        })
      ],
      edges: graph.edges.filter((edge) => edge.from !== 'route:/' && edge.to !== 'route:/')
    }
    scene.replaceGraph(withTemplate)
    scene.ensureLayout()
    expect(scene.positions['layout:app/template.tsx']).toEqual(parked)

    scene.replaceGraph({
      nodes: [
        ...graph.nodes,
        node({
          id: 'layout:app/template.tsx',
          kind: 'layout',
          label: 'template /',
          file: 'app/template.tsx'
        })
      ],
      edges: graph.edges
    })
    scene.ensureLayout()
    expect(scene.positions['route:/']).toEqual(parked)
    expect(scene.positions['layout:app/template.tsx']).not.toEqual(parked)
  })

  it('keeps a dragged card when a returning node would cover it', () => {
    const scene = new Scene(fixtureGraph())
    scene.drill('cap:pages')
    scene.drill(`feat:pages:${ROOT_FEATURE}`)
    scene.ensureLayout()
    const parked = scene.positions['route:/']
    expect(parked).toBeDefined()
    const graph = fixtureGraph()
    scene.replaceGraph({
      nodes: [
        ...graph.nodes.filter((item) => item.id !== 'route:/'),
        node({
          id: 'layout:app/template.tsx',
          kind: 'layout',
          label: 'template /',
          file: 'app/template.tsx'
        })
      ],
      edges: graph.edges.filter((edge) => edge.from !== 'route:/' && edge.to !== 'route:/')
    })
    scene.ensureLayout()
    scene.commitDrag('layout:app/template.tsx', parked ?? [0, 0])

    scene.replaceGraph({
      nodes: [
        ...graph.nodes,
        node({
          id: 'layout:app/template.tsx',
          kind: 'layout',
          label: 'template /',
          file: 'app/template.tsx'
        })
      ],
      edges: graph.edges
    })
    scene.ensureLayout()
    expect(scene.positions['layout:app/template.tsx']).toEqual(parked)
    expect(scene.positions['route:/']).not.toEqual(parked)
  })

  it('separates a returning card after leaving and reopening its canvas', () => {
    const scene = new Scene(fixtureGraph())
    scene.drill('cap:pages')
    scene.drill(`feat:pages:${ROOT_FEATURE}`)
    scene.ensureLayout()
    const parked = scene.positions['route:/']
    expect(parked).toBeDefined()
    const graph = fixtureGraph()
    const withTemplate: Graph = {
      nodes: [
        ...graph.nodes.filter((item) => item.id !== 'route:/'),
        node({
          id: 'layout:app/template.tsx',
          kind: 'layout',
          label: 'template /',
          file: 'app/template.tsx'
        })
      ],
      edges: graph.edges.filter((edge) => edge.from !== 'route:/' && edge.to !== 'route:/')
    }
    scene.replaceGraph(withTemplate)
    scene.ensureLayout()
    expect(scene.positions['layout:app/template.tsx']).toEqual(parked)

    scene.jump(0)
    scene.ensureLayout()
    scene.replaceGraph({
      nodes: [
        ...graph.nodes,
        node({
          id: 'layout:app/template.tsx',
          kind: 'layout',
          label: 'template /',
          file: 'app/template.tsx'
        })
      ],
      edges: graph.edges
    })
    scene.ensureLayout()
    scene.drill('cap:pages')
    scene.drill(`feat:pages:${ROOT_FEATURE}`)
    scene.ensureLayout()
    expect(scene.positions['route:/']).toBeDefined()
    expect(scene.positions['layout:app/template.tsx']).toBeDefined()
    expect(scene.positions['route:/']).not.toEqual(scene.positions['layout:app/template.tsx'])
  })

  it('separates overlapping saved cards when a canvas is restored', () => {
    const scene = new Scene(fixtureGraph())
    scene.loadCanvases({
      [`app/cap:pages/feat:pages:${ROOT_FEATURE}`]: {
        'route:/': [320, 0],
        'layout:app/layout.tsx': [320, 0]
      }
    })
    scene.replaceGraph(fixtureGraph())
    scene.drill('cap:pages')
    scene.drill(`feat:pages:${ROOT_FEATURE}`)
    scene.ensureLayout()
    expect(scene.positions['route:/']).toBeDefined()
    expect(scene.positions['layout:app/layout.tsx']).toBeDefined()
    expect(scene.positions['route:/']).not.toEqual(scene.positions['layout:app/layout.tsx'])
  })

  it('pops focus when a focused file disappears', () => {
    const scene = new Scene(fixtureGraph())
    scene.drill('cap:pages')
    scene.drill(`feat:pages:${ROOT_FEATURE}`)
    scene.drill('route:/')
    const graph = fixtureGraph()
    scene.replaceGraph({
      nodes: graph.nodes.filter((item) => item.file !== 'app/page.tsx'),
      edges: graph.edges.filter((edge) => edge.from !== 'route:/' && edge.to !== 'route:/')
    })
    expect(scene.focus().type).not.toBe('file')
    expect(['app', 'cap', 'feature']).toContain(scene.focus().type)
  })

  it('places new group nodes on the parked grid and keeps a drag', () => {
    const scene = new Scene(fixtureGraph())
    scene.ensureLayout()
    expect(scene.positions['cap:api']?.[0]).toBe(0)
    scene.commitDrag('cap:pages', [12, 34])
    scene.ensureLayout()
    expect(scene.positions['cap:pages']).toEqual([12, 34])
  })

  it('places a new node on a free row when an earlier node already occupies the origin', () => {
    const scene = new Scene(fixtureGraph())
    scene.ensureLayout()
    scene.positions['cap:pages'] = [0, 0]
    delete scene.positions['cap:api']
    scene.ensureLayout()
    expect(scene.positions['cap:api']).not.toEqual([0, 0])
    expect(scene.positions['cap:pages']).toEqual([0, 0])
  })

  it('skips a row when a dragged card overlaps the next grid origin', () => {
    const scene = new Scene(fixtureGraph())
    scene.ensureLayout()
    scene.positions['cap:pages'] = [10, 0]
    delete scene.positions['cap:api']
    scene.ensureLayout()
    expect(scene.positions['cap:pages']).toEqual([10, 0])
    expect(scene.positions['cap:api']).toEqual([0, 130])
  })
})
