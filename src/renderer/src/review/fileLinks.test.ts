import { describe, expect, it } from 'vitest'
import { fileLinks } from './fileLinks'
import { parseCsv } from './previews'

describe('fileLinks', () => {
  it.each([
    ['See `src/a.ts:12`.', ['See ', { label: 'src/a.ts:12', path: 'src/a.ts', line: 12 }, '.']],
    ['`a.ts:12:5`', [{ label: 'a.ts:12:5', path: 'a.ts', line: 12 }]],
    ['[page](app/%5Bid%5D/page.tsx#L3-L9)', [{ label: 'page', path: 'app/[id]/page.tsx', line: 3 }]],
    ['[a](file:///tmp/a.md)', [{ label: 'a', path: '/tmp/a.md', line: null }]]
  ])('finds the file in %s', (text, parts) => {
    expect(fileLinks(text)).toEqual(parts)
  })

  it.each([
    'Read [the docs](https://example.com/a.ts) and [x](carbonide://thread/a)',
    'Call `Array.from` or `npm`, and match `src/**/*.ts`',
    'Go to [the part](#install)'
  ])('leaves %s as it is', (text) => {
    expect(fileLinks(text)).toEqual([text])
  })
})

describe('parseCsv', () => {
  it('reads quoted fields with commas, quotes and line breaks', () => {
    expect(parseCsv('a,"b,\n""c""",\r\nd')).toEqual([['a', 'b,\n"c"', ''], ['d']])
    expect(parseCsv('a\nb\nc', 2)).toEqual([['a'], ['b']])
  })
})
