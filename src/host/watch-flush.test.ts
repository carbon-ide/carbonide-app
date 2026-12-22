import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => {
  const { EventEmitter: Emitter } = require('node:events') as typeof import('node:events')
  const watcher = new Emitter() as EventEmitter & { close: () => Promise<void> }
  watcher.close = async () => undefined
  return watcher
})

vi.mock('chokidar', () => ({
  watch: () => {
    queueMicrotask(() => fake.emit('ready'))
    return fake
  }
}))

describe('watchProject close flush', () => {
  it('publishes a pending change when the watcher closes', async () => {
    const { watchProject } = await import('./watch')
    const changed: string[] = []
    const watcher = watchProject(
      '/tmp/mini-next',
      (paths) => {
        changed.push(...paths)
      },
      5000
    )

    await watcher.ready
    fake.emit('change', '/tmp/mini-next/page.tsx')
    expect(changed).toEqual([])

    await watcher.close()
    expect(changed).toEqual(['/tmp/mini-next/page.tsx'])
  })
})
