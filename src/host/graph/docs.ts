import * as ts from 'typescript'

const DIRECTIVES = new Set(['use client', 'use strict', 'use server'])

export function fileHeaderDoc(path: string, source: string): string | null {
  const kind = scriptKind(path)
  if (kind !== undefined) {
    const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind)
    return headerFromSourceFile(sourceFile, source)
  }
  return headerFromText(source)
}

export function declarationDoc(sourceFile: ts.SourceFile, node: ts.Node): string | null {
  const jsDoc = jsDocFromNode(node)
  if (jsDoc) {
    return firstSentence(jsDoc)
  }
  const ranges = ts.getLeadingCommentRanges(sourceFile.text, node.getFullStart()) ?? []
  for (let idx = ranges.length - 1; idx >= 0; idx -= 1) {
    const range = ranges[idx]
    if (!range || range.kind !== ts.SyntaxKind.MultiLineCommentTrivia) {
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
    return firstSentence(body)
  }
  return null
}

export function firstSentence(text: string): string | null {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length === 0) {
    return null
  }
  const match = collapsed.match(/^(.+?[.!?])(?:\s|$)/)
  const sentence = (match?.[1] ?? collapsed).trim()
  return sentence.length > 0 ? sentence : null
}

function headerFromSourceFile(sourceFile: ts.SourceFile, source: string): string | null {
  let pos = skipBom(source)
  pos = skipShebang(source, pos)
  const comments: string[] = []
  while (pos < source.length) {
    pos = skipSpace(source, pos)
    if (pos >= source.length) {
      break
    }
    const comment = readComment(source, pos)
    if (comment) {
      comments.push(comment.body)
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
  if (comments.length === 0) {
    const leading = ts.getLeadingCommentRanges(source, sourceFile.getFullStart()) ?? []
    for (const range of leading) {
      comments.push(stripComment(source.slice(range.pos, range.end)))
    }
  }
  return firstUsableComment(comments)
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
    const sentence = firstSentence(body)
    if (sentence) {
      return sentence
    }
  }
  return null
}

function jsDocFromNode(node: ts.Node): string | null {
  const docs = (node as ts.Node & { jsDoc?: ts.JSDoc[] }).jsDoc
  if (!docs || docs.length === 0) {
    return null
  }
  for (let idx = docs.length - 1; idx >= 0; idx -= 1) {
    const doc = docs[idx]
    if (!doc) {
      continue
    }
    const body = jsDocText(doc)
    if (!body || shouldSkipComment(body)) {
      continue
    }
    return body
  }
  return null
}

function jsDocText(doc: ts.JSDoc): string | null {
  const comment = doc.comment
  if (typeof comment === 'string') {
    return comment
  }
  if (!comment) {
    return null
  }
  return comment.map((part) => part.text).join('')
}

export function shouldSkipComment(body: string): boolean {
  const text = body.replace(/\s+/g, ' ').trim()
  if (text.length === 0) {
    return true
  }
  if (/^@ts-/i.test(text) || /\b@ts-(?:ignore|expect-error|nocheck|check)\b/i.test(text)) {
    return true
  }
  if (
    /^(?:eslint(?:-disable|-enable)?|tslint:|prettier-ignore|biome-ignore)\b/i.test(text) ||
    /\beslint-disable(?:-next-line|-line)?\b/i.test(text)
  ) {
    return true
  }
  return isLicenseComment(text)
}

function isLicenseComment(body: string): boolean {
  const text = body.replace(/\s+/g, ' ').trim()
  return (
    /\bcopyright\b/i.test(text) ||
    /\bspdx-license-identifier\b/i.test(text) ||
    /\ball rights reserved\b/i.test(text) ||
    /\blicensed under\b/i.test(text) ||
    /\B@license\b/i.test(text) ||
    /^license\b/i.test(text)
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
  if (!DIRECTIVES.has(value)) {
    return null
  }
  end += 1
  end = skipSpace(source, end)
  if (source[end] === ';') {
    end += 1
  }
  return end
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
