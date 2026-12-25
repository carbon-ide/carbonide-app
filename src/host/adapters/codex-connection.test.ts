import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { endProcess } from './codex-connection'

const platform = process.platform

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
