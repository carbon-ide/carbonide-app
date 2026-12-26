import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VENDOR_PROVIDERS, type AdapterEvent, type AdapterProvider, type PermissionMode } from '../shared/adapters'
import {
  PROVIDER_LABELS,
  answerText,
  chatPermissionMode,
  type ChatAnswerRequest,
  type ChatEvent,
  type ChatMessage,
  type ChatResult,
  type ChatSendRequest,
  type ModelChoice
} from '../shared/chat'
import type { SessionHost } from './adapters/session'
import type { AgentRunHost } from './agent-runs'
import { gitHead } from './briefs/git'
import {
  buildHandoff,
  estimateTokens,
  fitsWindow,
  historyBudget,
  renderHistory,
  renderMessage,
  type HistoryMessage
} from './handoff'
import { canonicalRoot } from './project-teardown'

export type ChatHost = {
  /** Resolves when the turn has started, or with the reason why it did not. */
  send: (request: ChatSendRequest) => Promise<ChatResult>
  stop: (chatId: string) => ChatResult
  answer: (request: ChatAnswerRequest) => ChatResult
  /** Handles an event of a chat's session. Returns false when no chat owns that session. */
  take: (event: AdapterEvent) => boolean
  /** Forgets the chats of every project but the open one and says so. Whatever their sessions still send is dropped. */
  releaseOthers: (openCanonicalRoot: string | null) => void
  /** Removes the saved histories. The host is about to exit. */
  close: () => void
}

export type ChatHostOptions = {
  sessions: SessionHost
  agentRuns: AgentRunHost
  /** The open project, or null. */
  project: () => { root: string; canonicalRoot: string } | null
  /** Runs work in turn with project and run requests, so none of them changes a run halfway. */
  inProjectQueue: <T>(work: () => T) => Promise<T>
  publish: (event: ChatEvent) => void
  publishRuns: () => void
}

type Agent = ModelChoice & { permissionMode: PermissionMode }

type Session = {
  id: string
  runId: string
  /** False until the agent started or did something. Before that a vendor may have nothing to resume. */
  answered: boolean
  /** The session got the earlier messages as text, so one that replaces it before it answered needs them too. */
  handedOff: boolean
  /** What its context window holds, when the vendor reports it. */
  usedTokens: number | null
}

type Chat = {
  id: string
  root: string
  canonicalRoot: string
  agent: Agent | null
  session: Session | null
  /** The visible messages, for a session that has to go on without the earlier one. */
  history: HistoryMessage[]
  /** A private folder outside the project, once a session needed the whole history. */
  historyDir: string | null
  turn: Turn | null
  released: boolean
}

type Turn = {
  chat: Chat
  /** Null until the session is registered, which happens after the login check. */
  sessionId: string | null
  runId: string | null
  cancelled: boolean
  /** The agent sent an event of this turn, so the turn began even if its start reports a failure. */
  answered: boolean
  /** The message that the agent is writing. Null when its next text starts a new one. */
  reply: HistoryMessage | null
  /** The questions that the agent asked, by request id. */
  questions: Map<string, Extract<AdapterEvent, { type: 'question' }>>
}

type Started = {
  sessionId: string
  runId: string
  resuming: boolean
  /** What this turn added to the history of the chat. */
  request: HistoryMessage[]
  /** What the chat goes back to when the session does not start. */
  previous: Pick<Chat, 'agent' | 'session'>
  starting: ReturnType<SessionHost['start']>
}

/** Events that arrive even when the agent has not answered. */
const SILENT_EVENTS: ReadonlySet<AdapterEvent['type']> = new Set([
  'session.started',
  'session.ended',
  'warning',
  'instructions',
  'usage-limits',
  'context-usage'
])

/** The newest messages up to this length are passed on. A longer history would not fit next to the work itself. */
const MAX_HISTORY_LENGTH = 200_000
/** The part of it that all referred threads together can take. */
const MAX_LINKED_LENGTH = MAX_HISTORY_LENGTH / 4
const LINKED_LEFT_OUT = '(Earlier messages of the referred threads were left out.)'
const REST_LEFT_OUT = '\n(The rest of this message was left out.)'

const STOPPED = 'The turn was stopped before the agent started.'
const OTHER_PROJECT = 'Another project was opened before the turn started, so it was not sent.'
const STILL_STOPPING =
  'The earlier turn of this thread is still stopping in its copy of the project, so the message was not sent. Send it again in a moment.'
const NEW_SESSION =
  'The edits of the earlier turns were accepted or discarded, so the agent starts again without the earlier messages.'
const NEW_SESSION_WITH_HISTORY =
  'The edits of the earlier turns were accepted or discarded, so the agent starts a new session in a new copy of the project. It gets the earlier messages as text.'

const HISTORY_NOTE =
  'These are the earlier messages of this conversation. You are in a new session, so the files can differ from what they say.'

function failed(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

/**
 * The newest messages that fit, in their order. Referred threads get only room that the other messages leave, so they
 * cannot push out the conversation that refers to them.
 */
function transcript(messages: ChatMessage[]): string {
  const newestFirst = [...messages.entries()].reverse()
  const blocks = new Map<number, string>()
  let room = MAX_HISTORY_LENGTH
  /** Everything before this message is left out. */
  let start = 0
  let oldestKept = messages.length
  for (const [index, { from, text, linked }] of newestFirst) {
    if (linked) {
      continue
    }
    const block = renderMessage(from, text)
    if (block.length > room) {
      start = oldestKept
      if (blocks.size === 0) {
        // The text is cut before it is wrapped, so the block stays whole.
        blocks.set(
          index,
          renderMessage(from, `(The start of this message was left out.)\n${text.slice(-MAX_HISTORY_LENGTH)}`)
        )
        start = index
        room = 0
      }
      break
    }
    blocks.set(index, block)
    room -= block.length
    oldestKept = index
  }

  const linkedRoom = Math.min(MAX_LINKED_LENGTH, room)
  let left = linkedRoom
  for (const [index, { from, text, linked }] of newestFirst) {
    if (!linked || index < start) {
      continue
    }
    const block = renderMessage(from, text)
    if (block.length > left) {
      // Its end is cut, because its start says who wrote it.
      const kept = text.length - (block.length - left) - REST_LEFT_OUT.length
      const cut = left === linkedRoom && kept > 0 ? [renderMessage(from, text.slice(0, kept) + REST_LEFT_OUT)] : []
      blocks.set(index, [LINKED_LEFT_OUT, ...cut].join('\n\n'))
      break
    }
    blocks.set(index, block)
    left -= block.length
  }

  const kept = [...blocks].sort(([a], [b]) => a - b).map(([, block]) => block)
  return [...(start > 0 ? ['(Earlier messages were left out.)'] : []), ...kept].join('\n\n')
}

/** The prompt with what its agent has not seen. */
function fullPrompt({ prompt, added = [] }: ChatSendRequest, history: ChatMessage[] = []): string {
  return [
    ...(history.length === 0
      ? []
      : [`<earlier_messages>\n${HISTORY_NOTE}\n\n${transcript(history)}\n</earlier_messages>`]),
    ...(added.length > 0 ? [`<added_context>\n${transcript(added)}\n</added_context>`] : []),
    prompt
  ].join('\n\n')
}

function toHistory(messages: ChatMessage[]): HistoryMessage[] {
  return messages.map(({ from, text }) => ({ role: from, text }))
}

/** Null for a detached HEAD, and without git. */
async function projectBranch(root: string): Promise<string | null> {
  return /^refs\/heads\/(\S+)/.exec((await gitHead(root)) ?? '')?.[1] ?? null
}

function modelKey({ provider, model = '' }: ModelChoice): string {
  return `${provider}:${model}`
}

export function createChatHost(options: ChatHostOptions): ChatHost {
  const { sessions, agentRuns, project, inProjectQueue, publish, publishRuns } = options
  const chats = new Map<string, Chat>()
  /** The running turns by session id. */
  const turns = new Map<string, Turn>()
  /** The last turn that got each run. Only that one may make the run ready for review. */
  const owners = new Map<string, Turn>()
  /** The context window of each model that has reported it. */
  const windows = new Map<string, number>()

  /** Undefined when it is not known, so the handoff assumes a small one. */
  function windowOf(agent: Agent): number | undefined {
    return windows.get(modelKey(agent)) ?? sessions.contextWindow(agent.provider, agent.model ?? null)
  }

  /** Null when the request would replace a chat for a project that is not open. The chat stays, so it can be stopped. */
  function chatFor(request: ChatSendRequest): Chat | null {
    const known = chats.get(request.chatId)
    if (known?.root === request.root) {
      return known
    }
    const open = project()
    if (known && open?.root !== request.root) {
      return null
    }
    if (known?.turn) {
      // The same folder was opened by another path, so the turn still runs.
      return known
    }
    const chat: Chat = {
      id: request.chatId,
      root: request.root,
      canonicalRoot: open?.root === request.root ? open.canonicalRoot : canonicalRoot(request.root),
      agent: null,
      session: null,
      history: [],
      historyDir: null,
      turn: null,
      released: false
    }
    if (known) {
      forgetHistory(known)
    }
    chats.set(chat.id, chat)
    return chat
  }

  function forgetHistory(chat: Chat): void {
    if (chat.historyDir) {
      try {
        rmSync(chat.historyDir, { recursive: true, force: true })
      } catch {
        // Another process can hold the file open on Windows. A leftover file must not stop a project change or the exit.
      }
      chat.historyDir = null
    }
  }

  /** Puts the earlier messages before the prompt. What does not fit stays readable in a file. */
  function withHistory(chat: Chat, prompt: string, agent: Agent): string {
    // The project stays unchanged, and only this user can read the folder.
    chat.historyDir ??= mkdtempSync(join(tmpdir(), 'carbonide-history-'))
    const path = join(chat.historyDir, 'history.txt')
    const { text, shortened } = buildHandoff(chat.history, historyBudget(prompt, windowOf(agent)), path)
    if (shortened) {
      writeFileSync(path, renderHistory(chat.history), { mode: 0o600 })
    }
    return `${text}\n\n${prompt}`
  }

  /** Asks each vendor for its own login state. Carbonide never reads or passes on a credential. */
  async function chooseAgent(
    requested: AdapterProvider | undefined,
    turn: Turn
  ): Promise<{ ok: true; agent: Pick<Agent, 'provider' | 'permissionMode'> } | { ok: false; error: string }> {
    const problems: string[] = []
    for (const provider of requested ? [requested] : VENDOR_PROVIDERS) {
      const { available, login, capabilities } = await sessions.describe(provider)
      if (turn.cancelled) {
        return failed(STOPPED)
      }
      const label = PROVIDER_LABELS[provider]
      if (login && login.state !== 'ready') {
        problems.push(`${label}: ${login.hint ?? 'The login could not be checked.'}`)
        continue
      }
      const permissionMode = chatPermissionMode(capabilities)
      if (available && permissionMode) {
        return { ok: true, agent: { provider, permissionMode } }
      }
      problems.push(available ? `${label} allows no permission mode that chat can use.` : `${label} is not available.`)
    }
    return failed(`No agent is ready. ${problems.join(' ')}`)
  }

  /** The run of the earlier turns, or a new one when that run was accepted, discarded, or belongs elsewhere. */
  function openRun(
    chat: Chat,
    openedRoot: string,
    savedRunId: string | undefined
  ): { ok: true; id: string; cwd: string; reused: boolean } | { ok: false; error: string } {
    // Two chats must never edit the same copy.
    const taken = [...chats.values()].some((other) => other !== chat && other.session?.runId === savedRunId)
    const previous = chat.session?.runId ?? (taken ? undefined : savedRunId)
    const relation = previous ? agentRuns.relation(previous, chat.root) : null
    if (previous && (relation === 'own' || relation === 'moved')) {
      // A project change does not wait for a slow agent, so the turn of a chat that is gone can still write here.
      const folder = agentRuns.folder(previous)
      if (folder && sessions.worksIn(folder)) {
        return failed(STILL_STOPPING)
      }
      const reopened = agentRuns.resume(previous)
      if (reopened.ok) {
        return { ok: true, id: previous, cwd: reopened.run.cwd, reused: true }
      }
      if (!reopened.finished) {
        // The run still has the earlier edits, so the chat keeps it and the user can try again.
        return failed(reopened.error)
      }
    }
    const started = agentRuns.start(chat.root, openedRoot)
    return started.ok ? { ok: true, id: started.run.id, cwd: started.run.cwd, reused: false } : started
  }

  /** Runs in the project queue. The session is registered before this returns, so leaving the project stops it. */
  function startTurn(
    request: ChatSendRequest,
    agent: Agent,
    branch: string | null,
    turn: Turn
  ): ({ ok: true } & Started) | { ok: false; error: string } {
    const { chat } = turn
    if (turn.cancelled) {
      return failed(STOPPED)
    }
    const open = project()
    if (chat.released || open?.root !== chat.root) {
      return failed(OTHER_PROJECT)
    }
    if (canonicalRoot(chat.root) !== open.canonicalRoot) {
      return failed('The project path now leads to another folder, so the turn was not sent. Open the project again.')
    }
    const run = openRun(chat, open.canonicalRoot, request.runId)
    if (!run.ok) {
      return run
    }
    owners.set(run.id, turn)
    publishRuns()
    const { history: earlier = [], attachments } = request
    if (chat.history.length === 0) {
      // The conversation can be older than this host or this chat, for example after a restart or in a fork.
      chat.history = toHistory(earlier)
    }
    const prompt = fullPrompt(request)
    const { agent: before, session: previous } = chat
    const switched = before !== null && before.provider !== agent.provider
    // The vendor takes the whole conversation along to another of its models, so that has to fit.
    const tooSmall =
      before !== null &&
      previous?.answered === true &&
      modelKey(before) !== modelKey(agent) &&
      !fitsWindow(previous.usedTokens ?? estimateTokens(renderHistory(chat.history)), prompt, windowOf(agent))
    // A resumed session can keep the model it was saved with when none is sent. Cursor gets one with every turn. Null
    // asks for the default in the same session, and the adapter then names it.
    const dropsModel =
      request.model !== null &&
      previous?.answered === true &&
      !switched &&
      before?.model !== undefined &&
      agent.model === undefined &&
      agent.provider !== 'cursor'
    const resuming = run.reused && previous?.answered === true && !switched && !tooSmall && !dropsModel
    const handingOff =
      chat.history.length > 0 &&
      (switched || ((tooSmall || dropsModel) && run.reused) || (previous?.handedOff === true && !previous.answered))
    const sessionId = resuming ? previous.id : randomUUID()
    const { provider, model, effort, serviceTier, permissionMode } = agent
    const options = { model, effort, serviceTier, attachments }
    const passesHistory = !resuming && !handingOff && earlier.length > 0
    let text = passesHistory ? fullPrompt(request, earlier) : prompt
    if (handingOff) {
      try {
        text = withHistory(chat, prompt, agent)
      } catch {
        void reviewRun(run.id, turn, !run.reused)
        return failed('The earlier messages could not be saved for the agent, so the prompt was not sent.')
      }
    }
    const messages: HistoryMessage[] = [
      { role: 'user', text: request.prompt, ...(attachments ? { attachments } : {}) },
      ...toHistory(request.added ?? [])
    ]
    turn.sessionId = sessionId
    turn.runId = run.id
    turns.set(sessionId, turn)
    chat.agent = agent
    chat.session = {
      id: sessionId,
      runId: run.id,
      answered: resuming,
      handedOff: handingOff || passesHistory,
      usedTokens: resuming ? previous.usedTokens : null
    }
    chat.history.push(...messages)
    publish({ chatId: chat.id, event: { type: 'chat.started', runId: run.id, provider, branch } })
    const note = (text: string): void =>
      publish({ chatId: chat.id, event: { type: 'warning', sessionId, message: text } })
    if (handingOff) {
      const label = PROVIDER_LABELS[provider]
      note(
        switched
          ? `${label} goes on from here in a new session. It gets the first request and the last messages, without tool output and attached files.`
          : tooSmall
            ? `${label} goes on in a new session, because the conversation may not fit the chosen model. It gets the first request and the last messages.`
            : dropsModel
              ? `${label} goes on in a new session, because the last one could keep the model that was chosen for it. It gets the first request and the last messages.`
              : `${label} starts again in a new session, because the last one ended before the agent answered. It gets the first request and the last messages.`
      )
    } else if (previous?.answered && !run.reused) {
      note(passesHistory ? NEW_SESSION_WITH_HISTORY : NEW_SESSION)
    }
    const starting = resuming
      ? sessions.resume({ sessionId, prompt: text, ...options, replaceModel: true })
      : sessions.start({ provider, permissionMode, ...options, cwd: run.cwd, prompt: text }, sessionId)
    return {
      ok: true,
      sessionId,
      runId: run.id,
      resuming,
      request: messages,
      previous: { agent: before, session: previous },
      starting
    }
  }

  /** Reads the edits of a turn that ended, so the user can accept or discard them. */
  async function reviewRun(runId: string, turn: Turn, discardUnchanged = false): Promise<void> {
    await inProjectQueue(() => {
      if (owners.get(runId) !== turn) {
        // Another turn got the run while this waited, and its agent is at work there.
        return
      }
      const reviewed = agentRuns.stop(runId, project()?.root)
      if (discardUnchanged && reviewed.ok && agentRuns.unchanged(runId)) {
        agentRuns.discard(runId)
      }
      publishRuns()
    }).catch(() => {
      // The run stays listed as running, and its own Stop can try again.
    })
  }

  async function runTurn(request: ChatSendRequest, turn: Turn): Promise<ChatResult> {
    const { chat } = turn
    const { provider, effort, serviceTier } = request
    const model = request.model ?? undefined
    let agent = chat.agent
    if (!agent || (provider && provider !== agent.provider)) {
      const chosen = await chooseAgent(provider, turn)
      if (!chosen.ok) {
        return chosen
      }
      agent = { ...chosen.agent, model, effort, serviceTier }
    } else if (provider || request.model === null) {
      agent = { ...agent, model, effort, serviceTier }
    }
    const next = agent
    const branch = await projectBranch(chat.root)
    const started = await inProjectQueue(() => startTurn(request, next, branch, turn))
    if (!started.ok) {
      return started
    }
    const forgetRequest = (): void => {
      chat.history = chat.history.filter((message) => !started.request.includes(message))
    }
    const result = await started.starting
    if (result.ok) {
      // A session that was cancelled while it started may have nothing to resume. The vendor may also confirm a start
      // before it saved anything, so a session that got a handoff counts only once the agent did something.
      if (!turn.cancelled && chat.session?.id === started.sessionId && !chat.session.handedOff) {
        chat.session.answered = true
      }
      // An adapter that is stopped while it starts ends the turn itself, without having sent the message.
      const endedUnsent = turn.cancelled && !turn.answered && chat.turn !== turn
      if (endedUnsent) {
        forgetRequest()
        return failed(STOPPED)
      }
      return { ok: true }
    }
    const began = started.resuming || turn.answered
    const { previous } = started
    if (!turn.answered) {
      forgetRequest()
    }
    if (!began && chat.session?.id === started.sessionId) {
      // After a failed switch the earlier session can still go on. Without one, the next turn checks the login again.
      chat.session = previous.session?.answered || previous.session?.handedOff ? previous.session : null
      chat.agent = chat.session ? previous.agent : null
    }
    turns.delete(started.sessionId)
    // An empty run goes away, unless the chat still goes on in it.
    void reviewRun(started.runId, turn, !began && chat.session?.runId !== started.runId)
    // An agent that did something has the prompt. Otherwise the sender must know that nothing was received.
    return turn.answered ? { ok: true } : failed(turn.cancelled ? STOPPED : result.error)
  }

  return {
    send: async (request) => {
      const chat = chatFor(request)
      if (!chat) {
        return failed(OTHER_PROJECT)
      }
      if (chat.turn) {
        return failed('Wait for the current turn to finish, or stop it first.')
      }
      const turn: Turn = {
        chat,
        sessionId: null,
        runId: null,
        cancelled: false,
        answered: false,
        reply: null,
        questions: new Map()
      }
      chat.turn = turn
      let result: ChatResult
      try {
        result = await runTurn(request, turn)
      } catch (error) {
        result = failed(error instanceof Error ? error.message : 'The turn could not be started.')
      }
      if (!result.ok && chat.turn === turn) {
        chat.turn = null
      }
      if (!result.ok && !chat.session && !chat.turn) {
        // Nothing started, so the next turn can go to another vendor.
        chat.agent = null
      }
      return result
    },
    stop: (chatId) => {
      const turn = chats.get(chatId)?.turn
      if (!turn) {
        return failed('No turn is running.')
      }
      turn.cancelled = true
      if (turn.sessionId) {
        sessions.cancel(turn.sessionId)
      }
      return { ok: true }
    },
    answer: (request) => {
      const turn = chats.get(request.chatId)?.turn
      if (!turn?.sessionId) {
        return failed('No turn is running.')
      }
      if ('decision' in request) {
        return sessions.answerPermission(turn.sessionId, request.requestId, request.decision)
      }
      const { chat, reply } = turn
      const question = turn.questions.get(request.requestId)
      let noted: HistoryMessage[] = []
      if (question) {
        // An answer is a decision of the user that a later session has to know. A secret one is never passed on.
        noted = [
          { role: 'agent', text: question.prompt },
          { role: 'user', text: answerText(question, request.answer) }
        ]
        // The agent can react before the call returns, and its reaction comes after the answer.
        chat.history.push(...noted)
        turn.reply = null
      }
      const result = sessions.answerQuestion(turn.sessionId, request.requestId, request.answer)
      if (result.ok) {
        turn.questions.delete(request.requestId)
      } else if (question) {
        // A refused answer never reached the agent.
        chat.history = chat.history.filter((message) => !noted.includes(message))
        turn.reply = reply
      }
      return result
    },
    take: (event) => {
      const turn = turns.get(event.sessionId)
      if (!turn) {
        return false
      }
      const { chat } = turn
      if (!SILENT_EVENTS.has(event.type)) {
        turn.answered = true
        if (chat.session?.id === event.sessionId) {
          chat.session.answered = true
        }
      }
      if (event.type === 'text' || (event.type === 'plan' && event.explanation && event.steps.length === 0)) {
        const text = event.type === 'text' ? event.text : (event.explanation ?? '')
        if (turn.reply && event.type === 'text') {
          turn.reply.text += text
        } else {
          const message: HistoryMessage = { role: 'agent', text }
          chat.history.push(message)
          turn.reply = event.type === 'text' ? message : null
        }
      } else if (!SILENT_EVENTS.has(event.type)) {
        turn.reply = null
      }
      if (event.type === 'question') {
        turn.questions.set(event.requestId, event)
      }
      if (event.type === 'context-usage' && chat.session?.id === event.sessionId) {
        chat.session.usedTokens = event.usedTokens
        if (chat.agent) {
          windows.set(modelKey(chat.agent), event.maxTokens)
        }
      }
      if (event.type === 'compacted' && chat.session?.id === event.sessionId) {
        chat.session.usedTokens = null
      }
      if (event.type === 'session.ended') {
        // Leaving the project cancels a session without a Stop from the user.
        turn.cancelled ||= event.reason === 'cancelled'
        turns.delete(event.sessionId)
        if (chat.turn === turn) {
          chat.turn = null
        }
        if (turn.runId) {
          void reviewRun(turn.runId, turn)
        }
      }
      if (!chat.released) {
        publish({ chatId: chat.id, event })
      }
      return true
    },
    releaseOthers: (openRoot) => {
      for (const chat of [...chats.values()]) {
        if (chat.canonicalRoot !== openRoot) {
          chat.released = true
          chats.delete(chat.id)
          forgetHistory(chat)
          publish({ chatId: chat.id, event: { type: 'chat.released' } })
        }
      }
    },
    close: () => {
      for (const chat of chats.values()) {
        forgetHistory(chat)
      }
    }
  }
}
