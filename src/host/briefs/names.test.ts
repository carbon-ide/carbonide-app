import { describe, expect, it } from 'vitest'
import { parseFile } from '../graph/parse'
import { listBriefSymbols } from '../graph/symbols'
import { declaresSymbol } from './names'

const SOURCE = `
export default async function () {}
function greet(name: string): string
function greet(name: string) { return name }
export const wave = async (hand: Hand) => hand, nod = function () {}
const typed: Handler = (event) => event
let generic = <T,>(value: T) => value
const /* why */ $odd_1 = one => one
function* été() {}
export class Button extends Base {
  constructor() { super(); this.render() }
  static render() {}
  async render<T>(value: T) {}
  #load() {}
  'quoted name'() {}
  [Symbol.iterator]() {}
  onClick = () => {}
  get total() { return 1 }
  static set size(value: number) {}
  get 'full name'() { return '' }
  get() {}
  // Runs after a get
  afterGet() {}
}
const first = () => 1, second: Handler = (e) => e
const third: (a: [number, string], b?: { c: '='; d(): void }) => Map<string, 'x;y'> /* = */ = function () {}
abstract class Shape { abstract area?(): number }
class greet {}
const limit = 5
const Memo = memo(() => null)
const Card: FC<Props> = memo(() => null)
const count: number = 5
function add(left: number, right: number) { return left + right }
const postHref: (slug: string) => \`/blog/\${string}\` = (slug) => \`/blog/\${slug}\`
const request: <T = unknown>(url: string) => Promise<T> = async (url) => load(url)
const nested: <T extends Map<string, () => void> = Map<string, () => void>>(value: T) => T = (value) => value
const home: \`/\${string}\` = '/home'
const boxed: Box<() => void> = memo(() => null)
const last = () => null
export const getProps = (async () => { return {} }) satisfies GetProps<Props>
const sum = (1 + 2) * 3
const Field = forwardRef(function Field(props, ref) { return null })
const Panel = memo(async function Panel() {})
on('click', function clicked() {})
const pick = ({ a = () => 1, b }: { a?: () => number; b: string }, [c] = [')']): Map<string, () => void> => load(a, b, c)
const isText = (value: unknown /* ) */): value is string => typeof value === 'string'
`

describe('symbol names in the script', () => {
  it('accepts every name Carbonide gives', () => {
    const names = listBriefSymbols(parseFile('a.ts', SOURCE)).map(({ symbol }) => symbol)
    expect(names).toEqual(
      expect.arrayContaining(['default', 'greet', 'greet#2', 'Button.render#2', 'Button.#load', 'été', '$odd_1'])
    )
    expect(names).toEqual(expect.arrayContaining(['Button.get', 'Button.afterGet', 'first', 'second', 'third']))
    expect(names).toEqual(expect.arrayContaining(['postHref', 'request', 'nested', 'pick', 'isText']))
    expect(names.filter((name) => !declaresSymbol(SOURCE, name))).toEqual([])
  })

  it('refuses names the file does not declare as code', () => {
    const wrong = ['gree', 'greet#1', 'wave#2', 'limit', 'Memo', 'Card.render', 'Button.', '']
    wrong.push('Button.onClick', 'Button.constructor', 'Button.render#4')
    wrong.push('Button.total', 'Button.size', "Button.'full name'", 'Card', 'count', 'left', 'right')
    wrong.push('home', 'boxed', 'Button.get total', 'Button.set size', 'Button.static render')
    wrong.push('getProps', 'sum', 'Field', 'Panel', 'clicked')
    expect(wrong.filter((name) => declaresSymbol(SOURCE, name))).toEqual([])
  })

  it.each([
    ['comments', `const a ${'/* x */ '.repeat(5000)}`],
    ['types', `const a: ${"{ b: ['c', (d: e) => f] } | ".repeat(5000)}`],
    ['open brackets', `const a: ${'({[<'.repeat(5000)}`],
    ['open type parameters', `const a: ${'<T = () => '.repeat(5000)}`],
    ['templates', `const a: ${'`/${b}` | '.repeat(5000)}`],
    ['parameters', `const a = (${"{ b = (c) => 'd' }, ".repeat(5000)}`],
    ['open parentheses', `const a = ${'('.repeat(5000)}`],
    ['return types', `const a = (): ${'Map<string, b[]> | '.repeat(5000)}`]
  ])('stays fast on long %s', (_name, source) => {
    const start = Date.now()
    // Every pattern has to get past the name, or it never reaches the long part.
    expect(declaresSymbol(source, 'a')).toBe(false)
    expect(Date.now() - start).toBeLessThan(2000)
  })
})
