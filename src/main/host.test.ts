import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { HOST_MESSAGE } from '../shared/ipc'
import { createHostRuntime, type HostChild } from './host'

class FakePort extends EventEmitter {
  readonly sent: unknown[] = []
  start(): void {}
  postMessage(message: unknown): void {
    this.sent.push(message)
  }
}

class FakeChild extends EventEmitter implements HostChild {
  killed = false
  posted: Array<{ message: unknown; transfer?: unknown }> = []

  postMessage(message: unknown, transfer?: unknown[]): void {
    this.posted.push({ message, transfer })
  }

  kill(): boolean {
    this.killed = true
    this.emit('exit', 0)
    return true
  }
}

describe('createHostRuntime', () => {
  it('round-trips a heartbeat through a fake child port', async () => {
    const child = new FakeChild()
    const port1 = new FakePort()
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => child,
      createChannel: () => ({
        port1: port1 as never,
        port2: port2 as never
      })
    })

    runtime.start()
    const pending = runtime.heartbeat()
    const request = port2.sent[0] as { request: { id: string } }
    port2.emit('message', {
      data: { id: request.request.id, type: 'heartbeat', payload: { at: 42, count: 3 } }
    })

    await expect(pending).resolves.toEqual({ at: 42, count: 3 })
    expect(child.posted[0]?.message).toEqual({ type: 'carbonide.host.port' })
  })

  it('restarts the host after an unexpected exit', () => {
    const children: FakeChild[] = []
    const runtime = createHostRuntime({
      fork: () => {
        const child = new FakeChild()
        children.push(child)
        return child
      },
      createChannel: () => ({
        port1: new FakePort() as never,
        port2: new FakePort() as never
      })
    })

    runtime.start()
    expect(children).toHaveLength(1)
    children[0]?.emit('exit', 1)
    expect(children).toHaveLength(2)
  })

  it('reopens the active project after the host restarts', async () => {
    const children: FakeChild[] = []
    const ports: FakePort[] = []
    const runtime = createHostRuntime({
      fork: () => {
        const child = new FakeChild()
        children.push(child)
        return child
      },
      createChannel: () => {
        const port2 = new FakePort()
        ports.push(port2)
        return {
          port1: new FakePort() as never,
          port2: port2 as never
        }
      }
    })

    runtime.start()
    const opened = runtime.openProject('/tmp/mini-next')
    const first = ports[0]?.sent[0] as { request: { id: string } }
    ports[0]?.emit('message', {
      data: { id: first.request.id, type: 'project.opened', root: '/tmp/mini-next' }
    })
    await expect(opened).resolves.toEqual({ ok: true, root: '/tmp/mini-next' })

    children[0]?.emit('exit', 1)
    await vi.waitFor(() => {
      expect(ports[1]?.sent.some((message) => {
        const envelope = message as { request?: { type?: string; path?: string } }
        return envelope.request?.type === 'project.open' && envelope.request.path === '/tmp/mini-next'
      })).toBe(true)
    })

    children[1]?.emit('exit', 1)
    await vi.waitFor(() => {
      expect(ports[2]?.sent.some((message) => {
        const envelope = message as { request?: { type?: string; path?: string } }
        return envelope.request?.type === 'project.open' && envelope.request.path === '/tmp/mini-next'
      })).toBe(true)
    })
  })

  it('does not report a timed-out open as successful', async () => {
    vi.useFakeTimers()
    try {
      const port2 = new FakePort()
      const runtime = createHostRuntime({
        fork: () => new FakeChild(),
        createChannel: () => ({
          port1: new FakePort() as never,
          port2: port2 as never
        })
      })

      runtime.start()
      const opened = runtime.openProject('/tmp/mini-next')
      await vi.advanceTimersByTimeAsync(30000)
      const lookup = port2.sent.find((message) => {
        const envelope = message as { request?: { type?: string } }
        return envelope.request?.type === 'project.get'
      }) as { request: { id: string } } | undefined
      expect(lookup).toBeDefined()
      port2.emit('message', {
        data: { id: lookup?.request.id, type: 'project.state', root: '/tmp/mini-next' }
      })

      await expect(opened).rejects.toThrow('Host request timed out')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not treat a timed-out same-path reopen as success', async () => {
    vi.useFakeTimers()
    try {
      const port2 = new FakePort()
      const runtime = createHostRuntime({
        fork: () => new FakeChild(),
        createChannel: () => ({
          port1: new FakePort() as never,
          port2: port2 as never
        })
      })

      runtime.start()
      const first = runtime.openProject('/tmp/mini-next')
      const opened = port2.sent[0] as { request: { id: string } }
      port2.emit('message', {
        data: { id: opened.request.id, type: 'project.opened', root: '/tmp/mini-next' }
      })
      await expect(first).resolves.toEqual({ ok: true, root: '/tmp/mini-next' })

      const reopen = runtime.openProject('/tmp/mini-next')
      await vi.advanceTimersByTimeAsync(30000)
      const lookup = [...port2.sent].reverse().find((message) => {
        const envelope = message as { request?: { type?: string } }
        return envelope.request?.type === 'project.get'
      }) as { request: { id: string } } | undefined
      port2.emit('message', {
        data: { id: lookup?.request.id, type: 'project.state', root: '/tmp/mini-next' }
      })

      await expect(reopen).rejects.toThrow('Host request timed out')
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports an open that the host finishes after the timeout, once and only for that request', async () => {
    vi.useFakeTimers()
    try {
      const children: FakeChild[] = []
      const ports: FakePort[] = []
      const runtime = createHostRuntime({
        fork: () => {
          const child = new FakeChild()
          children.push(child)
          return child
        },
        createChannel: () => {
          const port2 = new FakePort()
          ports.push(port2)
          return { port1: new FakePort() as never, port2: port2 as never }
        }
      })
      const openRequests = (port: FakePort | undefined): Array<{ id: string; path?: string }> =>
        (port?.sent ?? [])
          .map((message) => (message as { request: { id: string; type: string; path?: string } }).request)
          .filter((request) => request.type === 'project.open')

      runtime.start()
      const onRejected = vi.fn()
      const onLate = vi.fn()
      const rejected = expect(runtime.openProject('/tmp/broken', onRejected)).rejects.toThrow(
        'Host request timed out'
      )
      const opened = expect(runtime.openProject('/tmp/slow-next', onLate)).rejects.toThrow(
        'Host request timed out'
      )
      // Both opens time out, and so does the lookup that follows each of them.
      await vi.advanceTimersByTimeAsync(35000)
      await rejected
      await opened
      expect(onLate).not.toHaveBeenCalled()

      const [broken, slow] = openRequests(ports[0])
      ports[0]?.emit('message', {
        data: { id: broken?.id, type: 'project.rejected', error: 'Not a Next.js app.' }
      })
      const reply = { data: { id: slow?.id, type: 'project.opened', root: '/tmp/slow-next' } }
      ports[0]?.emit('message', reply)
      ports[0]?.emit('message', reply)
      expect(onRejected).not.toHaveBeenCalled()
      expect(onLate).toHaveBeenCalledTimes(1)
      expect(onLate).toHaveBeenCalledWith('/tmp/slow-next')

      children[0]?.emit('exit', 1)
      expect(openRequests(ports[1]).map((request) => request.path)).toEqual(['/tmp/slow-next'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the remembered root when a rejected reopen leaves the project open', async () => {
    const children: FakeChild[] = []
    const ports: FakePort[] = []
    const runtime = createHostRuntime({
      fork: () => {
        const child = new FakeChild()
        children.push(child)
        return child
      },
      createChannel: () => {
        const port2 = new FakePort()
        ports.push(port2)
        return {
          port1: new FakePort() as never,
          port2: port2 as never
        }
      }
    })

    runtime.start()
    const first = runtime.openProject('/tmp/mini-next')
    const opened = ports[0]?.sent[0] as { request: { id: string } }
    ports[0]?.emit('message', {
      data: { id: opened.request.id, type: 'project.opened', root: '/tmp/mini-next' }
    })
    await expect(first).resolves.toEqual({ ok: true, root: '/tmp/mini-next' })

    const reopen = runtime.openProject('/tmp/mini-next')
    const reopenRequest = ports[0]?.sent[1] as { request: { id: string } }
    ports[0]?.emit('message', {
      data: {
        id: reopenRequest.request.id,
        type: 'project.rejected',
        error: 'The project watch did not start in time.'
      }
    })
    await vi.waitFor(() => {
      expect(ports[0]?.sent.some((message) => {
        const envelope = message as { request?: { type?: string } }
        return envelope.request?.type === 'project.get'
      })).toBe(true)
    })
    const lookup = ports[0]?.sent.find((message) => {
      const envelope = message as { request?: { type?: string } }
      return envelope.request?.type === 'project.get'
    }) as { request: { id: string } }
    ports[0]?.emit('message', {
      data: { id: lookup.request.id, type: 'project.state', root: '/tmp/mini-next' }
    })
    await expect(reopen).resolves.toEqual({
      ok: false,
      error: 'The project watch did not start in time.'
    })

    children[0]?.emit('exit', 1)
    await vi.waitFor(() => {
      expect(ports[1]?.sent.some((message) => {
        const envelope = message as { request?: { type?: string; path?: string } }
        return envelope.request?.type === 'project.open' && envelope.request.path === '/tmp/mini-next'
      })).toBe(true)
    })
  })

  it('forwards valid briefs.updated events and drops others', () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({ port1: new FakePort() as never, port2: port2 as never })
    })
    const onBriefs = vi.fn()
    runtime.onBriefsUpdated(onBriefs)
    runtime.start()

    const snapshot = {
      root: '/tmp/app',
      hostId: 'host-a',
      settled: true,
      briefs: { 'file:a.ts': { status: 'current', line: 'Greets' } },
      notices: []
    }
    for (const payload of [snapshot, { ...snapshot, briefs: { 'file:a.ts': { status: 'odd', line: null } } }]) {
      port2.emit('message', {
        data: { type: HOST_MESSAGE.event, event: { type: 'briefs.updated', payload } }
      })
    }
    expect(onBriefs).toHaveBeenCalledTimes(1)
    expect(onBriefs).toHaveBeenCalledWith(snapshot)
  })

  it('forwards heartbeat and project.changed events', () => {
    const port2 = new FakePort()
    const runtime = createHostRuntime({
      fork: () => new FakeChild(),
      createChannel: () => ({
        port1: new FakePort() as never,
        port2: port2 as never
      })
    })
    const onHeartbeat = vi.fn()
    const onChanged = vi.fn()
    runtime.onHeartbeat(onHeartbeat)
    runtime.onProjectChanged(onChanged)
    runtime.start()

    port2.emit('message', {
      data: {
        type: HOST_MESSAGE.event,
        event: { type: 'heartbeat', payload: { at: 9, count: 1 } }
      }
    })
    port2.emit('message', {
      data: {
        type: HOST_MESSAGE.event,
        event: { type: 'project.changed', payload: { root: '/tmp/app', paths: ['page.tsx'] } }
      }
    })

    expect(onHeartbeat).toHaveBeenCalledWith({ at: 9, count: 1 })
    expect(onChanged).toHaveBeenCalledWith({ root: '/tmp/app', paths: ['page.tsx'] })
  })
})
