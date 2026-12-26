import { randomUUID } from 'node:crypto'
import { VENDOR_PROVIDERS, type AdapterEvent, type AdapterProvider, type PermissionMode } from '../shared/adapters'
import {
  PROVIDER_LABELS,
  type ChatAnswerRequest,
  type ChatEvent,
  type ChatMessage,
  type ChatResult,
  type ChatSendRequest
} from '../shared/chat'
import type { SessionHost } from './adapters/session'
import type { AgentRunHost } from './agent-runs'
import { gitHead } from './briefs/git'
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

type Agent = { provider: AdapterProvider; permissionMode: PermissionMode }

type Chat = {
  id: string
  root: string
  canonicalRoot: string
  agent: Agent | null
  /** `answered` is false until the agent started or did something. Before that a vendor may have nothing to resume. */
  session: { id: string; runId: string; answered: boolean } | null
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
}

type Started = { sessionId: string; runId: string; resuming: boolean; starting: ReturnType<SessionHost['start']> }

/**
 * Edits stay in the run worktree, so the agent may make them unasked. Auto lets the vendor approve requests instead of
 * the user, so neither it nor full access is chosen for them.
 */
const DEFAULT_MODES: PermissionMode[] = ['accept-edits', 'supervised']

/** Events that arrive even when the agent has not answered. */
const SILENT_EVENTS: ReadonlySet<AdapterEvent['type']> = new Set([
  'session.started',
  'session.ended',
  'warning',
  'instructions',
  'usage-limits'
])

/** The newest messages up to this length are passed on. A longer history would not fit next to the work itself. */
const MAX_HISTORY_LENGTH = 200_000

const STOPPED = 'The turn was stopped before the agent started.'
const OTHER_PROJECT = 'Another project was opened before the turn started, so it was not sent.'
const NEW_SESSION =
  'The edits of the earlier turns were accepted or discarded, so the agent starts again without the earlier messages.'
const NEW_SESSION_WITH_HISTORY =
  'The edits of the earlier turns were accepted or discarded, so the agent starts a new session in a new copy of the project. It gets the earlier messages as text.'

const HISTORY_NOTE =
  'These are the earlier messages of this conversation. You are in a new session, so the files can differ from what they say.'

function failed(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

function transcript(messages: ChatMessage[]): string {
  const speakers = { user: 'User', agent: 'Agent', context: 'Context' }
  const lines: string[] = []
  let length = 0
  for (const message of [...messages].reverse()) {
    const line = `${speakers[message.from]}: ${message.text}`
    length += line.length
    if (length > MAX_HISTORY_LENGTH) {
      lines.push(lines.length === 0 ? line.slice(-MAX_HISTORY_LENGTH) : '(Earlier messages were left out.)')
      break
    }
    lines.push(line)
  }
  return lines.reverse().join('\n\n')
}

/** The prompt with what its agent has not seen. A resumed session already has the history. */
function fullPrompt({ prompt, history = [], added = [] }: ChatSendRequest, resuming: boolean): string {
  return [
    ...(resuming || history.length === 0
      ? []
      : [`<earlier_messages>\n${HISTORY_NOTE}\n\n${transcript(history)}\n</earlier_messages>`]),
    ...(added.length > 0 ? [`<added_context>\n${transcript(added)}\n</added_context>`] : []),
    prompt
  ].join('\n\n')
}

/** Null for a detached HEAD, and without git. */
async function projectBranch(root: string): Promise<string | null> {
  return /^refs\/heads\/(\S+)/.exec((await gitHead(root)) ?? '')?.[1] ?? null
}

export function createChatHost(options: ChatHostOptions): ChatHost {
  const { sessions, agentRuns, project, inProjectQueue, publish, publishRuns } = options
  const chats = new Map<string, Chat>()
  /** The running turns by session id. */
  const turns = new Map<string, Turn>()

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
      turn: null,
      released: false
    }
    chats.set(chat.id, chat)
    return chat
  }

  /** Asks each vendor for its own login state. Carbonide never reads or passes on a credential. */
  async function chooseAgent(
    requested: AdapterProvider | undefined,
    turn: Turn
  ): Promise<{ ok: true; agent: Agent } | { ok: false; error: string }> {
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
      const permissionMode = DEFAULT_MODES.find((mode) => capabilities.permissionModes.includes(mode))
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
    publishRuns()
    const previous = chat.session
    const resuming = run.reused && previous?.answered === true
    const sessionId = resuming ? previous.id : randomUUID()
    turn.sessionId = sessionId
    turn.runId = run.id
    turns.set(sessionId, turn)
    chat.session = { id: sessionId, runId: run.id, answered: resuming }
    publish({
      chatId: chat.id,
      event: { type: 'chat.started', runId: run.id, provider: agent.provider, branch }
    })
    if (previous?.answered && !run.reused) {
      const message = request.history?.length ? NEW_SESSION_WITH_HISTORY : NEW_SESSION
      publish({ chatId: chat.id, event: { type: 'warning', sessionId, message } })
    }
    const { model, attachments } = request
    const options = { prompt: fullPrompt(request, resuming), attachments }
    const starting = resuming
      ? sessions.resume({ sessionId, model, ...options })
      : sessions.start({ ...agent, cwd: run.cwd, model: model ?? undefined, ...options }, sessionId)
    return { ok: true, sessionId, runId: run.id, resuming, starting }
  }

  /** Reads the edits of a turn that ended, so the user can accept or discard them. */
  async function reviewRun(runId: string, discardUnchanged = false): Promise<void> {
    await inProjectQueue(() => {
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
    if (!chat.agent) {
      const chosen = await chooseAgent(request.provider, turn)
      if (!chosen.ok) {
        return chosen
      }
      chat.agent = chosen.agent
    }
    const agent = chat.agent
    const branch = await projectBranch(chat.root)
    const started = await inProjectQueue(() => startTurn(request, agent, branch, turn))
    if (!started.ok) {
      return started
    }
    const result = await started.starting
    if (result.ok) {
      // A session that was cancelled while it started may have nothing to resume.
      if (!turn.cancelled && chat.session?.id === started.sessionId) {
        chat.session.answered = true
      }
      // An adapter that is stopped while it starts ends the turn itself, without having sent the message.
      const endedUnsent = turn.cancelled && !turn.answered && chat.turn !== turn
      return endedUnsent ? failed(STOPPED) : { ok: true }
    }
    const began = started.resuming || turn.answered
    if (!began && chat.session?.id === started.sessionId) {
      chat.session = null
      // The vendor may be signed out by now, so the next turn checks again.
      chat.agent = null
    }
    turns.delete(started.sessionId)
    void reviewRun(started.runId, !began)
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
      const turn: Turn = { chat, sessionId: null, runId: null, cancelled: false, answered: false }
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
      const sessionId = chats.get(request.chatId)?.turn?.sessionId
      if (!sessionId) {
        return failed('No turn is running.')
      }
      return 'decision' in request
        ? sessions.answerPermission(sessionId, request.requestId, request.decision)
        : sessions.answerQuestion(sessionId, request.requestId, request.answer)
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
      if (event.type === 'session.ended') {
        // Leaving the project cancels a session without a Stop from the user.
        turn.cancelled ||= event.reason === 'cancelled'
        turns.delete(event.sessionId)
        if (chat.turn === turn) {
          chat.turn = null
        }
        if (turn.runId) {
          void reviewRun(turn.runId)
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
          publish({ chatId: chat.id, event: { type: 'chat.released' } })
        }
      }
    }
  }
}
