import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GraphSnapshot, HostEvent, HostResponse } from '../shared/ipc'
import { loadCompiledProject } from './compilers'
import { createHostRuntime, type HostPort } from './runtime'

const hosts: Array<ReturnType<typeof createHostRuntime>> = []

afterEach(() => {
  for (const host of hosts) {
    host.stop()
  }
  hosts.length = 0
})

function writeNextApp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `carbonide-host-${label}-`))
  mkdirSync(join(root, 'app'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }))
  writeFileSync(
    join(root, 'app/page.tsx'),
    `export default function ${label}() { return null }\n`
  )
  return root
}

function pageMarker(root: string): string {
  const text = readFileSync(join(root, 'app/page.tsx'), 'utf8')
  if (text.includes('three')) {
    return 'three'
  }
  if (text.includes('two')) {
    return 'two'
  }
  return 'one'
}

function createRecorder(): {
  port: HostPort
  snapshots: GraphSnapshot[]
  responses: HostResponse[]
} {
  const snapshots: GraphSnapshot[] = []
  const responses: HostResponse[] = []
  const port: HostPort = {
    on() {},
    start() {},
    postMessage(message: unknown) {
      const envelope = message as HostResponse | { type?: string; event?: HostEvent }
      if ('id' in envelope) {
        responses.push(envelope)
        return
      }
      if (envelope.event?.type === 'graph.updated') {
        snapshots.push(envelope.event.payload)
      }
    }
  }
  return { port, snapshots, responses }
}

describe('host graph loads', () => {
  it('shows only the new project when switching during a slow load', async () => {
    const first = writeNextApp('first')
    const second = writeNextApp('second')
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let firstLoads = 0
    const host = createHostRuntime({
      load: async (root) => {
        if (root === first) {
          firstLoads += 1
          if (firstLoads > 1) {
            await gate
          }
        }
        return loadCompiledProject(root)
      }
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open-1', type: 'project.open', path: first })
    host.notifyChanged(first, ['app/page.tsx'])
    await waitFor(() => firstLoads > 1)
    const opening = host.handleRequest({ id: 'open-2', type: 'project.open', path: second })
    release?.()
    await opening
    await waitFor(() => recorder.snapshots.at(-1)?.root === second)

    const latest = recorder.snapshots.at(-1)
    const secondAt = recorder.snapshots.findIndex((snapshot) => snapshot.root === second)
    expect(latest?.root).toBe(second)
    expect(secondAt).toBeGreaterThanOrEqual(0)
    expect(recorder.snapshots.slice(secondAt).every((snapshot) => snapshot.root === second)).toBe(
      true
    )
    expect(latest?.graph.nodes.some((node) => node.label === 'second')).toBe(true)
    expect(latest?.graph.nodes.some((node) => node.label === 'first')).toBe(false)
  })

  it('ends with the newest graph when a save arrives during a slow load', async () => {
    const root = writeNextApp('one')
    let release: (() => void) | undefined
    let holdNextReload = false
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const seen: string[] = []
    const host = createHostRuntime({
      load: async (path) => {
        const loaded = await loadCompiledProject(path)
        seen.push(pageMarker(path))
        if (holdNextReload) {
          holdNextReload = false
          await gate
        }
        return loaded
      }
    })
    hosts.push(host)
    const recorder = createRecorder()
    host.attachPort(recorder.port)

    await host.handleRequest({ id: 'open', type: 'project.open', path: root })
    holdNextReload = true
    writeFileSync(join(root, 'app/page.tsx'), 'export default function Page() { return "two" }\n')
    host.notifyChanged(root, ['app/page.tsx'])
    await waitFor(() => seen.includes('two'))
    writeFileSync(
      join(root, 'app/page.tsx'),
      'export default function Extra() { return "three" }\nexport function extra() { return 1 }\n'
    )
    host.notifyChanged(root, ['app/page.tsx'])
    release?.()
    await waitFor(() =>
      recorder.snapshots.some((snapshot) => snapshot.graph.nodes.some((node) => node.label === 'extra'))
    )

    const latest = recorder.snapshots.at(-1)
    expect(latest?.root).toBe(root)
    expect(latest?.graph.nodes.some((node) => node.label === 'extra')).toBe(true)
    expect(seen.at(-1)).toBe('three')
  })
})

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (check()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for the host graph.')
}
