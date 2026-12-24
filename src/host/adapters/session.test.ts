import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FAKE_CAPABILITIES, type AdapterEvent } from '../../shared/adapters'
import { createFakeAdapter } from './fake'
import { handleAdapterRequest } from './requests'
import { createSessionHost } from './session'

function worktree(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'carbonide-adapter-'))
  writeFileSync(join(cwd, 'AGENTS.md'), 'Stay in the worktree.')
  return cwd
}

function collect(host: ReturnType<typeof createSessionHost>): AdapterEvent[] {
  const events: AdapterEvent[] = []
  host.onEvent((event) => {
    events.push(event)
  })
  return events
}

async function waitFor(
  events: AdapterEvent[],
  predicate: (event: AdapterEvent) => boolean
): Promise<AdapterEvent> {
  const started = Date.now()
  while (Date.now() - started < 1000) {
    const match = events.find(predicate)
    if (match) {
      return match
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for an adapter event. Saw: ${events.map((event) => event.type).join(', ')}`)
}

describe('createSessionHost', () => {
  it('starts a fake adapter, streams, waits for permission, asks a question, and finishes', async () => {
    const host = createSessionHost({
      adapters: [createFakeAdapter()],
      env: {},
      run: async () => ({ code: null, stdout: '', stderr: '', timedOut: false, missing: true })
    })
    const events = collect(host)
    const cwd = worktree()

    const started = await host.start({
      provider: 'fake',
      cwd,
      prompt: 'Update the brief',
      permissionMode: 'supervised'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }

    await waitFor(events, (event) => event.type === 'text' && event.sessionId === started.sessionId)
    await waitFor(events, (event) => event.type === 'tool')
    const permission = await waitFor(events, (event) => event.type === 'permission')
    expect(permission.type).toBe('permission')
    if (permission.type !== 'permission') {
      return
    }
    expect(host.answerPermission(started.sessionId, permission.requestId, 'allow')).toEqual({ ok: true })

    const question = await waitFor(events, (event) => event.type === 'question')
    expect(question.type).toBe('question')
    if (question.type !== 'question') {
      return
    }
    expect(host.answerQuestion(started.sessionId, question.requestId, 'AGENTS.md')).toEqual({ ok: true })

    const ended = await waitFor(events, (event) => event.type === 'session.ended')
    expect(ended).toMatchObject({ type: 'session.ended', reason: 'completed' })
    expect(events.some((event) => event.type === 'session.started' && event.cwd === cwd)).toBe(true)
    expect(
      events.some((event) => event.type === 'text' && event.text.includes('Loaded AGENTS.md'))
    ).toBe(true)
  })

  it('cancels while waiting for permission', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const started = await host.start({
      provider: 'fake',
      cwd: worktree(),
      prompt: 'Stop early',
      permissionMode: 'supervised'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    await waitFor(events, (event) => event.type === 'permission')
    expect(host.cancel(started.sessionId)).toEqual({ ok: true })
    const ended = await waitFor(events, (event) => event.type === 'session.ended')
    expect(ended).toMatchObject({ reason: 'cancelled' })
  })

  it('rejects a missing worktree, an unavailable vendor adapter, and a mode the adapter does not offer', async () => {
    const host = createSessionHost({
      adapters: [createFakeAdapter({ ...FAKE_CAPABILITIES, permissionModes: ['supervised'] })]
    })
    await expect(
      host.start({
        provider: 'fake',
        cwd: '/tmp/carbonide-missing-worktree',
        prompt: 'Nope',
        permissionMode: 'supervised'
      })
    ).resolves.toMatchObject({ ok: false })
    await expect(
      host.start({
        provider: 'claude',
        cwd: worktree(),
        prompt: 'Nope',
        permissionMode: 'supervised'
      })
    ).resolves.toEqual({ ok: false, error: 'That adapter is not available yet.' })
    await expect(
      host.start({
        provider: 'fake',
        cwd: worktree(),
        prompt: 'Nope',
        permissionMode: 'full-access'
      })
    ).resolves.toEqual({
      ok: false,
      error: 'That permission mode is not available for this adapter.'
    })
  })

  it('lists honest capabilities and does not start a session after a project change', async () => {
    const host = createSessionHost({
      adapters: [createFakeAdapter({ ...FAKE_CAPABILITIES, rewind: false, attachments: false })],
      env: {},
      run: async () => ({ code: null, stdout: '', stderr: '', timedOut: false, missing: true })
    })
    const listed = await host.list()
    const fake = listed.find((entry) => entry.provider === 'fake')
    const claude = listed.find((entry) => entry.provider === 'claude')
    expect(fake?.available).toBe(true)
    expect(fake?.capabilities.rewind).toBe(false)
    expect(fake?.capabilities.attachments).toBe(false)
    expect(claude?.available).toBe(false)
    expect(claude?.login?.state).toBe('unavailable')

    host.noteProjectChanged(['.git/HEAD', 'app/page.tsx'])
    expect(host.startedSessionCount()).toBe(0)
  })

  it('resumes a finished fake session in the same worktree', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const cwd = worktree()
    const started = await host.start({
      provider: 'fake',
      cwd,
      prompt: 'First turn',
      permissionMode: 'auto'
    })
    expect(started.ok).toBe(true)
    if (!started.ok) {
      return
    }
    const question = await waitFor(events, (event) => event.type === 'question')
    if (question.type !== 'question') {
      return
    }
    host.answerQuestion(started.sessionId, question.requestId, 'README.md')
    await waitFor(events, (event) => event.type === 'session.ended')

    const resumed = await host.resume({ sessionId: started.sessionId, prompt: 'Second turn' })
    expect(resumed).toEqual({ ok: true, sessionId: started.sessionId })
    await waitFor(
      events,
      (event) => event.type === 'text' && event.text.includes('Second turn') && event.text.includes(cwd)
    )
  })
})

describe('handleAdapterRequest', () => {
  it('starts the fake adapter through protocol-agnostic host requests', async () => {
    const host = createSessionHost({ adapters: [createFakeAdapter()] })
    const events = collect(host)
    const cwd = worktree()
    const response = await handleAdapterRequest(host, {
      id: '1',
      type: 'adapter.start',
      provider: 'fake',
      cwd,
      prompt: 'From the host',
      permissionMode: 'auto'
    })
    expect(response.type).toBe('adapter.started')
    if (response.type !== 'adapter.started') {
      return
    }
    await waitFor(events, (event) => event.type === 'question')
    const listed = await handleAdapterRequest(host, { id: '2', type: 'adapter.list' })
    expect(listed.type).toBe('adapter.listed')
    expect(JSON.stringify(listed)).not.toMatch(/app-server|claude-agent-sdk|@cursor\/sdk/)
  })
})
