import {
  groupById,
  nodeById,
  type Graph,
  type GraphEdge,
  type GraphNode
} from './graph'
export type Focus =
  | { type: 'app' }
  | { type: 'cap'; cap: string }
  | { type: 'feature'; cap: string; key: string }
  | { type: 'file'; id: string }
  | { type: 'symbol'; id: string }

export const CARD_WIDTH = 200
export const CARD_HEIGHT = 92
export const ROW_GAP = 130
export const GROUP_COLUMN_GAP = 320
export const KIND_COLUMN_GAP = 300

export function defaultLayout(graph: Graph, focus: Focus): Record<string, [number, number]> {
  const ids = visibleIds(graph, focus)
  if (focus.type === 'file' || focus.type === 'symbol') {
    return layoutCalls(graph, ids)
  }
  if (focus.type === 'feature') {
    return layoutImports(graph, ids)
  }
  return layoutFixedColumn(graph, ids)
}

export function visibleIds(graph: Graph, focus: Focus): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const id of baseIds(graph, focus)) {
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  return ids
}

export function visibleEdges(graph: Graph, focus: Focus): GraphEdge[] {
  const ids = new Set(visibleIds(graph, focus))
  return graph.edges.filter(
    (edge) => ids.has(edge.from) && ids.has(edge.to) && edgeMatches(focus, edge.kind)
  )
}

export function plainCompare(left: string, right: string): number {
  if (left < right) {
    return -1
  }
  if (left > right) {
    return 1
  }
  return 0
}

export function compareLabelThenId(graph: Graph, left: string, right: string): number {
  const byLabel = plainCompare(labelOf(graph, left), labelOf(graph, right))
  if (byLabel !== 0) {
    return byLabel
  }
  return plainCompare(left, right)
}

function layoutFixedColumn(graph: Graph, ids: string[]): Record<string, [number, number]> {
  const ordered = [...ids].sort((left, right) => compareLabelThenId(graph, left, right))
  const positions: Record<string, [number, number]> = {}
  ordered.forEach((id, index) => {
    positions[id] = [0, index * ROW_GAP]
  })
  return positions
}

function layoutImports(graph: Graph, ids: string[]): Record<string, [number, number]> {
  const idSet = new Set(ids)
  const neighbours = new Map<string, Set<string>>()
  for (const id of ids) {
    neighbours.set(id, new Set())
  }
  for (const edge of graph.edges) {
    if (edge.kind !== 'imports' && edge.kind !== 'wraps') {
      continue
    }
    if (!idSet.has(edge.from) || !idSet.has(edge.to) || edge.from === edge.to) {
      continue
    }
    neighbours.get(edge.from)?.add(edge.to)
    neighbours.get(edge.to)?.add(edge.from)
  }

  const remaining = new Set(ids)
  const connected: string[][] = []
  const isolated: string[] = []
  const seeds = [...ids].sort((left, right) => compareLabelThenId(graph, left, right))
  for (const seed of seeds) {
    if (!remaining.has(seed)) {
      continue
    }
    const component = collectComponent(seed, neighbours, remaining)
    if (component.length === 1 && (neighbours.get(seed)?.size ?? 0) === 0) {
      isolated.push(seed)
    } else {
      connected.push(component)
    }
  }

  connected.sort((left, right) => {
    const a = anchorOf(graph, left)
    const b = anchorOf(graph, right)
    return compareLabelThenId(graph, a, b)
  })
  isolated.sort((left, right) => compareLabelThenId(graph, left, right))

  const positions: Record<string, [number, number]> = {}
  let originY = 0
  for (const component of connected) {
    const placed = placeImportComponent(graph, component, neighbours, originY)
    originY = placed.nextY
    Object.assign(positions, placed.positions)
  }
  isolated.forEach((id, index) => {
    positions[id] = [0, originY + index * ROW_GAP]
  })
  return positions
}

function placeImportComponent(
  graph: Graph,
  component: string[],
  neighbours: Map<string, Set<string>>,
  originY: number
): { positions: Record<string, [number, number]>; nextY: number } {
  const start = anchorOf(graph, component)
  const depth = new Map<string, number>()
  const queue = [start]
  depth.set(start, 0)
  while (queue.length > 0) {
    const current = queue.shift()
    if (!current) {
      break
    }
    const nextDepth = (depth.get(current) ?? 0) + 1
    const next = [...(neighbours.get(current) ?? [])].sort((left, right) =>
      compareLabelThenId(graph, left, right)
    )
    for (const id of next) {
      if (depth.has(id)) {
        continue
      }
      depth.set(id, nextDepth)
      queue.push(id)
    }
  }
  for (const id of component) {
    if (!depth.has(id)) {
      depth.set(id, 0)
    }
  }

  const layers = new Map<number, string[]>()
  for (const id of component) {
    const layer = depth.get(id) ?? 0
    const list = layers.get(layer) ?? []
    list.push(id)
    layers.set(layer, list)
  }

  const positions: Record<string, [number, number]> = {}
  let maxRows = 1
  for (const [layer, layerIds] of [...layers.entries()].sort((left, right) => left[0] - right[0])) {
    layerIds.sort((left, right) => compareLabelThenId(graph, left, right))
    maxRows = Math.max(maxRows, layerIds.length)
    layerIds.forEach((id, index) => {
      positions[id] = [layer * GROUP_COLUMN_GAP, originY + index * ROW_GAP]
    })
  }
  return { positions, nextY: originY + maxRows * ROW_GAP }
}

function layoutCalls(graph: Graph, ids: string[]): Record<string, [number, number]> {
  const idSet = new Set(ids)
  const outgoing = new Map<string, string[]>()
  const incoming = new Map<string, number>()
  for (const id of ids) {
    outgoing.set(id, [])
    incoming.set(id, 0)
  }
  for (const edge of graph.edges) {
    if (edge.kind !== 'calls' && edge.kind !== 'contains') {
      continue
    }
    if (!idSet.has(edge.from) || !idSet.has(edge.to) || edge.from === edge.to) {
      continue
    }
    outgoing.get(edge.from)?.push(edge.to)
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1)
  }

  const connected = new Set<string>()
  for (const id of ids) {
    if ((outgoing.get(id)?.length ?? 0) > 0 || (incoming.get(id) ?? 0) > 0) {
      connected.add(id)
    }
  }
  const isolated = ids
    .filter((id) => !connected.has(id))
    .sort((left, right) => compareLabelThenId(graph, left, right))

  const ranks = callRanks(graph, [...connected], outgoing)
  const byRank = new Map<number, string[]>()
  for (const id of connected) {
    const rank = ranks.get(id) ?? 0
    const list = byRank.get(rank) ?? []
    list.push(id)
    byRank.set(rank, list)
  }

  const positions: Record<string, [number, number]> = {}
  let maxRank = -1
  for (const [rank, rankIds] of [...byRank.entries()].sort((left, right) => left[0] - right[0])) {
    rankIds.sort((left, right) => compareLabelThenId(graph, left, right))
    maxRank = Math.max(maxRank, rank)
    rankIds.forEach((id, index) => {
      positions[id] = [index * KIND_COLUMN_GAP, rank * ROW_GAP]
    })
  }
  const isolatedY = (maxRank + 1) * ROW_GAP
  isolated.forEach((id, index) => {
    positions[id] = [index * KIND_COLUMN_GAP, maxRank < 0 ? index * ROW_GAP : isolatedY]
  })
  if (connected.size === 0) {
    isolated.forEach((id, index) => {
      positions[id] = [0, index * ROW_GAP]
    })
  }
  return positions
}

function callRanks(
  graph: Graph,
  ids: string[],
  outgoing: Map<string, string[]>
): Map<string, number> {
  const sccs = stronglyConnected(graph, ids, outgoing)
  const sccOf = new Map<string, number>()
  sccs.forEach((component, index) => {
    for (const id of component) {
      sccOf.set(id, index)
    }
  })
  const sccOutgoing = sccs.map(() => new Set<number>())
  const sccIncoming = sccs.map(() => 0)
  for (const from of ids) {
    const fromScc = sccOf.get(from)
    if (fromScc === undefined) {
      continue
    }
    for (const to of outgoing.get(from) ?? []) {
      const toScc = sccOf.get(to)
      if (toScc === undefined || toScc === fromScc || sccOutgoing[fromScc]?.has(toScc)) {
        continue
      }
      sccOutgoing[fromScc]?.add(toScc)
      sccIncoming[toScc] = (sccIncoming[toScc] ?? 0) + 1
    }
  }

  const sccRank = sccs.map(() => 0)
  const ready = sccs
    .map((_, index) => index)
    .filter((index) => (sccIncoming[index] ?? 0) === 0)
    .sort((left, right) => compareScc(graph, sccs, left, right))
  const pending = [...sccIncoming]
  while (ready.length > 0) {
    const current = ready.shift()
    if (current === undefined) {
      break
    }
    const next = [...(sccOutgoing[current] ?? [])].sort((left, right) =>
      compareScc(graph, sccs, left, right)
    )
    for (const target of next) {
      sccRank[target] = Math.max(sccRank[target] ?? 0, (sccRank[current] ?? 0) + 1)
      pending[target] = (pending[target] ?? 1) - 1
      if (pending[target] === 0) {
        ready.push(target)
        ready.sort((left, right) => compareScc(graph, sccs, left, right))
      }
    }
  }

  const ranks = new Map<string, number>()
  for (const id of ids) {
    ranks.set(id, sccRank[sccOf.get(id) ?? 0] ?? 0)
  }
  return ranks
}

function stronglyConnected(
  graph: Graph,
  ids: string[],
  outgoing: Map<string, string[]>
): string[][] {
  const ordered = [...ids].sort((left, right) => compareLabelThenId(graph, left, right))
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const components: string[][] = []
  let nextIndex = 0

  const visit = (id: string): void => {
    index.set(id, nextIndex)
    low.set(id, nextIndex)
    nextIndex += 1
    stack.push(id)
    onStack.add(id)
    const next = [...(outgoing.get(id) ?? [])].sort((left, right) =>
      compareLabelThenId(graph, left, right)
    )
    for (const target of next) {
      if (!index.has(target)) {
        visit(target)
        low.set(id, Math.min(low.get(id) ?? 0, low.get(target) ?? 0))
      } else if (onStack.has(target)) {
        low.set(id, Math.min(low.get(id) ?? 0, index.get(target) ?? 0))
      }
    }
    if ((low.get(id) ?? 0) === (index.get(id) ?? 0)) {
      const component: string[] = []
      while (stack.length > 0) {
        const item = stack.pop()
        if (!item) {
          break
        }
        onStack.delete(item)
        component.push(item)
        if (item === id) {
          break
        }
      }
      component.sort((left, right) => compareLabelThenId(graph, left, right))
      components.push(component)
    }
  }

  for (const id of ordered) {
    if (!index.has(id)) {
      visit(id)
    }
  }
  return components
}

function compareScc(graph: Graph, sccs: string[][], left: number, right: number): number {
  const a = sccs[left]?.[0] ?? ''
  const b = sccs[right]?.[0] ?? ''
  return compareLabelThenId(graph, a, b)
}

function collectComponent(
  seed: string,
  neighbours: Map<string, Set<string>>,
  remaining: Set<string>
): string[] {
  const component: string[] = []
  const queue = [seed]
  remaining.delete(seed)
  while (queue.length > 0) {
    const current = queue.shift()
    if (!current) {
      break
    }
    component.push(current)
    const next = [...(neighbours.get(current) ?? [])].sort(plainCompare)
    for (const id of next) {
      if (!remaining.has(id)) {
        continue
      }
      remaining.delete(id)
      queue.push(id)
    }
  }
  return component
}

function anchorOf(graph: Graph, ids: string[]): string {
  const ranked = [...ids].sort((left, right) => {
    const byKind = anchorRank(graph, left) - anchorRank(graph, right)
    if (byKind !== 0) {
      return byKind
    }
    return compareLabelThenId(graph, left, right)
  })
  return ranked[0] ?? ids[0] ?? ''
}

function anchorRank(graph: Graph, id: string): number {
  const kind = nodeById(graph, id)?.kind
  if (kind === 'route') {
    return 0
  }
  if (kind === 'endpoint') {
    return 1
  }
  if (kind === 'layout') {
    return 2
  }
  return 3
}

function labelOf(graph: Graph, id: string): string {
  return groupById(graph, id)?.label ?? nodeById(graph, id)?.label ?? id
}

function baseIds(graph: Graph, focus: Focus): string[] {
  if (focus.type === 'app') {
    return capIds(graph)
  }
  if (focus.type === 'cap') {
    return featureIds(graph, focus.cap)
  }
  if (focus.type === 'feature') {
    return featureLeaves(graph, focus.cap, focus.key)
  }
  if (focus.type === 'file') {
    return fileSymbols(graph, focus.id)
  }
  return symbolNeighbours(graph, focus.id)
}

function capIds(graph: Graph): string[] {
  return graph.groups
    .filter((group) => group.kind === 'cap')
    .map((group) => capabilityKey(group.id))
    .filter((cap): cap is string => cap !== undefined && capMembers(graph, cap).length > 0)
    .map((cap) => `cap:${cap}`)
    .sort(plainCompare)
}

function featureIds(graph: Graph, cap: string): string[] {
  const parent = `cap:${cap}`
  return graph.groups
    .filter((group) => group.kind === 'feat' && group.parent === parent)
    .map((group) => featureFocus(graph, group.id, group.parent))
    .filter((feature): feature is { cap: string; key: string } => {
      return feature !== undefined && featureLeaves(graph, feature.cap, feature.key).length > 0
    })
    .map((feature) => `feat:${feature.cap}:${feature.key}`)
    .sort(plainCompare)
}

function featureLeaves(graph: Graph, cap: string, key: string): string[] {
  const groupId = `feat:${cap}:${key}`
  return graph.nodes
    .filter((node) => node.group === groupId)
    .map((node) => node.id)
    .sort(plainCompare)
}

function capMembers(graph: Graph, cap: string): GraphNode[] {
  const featureIdsForCap = new Set(
    graph.groups
      .filter((group) => group.kind === 'feat' && group.parent === `cap:${cap}`)
      .map((group) => group.id)
  )
  return graph.nodes.filter((node) => node.group !== null && featureIdsForCap.has(node.group))
}

function fileSymbols(graph: Graph, fileId: string): string[] {
  const ids: string[] = []
  for (const node of graph.nodes) {
    if (node.parent === fileId && (node.kind === 'function' || node.kind === 'class')) {
      ids.push(node.id)
    }
    if (node.kind === 'method' && node.parent) {
      const parent = nodeById(graph, node.parent)
      if (parent?.parent === fileId) {
        ids.push(node.id)
      }
    }
  }
  const extra: string[] = []
  for (const edge of graph.edges) {
    if (edge.kind !== 'calls') {
      continue
    }
    if (ids.includes(edge.from) && !ids.includes(edge.to)) {
      extra.push(edge.to)
    }
  }
  return [...new Set([...ids, ...extra])].sort(plainCompare)
}

function symbolNeighbours(graph: Graph, id: string): string[] {
  const ids = [id]
  for (const edge of graph.edges) {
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
  const node = nodeById(graph, id)
  if (node?.kind === 'class') {
    for (const child of graph.nodes) {
      if (child.parent === id && child.kind === 'method' && !ids.includes(child.id)) {
        ids.push(child.id)
      }
    }
  }
  return ids.sort(plainCompare)
}

function capabilityKey(id: string): string | undefined {
  if (!id.startsWith('cap:') || id.length <= 4) {
    return undefined
  }
  return id.slice(4)
}

function featureFocus(
  graph: Graph,
  id: string,
  parentId: string | null
): { cap: string; key: string } | undefined {
  if (!parentId) {
    return undefined
  }
  const parent = groupById(graph, parentId)
  const cap = parent ? capabilityKey(parent.id) : undefined
  if (!cap) {
    return undefined
  }
  const prefix = `feat:${cap}:`
  if (!id.startsWith(prefix) || id.length <= prefix.length) {
    return undefined
  }
  return { cap, key: id.slice(prefix.length) }
}

function edgeMatches(focus: Focus, kind: GraphEdge['kind']): boolean {
  if (focus.type === 'app' || focus.type === 'cap' || focus.type === 'feature') {
    return kind === 'wraps' || kind === 'imports'
  }
  return kind === 'calls' || kind === 'contains'
}

export function isGroupId(id: string): boolean {
  return id.startsWith('cap:') || id.startsWith('feat:')
}

export function cardsOverlap(left: [number, number], right: [number, number]): boolean {
  return (
    left[0] < right[0] + CARD_WIDTH &&
    left[0] + CARD_WIDTH > right[0] &&
    left[1] < right[1] + CARD_HEIGHT &&
    left[1] + CARD_HEIGHT > right[1]
  )
}
