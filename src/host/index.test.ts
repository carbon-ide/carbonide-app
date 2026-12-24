import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

describe('host entry', () => {
  it('uses the private runs folder from the environment', () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'index.ts'), 'utf8')
    expect(source).toContain('process.env.CARBONIDE_AGENT_RUNS_DIR')
    expect(source).toContain('runsDir ? { runsDir } : {}')
  })
})
