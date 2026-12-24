export const NODE_KINDS = [
  'route',
  'layout',
  'endpoint',
  'middleware',
  'slot',
  'convention',
  'module',
  'content',
  'function',
  'class',
  'method',
  'style',
  'config',
  'asset'
] as const

export type NodeKind = (typeof NODE_KINDS)[number]

export const EDGE_KINDS = ['wraps', 'imports', 'calls', 'styles', 'contains'] as const

export type EdgeKind = (typeof EDGE_KINDS)[number]

/**
 * Node ids come from paths, URLs, and names. They do not include the project root.
 *
 * - Files: `file:<path>`, `content:<path>`, `style:<path>`, `asset:<path>`, `config:<path>`
 * - App and Pages Router: `route:<url>`, `endpoint:<url>`, `layout:<path>`, `slot:<path>`,
 *   `conv:<path>`, `middleware:<path>`
 * - Symbols: `class:<path>:<name>:<index>`, `fn:<path>:<class>:<name>:<index>`
 *
 * Repeated names in one file are numbered by position, starting at 0. Methods use the
 * class name; free functions use an empty class segment.
 *
 * When two files claim the same URL, the first path in sorted inventory order is kept.
 */
export type GraphNode = {
  id: string
  kind: NodeKind
  role: string
  label: string
  file: string | null
  snippet: string
  badges: string[]
  parent: string | null
  showOnApp: boolean
}

export type GraphEdge = {
  kind: EdgeKind
  from: string
  to: string
  label: string
}

export type Graph = {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

export type GraphSnapshot = {
  root: string
  generation: number
  hostId: string
  graph: Graph
  unreadable: string[]
}

export type LayoutPositions = Record<string, [number, number]>

export type LayoutFile = {
  version: number
  canvases: Record<string, LayoutPositions>
}

export const LAYOUT_VERSION = 3

export const EMPTY_GRAPH: Graph = { nodes: [], edges: [] }

export function isNodeKind(value: unknown): value is NodeKind {
  return typeof value === 'string' && (NODE_KINDS as readonly string[]).includes(value)
}

export function isEdgeKind(value: unknown): value is EdgeKind {
  return typeof value === 'string' && (EDGE_KINDS as readonly string[]).includes(value)
}

export function isGraphNode(value: unknown): value is GraphNode {
  if (!value || typeof value !== 'object') {
    return false
  }
  const node = value as GraphNode
  return (
    typeof node.id === 'string' &&
    node.id.length > 0 &&
    isNodeKind(node.kind) &&
    typeof node.role === 'string' &&
    typeof node.label === 'string' &&
    (node.file === null || typeof node.file === 'string') &&
    typeof node.snippet === 'string' &&
    Array.isArray(node.badges) &&
    node.badges.every((badge) => typeof badge === 'string') &&
    (node.parent === null || typeof node.parent === 'string') &&
    typeof node.showOnApp === 'boolean'
  )
}

export function isGraphEdge(value: unknown): value is GraphEdge {
  if (!value || typeof value !== 'object') {
    return false
  }
  const edge = value as GraphEdge
  return (
    isEdgeKind(edge.kind) &&
    typeof edge.from === 'string' &&
    typeof edge.to === 'string' &&
    typeof edge.label === 'string'
  )
}

export function isGraph(value: unknown): value is Graph {
  if (!value || typeof value !== 'object') {
    return false
  }
  const graph = value as Graph
  return (
    Array.isArray(graph.nodes) &&
    graph.nodes.every(isGraphNode) &&
    Array.isArray(graph.edges) &&
    graph.edges.every(isGraphEdge)
  )
}

export function isGraphSnapshot(value: unknown): value is GraphSnapshot {
  if (!value || typeof value !== 'object') {
    return false
  }
  const snapshot = value as GraphSnapshot
  return (
    typeof snapshot.root === 'string' &&
    snapshot.root.length > 0 &&
    typeof snapshot.generation === 'number' &&
    Number.isInteger(snapshot.generation) &&
    snapshot.generation >= 0 &&
    typeof snapshot.hostId === 'string' &&
    snapshot.hostId.length > 0 &&
    isGraph(snapshot.graph) &&
    Array.isArray(snapshot.unreadable) &&
    snapshot.unreadable.every((path) => typeof path === 'string')
  )
}

export function isLayoutPositions(value: unknown): value is LayoutPositions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  return Object.values(value as LayoutPositions).every(
    (pos) =>
      Array.isArray(pos) &&
      pos.length === 2 &&
      typeof pos[0] === 'number' &&
      Number.isFinite(pos[0]) &&
      typeof pos[1] === 'number' &&
      Number.isFinite(pos[1])
  )
}

export function nodeById(graph: Graph, id: string): GraphNode | undefined {
  return graph.nodes.find((node) => node.id === id)
}

export function isFileLevel(kind: NodeKind): boolean {
  return (
    kind === 'route' ||
    kind === 'layout' ||
    kind === 'endpoint' ||
    kind === 'middleware' ||
    kind === 'slot' ||
    kind === 'convention' ||
    kind === 'module' ||
    kind === 'content' ||
    kind === 'style' ||
    kind === 'config' ||
    kind === 'asset'
  )
}

export function isSymbol(kind: NodeKind): boolean {
  return kind === 'function' || kind === 'method' || kind === 'class'
}
