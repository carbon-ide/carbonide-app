// A stand-in for `codex app-server`. Tests run it as a real child process over stdio.
// FAKE_CODEX_LOG receives every client message, one JSON object per line, after a first line with the process cwd.
// The text of a turn picks what it does.
// FAKE_CODEX_LOSE_ROLLBACK never answers the first rollback. The process
//   'before' or 'after': exits before or after it applies the rollback.
//   'late': keeps running, and applies the rollback shortly after its input closes.
//   'stubborn': keeps running and ignores SIGTERM. It never applies the rollback.
//   'orphan': leaves a child that holds the output open until the file FAKE_CODEX_LOG.release exists.
// FAKE_CODEX_EXIT decides what happens once the input closes. The process
//   'slow': exits a moment later.
//   'never': keeps running, and ignores SIGTERM too.
// FAKE_CODEX_ASK_ON_INTERRUPT asks for an approval after an interrupt, and ends the turn once it has a reply.
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const { FAKE_CODEX_LOG, FAKE_CODEX_ACCOUNT, FAKE_CODEX_REQUIREMENTS, FAKE_CODEX_HANG, FAKE_CODEX_REJECT } = process.env
const { FAKE_CODEX_LOSE_ROLLBACK, FAKE_CODEX_ASK_ON_INTERRUPT, FAKE_CODEX_EXIT } = process.env
const HISTORY = `${FAKE_CODEX_LOG}.turns`
const LOST = `${FAKE_CODEX_LOG}.lost`
const THREAD = 'thread-1'
const CHILD = 'thread-child'
const NO_REPLY = Symbol('no reply')
const waiting = new Map()
let handshake = 'none'
let nextServerId = 0
let turns = 0
let activeTurn = null
let goal = null

const log = (entry) => FAKE_CODEX_LOG && appendFileSync(FAKE_CODEX_LOG, `${JSON.stringify(entry)}\n`)
let batch = null
const send = (message) => {
  const line = `${JSON.stringify(message)}\n`
  if (batch) batch.push(line)
  else process.stdout.write(line)
}
const notify = (method, params) => send({ method, params })
const say = (delta, threadId = THREAD) =>
  notify('item/agentMessage/delta', { threadId, turnId: activeTurn, itemId: `m-${threadId}`, delta })

function ask(method, params) {
  const id = nextServerId++
  send({ id, method, params: { threadId: THREAD, turnId: activeTurn, itemId: 'i-1', ...params } })
  return new Promise((resolve) => waiting.set(id, resolve))
}

// Turn ids outlive the process, as they do in a real Codex thread.
const history = () => (existsSync(HISTORY) ? JSON.parse(readFileSync(HISTORY, 'utf8')) : [])
const saveHistory = (ids) => FAKE_CODEX_LOG && writeFileSync(HISTORY, JSON.stringify(ids))

let onInputEnd = () => process.exit(0)
if (FAKE_CODEX_EXIT === 'slow') onInputEnd = () => setTimeout(() => process.exit(0), 300)
if (FAKE_CODEX_EXIT === 'never') {
  process.on('SIGTERM', () => {})
  onInputEnd = () => setTimeout(() => process.exit(0), 30_000)
}

// Gives up after 30 seconds, so a failed test leaves no process behind.
const HOLD_OUTPUT = `
  const release = process.argv[1]
  const started = Date.now()
  setInterval(() => {
    if (require('node:fs').existsSync(release) || Date.now() - started > 30000) process.exit(0)
  }, 20)`

function rollback({ numTurns }) {
  const lose = existsSync(LOST) ? undefined : FAKE_CODEX_LOSE_ROLLBACK
  const apply = () => saveHistory(history().slice(0, -numTurns))
  if (lose) writeFileSync(LOST, '')
  if (lose === 'before') process.exit(3)
  if (lose === 'late') {
    onInputEnd = () =>
      setTimeout(() => {
        apply()
        process.exit(0)
      }, 300)
    return NO_REPLY
  }
  if (lose === 'stubborn') {
    process.on('SIGTERM', () => log({ signal: 'SIGTERM' }))
    onInputEnd = () => setTimeout(() => process.exit(0), 30_000)
    return NO_REPLY
  }
  if (lose === 'orphan') {
    spawn(process.execPath, ['-e', HOLD_OUTPUT, `${FAKE_CODEX_LOG}.release`], { stdio: ['ignore', 'inherit', 'ignore'] })
    return NO_REPLY
  }
  apply()
  if (lose === 'after') process.exit(3)
  return { thread: { id: THREAD } }
}

function beginTurn() {
  turns += 1
  activeTurn = `turn-${process.pid}-${turns}`
  saveHistory([...history(), activeTurn])
  return { id: activeTurn, status: 'inProgress', items: [], error: null }
}

function endTurn(status = 'completed', error = null) {
  const id = activeTurn
  activeTurn = null
  notify('turn/completed', { threadId: THREAD, turn: { id, status, items: [], error } })
}

async function runTurn(text) {
  notify('turn/started', { threadId: THREAD, turn: { id: activeTurn, status: 'inProgress', items: [] } })
  say('Hello ')
  say('café')
  notify('item/completed', {
    threadId: THREAD,
    item: { type: 'agentMessage', id: `m-${THREAD}`, text: 'Hello café' }
  })
  if (text.includes('hold')) return
  if (text.includes('crash')) process.exit(3)
  if (text.includes('fail')) return endTurn('failed', { message: 'Model overloaded', codexErrorInfo: 'serverOverloaded' })
  if (text.includes('command')) {
    const item = { type: 'commandExecution', id: 'i-1', command: 'npm test' }
    notify('item/started', { threadId: THREAD, item })
    const reply = await ask('item/commandExecution/requestApproval', { command: 'npm test', reason: 'Run the tests' })
    say(`command:${reply.result.decision}`)
  }
  if (text.includes('edit')) {
    const item = { type: 'fileChange', id: 'i-1', changes: [{ path: 'app/page.tsx' }] }
    notify('item/started', { threadId: THREAD, item })
    const reply = await ask('item/fileChange/requestApproval', { reason: null })
    say(`edit:${reply.result.decision}`)
  }
  if (text.includes('question')) {
    const reply = await ask('item/tool/requestUserInput', {
      questions: [
        { id: 'q1', header: 'File', question: 'Which file?', options: [{ label: 'a.ts', description: 'First' }] },
        { id: 'q2', header: 'Why', question: 'Why?', options: null }
      ]
    })
    say(`answers:${JSON.stringify(reply.result.answers)}`)
  }
  if (text.includes('withdraw')) {
    void ask('item/commandExecution/requestApproval', { command: 'ls' })
    notify('serverRequest/resolved', { threadId: THREAD, requestId: nextServerId - 1 })
  }
  if (text.includes('subagent')) {
    const item = { type: 'collabAgentToolCall', id: 'c-1', prompt: 'Look', receiverThreadIds: [CHILD] }
    notify('item/started', { threadId: THREAD, item: { ...item, agentsStates: {} } })
    say('child text', CHILD)
    notify('turn/completed', { threadId: CHILD, turn: { id: 'child-turn', status: 'completed', error: null } })
    notify('item/completed', {
      threadId: THREAD,
      item: { ...item, agentsStates: { [CHILD]: { status: 'completed', message: 'Found it' } } }
    })
    say(' after subagent')
  }
  if (text.includes('plan')) {
    notify('turn/plan/updated', {
      threadId: THREAD,
      explanation: 'Two steps',
      plan: [
        { step: 'Read', status: 'completed' },
        { step: 'Write', status: 'inProgress' }
      ]
    })
  }
  if (text.includes('unknown')) {
    const reply = await ask('item/tool/call', { tool: 'x' })
    say(`refused:${reply.error.code}`)
  }
  setTimeout(() => {
    endTurn()
    runGoal()
  }, 30)
}

function runGoal() {
  if (!goal || activeTurn) return
  const { id } = beginTurn()
  notify('turn/started', { threadId: THREAD, turn: { id } })
  say('goal work')
  notify('thread/goal/updated', { threadId: THREAD, goal: { objective: goal, status: 'complete' } })
  goal = null
  endTurn()
}

function opened(params) {
  return {
    thread: { id: THREAD },
    model: params.model ?? 'gpt-default',
    reasoningEffort: 'medium',
    cwd: params.cwd,
    instructionSources: existsSync(join(params.cwd, 'AGENTS.md')) ? [join(params.cwd, 'AGENTS.md')] : []
  }
}

const methods = {
  'account/read': () => ({
    account: FAKE_CODEX_ACCOUNT === 'none' ? null : { type: 'chatgpt', email: 'user@example.com', planType: 'plus' },
    requiresOpenaiAuth: true
  }),
  'configRequirements/read': () => ({ requirements: JSON.parse(FAKE_CODEX_REQUIREMENTS ?? 'null') }),
  'model/list': ({ cursor }) =>
    cursor
      ? {
          data: [
            {
              id: 'b',
              model: 'gpt-default',
              displayName: 'Default',
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
              defaultReasoningEffort: 'low'
            }
          ],
          nextCursor: null
        }
      : {
          data: [
            { id: 'a', model: 'gpt-other', displayName: 'Other', supportedReasoningEfforts: [] },
            { id: 'h', model: 'gpt-hidden', displayName: 'Hidden', hidden: true }
          ],
          nextCursor: 'next'
        },
  'account/rateLimits/read': () => ({
    rateLimits: { limitId: 'codex', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1700000000 } }
  }),
  'thread/start': opened,
  'thread/resume': opened,
  'thread/read': () => ({ thread: { id: THREAD, turns: history().map((id) => ({ id })) } }),
  'thread/rollback': rollback,
  'thread/goal/set': ({ objective }) => {
    goal = objective
    setTimeout(runGoal, 0)
    return { goal: { objective, status: 'active' } }
  },
  'thread/goal/clear': () => {
    goal = null
    return { cleared: true }
  },
  'thread/compact/start': () => {
    setTimeout(() => {
      notify('item/completed', { threadId: THREAD, item: { type: 'contextCompaction', id: 'k-1' } })
    }, 10)
    return {}
  },
  'turn/start': ({ input }) => {
    const turn = beginTurn()
    setTimeout(() => void runTurn(input[0].text), 0)
    return { turn }
  },
  'turn/steer': ({ input, expectedTurnId }) => {
    const turnId = activeTurn
    say(`steered:${input[0].text}:${expectedTurnId === activeTurn}`)
    if (input[0].text === 'finish') endTurn()
    return { turnId }
  },
  'turn/interrupt': () => {
    setTimeout(async () => {
      if (FAKE_CODEX_ASK_ON_INTERRUPT) await ask('item/commandExecution/requestApproval', { command: 'late' })
      endTurn('interrupted')
    }, 0)
    return {}
  }
}

function receive(message) {
  log(message)
  if (message.method === undefined) {
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
    return
  }
  if (message.method === 'initialize') {
    handshake = 'initialize'
    send({ id: message.id, result: { userAgent: 'fake' } })
    return
  }
  if (message.method === 'initialized') {
    handshake = 'ready'
    return
  }
  if (handshake !== 'ready') {
    send({ id: message.id, error: { code: -32600, message: 'Not initialized' } })
    return
  }
  if (message.method === FAKE_CODEX_HANG) return
  if (message.method === FAKE_CODEX_REJECT) {
    send({ id: message.id, error: { code: -32600, message: 'Rejected' } })
    return
  }
  if (message.method === 'turn/start' && message.params.input[0].text === 'instant') {
    // One write, so the client reads the reply and the end of the turn together.
    const { id } = beginTurn()
    activeTurn = null
    const reply = { id: message.id, result: { turn: { id } } }
    const ended = { method: 'turn/completed', params: { threadId: THREAD, turn: { id, status: 'completed' } } }
    process.stdout.write(`${JSON.stringify(reply)}\n${JSON.stringify(ended)}\n`)
    return
  }
  if (message.method === 'thread/goal/set' && message.params.objective === 'instant') {
    // One write, so the client reads the reply and the whole goal turn together.
    goal = message.params.objective
    batch = []
    send({ id: message.id, result: { goal: { objective: goal, status: 'active' } } })
    runGoal()
    process.stdout.write(batch.join(''))
    batch = null
    return
  }
  const method = methods[message.method]
  if (!method) {
    send({ id: message.id, error: { code: -32601, message: 'Unknown method' } })
    return
  }
  const result = method(message.params)
  if (result !== NO_REPLY) send({ id: message.id, result })
}

log({ cwd: process.cwd(), pid: process.pid })
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  const lines = buffer.split('\n')
  buffer = lines.pop()
  for (const line of lines) receive(JSON.parse(line))
})
process.stdin.on('end', () => onInputEnd())
