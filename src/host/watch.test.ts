import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { watchProject, type ProjectWatcher } from './watch'

const watchers: ProjectWatcher[] = []

afterEach(async () => {
  while (watchers.length > 0) {
    await watchers.pop()?.close()
  }
})

describe('watchProject', () => {
  it('emits a debounced change when a source file is saved', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-watch-'))
    writeFileSync(join(root, 'page.tsx'), 'export default function Page() { return null }\n')

    const changed = await new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('watch timed out')), 4000)
      const watcher = watchProject(
        root,
        (paths) => {
          clearTimeout(timer)
          resolve(paths)
        },
        50
      )
      watchers.push(watcher)
      void watcher.ready.then(() => {
        writeFileSync(join(root, 'page.tsx'), 'export default function Page() { return "saved" }\n')
      })
    })

    expect(changed.some((path) => path.endsWith('page.tsx'))).toBe(true)
  })

  it('ignores writes under skipped directories', async () => {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-skip-'))
    writeFileSync(join(root, 'keep.txt'), 'keep')

    let sawSkip = false
    const watcher = watchProject(
      root,
      (paths) => {
        if (paths.some((path) => path.includes('node_modules'))) {
          sawSkip = true
        }
      },
      50
    )
    watchers.push(watcher)
    await watcher.ready

    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(root, 'node_modules'))
    writeFileSync(join(root, 'node_modules', 'pkg.js'), 'ignored')

    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(sawSkip).toBe(false)
  })

  it('becomes ready when a directory cannot be watched for permission reasons', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const root = mkdtempSync(join(tmpdir(), 'carbonide-watch-perm-'))
    writeFileSync(join(root, 'keep.txt'), 'keep')
    const folder = join(root, 'lib')
    mkdirSync(folder)
    writeFileSync(join(folder, 'greet.ts'), 'export function greet() { return 1 }\n')
    chmodSync(folder, 0)
    const watcher = watchProject(root, () => undefined, 50)
    watchers.push(watcher)
    try {
      await watcher.ready
      expect(watcher.failed()).toBe(false)
    } finally {
      chmodSync(folder, 0o755)
    }
  })
})
