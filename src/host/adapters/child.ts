import { spawn, type ChildProcess } from 'node:child_process'
import type {
  AdapterCapabilities,
  AdapterEvent,
  AdapterProvider,
  PermissionDecision
} from '../../shared/adapters'
import { loadProjectInstructions } from './instructions'
import type { AdapterSessionContext, AdapterSessionHandle, AgentAdapter } from './types'

export const HARNESS_CHILD_MESSAGE = {
  start: 'carbonide.harness.start',
  cancel: 'carbonide.harness.cancel',
  event: 'carbonide.harness.event',
  permission: 'carbonide.harness.permission',
  question: 'carbonide.harness.question'
} as const

export type HarnessChildHandle = {
  pid: number | undefined
  send: (message: unknown) => void
  kill: () => void
  onEvent: (listener: (event: AdapterEvent) => void) => void
  onExit: (listener: (code: number | null) => void) => void
}

export type HarnessSpawn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv }
) => ChildProcess

export function spawnHarnessProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv }
): ChildProcess {
  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'inherit']
  })
}

export function attachHarnessChild(child: ChildProcess): HarnessChildHandle {
  const eventListeners = new Set<(event: AdapterEvent) => void>()
  const exitListeners = new Set<(code: number | null) => void>()
  let buffer = ''
  let finished = false

  function finish(code: number | null): void {
    if (finished) {
      return
    }
    finished = true
    for (const listener of exitListeners) {
      listener(code)
    }
  }

  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    buffer += chunk
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) {
        continue
      }
      try {
        const parsed = JSON.parse(trimmed) as { type?: string; event?: AdapterEvent }
        if (parsed.type === HARNESS_CHILD_MESSAGE.event && parsed.event) {
          for (const listener of eventListeners) {
            listener(parsed.event)
          }
        }
      } catch {
        // Ignore a malformed child line. The session fails later if no end event arrives.
      }
    }
  })

  child.stdin?.on('error', () => {
    // The process end handler reports the failed session.
  })
  child.stdout?.on('error', () => {
    // The process end handler reports the failed session.
  })
  child.on('error', () => {
    finish(null)
  })
  child.on('close', (code) => {
    finish(code)
  })

  return {
    pid: child.pid,
    send: (message) => {
      child.stdin?.write(`${JSON.stringify(message)}\n`)
    },
    kill: () => {
      child.kill('SIGTERM')
    },
    onEvent: (listener) => {
      eventListeners.add(listener)
    },
    onExit: (listener) => {
      exitListeners.add(listener)
    }
  }
}

export function startHarnessChild(options: {
  command: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  spawn?: HarnessSpawn
}): HarnessChildHandle {
  const spawnChild = options.spawn ?? spawnHarnessProcess
  const child = spawnChild(options.command, options.args, {
    cwd: options.cwd,
    env: {
      ...(options.env ?? process.env),
      ELECTRON_RUN_AS_NODE: '1'
    }
  })
  return attachHarnessChild(child)
}

function childCommand(): { command: string; env: NodeJS.ProcessEnv } {
  return {
    command: process.execPath,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  }
}

export function createChildAdapter(options: {
  provider: AdapterProvider
  capabilities: AdapterCapabilities
  modulePath: string
  spawn?: HarnessSpawn
}): AgentAdapter {
  async function startInChild(context: AdapterSessionContext): Promise<AdapterSessionHandle> {
    const runtime = childCommand()
    const child = startHarnessChild({
      command: runtime.command,
      args: [options.modulePath],
      cwd: context.cwd,
      env: runtime.env,
      spawn: options.spawn
    })

    let ended = false
    child.onEvent((event) => {
      if (event.type === 'session.ended') {
        ended = true
      }
      context.emit(event)
      if (event.type === 'session.ended') {
        child.kill()
      }
    })
    child.onExit(() => {
      if (!ended) {
        ended = true
        context.emit({
          type: 'session.ended',
          sessionId: context.sessionId,
          reason: 'error',
          error: 'The harness child exited before the session finished.'
        })
      }
    })

    child.send({
      type: HARNESS_CHILD_MESSAGE.start,
      sessionId: context.sessionId,
      cwd: context.cwd,
      prompt: context.prompt,
      permissionMode: context.permissionMode,
      model: context.model,
      instructions: context.instructions.length > 0 ? context.instructions : loadProjectInstructions(context.cwd)
    })

    return {
      sessionId: context.sessionId,
      cwd: context.cwd,
      answerPermission: (requestId: string, decision: PermissionDecision) => {
        child.send({ type: HARNESS_CHILD_MESSAGE.permission, requestId, decision })
      },
      answerQuestion: (requestId: string, answer: string) => {
        child.send({ type: HARNESS_CHILD_MESSAGE.question, requestId, answer })
      },
      cancel: () => {
        child.send({ type: HARNESS_CHILD_MESSAGE.cancel, sessionId: context.sessionId })
      }
    }
  }

  return {
    provider: options.provider,
    capabilities: () => options.capabilities,
    start: startInChild,
    resume: async (context) => {
      if (!options.capabilities.resume) {
        throw new Error('This adapter cannot resume.')
      }
      return startInChild(context)
    }
  }
}
