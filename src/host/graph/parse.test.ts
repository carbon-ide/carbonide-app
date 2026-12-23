import { describe, expect, it } from 'vitest'
import { parseFile } from './parse'

describe('parseFile', () => {
  it('extracts imports, functions, and call names with the TypeScript compiler API', () => {
    const source = `
      import { greet } from "@/lib/greet";
      export default function Page() {
        greet("world");
        return null;
      }
    `
    const parsed = parseFile('app/page.tsx', source)
    expect(parsed.imports).toEqual(['@/lib/greet'])
    const page = parsed.functions.find((fun) => fun.name === 'Page')
    expect(page?.calls).toContain('greet')
  })

  it('marks client files and HTTP method exports', () => {
    const client = parseFile(
      'components/Button.tsx',
      '"use client";\nexport function Button() { return null }\n'
    )
    expect(client.client).toBe(true)

    const route = parseFile(
      'app/api/hello/route.ts',
      'export function GET() { return new Response("ok") }\nexport function POST() { return new Response("no") }\n'
    )
    expect(route.httpMethods).toEqual(['GET', 'POST'])
  })
})
