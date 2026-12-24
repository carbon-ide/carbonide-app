import { describe, expect, it } from 'vitest'
import { EMPTY_GRAPH, isGraph, type Graph, type GraphNode } from './graph'

function node(partial: Partial<GraphNode> & Pick<GraphNode, 'id' | 'kind' | 'label'>): GraphNode {
  return {
    role: '',
    file: null,
    snippet: '',
    badges: [],
    parent: null,
    showOnApp: true,
    group: null,
    ...partial
  }
}

function validGraph(): Graph {
  return {
    nodes: [
      node({
        id: 'route:/',
        kind: 'route',
        label: '/',
        file: 'app/page.tsx',
        group: 'feat:pages:(root)'
      })
    ],
    edges: [],
    groups: [
      { id: 'cap:pages', kind: 'cap', label: 'Pages', parent: null },
      { id: 'feat:pages:(root)', kind: 'feat', label: '(root)', parent: 'cap:pages' }
    ]
  }
}

describe('isGraph', () => {
  it('accepts an empty graph and a graph with groups', () => {
    expect(isGraph(EMPTY_GRAPH)).toBe(true)
    expect(isGraph(validGraph())).toBe(true)
  })

  it('rejects a graph whose node points at a missing group', () => {
    const graph = validGraph()
    const home = graph.nodes[0]
    if (!home) {
      throw new Error('missing home node')
    }
    home.group = 'feat:pages:missing'
    expect(isGraph(graph)).toBe(false)
  })

  it('rejects a feature whose parent capability is missing', () => {
    const graph = validGraph()
    graph.groups = [{ id: 'feat:pages:(root)', kind: 'feat', label: '(root)', parent: 'cap:pages' }]
    expect(isGraph(graph)).toBe(false)
  })

  it('rejects a graph that omits groups', () => {
    expect(isGraph({ nodes: [], edges: [] })).toBe(false)
  })
})
