import { describe, expect, it, vi } from 'vitest'
import type { Graph, GraphNode } from '../../shared/graph'
import { cardsOverlap, defaultLayout } from './defaultLayout'
import { Scene } from './scene'

function node(partial: Partial<GraphNode> & Pick<GraphNode, 'id' | 'kind' | 'label'>): GraphNode {
  return {
    role: '',
    file: null,
    snippet: '',
    badges: [],
    parent: null,
    showOnApp: true,
    group: 'feat:pages:blog',
    doc: null,
    symbol: null,
    ...partial
  }
}

function blogGraph(order: 'normal' | 'shuffled' = 'normal'): Graph {
  const nodes = [
    node({
      id: 'route:/blog',
      kind: 'route',
      label: '/blog',
      file: 'app/blog/page.tsx'
    }),
    node({
      id: 'file:lib/posts.ts',
      kind: 'module',
      label: 'posts.ts',
      file: 'lib/posts.ts'
    }),
    node({
      id: 'file:app/blog/helpers.ts',
      kind: 'module',
      label: 'helpers.ts',
      file: 'app/blog/helpers.ts'
    }),
    node({
      id: 'file:孤.ts',
      kind: 'module',
      label: '孤.ts',
      file: '孤.ts'
    })
  ]
  const edges = [
    { kind: 'imports' as const, from: 'route:/blog', to: 'file:lib/posts.ts', label: '' },
    { kind: 'imports' as const, from: 'file:lib/posts.ts', to: 'file:app/blog/helpers.ts', label: '' }
  ]
  const graph: Graph = {
    nodes,
    edges,
    groups: [
      { id: 'cap:pages', kind: 'cap', label: 'Pages', parent: null },
      { id: 'feat:pages:blog', kind: 'feat', label: 'blog', parent: 'cap:pages' }
    ]
  }
  if (order === 'shuffled') {
    return {
      ...graph,
      nodes: [...nodes].reverse(),
      edges: [...edges].reverse()
    }
  }
  return graph
}

function callGraph(order: 'normal' | 'shuffled' = 'normal'): Graph {
  const nodes = [
    node({
      id: 'file:app/page.tsx',
      kind: 'module',
      label: 'page.tsx',
      file: 'app/page.tsx',
      group: null,
      showOnApp: false
    }),
    node({
      id: 'fn:app/page.tsx::Page:0',
      kind: 'function',
      label: 'Page',
      file: 'app/page.tsx',
      parent: 'file:app/page.tsx',
      group: null,
      showOnApp: false
    }),
    node({
      id: 'fn:lib/greet.ts::greet:0',
      kind: 'function',
      label: 'greet',
      file: 'lib/greet.ts',
      parent: 'file:lib/greet.ts',
      group: null,
      showOnApp: false
    }),
    node({
      id: 'fn:app/page.tsx::lonely:0',
      kind: 'function',
      label: 'lonely',
      file: 'app/page.tsx',
      parent: 'file:app/page.tsx',
      group: null,
      showOnApp: false
    }),
    node({
      id: 'fn:cycle.ts::a:0',
      kind: 'function',
      label: 'a',
      file: 'cycle.ts',
      parent: 'file:app/page.tsx',
      group: null,
      showOnApp: false
    }),
    node({
      id: 'fn:cycle.ts::b:0',
      kind: 'function',
      label: 'b',
      file: 'cycle.ts',
      parent: 'file:app/page.tsx',
      group: null,
      showOnApp: false
    })
  ]
  const edges = [
    { kind: 'calls' as const, from: 'fn:app/page.tsx::Page:0', to: 'fn:lib/greet.ts::greet:0', label: '' },
    { kind: 'calls' as const, from: 'fn:cycle.ts::a:0', to: 'fn:cycle.ts::b:0', label: '' },
    { kind: 'calls' as const, from: 'fn:cycle.ts::b:0', to: 'fn:cycle.ts::a:0', label: '' }
  ]
  const graph: Graph = { nodes, edges, groups: [] }
  if (order === 'shuffled') {
    return { nodes: [...nodes].reverse(), edges: [...edges].reverse(), groups: [] }
  }
  return graph
}

function assertNoOverlap(positions: Record<string, [number, number]>): void {
  const ids = Object.keys(positions)
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const left = positions[ids[i] ?? '']
      const right = positions[ids[j] ?? '']
      expect(left).toBeDefined()
      expect(right).toBeDefined()
      if (left && right) {
        expect(cardsOverlap(left, right)).toBe(false)
      }
    }
  }
}

describe('defaultLayout', () => {
  it('places importing files from different folders beside the route', () => {
    const positions = defaultLayout(blogGraph(), { type: 'feature', cap: 'pages', key: 'blog' })
    const route = positions['route:/blog']
    const posts = positions['file:lib/posts.ts']
    const helpers = positions['file:app/blog/helpers.ts']
    expect(route).toBeDefined()
    expect(posts).toBeDefined()
    expect(helpers).toBeDefined()
    expect(posts?.[0]).toBeGreaterThan(route?.[0] ?? 0)
    expect(helpers?.[0]).toBeGreaterThan(posts?.[0] ?? 0)
    expect(positions['file:孤.ts']?.[1]).toBeGreaterThan(Math.max(route?.[1] ?? 0, posts?.[1] ?? 0, helpers?.[1] ?? 0))
    assertNoOverlap(positions)
  })

  it('keeps the route as the anchor when a layout wraps it', () => {
    const graph: Graph = {
      nodes: [
        node({
          id: 'layout:app/layout.tsx',
          kind: 'layout',
          label: 'layout /',
          file: 'app/layout.tsx',
          group: 'feat:pages:(root)'
        }),
        node({
          id: 'route:/',
          kind: 'route',
          label: '/',
          file: 'app/page.tsx',
          group: 'feat:pages:(root)'
        })
      ],
      edges: [{ kind: 'wraps', from: 'layout:app/layout.tsx', to: 'route:/', label: '' }],
      groups: [
        { id: 'cap:pages', kind: 'cap', label: 'Pages', parent: null },
        { id: 'feat:pages:(root)', kind: 'feat', label: '(root)', parent: 'cap:pages' }
      ]
    }
    const positions = defaultLayout(graph, { type: 'feature', cap: 'pages', key: '(root)' })
    expect(positions['route:/']?.[0]).toBe(0)
    expect(positions['layout:app/layout.tsx']?.[0]).toBeGreaterThan(positions['route:/']?.[0] ?? 0)
    assertNoOverlap(positions)
  })

  it('places a class above its methods on a file canvas', () => {
    const graph: Graph = {
      nodes: [
        node({
          id: 'file:app/cart.ts',
          kind: 'module',
          label: 'cart.ts',
          file: 'app/cart.ts',
          group: null,
          showOnApp: false
        }),
        node({
          id: 'class:app/cart.ts:Cart:0',
          kind: 'class',
          label: 'Cart',
          file: 'app/cart.ts',
          parent: 'file:app/cart.ts',
          group: null,
          showOnApp: false
        }),
        node({
          id: 'fn:app/cart.ts:Cart:add:0',
          kind: 'method',
          label: 'add',
          file: 'app/cart.ts',
          parent: 'class:app/cart.ts:Cart:0',
          group: null,
          showOnApp: false
        }),
        node({
          id: 'fn:app/cart.ts:Cart:clear:0',
          kind: 'method',
          label: 'clear',
          file: 'app/cart.ts',
          parent: 'class:app/cart.ts:Cart:0',
          group: null,
          showOnApp: false
        }),
        node({
          id: 'fn:app/cart.ts:Cart:recalc:0',
          kind: 'method',
          label: 'recalc',
          file: 'app/cart.ts',
          parent: 'class:app/cart.ts:Cart:0',
          group: null,
          showOnApp: false
        })
      ],
      edges: [
        { kind: 'contains', from: 'class:app/cart.ts:Cart:0', to: 'fn:app/cart.ts:Cart:add:0', label: '' },
        { kind: 'contains', from: 'class:app/cart.ts:Cart:0', to: 'fn:app/cart.ts:Cart:clear:0', label: '' },
        { kind: 'contains', from: 'class:app/cart.ts:Cart:0', to: 'fn:app/cart.ts:Cart:recalc:0', label: '' },
        { kind: 'calls', from: 'fn:app/cart.ts:Cart:add:0', to: 'fn:app/cart.ts:Cart:recalc:0', label: '' }
      ],
      groups: []
    }
    const focus = { type: 'file' as const, id: 'file:app/cart.ts' }
    const positions = defaultLayout(graph, focus)
    const cart = positions['class:app/cart.ts:Cart:0']
    expect(cart).toBeDefined()
    for (const id of [
      'fn:app/cart.ts:Cart:add:0',
      'fn:app/cart.ts:Cart:clear:0',
      'fn:app/cart.ts:Cart:recalc:0'
    ]) {
      expect(positions[id]?.[1]).toBeGreaterThan(cart?.[1] ?? 0)
    }
    expect(positions['fn:app/cart.ts:Cart:recalc:0']?.[1]).toBeGreaterThan(
      positions['fn:app/cart.ts:Cart:add:0']?.[1] ?? 0
    )
    assertNoOverlap(positions)
  })

  it('places callers above callees on a file canvas', () => {
    const positions = defaultLayout(callGraph(), { type: 'file', id: 'file:app/page.tsx' })
    expect(positions['fn:app/page.tsx::Page:0']?.[1]).toBeLessThan(
      positions['fn:lib/greet.ts::greet:0']?.[1] ?? 0
    )
    expect(positions['fn:cycle.ts::a:0']?.[1]).toBe(positions['fn:cycle.ts::b:0']?.[1])
    expect(positions['fn:app/page.tsx::lonely:0']?.[1]).toBeGreaterThan(
      positions['fn:lib/greet.ts::greet:0']?.[1] ?? 0
    )
    assertNoOverlap(positions)
  })

  it('returns the same defaults when nodes are shuffled, the locale changes, or cards were moved', () => {
    const focus = { type: 'feature' as const, cap: 'pages', key: 'blog' }
    const baseline = defaultLayout(blogGraph(), focus)
    const shuffled = defaultLayout(blogGraph('shuffled'), focus)
    expect(shuffled).toEqual(baseline)

    const fileFocus = { type: 'file' as const, id: 'file:app/page.tsx' }
    expect(defaultLayout(callGraph('shuffled'), fileFocus)).toEqual(defaultLayout(callGraph(), fileFocus))
    const symbolFocus = { type: 'symbol' as const, id: 'fn:app/page.tsx::Page:0' }
    expect(defaultLayout(callGraph('shuffled'), symbolFocus)).toEqual(
      defaultLayout(callGraph(), symbolFocus)
    )

    const locale = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function localeCompare(
      this: string
    ) {
      return this > 'zzz' ? -1 : 1
    })
    try {
      expect(defaultLayout(blogGraph(), focus)).toEqual(baseline)
    } finally {
      locale.mockRestore()
    }

    const scene = new Scene(blogGraph())
    scene.drill('cap:pages')
    scene.drill('feat:pages:blog')
    scene.ensureLayout()
    scene.commitDrag('route:/blog', [12, 48])
    scene.ensureLayout()
    const defaults = defaultLayout(blogGraph(), focus)
    expect(defaults).toEqual(baseline)
    expect(scene.positions['route:/blog']).toEqual([12, 48])
    expect(scene.positions['file:lib/posts.ts']).toEqual(baseline['file:lib/posts.ts'])
  })
})
