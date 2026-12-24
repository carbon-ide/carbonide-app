import { createHash } from 'node:crypto'
import * as ts from 'typescript'
import { isCode } from './discover'
import { overloadNameKey, parseFile } from './parse'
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
  const files: Record<string, string> = {}
  const symbols: Record<string, string> = {}
  const nodesByFile = new Map<string, Graph['nodes']>()
  for (const node of graph.nodes) {
    if (!node.file || !node.symbol) {
      continue
    }
    const listed = nodesByFile.get(node.file) ?? []
    listed.push(node)
    nodesByFile.set(node.file, listed)
  }

  for (const [path, source] of [...texts.entries()].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0
  )) {
    const indexes = new Map<string, FileIndex>()
    const hash = hashOrSkip(() => digest(fileTokens(path, source, indexes)))
    if (hash) {
      files[path] = hash
    }
    for (const node of nodesByFile.get(path) ?? []) {
      const symbol = node.symbol
      if (!symbol) {
        continue
      }
      const symbolHash = hashOrSkip(() => {
        const tokens = symbolTokens(path, source, symbol, indexes)
        return tokens ? digest(tokens) : null
      })
      if (symbolHash) {
        symbols[node.id] = symbolHash
      }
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
  const index = indexFile(path, source, indexes)
  if (!index.fileTokens) {
    index.fileTokens = index.sourceFile
      ? tokenKeys(leafTokens(index.sourceFile, index.sourceFile), index.sourceFile)
      : [normalizeNewlines(source)]
  }
  return index.fileTokens
}

function tokenKeys(
  tokens: readonly HashPiece[],
  sourceFile: ts.SourceFile,
  selfRefs: ReadonlySet<number> = new Set()
): string[] {
  const keys: string[] = []
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx]
    if (!token) {
      continue
    }
    if (token === MEMBER_SEP) {
      keys.push(MEMBER_SEP)
      continue
    }
    const previous = tokens[idx - 1]
    if (previous && previous !== MEMBER_SEP && insertsSemicolon(previous, token, sourceFile)) {
      keys.push('asi')
    }
    keys.push(tokenKey(token, sourceFile, selfRefs))
  }
  return keys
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
  const parts = [...overloadSignatures(sourceFile, declaration.node), declaration.node]
  const tokens: HashPiece[] = []
  const selfRefs = new Set<number>()
  const omitted = new Set<string>()
  for (const part of parts) {
    const omit = declaredNameRange(part)
    if (omit) {
      omitted.add(`${omit.pos}:${omit.end}`)
    }
    for (const start of selfReferenceStarts(part, sourceFile)) {
      selfRefs.add(start)
    }
    leafTokens(part, sourceFile, tokens)
  }
  return tokenKeys(
    tokens.filter(
      (token) => token === MEMBER_SEP || !omitted.has(`${token.getStart(sourceFile)}:${token.end}`)
    ),
    sourceFile,
    selfRefs
  )
}

const MEMBER_SEP = 'member'

type HashPiece = ts.Node | typeof MEMBER_SEP

type FileIndex = {
  sourceFile: ts.SourceFile | null
  parsed: ReturnType<typeof parseFile>
  declarations: Declaration[]
  fileTokens: string[] | null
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
    fileTokens: null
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

function overloadSignatures(sourceFile: ts.SourceFile, node: ts.Node): ts.Node[] {
  if (ts.isFunctionDeclaration(node) && node.name) {
    const name = node.name.text
    const index = sourceFile.statements.indexOf(node)
    const signatures: ts.Node[] = []
    for (let idx = index - 1; idx >= 0; idx -= 1) {
      const statement = sourceFile.statements[idx]
      if (
        !statement ||
        !ts.isFunctionDeclaration(statement) ||
        statement.body ||
        statement.name?.text !== name
      ) {
        break
      }
      signatures.push(statement)
    }
    return signatures.reverse()
  }
  if (ts.isMethodDeclaration(node) && ts.isClassLike(node.parent)) {
    const name = overloadNameKey(node.name)
    const members = node.parent.members
    const index = members.indexOf(node)
    const signatures: ts.Node[] = []
    for (let idx = index - 1; idx >= 0; idx -= 1) {
      const member = members[idx]
      if (
        !member ||
        !ts.isMethodDeclaration(member) ||
        member.body ||
        overloadNameKey(member.name) !== name
      ) {
        break
      }
      signatures.push(member)
    }
    return signatures.reverse()
  }
  return []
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
    node.name &&
    (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name))
  ) {
    return { pos: node.name.getStart(), end: node.name.end }
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    return { pos: node.name.getStart(), end: node.name.end }
  }
  return null
}

function leafTokens(node: ts.Node, sourceFile: ts.SourceFile, tokens: HashPiece[] = []): HashPiece[] {
  if (isCommentNode(node)) {
    return tokens
  }
  if (ts.isJsxExpression(node) && node.expression === undefined) {
    return tokens
  }
  if (
    ts.isParenthesizedExpression(node) &&
    (ts.isJsxElement(node.expression) ||
      ts.isJsxSelfClosingElement(node.expression) ||
      ts.isJsxFragment(node.expression))
  ) {
    return leafTokens(node.expression, sourceFile, tokens)
  }
  const children = node.getChildren(sourceFile)
  if (children.length === 0) {
    if (node.kind === ts.SyntaxKind.EndOfFileToken || node.kind === ts.SyntaxKind.SyntaxList) {
      return tokens
    }
    if (node.kind === ts.SyntaxKind.JsxText && jsxTextValue(node, sourceFile) === null) {
      return tokens
    }
    tokens.push(node)
    return tokens
  }
  if (node.kind === ts.SyntaxKind.SyntaxList && isTypeMemberSyntaxList(node)) {
    const members = children.filter(
      (child) => !isCommentNode(child) && child.kind !== ts.SyntaxKind.CommaToken
    )
    for (let idx = 0; idx < members.length; idx += 1) {
      const member = members[idx]
      if (member) {
        leafTokens(member, sourceFile, tokens)
      }
      if (idx < members.length - 1) {
        tokens.push(MEMBER_SEP)
      }
    }
    return tokens
  }
  const skip = node.kind === ts.SyntaxKind.SyntaxList ? trailingCommaIndex(children) : -1
  const leading = node.kind === ts.SyntaxKind.SyntaxList ? leadingUnionBarIndex(node, children) : -1
  const memberEnd = isTypeMember(node) ? typeMemberEndIndex(children) : -1
  for (let idx = 0; idx < children.length; idx += 1) {
    if (idx === skip || idx === leading || idx === memberEnd) {
      continue
    }
    const child = children[idx]
    if (child && ts.isMappedTypeNode(node) && child.kind === ts.SyntaxKind.SemicolonToken) {
      continue
    }
    if (child) {
      leafTokens(child, sourceFile, tokens)
    }
  }
  return tokens
}

function isTypeMemberSyntaxList(list: ts.Node): boolean {
  const parent = list.parent
  if (!parent) {
    return false
  }
  if (ts.isTypeLiteralNode(parent) || ts.isMappedTypeNode(parent)) {
    return true
  }
  if (!ts.isInterfaceDeclaration(parent)) {
    return false
  }
  const members = parent.members
  if (members.length === 0) {
    return list.getChildCount() === 0
  }
  const first = members[0]
  return !!first && list.pos <= first.pos && first.end <= list.end
}

function leadingUnionBarIndex(list: ts.Node, children: readonly ts.Node[]): number {
  const parent = list.parent
  if (!parent || (!ts.isUnionTypeNode(parent) && !ts.isIntersectionTypeNode(parent))) {
    return -1
  }
  const leading = ts.isUnionTypeNode(parent) ? ts.SyntaxKind.BarToken : ts.SyntaxKind.AmpersandToken
  for (let idx = 0; idx < children.length; idx += 1) {
    const child = children[idx]
    if (!child || isCommentNode(child)) {
      continue
    }
    return child.kind === leading ? idx : -1
  }
  return -1
}

function isTypeMember(node: ts.Node): boolean {
  if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    return ts.isTypeLiteralNode(node.parent) || ts.isInterfaceDeclaration(node.parent)
  }
  return (
    ts.isPropertySignature(node) ||
    ts.isMethodSignature(node) ||
    ts.isCallSignatureDeclaration(node) ||
    ts.isConstructSignatureDeclaration(node) ||
    ts.isIndexSignatureDeclaration(node)
  )
}

function typeMemberEndIndex(children: readonly ts.Node[]): number {
  for (let idx = children.length - 1; idx >= 0; idx -= 1) {
    const child = children[idx]
    if (!child || isCommentNode(child)) {
      continue
    }
    return child.kind === ts.SyntaxKind.SemicolonToken || child.kind === ts.SyntaxKind.CommaToken
      ? idx
      : -1
  }
  return -1
}

function trailingCommaIndex(children: readonly ts.Node[]): number {
  for (let idx = children.length - 1; idx >= 0; idx -= 1) {
    const child = children[idx]
    if (!child || isCommentNode(child)) {
      continue
    }
    return child.kind === ts.SyntaxKind.CommaToken ? idx : -1
  }
  return -1
}

function isCommentNode(node: ts.Node): boolean {
  return (
    node.kind === ts.SyntaxKind.SingleLineCommentTrivia ||
    node.kind === ts.SyntaxKind.MultiLineCommentTrivia ||
    (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)
  )
}

function tokenKey(token: ts.Node, sourceFile: ts.SourceFile, selfRefs: ReadonlySet<number>): string {
  if (token.kind === ts.SyntaxKind.JsxText) {
    return `${token.kind}:${jsxTextValue(token, sourceFile) ?? ''}`
  }
  if (
    (token.kind === ts.SyntaxKind.Identifier || token.kind === ts.SyntaxKind.PrivateIdentifier) &&
    selfRefs.has(token.getStart(sourceFile))
  ) {
    return `${token.kind}:self reference`
  }
  if (token.kind === ts.SyntaxKind.PlusPlusToken || token.kind === ts.SyntaxKind.MinusMinusToken) {
    const fix = token.parent && ts.isPrefixUnaryExpression(token.parent) ? 'prefix' : 'postfix'
    return `${token.kind}:${fix}`
  }
  return `${token.kind}:${normalizeNewlines(token.getText(sourceFile))}`
}

function insertsSemicolon(previous: ts.Node, next: ts.Node, sourceFile: ts.SourceFile): boolean {
  const previousLine = sourceFile.getLineAndCharacterOfPosition(previous.getStart(sourceFile)).line
  const nextLine = sourceFile.getLineAndCharacterOfPosition(next.getStart(sourceFile)).line
  if (nextLine <= previousLine) {
    return false
  }
  if (
    (previous.kind === ts.SyntaxKind.ReturnKeyword ||
      previous.kind === ts.SyntaxKind.ThrowKeyword ||
      previous.kind === ts.SyntaxKind.YieldKeyword) &&
    previous.parent &&
    'expression' in previous.parent &&
    previous.parent.expression
  ) {
    return false
  }
  if (previous.kind === ts.SyntaxKind.BreakKeyword || previous.kind === ts.SyntaxKind.ContinueKeyword) {
    return next.kind === ts.SyntaxKind.Identifier
  }
  return (
    (previous.kind === ts.SyntaxKind.ReturnKeyword ||
      previous.kind === ts.SyntaxKind.ThrowKeyword ||
      previous.kind === ts.SyntaxKind.YieldKeyword) &&
    canStartExpression(next)
  )
}

function canStartExpression(token: ts.Node): boolean {
  switch (token.kind) {
    case ts.SyntaxKind.CloseBraceToken:
    case ts.SyntaxKind.CloseParenToken:
    case ts.SyntaxKind.CloseBracketToken:
    case ts.SyntaxKind.SemicolonToken:
    case ts.SyntaxKind.CommaToken:
    case ts.SyntaxKind.ColonToken:
    case ts.SyntaxKind.EndOfFileToken:
      return false
    default:
      return true
  }
}

function selfReferenceStarts(declaration: ts.Node, sourceFile: ts.SourceFile): Set<number> {
  const name = declaredName(declaration)
  const hits = new Set<number>()
  if (!name) {
    return hits
  }
  const method = ts.isMethodDeclaration(declaration)
  const className = enclosingClassName(declaration)
  const staticMethod = method && isStaticMember(declaration)
  const privateMethod = method && !!declaration.name && ts.isPrivateIdentifier(declaration.name)
  const visit = (
    node: ts.Node,
    locals: ReadonlySet<string>,
    thisBound: boolean,
    nestedClass: boolean
  ): void => {
    if (
      (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) &&
      node.text === name &&
      refersToDeclaredName(node, declaration, {
        locals,
        thisBound,
        nestedClass,
        className,
        staticMethod,
        privateMethod
      }) &&
      (method || !locals.has(name))
    ) {
      hits.add(node.getStart(sourceFile))
    }
    const nested = nestedLocals(node, declaration)
    const scope = nested ? unionNames(locals, nested) : locals
    const childThis = node !== declaration && bindsNewThis(node) ? false : thisBound
    const childClass =
      nestedClass ||
      (node !== declaration && (ts.isClassDeclaration(node) || ts.isClassExpression(node)))
    ts.forEachChild(node, (child) =>
      // A class expression name is not in scope in its heritage clause.
      // A computed member name is evaluated before its member exists, so it keeps the outer `this`.
      visit(
        child,
        ts.isHeritageClause(child) ? locals : scope,
        ts.isComputedPropertyName(child) ? thisBound : childThis,
        ts.isHeritageClause(child) ? nestedClass : childClass
      )
    )
  }
  visit(declaration, declarationLocals(declaration), true, false)
  return hits
}

function enclosingClassName(declaration: ts.Node): string | null {
  if (!ts.isMethodDeclaration(declaration) || !ts.isClassLike(declaration.parent)) {
    return null
  }
  const name = declaration.parent.name
  return name && ts.isIdentifier(name) ? name.text : null
}

function isStaticMember(node: ts.Node): boolean {
  return (ts.getCombinedModifierFlags(node as ts.Declaration) & ts.ModifierFlags.Static) !== 0
}

function declaredName(node: ts.Node): string | null {
  if (
    (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isClassDeclaration(node)) &&
    node.name &&
    (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name))
  ) {
    return node.name.text
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    return node.name.text
  }
  return null
}

type MethodSelfRef = {
  locals: ReadonlySet<string>
  thisBound: boolean
  nestedClass: boolean
  className: string | null
  staticMethod: boolean
  privateMethod: boolean
}

function refersToDeclaredName(
  node: ts.Identifier | ts.PrivateIdentifier,
  declaration: ts.Node,
  methodRef?: MethodSelfRef
): boolean {
  const method = ts.isMethodDeclaration(declaration)
  const parent = node.parent
  if (!parent) {
    return false
  }
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    if (!method || !methodRef) {
      return false
    }
    if (methodRef.thisBound && parent.expression.kind === ts.SyntaxKind.ThisKeyword) {
      return true
    }
    // Private names belong to this class, unless a nested class is in scope.
    if (methodRef.privateMethod && !methodRef.nestedClass && ts.isPrivateIdentifier(node)) {
      return true
    }
    // Static methods usually recurse through the class name, which nested scopes can shadow.
    return (
      methodRef.staticMethod &&
      !!methodRef.className &&
      !methodRef.locals.has(methodRef.className) &&
      ts.isIdentifier(parent.expression) &&
      parent.expression.text === methodRef.className
    )
  }
  if (method) {
    return false
  }
  const named = parent as ts.Node & { name?: ts.Node }
  if (parent !== declaration && named.name === node && !ts.isShorthandPropertyAssignment(parent)) {
    return false
  }
  if (ts.isBindingElement(parent) && parent.propertyName === node) {
    return false
  }
  if (ts.isQualifiedName(parent) && parent.right === node) {
    return false
  }
  if (ts.isImportTypeNode(parent) && parent.qualifier === node) {
    return false
  }
  if (!ts.isClassDeclaration(declaration) && ts.isIdentifier(node)) {
    if (ts.isTypeReferenceNode(parent) && parent.typeName === node) {
      return false
    }
    if (isJsxTagName(parent, node) && /^[a-z]/.test(node.text)) {
      return false
    }
  }
  return true
}

function isJsxTagName(parent: ts.Node, node: ts.Identifier): boolean {
  return (
    (ts.isJsxOpeningElement(parent) ||
      ts.isJsxSelfClosingElement(parent) ||
      ts.isJsxClosingElement(parent)) &&
    parent.tagName === node
  )
}

function hashOrSkip(run: () => string | null): string | null {
  try {
    return run()
  } catch {
    return null
  }
}

function declarationLocals(declaration: ts.Node): Set<string> {
  const locals = new Set<string>()
  if (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) {
    addParameterNames(declaration, locals)
    if (declaration.body) {
      addVarNames(declaration.body, locals)
    }
    return locals
  }
  if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
    const init = declaration.initializer
    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
      addParameterNames(init, locals)
      addVarNames(init.body, locals)
    }
  }
  return locals
}

function nestedLocals(node: ts.Node, declaration: ts.Node): Set<string> | null {
  if (node === declaration) {
    return null
  }
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
    const locals = new Set<string>()
    if (node.name && ts.isIdentifier(node.name)) {
      locals.add(node.name.text)
    }
    addParameterNames(node, locals)
    if (node.body) {
      addVarNames(node.body, locals)
    }
    return locals
  }
  if (ts.isClassExpression(node) && node.name) {
    return new Set([node.name.text])
  }
  if (
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    const locals = new Set<string>()
    addParameterNames(node, locals)
    if (node.body) {
      addVarNames(node.body, locals)
    }
    return locals
  }
  if (ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseBlock(node)) {
    const locals = new Set<string>()
    addLexicalNames(node, locals)
    return locals
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    const locals = new Set<string>()
    addBindingNames(node.variableDeclaration.name, locals)
    return locals
  }
  if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) {
    const locals = new Set<string>()
    const initializer = node.initializer
    if (initializer && ts.isVariableDeclarationList(initializer)) {
      for (const decl of initializer.declarations) {
        addBindingNames(decl.name, locals)
      }
    }
    return locals
  }
  return null
}

function bindsNewThis(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isClassStaticBlockDeclaration(node)
  )
}

function addParameterNames(node: ts.SignatureDeclaration, locals: Set<string>): void {
  for (const parameter of node.parameters) {
    addBindingNames(parameter.name, locals)
  }
}

function addLexicalNames(block: ts.Block | ts.ModuleBlock | ts.CaseBlock, locals: Set<string>): void {
  const statements = ts.isCaseBlock(block) ? block.clauses.flatMap((clause) => [...clause.statements]) : block.statements
  for (const statement of statements) {
    if (ts.isVariableStatement(statement) && !(statement.declarationList.flags & ts.NodeFlags.BlockScoped)) {
      continue
    }
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        addBindingNames(decl.name, locals)
      }
    }
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
      locals.add(statement.name.text)
    }
  }
}

function addVarNames(node: ts.Node, locals: Set<string>): void {
  const visit = (child: ts.Node): void => {
    if (
      child !== node &&
      (ts.isFunctionDeclaration(child) ||
        ts.isFunctionExpression(child) ||
        ts.isArrowFunction(child) ||
        ts.isMethodDeclaration(child) ||
        ts.isConstructorDeclaration(child) ||
        ts.isGetAccessorDeclaration(child) ||
        ts.isSetAccessorDeclaration(child) ||
        ts.isClassDeclaration(child) ||
        ts.isClassExpression(child))
    ) {
      return
    }
    if (
      ts.isVariableDeclaration(child) &&
      ts.isVariableDeclarationList(child.parent) &&
      (child.parent.flags & ts.NodeFlags.BlockScoped) === 0
    ) {
      addBindingNames(child.name, locals)
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
}

function addBindingNames(name: ts.BindingName, locals: Set<string>): void {
  if (ts.isIdentifier(name)) {
    locals.add(name.text)
    return
  }
  for (const element of name.elements) {
    if (!ts.isOmittedExpression(element)) {
      addBindingNames(element.name, locals)
    }
  }
}

function unionNames(left: ReadonlySet<string>, right: ReadonlySet<string>): Set<string> {
  return new Set([...left, ...right])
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
