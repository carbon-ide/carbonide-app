import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BriefSnapshot } from '../../shared/briefs'
import { HOST_MESSAGE, type HostEvent, type HostResponse } from '../../shared/ipc'
import { loadCompiledProject } from '../compilers'
import { createHostRuntime, type HostRuntimeOptions } from '../runtime'
import {
  GREET,
  GREET_DRAFTS,
  briefFile,
  commitAll,
  git,
  makeProject,
  put,
  waitFor,
  writeBriefs
} from './testkit'

const GREET_PATH = 'lib/greet.ts'
const HI = `fn:${GREET_PATH}::greet:0`
const QUIET_MS = 700

type Host = ReturnType<typeof createHostRuntime>
type Opened = {
  host: Host
  events: HostEvent[]
  briefs: () => BriefSnapshot[]
  latest: () => BriefSnapshot | undefined
  count: (type: HostEvent['type']) => number
}

const hosts: Host[] = []
const runFolders: string[] = []

afterEach(() => {
  for (const host of hosts.splice(0)) {
    host.stop()
  }
  for (const folder of runFolders.splice(0)) {
    rmSync(folder, { recursive: true, force: true })
  }
})

async function open(root: string, options: HostRuntimeOptions = {}): Promise<Opened> {
  // The default folder holds the runs of the developer's own app, and a new host cleans those up.
  const runsDir = mkdtempSync(join(tmpdir(), 'carbonide-watch-runs-'))
  runFolders.push(runsDir)
  const host = createHostRuntime({ gitPollMs: 50, runsDir, ...options })
  hosts.push(host)
  const events: HostEvent[] = []
  const responses: HostResponse[] = []
  host.attachPort({
    on: () => undefined,
    start: () => undefined,
    postMessage: (message) => {
      const envelope = message as HostResponse | { type: typeof HOST_MESSAGE.event; event: HostEvent }
      if ('event' in envelope) {
        events.push(envelope.event)
      } else {
        responses.push(envelope)
      }
    }
  })
  await host.handleRequest({ id: 'open', type: 'project.open', path: root })
  expect(responses.at(-1)?.type).toBe('project.opened')
  const briefs = (): BriefSnapshot[] =>
    events.flatMap((event) => (event.type === 'briefs.updated' ? [event.payload] : []))
  await waitFor(() => briefs().length > 0)
  return {
    host,
    events,
    briefs,
    latest: () => briefs().at(-1),
    count: (type) => events.filter((event) => event.type === type).length
  }
}

const quiet = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, QUIET_MS))

describe('watching briefs', () => {
  it('shows briefs that are added, changed and deleted outside, without touching the graph', async () => {
    const root = makeProject()
    const project = await open(root)
    expect(project.latest()?.briefs[HI]).toEqual({ status: 'missing', line: null })

    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    await waitFor(() => project.latest()?.briefs[HI]?.line === 'Says hi')
    writeBriefs(root, GREET_PATH, { symbols: { greet: { line: 'Greets you' } } })
    await waitFor(() => project.latest()?.briefs[HI]?.line === 'Greets you')
    rmSync(join(root, '.carbon'), { recursive: true })
    await waitFor(() => project.latest()?.briefs[HI]?.status === 'missing')

    await quiet()
    expect(project.count('graph.updated')).toBe(1)
    expect(project.count('project.changed')).toBe(0)
  })

  it('reads briefs that changed while the project was closed', async () => {
    const root = makeProject()
    const first = await open(root)
    await first.host.handleRequest({ id: 'close', type: 'project.close' })
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const second = await open(root)
    expect(second.latest()?.briefs[HI]).toEqual({ status: 'current', line: 'Says hi' })
  })

  it('sends one update for its own write and still sees another brief written at the same moment', async () => {
    const root = makeProject()
    const project = await open(root)
    const updates = project.briefs().length
    const target = { kind: 'file', path: GREET_PATH } as const
    expect((await project.host.saveBriefs({ target, drafts: GREET_DRAFTS })).ok).toBe(true)
    await quiet()
    expect(project.briefs()).toHaveLength(updates + 1)

    const saving = project.host.saveBriefs({ target, drafts: { symbols: { greet: { line: 'Greets you' } } } })
    writeBriefs(root, 'app/page.tsx', { symbols: { Page: { line: 'The home page' } } })
    await saving
    await waitFor(() => project.latest()?.briefs['fn:app/page.tsx::Page:0']?.line === 'The home page')
    expect(project.latest()?.briefs[HI]?.line).toBe('Greets you')
    await quiet()
    expect(project.count('graph.updated')).toBe(1)
    expect(project.count('project.changed')).toBe(0)
  })

  it('loads the graph first when one batch holds source and briefs', async () => {
    const root = makeProject()
    const project = await open(root)
    const from = project.events.length
    put(root, 'lib/extra.ts', 'export function extra() { return 1 }\n')
    writeBriefs(root, 'lib/extra.ts', { symbols: { extra: { line: 'One more' } } })
    const extra = 'fn:lib/extra.ts::extra:0'
    await waitFor(() => project.latest()?.briefs[extra]?.line === 'One more')
    const types = project.events.slice(from).map((event) => event.type).filter((type) => type !== 'heartbeat')
    expect(types).toEqual(['project.changed', 'graph.updated', 'briefs.updated'])
    const changed = project.events.find((event) => event.type === 'project.changed')
    expect(changed?.type === 'project.changed' && changed.payload.paths).toEqual([join(root, 'lib/extra.ts')])
  })

  it('keeps the brief of a file that comes back under a new name until the graph has loaded', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    let loads = 0
    let gate = Promise.resolve()
    const project = await open(root, {
      briefCleanupDelayMs: 1000,
      load: async (path) => {
        loads += 1
        await gate
        return loadCompiledProject(path)
      }
    })
    rmSync(join(root, GREET_PATH))
    await waitFor(() => project.latest()?.briefs[HI] === undefined)

    let finish = (): void => undefined
    gate = new Promise((resolve) => {
      finish = resolve
    })
    const before = loads
    put(root, 'lib/hello.ts', GREET)
    await waitFor(() => loads > before)
    // The cleanup is due while the graph is still loading.
    await new Promise((resolve) => setTimeout(resolve, 1300))
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(true)
    finish()
    await waitFor(() => project.latest()?.briefs['fn:lib/hello.ts::greet:0']?.line === 'Says hi')
  })

  it('ignores a nested .carbon folder', async () => {
    const root = makeProject()
    const project = await open(root)
    const updates = project.events.filter((event) => event.type !== 'heartbeat').length
    put(root, 'packages/web/.carbon/briefs/files/lib/greet.ts.json', '{}')
    await quiet()
    expect(project.events.filter((event) => event.type !== 'heartbeat')).toHaveLength(updates)
  })

  it('marks briefs after a checkout and starts no agent', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'next')
    put(root, GREET_PATH, GREET.replace('"hi"', '"hello"'))
    put(root, 'lib/extra.ts', 'export function extra() { return 1 }\n')
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    const project = await open(root)
    expect(project.latest()?.briefs[HI]?.status).toBe('current')

    git(root, 'switch', '-q', 'next')
    await waitFor(() => project.latest()?.briefs['file:lib/extra.ts']?.status === 'missing')
    await waitFor(() => project.latest()?.briefs[HI]?.status === 'stale')
    await quiet()
    expect(project.latest()).toMatchObject({ settled: true })
    expect(project.count('adapter.event')).toBe(0)
    expect(git(root, 'status', '--porcelain')).toBe('')
  })

  it('answers briefs.get with the newest briefs', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const project = await open(root)
    let reply: HostResponse | undefined
    project.host.attachPort({
      on: () => undefined,
      start: () => undefined,
      postMessage: (message) => {
        reply = message as HostResponse
      }
    })
    await project.host.handleRequest({ id: 'briefs', type: 'briefs.get' })
    expect(reply).toEqual({ id: 'briefs', type: 'briefs.state', snapshot: project.latest() })
  })
})
