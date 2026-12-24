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
  if (symbol === undefined) {
    return digest(fileTokens(path, source))
  }
  const tokens = symbolTokens(path, source, symbol)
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
  const files: Record<string, string> = {}
  for (const [path, source] of [...texts.entries()].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0
  )) {
    files[path] = sourceHash(path, source)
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
    const hash = sourceHash(node.file, source, node.symbol)
    if (hash) {
      symbols[node.id] = hash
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

function fileTokens(path: string, source: string): string[] {
  if (!isCode(path)) {
    return [normalizeNewlines(source)]
  }
  const sourceFile = createSource(path, source)
  return sourceFile ? leafTokens(sourceFile, sourceFile).map(tokenKey) : [normalizeNewlines(source)]
}

function symbolTokens(path: string, source: string, symbol: string): string[] | null {
  if (!isCode(path)) {
    return null
  }
  const sourceFile = createSource(path, source)
  if (!sourceFile) {
    return null
  }
  const parsed = parseFile(path, source)
  const listed = listBriefSymbols(parsed)
  const index = listed.findIndex((item) => item.symbol === symbol)
  if (index < 0) {
    return null
  }
  const declarations = listDeclarations(sourceFile)
  const declaration = declarations[index]
  if (!declaration) {
    return null
  }
  const omit = declaredNameRange(declaration.node)
  return leafTokens(declaration.node, sourceFile)
    .filter((token) => !omit || token.getStart(sourceFile) !== omit.pos || token.end !== omit.end)
    .map(tokenKey)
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
    return node.kind === ts.SyntaxKind.EndOfFileToken ? [] : [node]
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

function tokenKey(token: ts.Node): string {
  return `${token.kind}:${token.getText()}`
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
