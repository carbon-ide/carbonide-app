import { randomUUID } from 'node:crypto'
import { VENDOR_PROVIDERS, type AdapterEvent, type AdapterProvider, type PermissionMode } from '../shared/adapters'
import type {
  ChatAnswerRequest,
  ChatControlRequest,
  ChatEvent,
  ChatResult,
  ChatSendRequest,
  ChatSteerRequest
} from '../shared/chat'
import type { SessionHost } from './adapters/session'
import type { AgentRunHost } from './agent-runs'
import { folderSetup, userSetup } from './agent-setup'
import { prepareMessage, type PreparedMessage } from './chat-message'
import { canonicalRoot } from './project-teardown'

export type ChatHost = {
  /** Resolves when the turn has started, or with the reason why it did not. */
  send: (request: ChatSendRequest) => Promise<ChatResult>
  steer: (request: ChatSteerRequest) => Promise<ChatResult>
  control: (request: ChatControlRequest) => Promise<ChatResult>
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
  /** The home folder with the user's own skills and MCP servers. */
  home?: string
}

type Agent = { provider: AdapterProvider; permissionMode: PermissionMode; takesImages: boolean }

/** What the skills, plugins, and MCP servers looked like for the last turn that the agent took. */
type Setup = { agent: string; project: string }

type Chat = {
  id: string
  root: string
  canonicalRoot: string
  agent: Agent | null
  model?: string
  /** `answered` is false until the agent started or did something. Before that a vendor may have nothing to resume. */
  session: { id: string; runId: string; answered: boolean; setup: Setup } | null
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
  /** The session reported its start, so it also reports its end. */
  began: boolean
}

type Started = {
  sessionId: string
  runId: string
  resuming: boolean
  setup: Setup
  starting: ReturnType<SessionHost['start']>
}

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
const RELOADED = 'Skills, plugins, or MCP servers changed, so the agent restarts with them. It keeps the conversation.'
const PROJECT_SETUP_CHANGED =
  "The project's skills, plugins, or MCP servers changed. The agent works in its own copy of the project, so it gets them after you accept or discard its edits, or in a new chat."
const NO_TURN = 'No turn is running.'
const TURN_RUNNING = 'Wait for the current turn to finish, or stop it first.'

function failed(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

export function createChatHost(options: ChatHostOptions): ChatHost {
  const { sessions, agentRuns, project, inProjectQueue, publish, publishRuns, home } = options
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
        publish({ chatId: turn.chat.id, event: { type: 'chat.agent', provider, label, capabilities } })
        return { ok: true, agent: { provider, permissionMode, takesImages: capabilities.attachments } }
      }
      problems.push(available ? `${label} allows no permission mode that chat can use.` : `${label} is not available.`)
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
    message: PreparedMessage & Pick<ChatSendRequest, 'model' | 'goal'>,
    agent: Agent,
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
    const warn = (text: string): void =>
      publish({ chatId: chat.id, event: { type: 'warning', sessionId, message: text } })
    const setup: Setup = { agent: `${folderSetup(run.cwd)} ${userSetup(home)}`, project: folderSetup(chat.root) }
    const reloaded = resuming && previous.setup.agent !== setup.agent
    // A resumed agent knows the new setup only once it took the turn. Until then, a retry has to tell it again.
    chat.session = { id: sessionId, runId: run.id, answered: resuming, setup: resuming ? previous.setup : setup }
    if (previous?.answered && !run.reused) {
      warn(NEW_SESSION)
    } else if (reloaded) {
      warn(RELOADED)
    } else if (resuming && previous.setup.project !== setup.project) {
      warn(PROJECT_SETUP_CHANGED)
    }
    const { provider, permissionMode } = agent
    // Every turn starts the vendor's own process, so a resumed turn already loads what changed.
    const starting = resuming
      ? sessions.resume({ ...message, sessionId, reloaded })
      : sessions.start({ ...message, provider, permissionMode, cwd: run.cwd }, sessionId)
    return { ok: true, sessionId, runId: run.id, resuming, setup, starting }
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
    if (chat.agent && request.provider && request.provider !== chat.agent.provider) {
      return failed(
        `This chat works with ${PROVIDER_LABELS[chat.agent.provider]}. Choose one of its models, or start an empty chat with /clear.`
      )
    }
    if (!chat.agent) {
      const chosen = await chooseAgent(request.provider, turn)
      if (!chosen.ok) {
        return chosen
      }
      chat.agent = chosen.agent
      chat.model = undefined
    }
    const agent = chat.agent
    const prepared = prepareMessage(request, agent.takesImages)
    if (!prepared.ok) {
      return prepared
    }
    const { prompt, attachments } = prepared
    const { goal } = request
    // A later turn can start a new session, which has to use the model that was chosen before.
    chat.model = request.model ?? chat.model
    const { model } = chat
    const started = await inProjectQueue(() =>
      startTurn({ prompt, attachments, model, goal }, agent, turn)
    )
    if (!started.ok) {
      return started
    }
    const result = await started.starting
    if (result.ok) {
      // A session that was cancelled while it started may have nothing to resume.
      if (!turn.cancelled && chat.session?.id === started.sessionId) {
        chat.session.answered = true
        chat.session.setup = started.setup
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

  function newTurn(chat: Chat, sessionId: string | null = null): Turn {
    const turn: Turn = { chat, sessionId, runId: null, cancelled: false, answered: false, began: false }
    chat.turn = turn
    return turn
  }

  /** Holds the chat while the vendor works without a prompt, so no message starts next to it and Stop can end it. */
  async function controlIdle(chat: Chat, sessionId: string, control: ChatControlRequest['control']): Promise<ChatResult> {
    const turn = newTurn(chat, sessionId)
    turns.set(sessionId, turn)
    let result: ChatResult
    try {
      result = await sessions.control(sessionId, control)
    } catch (error) {
      result = failed(error instanceof Error ? error.message : 'The session could not be changed.')
    }
    if (turns.get(sessionId) !== turn) {
      // The session ended with an event, which already told the user how it went.
      return { ok: true }
    }
    if (result.ok && turn.began) {
      return result
    }
    turns.delete(sessionId)
    if (chat.turn === turn) {
      chat.turn = null
    }
    if (control.type !== 'compact' || (!result.ok && !turn.cancelled)) {
      return result
    }
    if (!chat.released) {
      // Some vendors compact without a session of their own, so nothing else reports the end.
      const reason = turn.cancelled ? 'cancelled' : 'completed'
      publish({ chatId: chat.id, event: { type: 'session.ended', sessionId, reason } })
    }
    return { ok: true }
  }

  return {
    steer: async (request) => {
      const chat = chats.get(request.chatId)
      const sessionId = chat?.turn?.sessionId
      if (!chat?.agent || !sessionId) {
        return failed(NO_TURN)
      }
      const prepared = prepareMessage(request, chat.agent.takesImages)
      return prepared.ok ? sessions.steer(sessionId, prepared.prompt, prepared.attachments) : prepared
    },
    control: async ({ chatId, control }) => {
      const chat = chats.get(chatId)
      if (chat?.turn) {
        return control.type === 'goal' && chat.turn.sessionId
          ? sessions.control(chat.turn.sessionId, control)
          : failed(TURN_RUNNING)
      }
      return chat?.session?.answered
        ? controlIdle(chat, chat.session.id, control)
        : failed('Send a message first. The agent has no conversation yet.')
    },
    send: async (request) => {
      const chat = chatFor(request)
      if (!chat) {
        return failed(OTHER_PROJECT)
      }
      if (chat.turn) {
        return failed(TURN_RUNNING)
      }
      const turn = newTurn(chat)
      let result: ChatResult
      try {
        result = await runTurn(request, turn)
      } catch (error) {
        result = failed(error instanceof Error ? error.message : 'The turn could not be started.')
      }
      if (!result.ok && chat.turn === turn) {
        chat.turn = null
        if (!chat.session) {
          // Nothing answered yet, so the next message chooses the agent again and the rail hears which one it is.
          chat.agent = null
        }
      }
      return result
    },
    stop: (chatId) => {
      const turn = chats.get(chatId)?.turn
      if (!turn) {
        return failed(NO_TURN)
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
        return failed(NO_TURN)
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
      turn.began ||= event.type === 'session.started'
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
