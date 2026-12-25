import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  ROOT_FEATURE,
  type Graph,
  type GraphGroup,
  type GraphNode
} from '../../../shared/graph'

const CAPS = [
  { key: 'pages', id: 'cap:pages', label: 'Pages' },
  { key: 'api', id: 'cap:api', label: 'API' },
  { key: 'shared', id: 'cap:shared', label: 'Shared' }
] as const

type CapKey = (typeof CAPS)[number]['key']

export function applyNextGroups(graph: Graph): Graph {
  const features = new Map<CapKey, Set<string>>()
  for (const cap of CAPS) {
    features.set(cap.key, new Set())
  }

  for (const node of graph.nodes) {
    const cap = nodeCap(node)
    if (!cap) {
      node.group = null
      continue
    }
    const key = featureKey(cap, node)
    node.group = `feat:${cap}:${key}`
    features.get(cap)?.add(key)
  }

  const groups: GraphGroup[] = []
  for (const cap of CAPS) {
    const keys = [...(features.get(cap.key) ?? [])].sort()
    if (keys.length === 0) {
      continue
    }
    groups.push({ id: cap.id, kind: 'cap', label: cap.label, parent: null })
    for (const key of keys) {
      groups.push({
        id: `feat:${cap.key}:${key}`,
        kind: 'feat',
        label: key,
        parent: cap.id
      })
    }
  }
  graph.groups = groups
  return graph
}

/**
 * Shared groups show only files that a page, layout or route imports. So such a group can leave the
 * graph while its files are still in the project, and come back with the next import.
 */
export function sharedGroupHasFiles(root: string, graph: Graph, id: string): boolean {
  if (id === 'cap:shared') {
    return graph.nodes.some((node) => node.kind === 'module' && node.file !== null)
  }
  const key = /^feat:shared:(.+)$/s.exec(id)?.[1]
  if (!key) {
    return false
  }
  try {
    const path = join(root, key)
    return !lstatSync(path).isDirectory() || readdirSync(path).length > 0
  } catch {
    return false
  }
}

function nodeCap(node: GraphNode): CapKey | undefined {
  if (node.kind === 'route' || node.kind === 'layout' || node.kind === 'convention' || node.kind === 'slot') {
    return 'pages'
  }
  if (node.kind === 'endpoint' || node.kind === 'middleware') {
    return 'api'
  }
  if (
    (node.kind === 'module' ||
      node.kind === 'content' ||
      node.kind === 'style' ||
      node.kind === 'config' ||
      node.kind === 'asset') &&
    node.showOnApp
  ) {
    return 'shared'
  }
  return undefined
}

function featureKey(cap: CapKey, node: GraphNode): string {
  if (cap === 'pages') {
    return pagesFeatureKey(node)
  }
  if (cap === 'api') {
    return apiFeatureKey(node)
  }
  return sharedFeatureKey(node)
}

function pagesFeatureKey(node: GraphNode): string {
  if (node.kind === 'route') {
    return urlSegments(node.label)[0] ?? ROOT_FEATURE
  }
  if (node.kind === 'layout' || node.kind === 'convention' || node.kind === 'slot') {
    return fileAppSegments(node.file)?.[0] ?? ROOT_FEATURE
  }
  return ROOT_FEATURE
}

function apiFeatureKey(node: GraphNode): string {
  if (node.kind === 'endpoint') {
    const segs = urlSegments(node.label)
    if (segs[0] === 'api') {
      return segs[1] ?? ROOT_FEATURE
    }
    return segs[0] ?? ROOT_FEATURE
  }
  return ROOT_FEATURE
}

function sharedFeatureKey(node: GraphNode): string {
  const file = node.file
  if (!file) {
    return ROOT_FEATURE
  }
  const first = file.split('/').find((seg) => seg.length > 0 && seg !== '.')
  return first ?? ROOT_FEATURE
}

function urlSegments(label: string): string[] {
  return label
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter((seg) => seg.length > 0)
}

function fileAppSegments(file: string | null): string[] | undefined {
  if (!file) {
    return undefined
  }
  const rest =
    file.startsWith('src/app/')
      ? file.slice('src/app/'.length)
      : file.startsWith('app/')
        ? file.slice('app/'.length)
        : file.startsWith('src/pages/')
          ? file.slice('src/pages/'.length)
          : file.startsWith('pages/')
            ? file.slice('pages/'.length)
            : undefined
  if (rest === undefined) {
    return undefined
  }
  const dir = rest.includes('/') ? rest.slice(0, rest.lastIndexOf('/')) : ''
  return dir
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.' && !isRouteGroup(seg))
}

function isRouteGroup(seg: string): boolean {
  return seg.startsWith('(') && seg.endsWith(')') && !seg.startsWith('(.')
}
