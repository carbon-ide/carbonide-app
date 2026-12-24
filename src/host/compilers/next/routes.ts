import type { NodeKind } from '../../../shared/graph'

export type Structural = {
  kind: NodeKind
  id: string
  label: string
  file: string
  dir: string
  layout: boolean
}

export function structuralNodes(files: string[]): Structural[] {
  const out: Structural[] = []
  const appRoot = findAppRoot(files)
  if (appRoot) {
    for (const file of files) {
      const node = classifyApp(appRoot, file)
      if (node) {
        out.push(node)
      }
    }
  }
  const pagesRoot = findPagesRoot(files)
  if (pagesRoot) {
    for (const file of files) {
      const node = classifyPages(pagesRoot, file)
      if (node) {
        out.push(node)
      }
    }
  }
  for (const file of files) {
    if (isMiddleware(file)) {
      out.push({
        kind: 'middleware',
        id: `middleware:${file}`,
        label: interceptionLabel(file),
        file,
        dir: parentDir(file),
        layout: false
      })
    }
  }
  return out
}

export function isConfigFile(path: string): boolean {
  if (path.includes('/')) {
    return false
  }
  return (
    path === 'next.config.ts' ||
    path === 'next.config.js' ||
    path === 'next.config.mjs' ||
    path === 'next.config.cjs' ||
    path === 'tailwind.config.ts' ||
    path === 'tailwind.config.js' ||
    path === 'tailwind.config.mjs' ||
    path === 'tailwind.config.cjs' ||
    path === 'postcss.config.ts' ||
    path === 'postcss.config.js' ||
    path === 'postcss.config.mjs' ||
    path === 'postcss.config.cjs'
  )
}

export function isMdx(path: string): boolean {
  return path.endsWith('.mdx')
}

export function nearestLayout(dir: string, layouts: Array<[string, string]>): string | undefined {
  return layouts
    .filter(([layoutDir]) => dir === layoutDir || dir.startsWith(`${layoutDir}/`))
    .sort((left, right) => right[0].length - left[0].length)[0]?.[1]
}

export function parentLayout(dir: string, layouts: Array<[string, string]>): string | undefined {
  return layouts
    .filter(([layoutDir]) => layoutDir !== dir && dir.startsWith(`${layoutDir}/`))
    .sort((left, right) => right[0].length - left[0].length)[0]?.[1]
}

function findAppRoot(files: string[]): string | undefined {
  if (files.some((path) => path === 'app' || path.startsWith('app/'))) {
    return 'app'
  }
  if (files.some((path) => path.startsWith('src/app/'))) {
    return 'src/app'
  }
  return undefined
}

function findPagesRoot(files: string[]): string | undefined {
  if (files.some((path) => path.startsWith('pages/'))) {
    return 'pages'
  }
  if (files.some((path) => path.startsWith('src/pages/'))) {
    return 'src/pages'
  }
  return undefined
}

function classifyApp(root: string, file: string): Structural | undefined {
  const prefix = `${root}/`
  if (!file.startsWith(prefix)) {
    return undefined
  }
  const rel = file.slice(prefix.length)
  const { dir, name } = splitFile(rel)
  if (dir.split('/').some((segment) => segment.startsWith('_'))) {
    return undefined
  }
  const stem = specialStem(name)
  if (!stem) {
    return undefined
  }
  const slot = slotDir(dir)
  if (slot && stem === 'page') {
    const slotName = dir.slice(slot.lastIndexOf('/') + 1)
    return {
      kind: 'slot',
      id: `slot:${root}/${dir}`,
      label: slotName,
      file,
      dir: `${root}/${dir}`,
      layout: false
    }
  }
  const fullDir = dir.length === 0 ? root : `${root}/${dir}`
  const url = urlFromDir(dir)
  if (stem === 'page') {
    return { kind: 'route', id: `route:${url}`, label: url, file, dir: fullDir, layout: false }
  }
  if (stem === 'layout') {
    return {
      kind: 'layout',
      id: `layout:${file}`,
      label: `layout ${url}`,
      file,
      dir: fullDir,
      layout: true
    }
  }
  if (stem === 'route') {
    return { kind: 'endpoint', id: `endpoint:${url}`, label: url, file, dir: fullDir, layout: false }
  }
  return {
    kind: 'convention',
    id: `conv:${file}`,
    label: `${stem} ${url}`,
    file,
    dir: fullDir,
    layout: false
  }
}

function classifyPages(root: string, file: string): Structural | undefined {
  const prefix = `${root}/`
  if (!file.startsWith(prefix)) {
    return undefined
  }
  const rel = file.slice(prefix.length)
  const { dir, name } = splitFile(rel)
  const stem = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name
  if (!isCodeExt(name) && !name.endsWith('.mdx')) {
    return undefined
  }
  if (stem === '_app' || stem === '_document') {
    return {
      kind: 'layout',
      id: `layout:${file}`,
      label: stem,
      file,
      dir: root,
      layout: true
    }
  }
  if (stem.startsWith('_')) {
    return undefined
  }
  const routePath = dir.length === 0 ? stem : `${dir}/${stem}`
  const endpoint = routePath === 'api' || routePath.startsWith('api/')
  const url = pagesUrl(routePath)
  const fullDir = dir.length === 0 ? root : `${root}/${dir}`
  if (endpoint) {
    return { kind: 'endpoint', id: `endpoint:${url}`, label: url, file, dir: fullDir, layout: false }
  }
  return { kind: 'route', id: `route:${url}`, label: url, file, dir: fullDir, layout: false }
}

function pagesUrl(routePath: string): string {
  const trimmed = routePath.endsWith('/index') ? routePath.slice(0, -'/index'.length) : routePath
  if (trimmed.length === 0 || trimmed === 'index') {
    return '/'
  }
  return `/${trimmed}`
}

function urlFromDir(dir: string): string {
  const parts = dir.split('/').filter((seg) => seg.length > 0 && !isRouteGroup(seg))
  if (parts.length === 0) {
    return '/'
  }
  return `/${parts.join('/')}`
}

function isRouteGroup(seg: string): boolean {
  return seg.startsWith('(') && seg.endsWith(')') && !seg.startsWith('(.')
}

function slotDir(dir: string): string | undefined {
  let acc = ''
  for (const seg of dir.split('/')) {
    if (seg.length === 0) {
      continue
    }
    acc = acc.length === 0 ? seg : `${acc}/${seg}`
    if (seg.startsWith('@')) {
      return acc
    }
  }
  return undefined
}

function specialStem(name: string): string | undefined {
  const stem = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name
  if (!isCodeExt(name) && !name.endsWith('.mdx')) {
    return undefined
  }
  if (
    stem === 'page' ||
    stem === 'layout' ||
    stem === 'template' ||
    stem === 'loading' ||
    stem === 'error' ||
    stem === 'not-found' ||
    stem === 'default' ||
    stem === 'route'
  ) {
    return stem
  }
  return undefined
}

function isCodeExt(name: string): boolean {
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : ''
  return ext === 'ts' || ext === 'tsx' || ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs'
}

function isMiddleware(path: string): boolean {
  return (
    path === 'middleware.ts' ||
    path === 'middleware.tsx' ||
    path === 'middleware.js' ||
    path === 'middleware.jsx' ||
    path === 'src/middleware.ts' ||
    path === 'src/middleware.tsx' ||
    path === 'src/middleware.js' ||
    path === 'src/middleware.jsx' ||
    path === 'proxy.ts' ||
    path === 'proxy.js' ||
    path === 'src/proxy.ts' ||
    path === 'src/proxy.js'
  )
}

function interceptionLabel(path: string): string {
  const name = path.split('/').pop() ?? path
  return name.startsWith('proxy.') ? 'proxy' : 'middleware'
}

function splitFile(rel: string): { dir: string; name: string } {
  const idx = rel.lastIndexOf('/')
  if (idx < 0) {
    return { dir: '', name: rel }
  }
  return { dir: rel.slice(0, idx), name: rel.slice(idx + 1) }
}

function parentDir(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx < 0 ? '' : path.slice(0, idx)
}
