import * as ts from 'typescript'

const DIRECTIVES = new Set(['use client', 'use strict', 'use server'])
const DOC_LIMIT = 240

export function fileHeaderDoc(path: string, source: string): string | null {
  if (scriptKind(path) !== undefined) {
    return headerFromSource(path, source)
  }
  return headerFromText(source)
}

export function declarationDoc(sourceFile: ts.SourceFile, node: ts.Node): string | null {
  const attached = (node as ts.Node & { jsDoc?: ts.JSDoc[] }).jsDoc
  if (attached && attached.length > 0) {
    const owned = attached.filter((doc) => ownsDeclaration(sourceFile.text, doc.end, node.getStart(sourceFile)))
    if (owned.length > 0) {
      return jsDocFromNode(owned)
    }
  }
  const ranges = ts.getLeadingCommentRanges(sourceFile.text, node.getFullStart()) ?? []
  for (let idx = ranges.length - 1; idx >= 0; idx -= 1) {
    const range = ranges[idx]
    if (!range || range.kind !== ts.SyntaxKind.MultiLineCommentTrivia) {
      continue
    }
    if (!ownsDeclaration(sourceFile.text, range.end, node.getStart(sourceFile))) {
      continue
    }
    const raw = sourceFile.text.slice(range.pos, range.end)
    if (!raw.startsWith('/**') || raw.startsWith('/***')) {
      continue
    }
    const body = stripComment(raw)
    if (shouldSkipComment(body)) {
      continue
    }
    return docSentence(body)
  }
  return null
}

export function firstSentence(text: string): string | null {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length === 0) {
    return null
  }
  const sentence = (firstSentenceMatch(collapsed) ?? collapsed).trim()
  if (sentence.length === 0) {
    return null
  }
  if (sentence.length <= DOC_LIMIT) {
    return sentence
  }
  return `${sentence.slice(0, DOC_LIMIT - 3)}...`
}

function firstSentenceMatch(text: string): string | null {
  const pattern = /[.!?](?=\s|$)/g
  let match = pattern.exec(text)
  while (match) {
    const end = match.index + 1
    if (!/(?:^|[\s(])(?:e\.g|i\.e)\.$/i.test(text.slice(0, end))) {
      return text.slice(0, end)
    }
    match = pattern.exec(text)
  }
  return null
}

function headerFromSource(path: string, source: string): string | null {
  let pos = skipBom(source)
  pos = skipShebang(source, pos)
  const comments: Array<{ body: string; end: number; jsdoc: boolean }> = []
  while (pos < source.length) {
    pos = skipSpace(source, pos)
    if (pos >= source.length) {
      break
    }
    const comment = readComment(source, pos)
    if (comment) {
      comments.push({
        body: comment.body,
        end: comment.end,
        jsdoc: source.startsWith('/**', pos) && !source.startsWith('/***', pos)
      })
      pos = comment.end
      continue
    }
    const directive = readDirective(source, pos)
    if (directive !== null) {
      pos = directive
      continue
    }
    break
  }
  const declaration = firstBriefDeclarationStart(path, source)
  const header = comments.filter((comment, idx) => {
    if (!comment.jsdoc || declaration === null || idx !== comments.length - 1) {
      return true
    }
    return !ownsDeclaration(source, comment.end, declaration)
  })
  return firstUsableComment(header.map((comment) => comment.body))
}

function headerFromText(source: string): string | null {
  let pos = skipBom(source)
  pos = skipShebang(source, pos)
  const comments: string[] = []
  while (pos < source.length) {
    pos = skipSpace(source, pos)
    const comment = readComment(source, pos)
    if (!comment) {
      break
    }
    comments.push(comment.body)
    pos = comment.end
  }
  return firstUsableComment(comments)
}

function firstUsableComment(comments: string[]): string | null {
  for (const body of comments) {
    if (shouldSkipComment(body)) {
      continue
    }
    const sentence = docSentence(body)
    if (sentence) {
      return sentence
    }
  }
  return null
}

function jsDocFromNode(docs: ts.JSDoc[]): string | null {
  for (let idx = docs.length - 1; idx >= 0; idx -= 1) {
    const doc = docs[idx]
    if (!doc) {
      continue
    }
    const body = jsDocText(doc)
    if (!body || shouldSkipComment(body)) {
      continue
    }
    const sentence = docSentence(body)
    if (sentence) {
      return sentence
    }
  }
  return null
}

function jsDocText(doc: ts.JSDoc): string | null {
  return ts.getTextOfJSDocComment(doc.comment) ?? null
}

function docSentence(body: string): string | null {
  return firstSentence(descriptionOf(body))
}

function descriptionOf(body: string): string {
  const lines: string[] = []
  for (const line of body.split('\n')) {
    if (/^\s*@/.test(line)) {
      break
    }
    if (!/[\p{L}\p{N}]/u.test(line)) {
      if (lines.length > 0) {
        break
      }
      continue
    }
    lines.push(line)
  }
  return lines.join('\n').trim()
}

export function shouldSkipComment(body: string): boolean {
  const text = body.replace(/\s+/g, ' ').trim()
  if (text.length === 0 || text.startsWith('!')) {
    return true
  }
  if (/^@ts-/i.test(text) || /\b@ts-(?:ignore|expect-error|nocheck|check)\b/i.test(text)) {
    return true
  }
  if (/^\/\s*<(?:reference|amd-module|amd-dependency)\b/i.test(text)) {
    return true
  }
  if (
    /^(?:eslint-disable|eslint-enable|eslint-env|tslint:|prettier-ignore|biome-ignore|stylelint-disable|stylelint-enable)\b/i.test(
      text
    ) ||
    /\beslint-disable(?:-next-line|-line)?\b/i.test(text)
  ) {
    return true
  }
  return isLicenseComment(text)
}

function isLicenseComment(body: string): boolean {
  const text = body.replace(/\s+/g, ' ').trim()
  return (
    /^copyright\b/i.test(text) ||
    /(?:©|\(c\))\s*\d{4}/i.test(text) ||
    /\bcopyright\s+(?:©|\(c\)|\d{4})/i.test(text) ||
    /\bspdx-license-identifier\b/i.test(text) ||
    /\ball rights reserved\b/i.test(text) ||
    /\blicensed under\b/i.test(text) ||
    /\B@license\b/i.test(text) ||
    /^license\s*:/i.test(text)
  )
}

function stripComment(raw: string): string {
  if (raw.startsWith('//')) {
    return raw.slice(2).trim()
  }
  let body = raw
  if (body.startsWith('/*')) {
    body = body.slice(2)
  }
  if (body.endsWith('*/')) {
    body = body.slice(0, -2)
  }
  return body
    .split('\n')
    .map((line) => line.replace(/^\s*\* ?/, '').trimEnd())
    .join('\n')
    .trim()
}

function readComment(source: string, pos: number): { body: string; end: number } | null {
  if (source.startsWith('//', pos)) {
    let end = pos + 2
    while (end < source.length && source[end] !== '\n' && source[end] !== '\r') {
      end += 1
    }
    const first = stripComment(source.slice(pos, end))
    if (shouldSkipComment(first)) {
      if (!isLicenseComment(first)) {
        return { body: first, end }
      }
      return { body: first, end: consumeLineCommentBlock(source, end) }
    }
    const lines = [first]
    let cursor = end
    while (cursor < source.length) {
      const next = nextLineComment(source, cursor)
      if (next === null) {
        break
      }
      let lineEnd = next + 2
      while (lineEnd < source.length && source[lineEnd] !== '\n' && source[lineEnd] !== '\r') {
        lineEnd += 1
      }
      const line = stripComment(source.slice(next, lineEnd))
      if (shouldSkipComment(line)) {
        break
      }
      lines.push(line)
      cursor = lineEnd
    }
    return { body: lines.join('\n').trim(), end: cursor }
  }
  if (source.startsWith('/*', pos)) {
    const close = source.indexOf('*/', pos + 2)
    const end = close < 0 ? source.length : close + 2
    return { body: stripComment(source.slice(pos, end)), end }
  }
  return null
}

function readDirective(source: string, pos: number): number | null {
  const quote = source[pos]
  if (quote !== '"' && quote !== "'") {
    return null
  }
  let end = pos + 1
  while (end < source.length && source[end] !== quote && source[end] !== '\n') {
    if (source[end] === '\\') {
      end += 2
      continue
    }
    end += 1
  }
  if (source[end] !== quote) {
    return null
  }
  const value = source.slice(pos + 1, end)
  if (!isFileDirective(value)) {
    return null
  }
  end += 1
  if (expressionContinues(source, end)) {
    return null
  }
  while (source[end] === ' ' || source[end] === '\t') {
    end += 1
  }
  if (source[end] === ';') {
    end += 1
  }
  while (source[end] === ' ' || source[end] === '\t') {
    end += 1
  }
  if (source.startsWith('//', end)) {
    while (end < source.length && source[end] !== '\n' && source[end] !== '\r') {
      end += 1
    }
  }
  return end
}

function expressionContinues(source: string, pos: number): boolean {
  let cursor = pos
  while (cursor < source.length) {
    const char = source[cursor]
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      cursor += 1
      continue
    }
    const comment = readComment(source, cursor)
    if (comment) {
      cursor = comment.end
      continue
    }
    break
  }
  if (cursor >= source.length) {
    return false
  }
  if (source.startsWith('?.', cursor)) {
    return true
  }
  return '.([{`+-*/%|&^!~?<>=,'.includes(source[cursor] ?? '')
}

function isFileDirective(value: string): boolean {
  return DIRECTIVES.has(value) || value === 'use cache' || value.startsWith('use cache:')
}

function skipBom(source: string): number {
  return source.charCodeAt(0) === 0xfeff ? 1 : 0
}

function skipShebang(source: string, pos: number): number {
  if (!source.startsWith('#!', pos)) {
    return pos
  }
  let end = pos + 2
  while (end < source.length && source[end] !== '\n' && source[end] !== '\r') {
    end += 1
  }
  return end
}

function consumeLineCommentBlock(source: string, pos: number): number {
  let cursor = pos
  while (cursor < source.length) {
    const next = nextLineComment(source, cursor)
    if (next === null) {
      break
    }
    let lineEnd = next + 2
    while (lineEnd < source.length && source[lineEnd] !== '\n' && source[lineEnd] !== '\r') {
      lineEnd += 1
    }
    cursor = lineEnd
  }
  return cursor
}

function nextLineComment(source: string, pos: number): number | null {
  let cursor = pos
  if (source[cursor] === '\r') {
    cursor += 1
  }
  if (source[cursor] === '\n') {
    cursor += 1
  } else if (cursor === pos) {
    return null
  }
  while (source[cursor] === ' ' || source[cursor] === '\t') {
    cursor += 1
  }
  return source.startsWith('//', cursor) ? cursor : null
}

function skipSpace(source: string, pos: number): number {
  let cursor = pos
  while (cursor < source.length && /\s/.test(source[cursor] ?? '')) {
    cursor += 1
  }
  return cursor
}

function ownsDeclaration(source: string, commentEnd: number, declarationStart: number): boolean {
  if (declarationStart < commentEnd) {
    return false
  }
  return !/(?:\r\n|\n|\r)[ \t]*(?:\r\n|\n|\r)/.test(source.slice(commentEnd, declarationStart))
}

function firstBriefDeclarationStart(path: string, source: string): number | null {
  const kind = scriptKind(path)
  if (kind === undefined) {
    return null
  }
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind)
  for (const statement of sourceFile.statements) {
    if (ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression)) {
      continue
    }
    if (isBriefDeclaration(statement)) {
      return statement.getStart(sourceFile)
    }
    return null
  }
  return null
}

function isBriefDeclaration(statement: ts.Statement): boolean {
  if (ts.isFunctionDeclaration(statement) || (ts.isClassDeclaration(statement) && statement.name)) {
    return true
  }
  if (!ts.isVariableStatement(statement)) {
    return false
  }
  return statement.declarationList.declarations.some(
    (decl) =>
      ts.isIdentifier(decl.name) &&
      decl.initializer !== undefined &&
      (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
  )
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
