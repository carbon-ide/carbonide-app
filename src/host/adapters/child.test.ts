import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FAKE_CAPABILITIES } from '../../shared/adapters'
import { createChildAdapter, HARNESS_CHILD_MESSAGE, startHarnessChild } from './child'

describe('startHarnessChild', () => {
  it('runs a harness as its own child, streams an event, and can be cancelled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-harness-child-'))
    const script = join(dir, 'fake-harness.mjs')
    writeFileSync(
      script,
      `
        import { stdin, stdout } from 'node:process'
        let buffer = ''
        stdin.setEncoding('utf8')
        stdin.on('data', (chunk) => {
          buffer += chunk
          const lines = buffer.split('\\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            if (!line.trim()) continue
            const message = JSON.parse(line)
            if (message.type === '${HARNESS_CHILD_MESSAGE.start}') {
              stdout.write(JSON.stringify({
                type: '${HARNESS_CHILD_MESSAGE.event}',
                event: { type: 'text', sessionId: message.sessionId, text: 'child:' + message.cwd }
              }) + '\\n')
            }
            if (message.type === '${HARNESS_CHILD_MESSAGE.cancel}') {
              stdout.write(JSON.stringify({
                type: '${HARNESS_CHILD_MESSAGE.event}',
                event: { type: 'session.ended', sessionId: message.sessionId, reason: 'cancelled' }
              }) + '\\n')
              process.exit(0)
            }
          }
        })
      `
    )

    const child = startHarnessChild({
      command: process.execPath,
      args: [script],
      cwd: dir
    })
    const events: Array<{ type: string; text?: string; reason?: string }> = []
    child.onEvent((event) => {
      events.push(event)
    })

    child.send({
      type: HARNESS_CHILD_MESSAGE.start,
      sessionId: 'child-1',
      cwd: dir
    })

    const started = Date.now()
    while (!events.some((event) => event.type === 'text') && Date.now() - started < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(events[0]).toMatchObject({ type: 'text', text: `child:${dir}` })

    child.send({ type: HARNESS_CHILD_MESSAGE.cancel, sessionId: 'child-1' })
    while (!events.some((event) => event.type === 'session.ended') && Date.now() - started < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(events.some((event) => event.type === 'session.ended' && event.reason === 'cancelled')).toBe(
      true
    )
    child.kill()
  })
})

describe('createChildAdapter', () => {
  it('starts the fake harness in a child, waits for permission and a question, then finishes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'carbonide-child-adapter-'))
    writeFileSync(join(dir, 'AGENTS.md'), 'Stay in the worktree.')
    const script = join(dir, 'child-adapter.cjs')
    writeFileSync(
      script,
      `
        const adapterEvents = []
        let pending = null
        process.stdin.setEncoding('utf8')
        let buffer = ''
        function emit(event) {
          process.stdout.write(JSON.stringify({ type: 'carbonide.harness.event', event }) + '\\n')
        }
        process.stdin.on('data', (chunk) => {
          buffer += chunk
          const lines = buffer.split('\\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            if (!line.trim()) continue
            const message = JSON.parse(line)
            if (message.type === 'carbonide.harness.start') {
              emit({ type: 'text', sessionId: message.sessionId, text: 'child-start' })
              emit({ type: 'permission', sessionId: message.sessionId, requestId: 'p1', tool: 'Write', detail: 'worktree' })
              pending = 'permission'
            }
            if (message.type === 'carbonide.harness.permission' && pending === 'permission') {
              emit({ type: 'question', sessionId: 's-child', requestId: 'q1', prompt: 'Which file?' })
              pending = 'question'
            }
            if (message.type === 'carbonide.harness.question' && pending === 'question') {
              emit({ type: 'text', sessionId: 's-child', text: 'answered ' + message.answer })
              emit({ type: 'session.ended', sessionId: 's-child', reason: 'completed' })
            }
          }
        })
      `
    )

    const adapter = createChildAdapter({
      provider: 'fake',
      capabilities: FAKE_CAPABILITIES,
      modulePath: script
    })
    const events: Array<{ type: string; text?: string; reason?: string }> = []
    const handle = await adapter.start({
      sessionId: 's-child',
      cwd: dir,
      prompt: 'Go',
      permissionMode: 'supervised',
      model: 'fake-model',
      instructions: [],
      emit: (event) => {
        events.push(event)
      }
    })

    const started = Date.now()
    while (!events.some((event) => event.type === 'permission') && Date.now() - started < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    handle.answerPermission('p1', 'allow')
    while (!events.some((event) => event.type === 'question') && Date.now() - started < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    handle.answerQuestion('q1', 'AGENTS.md')
    while (!events.some((event) => event.type === 'session.ended') && Date.now() - started < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(events.map((event) => event.type)).toEqual([
      'text',
      'permission',
      'question',
      'text',
      'session.ended'
    ])
    expect(events.at(-1)).toMatchObject({ reason: 'completed' })
  })
})
