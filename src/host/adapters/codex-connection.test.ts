import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectCodex, endProcess } from './codex-connection'

const platform = process.platform

// Answers the handshake, then keeps running after its input ends and after SIGTERM. It ends by itself
// after 30 seconds, so a failed test does not leave it behind.
const STUBBORN_SERVER = `
  process.on('SIGTERM', () => {})
  setTimeout(() => process.exit(), 30_000)
  process.stdin.once('data', () => console.log(JSON.stringify({ id: 1, result: {} })))`

describe.skipIf(platform === 'win32')('closeAndWait', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('still waits for the exit after SIGKILL when a stall makes every timer late', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const connection = await connectCodex(
      { command: process.execPath, args: ['-e', STUBBORN_SERVER], env: { PATH: process.env.PATH } },
      { onNotification: () => undefined, onRequest: () => undefined, onExit: () => undefined }
    )
    const gone = connection.closeAndWait()
    // Everything that is due runs in one turn, before the exit of the process can be seen.
    vi.advanceTimersByTime(10_000)
    await expect(gone).resolves.toBe(true)
  })

  it('gives the process time to handle SIGTERM when a stall makes the timers late', async () => {
    const log = join(mkdtempSync(join(tmpdir(), 'carbonide-codex-stall-')), 'signal')
    const server = `${STUBBORN_SERVER}
      process.on('SIGTERM', () => {
        require('node:fs').writeFileSync(process.argv[1], 'SIGTERM')
        process.exit()
      })`
    const connection = await connectCodex(
      { command: process.execPath, args: ['-e', server, log], env: { PATH: process.env.PATH } },
      { onNotification: () => undefined, onRequest: () => undefined, onExit: () => undefined }
    )
    const gone = connection.closeAndWait()
    // Blocks this process for longer than both grace periods together, as a busy computer can.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4500)
    await expect(gone).resolves.toBe(true)
    expect(existsSync(log) && readFileSync(log, 'utf8')).toBe('SIGTERM')
  })
})

function fakeChild(exitCode: number | null = null) {
  const kill = vi.fn()
  return { kill, child: { pid: 4321, exitCode, signalCode: null, kill } as unknown as ChildProcess }
}

// A shell script stands in for taskkill, so these run only where one can be started.
describe.skipIf(platform === 'win32')('endProcess', () => {
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform })
    vi.unstubAllEnvs()
  })

  function pretendWindows(): string {
    const root = mkdtempSync(join(tmpdir(), 'carbonide-windows-'))
    Object.defineProperty(process, 'platform', { value: 'win32' })
    vi.stubEnv('SystemRoot', root)
    return root
  }

  it('sends the signal outside Windows', () => {
    const { child, kill } = fakeChild()
    endProcess(child, 'SIGKILL')
    expect(kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('ends the whole process tree on Windows', async () => {
    const root = pretendWindows()
    const log = join(root, 'args')
    mkdirSync(join(root, 'System32'))
    writeFileSync(join(root, 'System32', 'taskkill.exe'), `#!/bin/sh\necho "$@" > '${log}'\n`, { mode: 0o755 })
    const { child, kill } = fakeChild()
    endProcess(child, 'SIGTERM')
    await vi.waitFor(() => expect(existsSync(log) && readFileSync(log, 'utf8')).toBe('/pid 4321 /T /F\n'))
    expect(kill).not.toHaveBeenCalled()
  })

  it('falls back to the signal when taskkill cannot run, and skips a process that already exited', async () => {
    pretendWindows()
    const running = fakeChild()
    const exited = fakeChild(0)
    endProcess(exited.child, 'SIGTERM')
    endProcess(running.child, 'SIGTERM')
    await vi.waitFor(() => expect(running.kill).toHaveBeenCalledWith('SIGTERM'))
    expect(exited.kill).not.toHaveBeenCalled()
  })

  it('falls back to the signal when starting taskkill throws', () => {
    const file = join(pretendWindows(), 'file')
    writeFileSync(file, '')
    // A path below a regular file makes spawn throw ENOTDIR instead of emitting an error.
    vi.stubEnv('SystemRoot', file)
    const { child, kill } = fakeChild()
    expect(() => endProcess(child, 'SIGTERM')).not.toThrow()
    expect(kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
  })
})
