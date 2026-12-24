import { createHash } from 'node:crypto'
import * as ts from 'typescript'
import { isCode } from './discover'
import { parseFile } from './parse'
import { listBriefSymbols } from './symbols'
import type { Graph } from '../../shared/graph'

export type SourceHashes = {
  files: Record<string, string>
  symbols: Record<string, string>
  groups: Record<string, string>
}

export function sourceHash(path: string, source: string): string
export function sourceHash(path: string, source: string, symbol: string): string | null
export function sourceHash(path: string, source: string, symbol?: string): string | null {
  const indexes = new Map<string, FileIndex>()
  if (symbol === undefined) {
    return digest(fileTokens(path, source, indexes))
  }
  const tokens = symbolTokens(path, source, symbol, indexes)
  return tokens ? digest(tokens) : null
}

export function groupSourceHash(memberPaths: readonly string[]): string {
  const members = [...new Set(memberPaths.filter((path) => path.length > 0))].sort()
  return digest(members)
}

export function collectSourceHashes(
  graph: Graph,
  texts: ReadonlyMap<string, string>
): SourceHashes {
  const indexes = new Map<string, FileIndex>()
  const files: Record<string, string> = {}
  for (const [path, source] of [...texts.entries()].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0
  )) {
    files[path] = digest(fileTokens(path, source, indexes))
  }

  const symbols: Record<string, string> = {}
  for (const node of graph.nodes) {
    if (!node.file || !node.symbol) {
      continue
    }
    const source = texts.get(node.file)
    if (source === undefined) {
      continue
    }
    const tokens = symbolTokens(node.file, source, node.symbol, indexes)
    if (tokens) {
      symbols[node.id] = digest(tokens)
    }
  }

  const members = new Map<string, string[]>()
  for (const group of graph.groups) {
    members.set(group.id, [])
  }
  for (const node of graph.nodes) {
    if (!node.group || !node.file) {
      continue
    }
    members.get(node.group)?.push(node.file)
    const feature = graph.groups.find((group) => group.id === node.group)
    if (feature?.parent) {
      members.get(feature.parent)?.push(node.file)
    }
  }

  const groups: Record<string, string> = {}
  for (const group of graph.groups) {
    groups[group.id] = groupSourceHash(members.get(group.id) ?? [])
  }

  return { files, symbols, groups }
}

function fileTokens(path: string, source: string, indexes: Map<string, FileIndex>): string[] {
  if (!isCode(path)) {
    return [normalizeNewlines(source)]
  }
  return indexFile(path, source, indexes).fileTokens
}

function symbolTokens(
  path: string,
  source: string,
  symbol: string,
  indexes: Map<string, FileIndex>
): string[] | null {
  if (!isCode(path)) {
    return null
  }
  const index = indexFile(path, source, indexes)
  const sourceFile = index.sourceFile
  if (!sourceFile) {
    return null
  }
  const listed = listBriefSymbols(index.parsed)
  const symbolIndex = listed.findIndex((item) => item.symbol === symbol)
  if (symbolIndex < 0) {
    return null
  }
  const declaration = index.declarations[symbolIndex]
  if (!declaration) {
    return null
  }
  const omit = declaredNameRange(declaration.node)
  return leafTokens(declaration.node, sourceFile)
    .filter((token) => !omit || token.getStart(sourceFile) !== omit.pos || token.end !== omit.end)
    .map((token) => tokenKey(token, sourceFile))
}

type FileIndex = {
  sourceFile: ts.SourceFile | null
  parsed: ReturnType<typeof parseFile>
  declarations: Declaration[]
  fileTokens: string[]
}

function indexFile(path: string, source: string, indexes: Map<string, FileIndex>): FileIndex {
  const cached = indexes.get(path)
  if (cached) {
    return cached
  }
  const sourceFile = createSource(path, source)
  const parsed = parseFile(path, source)
  const index: FileIndex = {
    sourceFile,
    parsed,
    declarations: sourceFile ? listDeclarations(sourceFile) : [],
    fileTokens: sourceFile
      ? leafTokens(sourceFile, sourceFile).map((token) => tokenKey(token, sourceFile))
      : [normalizeNewlines(source)]
  }
  indexes.set(path, index)
  return index
}

type Declaration = {
  node: ts.Node
}

function listDeclarations(sourceFile: ts.SourceFile): Declaration[] {
  const classes: Declaration[] = []
  const functions: Declaration[] = []
  for (const statement of sourceFile.statements) {
    collectDeclarations(statement, classes, functions)
  }
  return [...classes, ...functions]
}

function collectDeclarations(
  statement: ts.Statement,
  classes: Declaration[],
  functions: Declaration[]
): void {
  if (ts.isFunctionDeclaration(statement)) {
    if (statement.body) {
      functions.push({ node: statement })
    }
    return
  }
  if (ts.isVariableStatement(statement)) {
    for (const decl of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(decl.name) &&
        decl.initializer &&
        (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
      ) {
        functions.push({ node: decl })
      }
    }
    return
  }
  if (ts.isClassDeclaration(statement) && statement.name) {
    classes.push({ node: statement })
    for (const member of statement.members) {
      if (
        ts.isMethodDeclaration(member) &&
        (member.body || ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Abstract)
      ) {
        functions.push({ node: member })
      }
    }
  }
}

function declaredNameRange(node: ts.Node): { pos: number; end: number } | null {
  if (
    (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isClassDeclaration(node)) &&
    node.name
  ) {
    return { pos: node.name.getStart(), end: node.name.end }
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    return { pos: node.name.getStart(), end: node.name.end }
  }
  return null
}

function leafTokens(node: ts.Node, sourceFile: ts.SourceFile): ts.Node[] {
  if (isCommentNode(node)) {
    return []
  }
  const children = node.getChildren(sourceFile)
  if (children.length === 0) {
    if (node.kind === ts.SyntaxKind.EndOfFileToken) {
      return []
    }
    if (node.kind === ts.SyntaxKind.JsxText && jsxTextValue(node, sourceFile) === null) {
      return []
    }
    return [node]
  }
  const tokens: ts.Node[] = []
  for (const child of children) {
    tokens.push(...leafTokens(child, sourceFile))
  }
  return tokens
}

function isCommentNode(node: ts.Node): boolean {
  return (
    node.kind === ts.SyntaxKind.SingleLineCommentTrivia ||
    node.kind === ts.SyntaxKind.MultiLineCommentTrivia ||
    (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)
  )
}

function tokenKey(token: ts.Node, sourceFile: ts.SourceFile): string {
  if (token.kind === ts.SyntaxKind.JsxText) {
    return `${token.kind}:${jsxTextValue(token, sourceFile) ?? ''}`
  }
  return `${token.kind}:${normalizeNewlines(token.getText(sourceFile))}`
}

function jsxTextValue(token: ts.Node, sourceFile: ts.SourceFile): string | null {
  const raw = normalizeNewlines(sourceFile.text.slice(token.pos, token.end))
  const lines = raw.split('\n')
  if (lines.length === 1) {
    return lines[0] ?? ''
  }
  const kept: string[] = []
  for (let idx = 0; idx < lines.length; idx += 1) {
    let line = lines[idx] ?? ''
    if (idx > 0) {
      line = line.replace(/^[ \t]+/, '')
    }
    if (idx < lines.length - 1) {
      line = line.replace(/[ \t]+$/, '')
    }
    if (line.length > 0) {
      kept.push(line)
    }
  }
  return kept.length > 0 ? kept.join(' ') : null
}

function digest(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\n')).digest('hex')
}

function createSource(path: string, source: string): ts.SourceFile | null {
  const kind = scriptKind(path)
  if (kind === undefined) {
    return null
  }
  return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind)
}

function scriptKind(path: string): ts.ScriptKind | undefined {
  if (path.endsWith('.tsx')) {
    return ts.ScriptKind.TSX
  }
  if (path.endsWith('.jsx')) {
    return ts.ScriptKind.JSX
  }
  if (path.endsWith('.ts') || path.endsWith('.mts') || path.endsWith('.cts')) {
    return ts.ScriptKind.TS
  }
  if (path.endsWith('.js') || path.endsWith('.mjs') || path.endsWith('.cjs')) {
    return ts.ScriptKind.JS
  }
  return undefined
}

function normalizeNewlines(source: string): string {
  return source.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}
