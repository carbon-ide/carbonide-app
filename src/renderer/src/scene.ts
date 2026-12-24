import {
  EMPTY_GRAPH,
  groupById,
  isFileLevel,
  isSymbol,
  nodeById,
  type Graph,
  type GraphEdge,
  type GraphGroup,
  type GraphNode,
  type LayoutPositions,
  type NodeKind
} from './graph'

export { ROOT_FEATURE } from './graph'

export type Focus =
  | { type: 'app' }
  | { type: 'cap'; cap: string }
  | { type: 'feature'; cap: string; key: string }
  | { type: 'file'; id: string }
  | { type: 'symbol'; id: string }

export type Crumb = {
  index: number
  label: string
}

export type GroupInfo = {
  id: string
  kind: 'cap' | 'feat'
  label: string
  leafCount: number
  snippet: string
}

export class Scene {
  graph: Graph
  stack: Focus[]
  positions: LayoutPositions
  canvases: Record<string, LayoutPositions>
  activeCanvas: string
  private nodeIdsBeforeReplace: Set<string> | null
  private userPlaced: Set<string>

  constructor(graph: Graph = EMPTY_GRAPH) {
    this.graph = graph
    this.stack = [{ type: 'app' }]
    this.positions = {}
    this.canvases = {}
    this.activeCanvas = 'app'
    this.nodeIdsBeforeReplace = null
    this.userPlaced = new Set()
  }

  focus(): Focus {
    return this.stack[this.stack.length - 1] ?? { type: 'app' }
  }

  replaceGraph(graph: Graph): void {
    this.nodeIdsBeforeReplace = new Set(this.graph.nodes.map((node) => node.id))
    this.graph = graph
    while (this.stack.length > 1 && !this.focusExists(this.focus())) {
      this.stack.pop()
    }
    this.activateCanvas(this.canvasKey())
  }

  canvasKey(): string {
    return this.stack
      .map((focus) => {
        if (focus.type === 'app') {
          return 'app'
        }
        if (focus.type === 'cap') {
          return `cap:${focus.cap}`
        }
        if (focus.type === 'feature') {
          return `feat:${focus.cap}:${focus.key}`
        }
        return focus.id
      })
      .join('/')
  }

  activateCanvas(key: string): void {
    if (key === this.activeCanvas) {
      return
    }
    this.canvases[this.activeCanvas] = { ...this.positions }
    this.activeCanvas = key
    this.positions = { ...(this.canvases[key] ?? {}) }
  }

  visibleIds(): string[] {
    const seen = new Set<string>()
    const ids: string[] = []
    for (const id of this.baseIds()) {
      if (!seen.has(id)) {
        seen.add(id)
        ids.push(id)
      }
    }
    return ids
  }

  visibleEdges(): GraphEdge[] {
    const focus = this.focus()
    const ids = new Set(this.visibleIds())
    return this.graph.edges.filter(
      (edge) => ids.has(edge.from) && ids.has(edge.to) && edgeMatches(focus, edge.kind)
    )
  }

  drill(id: string): void {
    const group = groupById(this.graph, id)
    if (group?.kind === 'cap') {
      const cap = capabilityKey(group)
      if (cap) {
        this.stack.push({ type: 'cap', cap })
        this.activateCanvas(this.canvasKey())
      }
      return
    }
    if (group?.kind === 'feat') {
      const feature = featureFocus(this.graph, group)
      if (feature) {
        this.stack.push({ type: 'feature', cap: feature.cap, key: feature.key })
        this.activateCanvas(this.canvasKey())
      }
      return
    }
    const node = nodeById(this.graph, id)
    if (!node) {
      return
    }
    if (isFileLevel(node.kind) && node.file) {
      const fileId = `file:${node.file}`
      if (nodeById(this.graph, fileId) || node.id === fileId) {
        this.stack.push({ type: 'file', id: fileId })
        this.activateCanvas(this.canvasKey())
      }
      return
    }
    if (isSymbol(node.kind)) {
      this.stack.push({ type: 'symbol', id })
      this.activateCanvas(this.canvasKey())
    }
  }

  jump(index: number): void {
    if (index >= 0 && index < this.stack.length) {
      this.stack = this.stack.slice(0, index + 1)
      this.activateCanvas(this.canvasKey())
    }
  }

  crumbs(): Crumb[] {
    return this.stack.map((focus, index) => ({
      index,
      label: this.crumbLabel(focus)
    }))
  }

  ensureLayout(): void {
    const ids = this.visibleIds()
    const currentIds = new Set(this.graph.nodes.map((node) => node.id))
    const focus = this.focus()
    if (focus.type === 'app' || focus.type === 'cap' || focus.type === 'feature') {
      this.ensureGroupLayout(ids, currentIds)
    } else {
      this.ensureKindLayout(ids, currentIds)
    }
    this.separateVisibleOverlaps(ids, currentIds)
    this.nodeIdsBeforeReplace = null
  }

  commitDrag(id: string, pos: [number, number]): void {
    this.positions[id] = pos
    this.userPlaced.add(id)
    this.canvases[this.activeCanvas] = { ...this.positions }
  }

  loadCanvases(canvases: Record<string, LayoutPositions>): void {
    this.canvases = {}
    this.userPlaced = new Set()
    for (const [key, positions] of Object.entries(canvases)) {
      this.canvases[key] = { ...positions }
    }
    const key = this.canvasKey()
    this.activeCanvas = key
    this.positions = { ...(this.canvases[key] ?? {}) }
  }

  snapshotCanvases(): Record<string, LayoutPositions> {
    return {
      ...this.canvases,
      [this.activeCanvas]: { ...this.positions }
    }
  }

  groupInfo(id: string): GroupInfo | undefined {
    const group = groupById(this.graph, id)
    if (!group) {
      return undefined
    }
    if (group.kind === 'cap') {
      const cap = capabilityKey(group)
      if (!cap) {
        return undefined
      }
      return {
        id,
        kind: 'cap',
        label: group.label,
        leafCount: this.capMembers(cap).length,
        snippet: cap
      }
    }
    const feature = featureFocus(this.graph, group)
    if (!feature) {
      return undefined
    }
    return {
      id,
      kind: 'feat',
      label: group.label,
      leafCount: this.featureLeaves(feature.cap, feature.key).length,
      snippet: `${feature.cap}/${feature.key}`
    }
  }

  node(id: string): GraphNode | undefined {
    return nodeById(this.graph, id)
  }

  private crumbLabel(focus: Focus): string {
    if (focus.type === 'app') {
      return 'App'
    }
    if (focus.type === 'cap') {
      return groupById(this.graph, `cap:${focus.cap}`)?.label ?? focus.cap
    }
    if (focus.type === 'feature') {
      return groupById(this.graph, `feat:${focus.cap}:${focus.key}`)?.label ?? focus.key
    }
    return nodeById(this.graph, focus.id)?.label ?? focus.id
  }

  private baseIds(): string[] {
    const focus = this.focus()
    if (focus.type === 'app') {
      return this.capIds()
    }
    if (focus.type === 'cap') {
      return this.featureIds(focus.cap)
    }
    if (focus.type === 'feature') {
      return this.featureLeaves(focus.cap, focus.key)
    }
    if (focus.type === 'file') {
      return this.fileSymbols(focus.id)
    }
    return this.symbolNeighbours(focus.id)
  }

  private capIds(): string[] {
    return this.graph.groups
      .filter((group) => group.kind === 'cap')
      .map((group) => capabilityKey(group))
      .filter((cap): cap is string => cap !== undefined && this.capMembers(cap).length > 0)
      .map((cap) => `cap:${cap}`)
  }

  private featureIds(cap: string): string[] {
    const parent = `cap:${cap}`
    return this.graph.groups
      .filter((group) => group.kind === 'feat' && group.parent === parent)
      .map((group) => featureFocus(this.graph, group))
      .filter((feature): feature is { cap: string; key: string } => {
        return feature !== undefined && this.featureLeaves(feature.cap, feature.key).length > 0
      })
      .sort((left, right) => left.key.localeCompare(right.key))
      .map((feature) => `feat:${feature.cap}:${feature.key}`)
  }

  private featureLeaves(cap: string, key: string): string[] {
    const groupId = `feat:${cap}:${key}`
    return this.graph.nodes
      .filter((node) => node.group === groupId)
      .map((node) => node.id)
      .sort()
  }

  private capMembers(cap: string): GraphNode[] {
    const featureIds = new Set(
      this.graph.groups
        .filter((group) => group.kind === 'feat' && group.parent === `cap:${cap}`)
        .map((group) => group.id)
    )
    return this.graph.nodes.filter((node) => node.group !== null && featureIds.has(node.group))
  }

  private fileSymbols(fileId: string): string[] {
    const ids: string[] = []
    for (const node of this.graph.nodes) {
      if (node.parent === fileId && (node.kind === 'function' || node.kind === 'class')) {
        ids.push(node.id)
      }
      if (node.kind === 'method' && node.parent) {
        const parent = nodeById(this.graph, node.parent)
        if (parent?.parent === fileId) {
          ids.push(node.id)
        }
      }
    }
    const extra: string[] = []
    for (const edge of this.graph.edges) {
      if (edge.kind !== 'calls') {
        continue
      }
      if (ids.includes(edge.from) && !ids.includes(edge.to)) {
        extra.push(edge.to)
      }
    }
    return [...ids, ...extra]
  }

  private symbolNeighbours(id: string): string[] {
    const ids = [id]
    for (const edge of this.graph.edges) {
      if (edge.kind !== 'calls') {
        continue
      }
      if (edge.from === id && !ids.includes(edge.to)) {
        ids.push(edge.to)
      }
      if (edge.to === id && !ids.includes(edge.from)) {
        ids.push(edge.from)
      }
    }
    const node = nodeById(this.graph, id)
    if (node?.kind === 'class') {
      for (const child of this.graph.nodes) {
        if (child.parent === id && child.kind === 'method' && !ids.includes(child.id)) {
          ids.push(child.id)
        }
      }
    }
    return ids
  }

  private focusExists(focus: Focus): boolean {
    if (focus.type === 'app') {
      return true
    }
    if (focus.type === 'cap') {
      return this.capMembers(focus.cap).length > 0
    }
    if (focus.type === 'feature') {
      return this.featureLeaves(focus.cap, focus.key).length > 0
    }
    return Boolean(nodeById(this.graph, focus.id))
  }

  private ensureGroupLayout(ids: string[], currentIds: Set<string>): void {
    const groups = ids.filter((id) => isGroupId(id)).sort()
    const leaves = ids
      .filter((id) => !isGroupId(id))
      .sort((left, right) => {
        const la = nodeById(this.graph, left)?.label ?? left
        const lb = nodeById(this.graph, right)?.label ?? right
        return la.localeCompare(lb)
      })

    for (const id of [...groups, ...leaves]) {
      if (this.positions[id]) {
        continue
      }
      this.placeGroupCard(id, currentIds)
    }
  }

  private ensureKindLayout(ids: string[], currentIds: Set<string>): void {
    for (const id of ids) {
      if (this.positions[id]) {
        continue
      }
      this.placeKindCard(id, currentIds)
    }
  }

  private placeGroupCard(id: string, currentIds: Set<string>): void {
    const column = isGroupId(id) ? 0 : 1
    const row = this.freeRow(column * 320, 130, currentIds)
    this.positions[id] = [column * 320, row * 130]
  }

  private placeKindCard(id: string, currentIds: Set<string>): void {
    const node = nodeById(this.graph, id)
    if (!node) {
      return
    }
    const column = kindColumn(node.kind)
    const row = this.freeRow(column * 300, 130, currentIds)
    this.positions[id] = [column * 300, row * 130]
  }

  private separateVisibleOverlaps(ids: string[], currentIds: Set<string>): void {
    const returning = new Set(
      ids.filter((id) => {
        if (!this.positions[id] || isGroupId(id) || !this.nodeIdsBeforeReplace) {
          return false
        }
        return this.nodeIdsBeforeReplace.size > 0 && !this.nodeIdsBeforeReplace.has(id)
      })
    )
    const focus = this.focus()
    const groupCanvas = focus.type === 'app' || focus.type === 'cap' || focus.type === 'feature'
    let moved = true
    let guard = 0
    while (moved && guard < ids.length * ids.length + 2) {
      moved = false
      guard += 1
      for (let left = 0; left < ids.length; left += 1) {
        const a = ids[left]
        if (!a) {
          continue
        }
        for (let right = left + 1; right < ids.length; right += 1) {
          const b = ids[right]
          if (!b) {
            continue
          }
          const pa = this.positions[a]
          const pb = this.positions[b]
          if (!pa || !pb || !cardsOverlap(pa, pb)) {
            continue
          }
          const victim = this.overlapVictim(a, b, returning, ids)
          delete this.positions[victim]
          if (groupCanvas) {
            this.placeGroupCard(victim, currentIds)
          } else {
            this.placeKindCard(victim, currentIds)
          }
          moved = true
        }
      }
    }
  }

  private overlapVictim(a: string, b: string, returning: Set<string>, ids: string[]): string {
    const aDragged = this.userPlaced.has(a)
    const bDragged = this.userPlaced.has(b)
    if (aDragged !== bDragged) {
      return aDragged ? b : a
    }
    const aReturning = returning.has(a)
    const bReturning = returning.has(b)
    if (aReturning !== bReturning) {
      return aReturning ? b : a
    }
    return ids.indexOf(a) > ids.indexOf(b) ? a : b
  }

  private freeRow(columnX: number, step: number, currentIds: Set<string>): number {
    let row = 0
    while (this.overlapsCard(columnX, row * step, currentIds)) {
      row += 1
    }
    return row
  }

  private overlapsCard(x: number, y: number, currentIds: Set<string>): boolean {
    for (const [id, pos] of Object.entries(this.positions)) {
      if (!isGroupId(id) && !currentIds.has(id)) {
        continue
      }
      if (cardsOverlap([x, y], pos)) {
        return true
      }
    }
    return false
  }
}

function cardsOverlap(left: [number, number], right: [number, number]): boolean {
  const width = 200
  const height = 92
  return (
    left[0] < right[0] + width &&
    left[0] + width > right[0] &&
    left[1] < right[1] + height &&
    left[1] + height > right[1]
  )
}

export function isGroupId(id: string): boolean {
  return id.startsWith('cap:') || id.startsWith('feat:')
}

function capabilityKey(group: GraphGroup): string | undefined {
  if (group.kind !== 'cap' || !group.id.startsWith('cap:') || group.id.length <= 4) {
    return undefined
  }
  return group.id.slice(4)
}

function featureFocus(graph: Graph, group: GraphGroup): { cap: string; key: string } | undefined {
  if (group.kind !== 'feat' || !group.parent) {
    return undefined
  }
  const parent = groupById(graph, group.parent)
  const cap = parent ? capabilityKey(parent) : undefined
  if (!cap) {
    return undefined
  }
  const prefix = `feat:${cap}:`
  if (!group.id.startsWith(prefix) || group.id.length <= prefix.length) {
    return undefined
  }
  return { cap, key: group.id.slice(prefix.length) }
}

function edgeMatches(focus: Focus, kind: GraphEdge['kind']): boolean {
  if (focus.type === 'app' || focus.type === 'cap' || focus.type === 'feature') {
    return kind === 'wraps' || kind === 'imports'
  }
  if (focus.type === 'file') {
    return kind === 'calls' || kind === 'contains'
  }
  return kind === 'calls' || kind === 'contains'
}

function kindColumn(kind: NodeKind): number {
  if (kind === 'layout') {
    return 0
  }
  if (
    kind === 'route' ||
    kind === 'endpoint' ||
    kind === 'slot' ||
    kind === 'convention' ||
    kind === 'middleware'
  ) {
    return 1
  }
  if (kind === 'module' || kind === 'content') {
    return 2
  }
  if (kind === 'style' || kind === 'asset') {
    return 3
  }
  if (kind === 'config') {
    return 4
  }
  return 5
}
