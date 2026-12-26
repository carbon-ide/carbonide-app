import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  PERMISSION_MODE_LABELS,
  VENDOR_PROVIDERS,
  type AdapterEvent,
  type AdapterProvider,
  type PermissionMode
} from '../shared/adapters'
import {
  MAX_ANSWER_FILES,
  TOO_MANY_FILES,
  type ChatAgent,
  type ChatAgentResult,
  type ChatAnswerRequest,
  type ChatEvent,
  type ChatResult,
  type ChatSendRequest
} from '../shared/chat'
import type { SessionHost } from './adapters/session'
import type { AgentRunHost } from './agent-runs'
import { canonicalRoot } from './project-teardown'
import { folderIdentity, isSameFolder, type FolderIdentity } from './run-files'

export type ChatHost = {
  /** Resolves when the turn has started, or with the reason why it did not. */
  send: (request: ChatSendRequest) => Promise<ChatResult>
  stop: (chatId: string) => ChatResult
  answer: (request: ChatAnswerRequest) => ChatResult
  /** The agent of the chat, or the one its first turn would use. */
  agent: (chatId: string) => Promise<ChatAgentResult>
  /** Handles an event of a chat's session. Returns false when no chat owns that session. */
  take: (event: AdapterEvent) => boolean
  /** Forgets the chats of every project but the open one and says so. Whatever their sessions still send is dropped. */
  releaseOthers: (openCanonicalRoot: string | null) => void
}

export type ChatHostOptions = {
  sessions: SessionHost
  agentRuns: AgentRunHost
  /** The open project with the folder that was at its path when it was opened, or null. */
  project: () => { root: string; canonicalRoot: string; folder: FolderIdentity | null } | null
  /** Runs work in turn with project and run requests, so none of them changes a run halfway. */
  inProjectQueue: <T>(work: () => T) => Promise<T>
  publish: (event: ChatEvent) => void
  publishRuns: () => void
}

type Chat = {
  id: string
  root: string
  canonicalRoot: string
  /** The folder that the user opened. Null when it was missing, and then no folder at the path is taken for it. */
  folder: FolderIdentity | null
  agent: ChatAgent | null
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
  /** The open questions that take files, with the set each belongs to, by request id. */
  questions: Map<string, string>
  /** How many files the answers of each set had so far. */
  files: Map<string, number>
}

type Started = { sessionId: string; runId: string; resuming: boolean; starting: ReturnType<SessionHost['start']> }

/** The agent asks before it acts, unless the user chose another mode. */
const DEFAULT_MODE: PermissionMode = 'supervised'

/** Events that arrive even when the agent has not answered. */
const SILENT_EVENTS: ReadonlySet<AdapterEvent['type']> = new Set([
  'session.started',
  'session.ended',
  'warning',
  'instructions',
  'usage-limits'
])

const PROVIDER_LABELS: Record<AdapterProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  fake: 'The test agent'
}

const STOPPED = 'The turn was stopped before the agent started.'
const OTHER_PROJECT = 'Another project was opened before the turn started, so it was not sent.'
const NEW_SESSION =
  'The edits of the earlier turns were accepted or discarded, so the agent starts again without the earlier messages.'

function failed(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

export function createChatHost(options: ChatHostOptions): ChatHost {
  const { sessions, agentRuns, project, inProjectQueue, publish, publishRuns } = options
  const chats = new Map<string, Chat>()
  /** The running turns by session id. */
  const turns = new Map<string, Turn>()

  /** Another folder was put at the path, so the chat and its permission mode do not belong to it. */
  function isReplaced({ canonicalRoot: path, folder }: Chat): boolean {
    return existsSync(path) && !isSameFolder(path, folder)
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
    const isOpen = open?.root === request.root
    const canonical = isOpen ? open.canonicalRoot : canonicalRoot(request.root)
    const chat: Chat = {
      id: request.chatId,
      root: request.root,
      canonicalRoot: canonical,
      // The path can lead to another folder since the user opened the project and chose the mode.
      folder: isOpen ? open.folder : folderIdentity(canonical),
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
    turn: Turn | null
  ): Promise<ChatAgentResult> {
    const problems: string[] = []
    for (const provider of requested ? [requested] : VENDOR_PROVIDERS) {
      const { available, login, capabilities } = await sessions.describe(provider)
      if (turn?.cancelled) {
        return failed(STOPPED)
      }
      const label = PROVIDER_LABELS[provider]
      if (login && login.state !== 'ready') {
        problems.push(`${label}: ${login.hint ?? 'The login could not be checked.'}`)
        continue
      }
      const { permissionModes, resume } = capabilities
      if (available && permissionModes.length > 0) {
        return { ok: true, agent: { provider, label, permissionModes, resume } }
      }
      problems.push(available ? `${label} allows no permission mode.` : `${label} is not available.`)
    }
    return failed(`No agent is ready. ${problems.join(' ')}`)
  }

  /** The run of the earlier turns, or a new one when that run was accepted, discarded, or belongs elsewhere. */
  function openRun(
    chat: Chat,
    openedRoot: string
  ): { ok: true; id: string; cwd: string; reused: boolean } | { ok: false; error: string } {
    const previous = chat.session?.runId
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
    prompt: string,
    agent: { provider: AdapterProvider; permissionMode: PermissionMode },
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
    if (!existsSync(chat.root)) {
      return failed(`The project folder ${chat.root} is missing. Put it back, then try again.`)
    }
    if (canonicalRoot(chat.root) !== open.canonicalRoot || isReplaced(chat)) {
      return failed('The project path now leads to another folder, so the turn was not sent. Open the project again.')
    }
    const run = openRun(chat, open.canonicalRoot)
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
    if (previous?.answered && !run.reused) {
      publish({ chatId: chat.id, event: { type: 'warning', sessionId, message: NEW_SESSION } })
    }
    const starting = resuming
      ? sessions.resume({ sessionId, prompt, permissionMode: agent.permissionMode })
      : sessions.start({ ...agent, cwd: run.cwd, prompt }, sessionId)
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
    const { provider, label, permissionModes } = chat.agent
    const permissionMode = request.permissionMode ?? DEFAULT_MODE
    if (!permissionModes.includes(permissionMode)) {
      return failed(`${label} does not offer ${PERMISSION_MODE_LABELS[permissionMode]}. Choose another permission mode.`)
    }
    const started = await inProjectQueue(() => startTurn(request.prompt, { provider, permissionMode }, turn))
    if (!started.ok) {
      return started
    }
    const result = await started.starting
    if (result.ok) {
      // A session that was cancelled while it started may have nothing to resume.
      if (!turn.cancelled && chat.session?.id === started.sessionId) {
        chat.session.answered = true
      }
      return { ok: true }
    }
    const began = started.resuming || turn.answered
    if (!began && chat.session?.id === started.sessionId) {
      chat.session = null
      // The vendor may be signed out by now, so the next turn checks again.
      chat.agent = null
    }
    // A session that ended with an event already told the user why.
    const reported = !turns.delete(started.sessionId)
    void reviewRun(started.runId, !began)
    return reported ? { ok: true } : failed(turn.cancelled ? STOPPED : result.error)
  }

  /** Puts the files in the text, because no vendor takes attachments in the answer to a question. */
  function answerQuestion(
    turn: Turn,
    sessionId: string,
    requestId: string,
    answer: string,
    files: string[]
  ): ChatResult {
    if (files.length === 0) {
      return sessions.answerQuestion(sessionId, requestId, answer)
    }
    const setId = turn.questions.get(requestId)
    if (setId === undefined) {
      return failed('This question does not take files.')
    }
    const total = (turn.files.get(setId) ?? 0) + files.length
    if (total > MAX_ANSWER_FILES) {
      return failed(TOO_MANY_FILES)
    }
    const text = [answer, ...files.map((path) => `Attached file: ${path}`)].filter(Boolean).join('\n')
    const result = sessions.answerQuestion(sessionId, requestId, text)
    if (result.ok) {
      turn.files.set(setId, total)
    }
    return result
  }

  return {
    agent: async (chatId) => {
      const chosen = chats.get(chatId)?.agent
      if (chosen) {
        return { ok: true, agent: chosen }
      }
      return chooseAgent(undefined, null).catch((error: unknown) =>
        failed(error instanceof Error ? error.message : 'The agents could not be checked.')
      )
    },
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
        questions: new Map(),
        files: new Map()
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
      return 'decision' in request
        ? sessions.answerPermission(turn.sessionId, request.requestId, request.decision, request.feedback?.trim())
        : answerQuestion(turn, turn.sessionId, request.requestId, request.answer, request.files ?? [])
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
      if (event.type === 'question' && event.files) {
        turn.questions.set(event.requestId, event.setId ?? event.requestId)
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
        const replaced = isReplaced(chat)
        if (replaced && chat.turn) {
          // The path did not change, so nothing else stops the turn, and no rail could after this.
          chat.turn.cancelled = true
          if (chat.turn.sessionId) {
            sessions.cancel(chat.turn.sessionId)
          }
        }
        if (replaced || chat.canonicalRoot !== openRoot) {
          chat.released = true
          chats.delete(chat.id)
          publish({ chatId: chat.id, event: { type: 'chat.released' } })
        }
      }
    }
  }
}
