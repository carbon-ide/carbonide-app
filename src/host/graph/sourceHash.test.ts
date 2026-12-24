import { describe, expect, it } from 'vitest'
import { groupSourceHash, sourceHash } from './sourceHash'

const greet = [
  'export function greet(name: string) {',
  '  return name;',
  '}',
  '',
  'export function farewell(name: string) {',
  '  return name;',
  '}'
].join('\n')

describe('sourceHash', () => {
  it('ignores reformatting, comment edits, and CRLF line endings', () => {
    const compact = 'export function greet(name: string) { return name; }\n'
    const spaced = 'export function greet(name: string) {\n  return name;\n}\n'
    const commented = 'export function greet(name: string) {\n  // keep\n  return name;\n}\n'
    const documented = '/** Greets a person. */\nexport function greet(name: string) {\n  return name;\n}\n'
    const rewritten = '/** Says hello. */\nexport function greet(name: string) {\n  return name;\n}\n'
    const crlf = 'export function greet(name: string) {\r\n  return name;\r\n}\r\n'

    const file = sourceHash('lib/greet.ts', compact)
    expect(sourceHash('lib/greet.ts', spaced)).toBe(file)
    expect(sourceHash('lib/greet.ts', commented)).toBe(file)
    expect(sourceHash('lib/greet.ts', documented)).toBe(file)
    expect(sourceHash('lib/greet.ts', rewritten)).toBe(file)
    expect(sourceHash('lib/greet.ts', crlf)).toBe(file)
    expect(sourceHash('lib/greet.ts', compact, 'greet')).toBe(
      sourceHash('lib/greet.ts', spaced, 'greet')
    )
    expect(sourceHash('lib/greet.ts', documented, 'greet')).toBe(
      sourceHash('lib/greet.ts', rewritten, 'greet')
    )
    expect(sourceHash('lib/greet.ts', compact, 'greet')).toBe(
      sourceHash('lib/greet.ts', crlf, 'greet')
    )
  })

  it('changes a function hash and its file hash, and leaves a sibling alone', () => {
    const changed = greet.replace('return name;', 'return name.trim();')
    expect(sourceHash('lib/greet.ts', changed, 'greet')).not.toBe(
      sourceHash('lib/greet.ts', greet, 'greet')
    )
    expect(sourceHash('lib/greet.ts', changed)).not.toBe(sourceHash('lib/greet.ts', greet))
    expect(sourceHash('lib/greet.ts', changed, 'farewell')).toBe(
      sourceHash('lib/greet.ts', greet, 'farewell')
    )
  })

  it('changes when an operator, literal, or JSX text changes', () => {
    const sum = 'export function total(a: number, b: number) { return a + b }\n'
    const product = 'export function total(a: number, b: number) { return a * b }\n'
    expect(sourceHash('lib/total.ts', product, 'total')).not.toBe(
      sourceHash('lib/total.ts', sum, 'total')
    )

    const hello = 'export function label() { return "hello" }\n'
    const world = 'export function label() { return "world" }\n'
    expect(sourceHash('lib/label.ts', world, 'label')).not.toBe(
      sourceHash('lib/label.ts', hello, 'label')
    )

    const hi = 'export function Button() { return <button>Hi</button> }\n'
    const hey = 'export function Button() { return <button>Hey</button> }\n'
    expect(sourceHash('components/Button.tsx', hey, 'Button')).not.toBe(
      sourceHash('components/Button.tsx', hi, 'Button')
    )

    const spaced = 'export function Tail() { return <p><b>a</b> tail</p> }\n'
    const tight = 'export function Tail() { return <p><b>a</b>tail</p> }\n'
    expect(sourceHash('components/Tail.tsx', spaced, 'Tail')).not.toBe(
      sourceHash('components/Tail.tsx', tight, 'Tail')
    )

    const gap = 'export function Pair() { return <p><b>a</b> <i>b</i></p> }\n'
    const joined = 'export function Pair() { return <p><b>a</b><i>b</i></p> }\n'
    expect(sourceHash('components/Pair.tsx', gap, 'Pair')).not.toBe(
      sourceHash('components/Pair.tsx', joined, 'Pair')
    )
  })

  it('keeps hashes stable across multiline templates and JSX wrapping', () => {
    const compact = 'export function greet(name: string) { return `hi ${name}` }\n'
    const multiline = 'export function greet(name: string) {\n  return `hi\n${name}`\n}\n'
    const crlf = 'export function greet(name: string) {\r\n  return `hi\r\n${name}`\r\n}\r\n'
    expect(sourceHash('lib/greet.ts', multiline, 'greet')).not.toBe(
      sourceHash('lib/greet.ts', compact, 'greet')
    )
    expect(sourceHash('lib/greet.ts', crlf, 'greet')).toBe(sourceHash('lib/greet.ts', multiline, 'greet'))
    expect(sourceHash('lib/greet.ts', crlf)).toBe(sourceHash('lib/greet.ts', multiline))

    const inline = 'export function Greeting() { return <p>Hello world</p> }\n'
    const wrapped = 'export function Greeting() { return <p>\n      Hello world\n    </p> }\n'
    expect(sourceHash('components/Greeting.tsx', wrapped, 'Greeting')).toBe(
      sourceHash('components/Greeting.tsx', inline, 'Greeting')
    )

    const stacked = 'export function Stack() { return <p><b>a</b><i>b</i></p> }\n'
    const broken = 'export function Stack() { return <p>\n      <b>a</b>\n      <i>b</i>\n    </p> }\n'
    expect(sourceHash('components/Stack.tsx', broken, 'Stack')).toBe(
      sourceHash('components/Stack.tsx', stacked, 'Stack')
    )
  })

  it('hashes template strings and regular expressions', () => {
    const template = 'export function greet(name: string) { return `hi ${name}` }\n'
    const other = 'export function greet(name: string) { return `hey ${name}` }\n'
    expect(sourceHash('lib/greet.ts', template, 'greet')).not.toBe(
      sourceHash('lib/greet.ts', other, 'greet')
    )
    expect(sourceHash('lib/greet.ts', template, 'greet')).toBe(
      sourceHash('lib/greet.ts', 'export function greet(name: string) {\n  return `hi ${name}`\n}\n', 'greet')
    )

    const regex = 'export function ok(value: string) { return /ab+c/.test(value) }\n'
    const flags = 'export function ok(value: string) { return /ab+c/i.test(value) }\n'
    expect(sourceHash('lib/ok.ts', regex, 'ok')).not.toBe(sourceHash('lib/ok.ts', flags, 'ok'))
    expect(sourceHash('lib/ok.ts', regex, 'ok')).toBe(
      sourceHash('lib/ok.ts', 'export function ok(value: string) {\n  return /ab+c/.test(value)\n}\n', 'ok')
    )
  })

  it('keeps a symbol hash after a pure rename', () => {
    const original = 'export function greet(name: string) { return name }\n'
    const renamed = 'export function hello(name: string) { return name }\n'
    expect(sourceHash('lib/greet.ts', renamed, 'hello')).toBe(
      sourceHash('lib/greet.ts', original, 'greet')
    )

    const method = 'export class Button { render() { return null } }\n'
    const renamedMethod = 'export class Button { draw() { return null } }\n'
    expect(sourceHash('components/Button.tsx', renamedMethod, 'Button.draw')).toBe(
      sourceHash('components/Button.tsx', method, 'Button.render')
    )

    const recursive = 'function f(n: number) { return n ? f(n - 1) : 0 }\n'
    const renamedRecursive = 'function g(n: number) { return n ? g(n - 1) : 0 }\n'
    expect(sourceHash('lib/f.ts', renamedRecursive, 'g')).toBe(sourceHash('lib/f.ts', recursive, 'f'))

    const shadowed = 'function f() { const f = 1; return f }\n'
    const renamedShadowed = 'function g() { const f = 1; return f }\n'
    expect(sourceHash('lib/f.ts', renamedShadowed, 'g')).toBe(sourceHash('lib/f.ts', shadowed, 'f'))
  })

  it('changes when a newline ends a return, and ignores a comment-only JSX expression', () => {
    const inline = 'export function f() { return 1 }\n'
    const broken = 'export function f() { return\n1 }\n'
    expect(sourceHash('lib/f.ts', broken, 'f')).not.toBe(sourceHash('lib/f.ts', inline, 'f'))
    expect(sourceHash('lib/f.ts', broken)).not.toBe(sourceHash('lib/f.ts', inline))

    const plain = 'export function Box() { return <div></div> }\n'
    const noted = 'export function Box() { return <div>{/* note */}</div> }\n'
    expect(sourceHash('components/Box.tsx', noted, 'Box')).toBe(
      sourceHash('components/Box.tsx', plain, 'Box')
    )
    expect(sourceHash('components/Box.tsx', noted)).toBe(sourceHash('components/Box.tsx', plain))
  })
})

describe('groupSourceHash', () => {
  it('changes when a member is added or removed, and not when membership is only reordered', () => {
    const members = ['app/page.tsx', 'app/layout.tsx']
    const hash = groupSourceHash(members)
    expect(groupSourceHash(['app/layout.tsx', 'app/page.tsx'])).toBe(hash)
    expect(groupSourceHash([...members, 'app/about/page.tsx'])).not.toBe(hash)
    expect(groupSourceHash(['app/page.tsx'])).not.toBe(hash)
  })
})
