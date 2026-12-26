import { useCallback, useEffect, useRef, useState } from 'react'
import type { AdapterDescriptor, AdapterEvent, AdapterProvider, AdapterUsageWindow } from '../../shared/adapters'
import {
  isSentAsImage,
  type ChatAgentEvent,
  type ChatApi,
  type ChatCatalog,
  type ChatControl,
  type ChatFile,
  type ChatMessage,
  type ChatResult,
  type ChatTurnEvent,
  type ModelChoice
} from '../../shared/chat'
import {
  EMPTY_DRAFT,
  draftModel,
  namesUnknownSkill,
  toMessage,
  toThread,
  type ContextChip,
  type Draft,
  type EarlierThread
} from './draft'
import { providerLabel, sameChoice } from './modelChoice'

export type ChatItem = {
  /** The text of a `media` item is the path of the image or video. */
  kind: 'user' | 'agent' | 'plan' | 'note' | 'error' | 'media'
  text: string
  files?: ChatFile[]
  chips?: ContextChip[]
}

export type ChatAsk = Extract<AdapterEvent, { type: 'permission' | 'question' }>

export type QueuedMessage = { id: string; draft: Draft }

export type FollowUp = 'queue' | 'steer'

export type ChatState = {
  items: ChatItem[]
  /** Requests that wait for an answer from the user. */
  asks: ChatAsk[]
  /** The ids of the requests whose answer is on its way to the host. */
  answering: string[]
  status: 'idle' | 'running' | 'stopping'
  /** The agent did something between two texts, so the next text is a new message. */
  split: boolean
  queue: QueuedMessage[]
  /** The queued messages that the host has not taken or refused yet, by id, with their item in the transcript. */
  sending: Array<{ id: string; item: ChatItem }>
  /** The message that starts the running turn, until the host took or refused it. */
  starting: ChatItem | null
  /** Queued messages wait for Resume, because the last turn did not end by itself. */
  paused: boolean
  /**
   * The messages that the user sent now, by id and in the order of the clicks. They are first in the queue in that
   * order. Each one joins the running turn if it can, or starts when that turn ends, also when the queue is paused. A
   * message leaves this list when the agent takes it, its own start fails, or the user removes it or presses Stop.
   */
  urgent: string[]
  /** The running turn was started for a message sent now, so Send now on another message does not stop it. */
  urgentTurn: boolean
  /** The turn that refused to be steered with each message, by message id. The message is not steered into it again. */
  refusedBy: Record<string, string>
  /** The queued message that is open for editing. It is not sent until that ends. */
  editing: string | null
  agent: Omit<ChatAgentEvent, 'type'> | null
  sessionId: string | null
  /** The running turn, once the host named it. Only a message that names it can join it. */
  turnId: string | null
  /** The folder the agent works in. */
  cwd: string | null
  instructions: string[]
  usage: AdapterUsageWindow[] | null
  goal: { objective: string; status: string | null } | null
  /** The host holds the chat for a goal change without a turn, so messages wait as they do for a turn. */
  changingGoal: boolean
  suggestion: string | null
  /** How full the context window was when the vendor last reported it. */
  context: Extract<AdapterEvent, { type: 'context-usage' }> | null
}

export const EMPTY_CHAT: ChatState = {
  items: [],
  asks: [],
  answering: [],
  status: 'idle',
  split: false,
  queue: [],
  sending: [],
  starting: null,
  paused: false,
  urgent: [],
  urgentTurn: false,
  refusedBy: {},
  editing: null,
  agent: null,
  sessionId: null,
  turnId: null,
  cwd: null,
  instructions: [],
  usage: null,
  goal: null,
  changingGoal: false,
  suggestion: null,
  context: null
}

const EMPTY_CATALOG: ChatCatalog = { files: [], skills: [] }

function withItem(state: ChatState, kind: ChatItem['kind'], text: string, more?: Partial<ChatItem>): ChatState {
  return { ...state, items: [...state.items, { kind, text, ...more }], split: true }
}

function isSending(state: ChatState, item: ChatItem): boolean {
  return state.sending.some((sent) => sent.item === item)
}

/** The queued message is on its way to the host. */
function markSending(state: ChatState, id: string, item: ChatItem): ChatState {
  return {
    ...state,
    sending: [...state.sending, { id, item }],
    editing: state.editing === id ? null : state.editing
  }
}

/** The messages that were sent now go first, in the order of the clicks. */
function urgentFirst(queue: QueuedMessage[], urgent: string[]): QueuedMessage[] {
  return [
    ...urgent.flatMap((first) => queue.filter(({ id }) => id === first)),
    ...queue.filter(({ id }) => !urgent.includes(id))
  ]
}

function markUrgent(state: ChatState, id: string): ChatState {
  if (state.urgent.includes(id) || !state.queue.some((entry) => entry.id === id)) {
    return state
  }
  const urgent = [...state.urgent, id]
  return { ...state, queue: urgentFirst(state.queue, urgent), urgent }
}

/** A message sent now is on its way. The ones after it wait, because it can come back to its place. */
function sendsUrgent({ sending, urgent }: ChatState): boolean {
  return sending.some(({ id }) => urgent.includes(id))
}

/** The host refused a queued message, or never got it. It was in the queue all along and is shown there again. */
function giveBack(state: ChatState, item: ChatItem): ChatState {
  return isSending(state, item)
    ? {
        ...state,
        items: state.items.filter((other) => other !== item),
        sending: state.sending.filter((sent) => sent.item !== item)
      }
    : state
}

/** The host took the message, so it leaves the queue. */
function taken(state: ChatState, item: ChatItem): ChatState {
  const sent = state.sending.find((other) => other.item === item)
  return {
    ...state,
    starting: state.starting === item ? null : state.starting,
    queue: sent ? state.queue.filter(({ id }) => id !== sent.id) : state.queue,
    urgent: sent ? state.urgent.filter((id) => id !== sent.id) : state.urgent,
    sending: state.sending.filter((other) => other !== sent)
  }
}

/**
 * Whether the queue waits for Resume after a turn that did not complete. A turn that was stopped for a message sent now
 * changes nothing, so the rest of the queue goes on after that message.
 */
function pausedAfter(state: ChatState): boolean {
  return state.urgent.length > 0 && state.status === 'stopping' ? state.paused : true
}

export function applyChatEvent(state: ChatState, event: AdapterEvent | ChatAgentEvent | ChatTurnEvent): ChatState {
  if (event.type === 'chat.turn') {
    // An agent with a goal goes on to more turns by itself. Only the first one was started for the message.
    return { ...state, turnId: event.turnId, urgentTurn: state.turnId === null && state.urgentTurn }
  }
  if (event.type === 'text') {
    const last = state.items.at(-1)
    return !state.split && last?.kind === 'agent'
      ? { ...state, items: [...state.items.slice(0, -1), { kind: 'agent', text: last.text + event.text }] }
      : { ...withItem(state, 'agent', event.text), split: false }
  }
  if (event.type === 'plan') {
    // A plan with steps is a progress update that comes again and again. Without steps, it is the answer itself.
    return event.explanation && event.steps.length === 0
      ? withItem(state, 'plan', event.explanation)
      : { ...state, split: true }
  }
  if (event.type === 'media') {
    const last = state.items.at(-1)
    return last?.kind === 'media' && last.text === event.path ? state : withItem(state, 'media', event.path)
  }
  if (event.type === 'warning') {
    return withItem(state, 'note', event.message)
  }
  if (event.type === 'permission' || event.type === 'question') {
    return { ...state, asks: [...state.asks, event], split: true }
  }
  if (event.type === 'request.resolved') {
    return { ...state, asks: state.asks.filter((ask) => ask.requestId !== event.requestId) }
  }
  if (event.type === 'tool') {
    return { ...state, split: true }
  }
  if (event.type === 'chat.agent') {
    const { provider, label, capabilities } = event
    const next = { ...state, agent: { provider, label, capabilities } }
    // The limits and the suggestion came from the agent before this one.
    return state.agent && state.agent.provider !== provider ? { ...next, usage: null, suggestion: null } : next
  }
  if (event.type === 'session.started') {
    const { sessionId, cwd } = event
    return {
      ...state,
      sessionId,
      cwd,
      // A new session starts with an empty window and without the goal of the one before.
      context: state.context?.sessionId === sessionId ? state.context : null,
      goal: state.sessionId === null || state.sessionId === sessionId ? state.goal : null
    }
  }
  if (event.type === 'context-usage') {
    return { ...state, context: event }
  }
  if (event.type === 'instructions') {
    return { ...state, instructions: event.files }
  }
  if (event.type === 'usage-limits') {
    return { ...state, usage: event.windows }
  }
  if (event.type === 'goal') {
    if (event.status === 'failed') {
      // The agent refused this goal, so the one from before still counts for pause and resume.
      return state
    }
    return { ...state, goal: event.objective ? { objective: event.objective, status: event.status } : null }
  }
  if (event.type === 'suggestion') {
    return { ...state, suggestion: event.text }
  }
  if (event.type === 'compacted') {
    return withItem(state, 'note', 'The conversation was compacted.')
  }
  if (event.type === 'session.ended') {
    const ended: ChatState = {
      ...state,
      asks: [],
      status: 'idle',
      turnId: null,
      starting: null,
      changingGoal: false,
      urgentTurn: false,
      split: true,
      paused: event.reason === 'completed' ? state.paused : pausedAfter(state)
    }
    if (event.reason === 'error') {
      return withItem(ended, 'error', event.error ?? 'The agent stopped with an error.')
    }
    return event.reason === 'cancelled' ? withItem(ended, 'note', 'Stopped.') : ended
  }
  return state
}

export type ChatThread = {
  id: string
  state: ChatState
  /** The model that the user or the host picked for this thread. */
  choice: ModelChoice | null
  /** The choice that was last sent to each provider. */
  sent: Partial<Record<AdapterProvider, ModelChoice>>
  /** The choice that the newest turn started with. */
  turn: ModelChoice | null
}

/** What the next message of a thread goes to. `wanted` is tried in place of the thread's own choice. */
export type PickChoice = (thread: Pick<ChatThread, 'state' | 'choice'>, wanted?: ModelChoice) => ModelChoice | null

export type Chat = {
  threads: ChatThread[]
  /** The thread that the rail shows. The rest of this type is about that thread, unless it says otherwise. */
  activeId: string
  select: (id: string) => void
  state: ChatState
  choice: ModelChoice | null
  sent: ChatThread['sent']
  choose: (choice: ModelChoice) => void
  /** The model picker puts its rules here. Without a choice, the host keeps the model of the thread or picks one. */
  pick: { current: PickChoice }
  root: string | null
  /** Sends the message, or hands it to the running turn as `followUp` says. */
  submit: (draft: Draft, followUp: FollowUp) => void
  /** Submits the draft in this thread, and starts a new thread with it for each of the other models. */
  sendToEach: (draft: Draft, followUp: FollowUp, others: ModelChoice[]) => void
  /** The running turn can take this message. */
  canSteer: (draft: Draft) => boolean
  sendNow: (id: string) => void
  editQueued: (id: string | null) => void
  saveQueued: (id: string, text: string) => void
  removeQueued: (id: string) => void
  resume: () => void
  stop: () => void
  answer: (ask: ChatAsk, answer: { decision: 'allow' | 'deny' } | { answer: string }) => void
  compact: () => void
  /**
   * A null objective clears the goal. `paused` changes the current goal, and without it a new one is set. Returns true
   * when that started a turn, which took the files and chips of the draft.
   */
  setGoal: (objective: string | null, paused?: boolean, draft?: Draft) => boolean
  /** Replaces the thread with an empty one and returns the old conversation, which can still be mentioned. */
  clear: (keepChoice?: boolean) => EarlierThread | null
  note: (text: string) => void
  /** Prompts from earlier in any thread, oldest first. */
  history: () => Draft[]
  /** The conversations that were cleared, newest first. */
  earlier: EarlierThread[]
  catalog: ChatCatalog
  /** Null until the vendors answered. */
  agents: AdapterDescriptor[] | null
  /** Reads the project's files and skills again. They can change at any time. */
  loadCatalog: () => void
  /** Asks the vendors again. The user can sign in or out at any time. */
  loadAgents: () => void
  /** Chips from outside the composer that it has not taken yet. */
  incoming: ContextChip[]
  addChip: (chip: ContextChip) => void
  takeIncoming: () => void
}

/** Null when the agent can do it, or when no agent has been chosen yet. */
function missing(state: ChatState, capability: 'compact' | 'goals', what: string): string | null {
  return state.agent && !state.agent.capabilities[capability] ? `${state.agent.label} does not support ${what}.` : null
}

/** The model for a message. `refused` says why the one that the message names is not used. */
function choiceOf(
  thread: ChatThread,
  draft: Draft,
  pick: PickChoice
): { choice: ModelChoice | null; refused: string | null } {
  const picked = pick(thread)
  const named = draftModel(draft)
  if (!named) {
    return { choice: picked, refused: null }
  }
  const { agent } = thread.state
  const own = picked?.provider ?? agent?.provider
  // A recalled, stashed, or queued message can carry a model that was named before this agent was chosen.
  if (agent && own && named.provider !== own) {
    const label = own === agent.provider ? agent.label : providerLabel(own)
    return { choice: picked, refused: `${named.label} was not used, because this chat works with ${label}.` }
  }
  const wanted = { provider: named.provider, model: named.id }
  const isNamed = (choice: ModelChoice | null): boolean =>
    choice?.provider === wanted.provider && choice.model === wanted.model
  if (isNamed(picked)) {
    return { choice: picked, refused: null }
  }
  const fitted = pick(thread, wanted)
  return { choice: isNamed(fitted) ? fitted : wanted, refused: null }
}

/**
 * The message would run with the same choice as the running turn. A model takes effect with a new turn, so a message with
 * another choice cannot join.
 */
function fitsTurn(thread: ChatThread, draft: Draft, pick: PickChoice): boolean {
  const { choice, turn } = thread
  const next = choiceOf(thread, draft, pick)
  if (!turn && !choice && (!draftModel(draft) || next.refused)) {
    // Nobody chose a model for the turn or for the message, and the host has not said yet which one it picked.
    return true
  }
  const wanted = next.choice ?? choice
  return wanted === turn || sameChoice(wanted, turn)
}

function takesSteer(thread: ChatThread, draft: Draft, pick: PickChoice): boolean {
  const { status, changingGoal, turnId, agent } = thread.state
  return (
    status === 'running' &&
    !changingGoal &&
    turnId !== null &&
    agent?.capabilities.steer === true &&
    fitsTurn(thread, draft, pick)
  )
}

/**
 * It is known that the running turn cannot take this message. The host says which agent answers just before it names the
 * turn, so until then the agent of a first turn, or of one for another provider, is not known.
 */
function cannotJoin(thread: ChatThread, draft: Draft, pick: PickChoice): boolean {
  const { state, turn } = thread
  const { turnId, agent } = state
  if (!fitsTurn(thread, draft, pick)) {
    return true
  }
  if (!agent || (turnId === null && turn && turn.provider !== agent.provider)) {
    return false
  }
  const { steer, steerTextOnly, attachments } = agent.capabilities
  return !steer || (steerTextOnly === true && attachments && draft.files.some(isSentAsImage))
}

/** The chips that are sent. A model that is not used is left out. */
function sentChips(draft: Draft, refused: string | null): ContextChip[] {
  return refused ? draft.chips.filter((chip) => !chip.model) : draft.chips
}

type Rail = { threads: ChatThread[]; active: ChatThread }

function newThread(choice: ModelChoice | null = null): ChatThread {
  return { id: crypto.randomUUID(), state: EMPTY_CHAT, choice, sent: {}, turn: null }
}

function railOf(threads: ChatThread[], activeId?: string): Rail {
  const [first = newThread(), ...rest] = threads
  const all = [first, ...rest]
  return { threads: all, active: all.find(({ id }) => id === activeId) ?? first }
}

/** The threads of the open project. Another project gets a new one, and events of the old ones are ignored. */
export function useChat(api: ChatApi | undefined, root: string | null): Chat {
  const [rail, setRail] = useState<Rail>(() => railOf([]))
  const { threads, active } = rail
  const { id: activeId, state } = active
  const [earlier, setEarlier] = useState<EarlierThread[]>([])
  const [catalog, setCatalog] = useState<ChatCatalog>(EMPTY_CATALOG)
  const [agents, setAgents] = useState<AdapterDescriptor[] | null>(null)
  const [incoming, setIncoming] = useState<ContextChip[]>([])
  /** The threads that the host knows. */
  const used = useRef(new Set<string>())
  /** The requests whose answer the host has not taken or refused yet, so a second click sends nothing. */
  const answering = useRef(new Set<string>())
  /**
   * The message of each thread that starts a turn but still waits for the skills. The host does not know that turn, so
   * it cannot stop it.
   */
  const unsent = useRef(new Map<string, ChatItem>())
  const history = useRef<Draft[]>([])
  const latest = useRef(rail)
  latest.current = rail
  const pick = useRef<PickChoice>((thread, wanted) => wanted ?? thread.choice)
  const skills = useRef(catalog.skills)
  skills.current = catalog.skills
  const loadingAgents = useRef(false)
  /** Counts the reads of the catalog, so a slow one does not replace a newer one or reach another project. */
  const catalogRead = useRef(0)
  /** Counts the releases that emptied the catalog. */
  const [releases, setReleases] = useState(0)

  useEffect(() => {
    setEarlier([])
    setCatalog(EMPTY_CATALOG)
    setIncoming([])
    history.current = []
    return () => {
      // An open picker reads the new project's catalog before this effect runs again, but after every cleanup.
      catalogRead.current += 1
    }
  }, [api, root])

  /** Does nothing when the user has left the thread. */
  const updateThread = useCallback((id: string, change: (thread: ChatThread) => Partial<ChatThread>) => {
    setRail((rail) =>
      railOf(
        rail.threads.map((thread) => (thread.id === id ? { ...thread, ...change(thread) } : thread)),
        rail.active.id
      )
    )
  }, [])

  const updateState = useCallback(
    (id: string, change: (state: ChatState) => ChatState) =>
      updateThread(id, (thread) => ({ state: change(thread.state) })),
    [updateThread]
  )

  useEffect(() => {
    const known = new Set<string>()
    used.current = known
    unsent.current = new Map()
    setRail(railOf([]))
    const unsubscribe = api?.onEvent(({ chatId, event }) => {
      if (event.type === 'chat.released') {
        if (!known.delete(chatId)) {
          return
        }
        // The same path can lead to another folder now, so `root` does not show that the host forgot the thread.
        setRail((rail) => railOf(rail.threads.filter(({ id }) => id !== chatId), rail.active.id))
        setEarlier([])
        catalogRead.current += 1
        setCatalog(EMPTY_CATALOG)
        setReleases((count) => count + 1)
        return
      }
      updateThread(chatId, (thread) => {
        const state = applyChatEvent(thread.state, event)
        if (thread.choice || event.type !== 'session.started') {
          return { state }
        }
        const choice = { provider: event.provider }
        return { state, choice, turn: choice }
      })
    })
    return () => {
      unsubscribe?.()
      for (const id of known) {
        // The same folder can be opened by another path. The host then keeps the turn, but no rail could stop it.
        api?.stop(id).catch(() => undefined)
      }
    }
  }, [api, root, updateThread])

  /** Runs one request and gives its result to `refused` or `accepted`, unless the user has left the thread by then. */
  const request = useCallback(
    (
      id: string,
      work: Promise<ChatResult>,
      refused: (state: ChatState, error: string) => ChatState,
      accepted: (state: ChatState) => ChatState = (state) => state
    ) => {
      work.then(
        (result) => updateState(id, (current) => (result.ok ? accepted(current) : refused(current, result.error))),
        () => updateState(id, (current) => refused(current, 'The host did not answer.'))
      )
    },
    [updateState]
  )

  const note = useCallback(
    (text: string) => updateState(latest.current.active.id, (current) => withItem(current, 'note', text)),
    [updateState]
  )

  /** Skills are only loaded with the picker, so a draft that names another one waits until they are read. */
  const deliver = useCallback(
    async (id: string, draft: Draft, send: (message: ChatMessage) => Promise<ChatResult>): Promise<ChatResult> => {
      const known = skills.current
      if (!api || !root || !namesUnknownSkill(draft.text, known)) {
        return send(toMessage(draft, known))
      }
      // No skills is an answer too. Only a read that failed leaves the ones from before.
      const found = await api.catalog(root).then(
        (catalog) => catalog.skills,
        () => known
      )
      // The user left this chat in the meantime, and nobody could stop a turn that starts now.
      return used.current.has(id)
        ? send(toMessage(draft, found))
        : { ok: false, error: 'The chat was closed.' }
    },
    [api, root]
  )

  /**
   * `exact` is sent as it is, in place of the thread's own choice. `queuedId` names the queued message that the draft
   * comes from. It leaves the queue only when the host took it.
   */
  const start = useCallback(
    (
      thread: ChatThread,
      draft: Draft,
      { goal, exact, queuedId }: { goal?: string; exact?: ModelChoice; queuedId?: string } = {}
    ) => {
      if (!api || !root) {
        return
      }
      const { id } = thread
      used.current.add(id)
      const { choice, refused } = exact ? { choice: exact, refused: null } : choiceOf(thread, draft, pick.current)
      const chips = sentChips(draft, refused)
      const item: ChatItem = { kind: 'user', text: toMessage(draft).prompt, files: draft.files, chips }
      updateThread(id, (current) => {
        const state = refused ? withItem(current.state, 'note', refused) : current.state
        return {
          state: {
            ...(queuedId ? markSending(state, queuedId, item) : state),
            items: [...state.items, item],
            split: true,
            status: 'running',
            starting: item,
            turnId: null,
            urgentTurn: queuedId !== undefined && state.urgent.includes(queuedId),
            // Without other queued messages there is nothing to resume, and a pause would only hold back later ones.
            paused: state.paused && state.queue.some((entry) => entry.id !== queuedId),
            suggestion: null
          },
          choice: choice ?? current.choice,
          turn: choice ?? current.choice,
          sent: choice ? { ...current.sent, [choice.provider]: choice } : current.sent
        }
      })
      unsent.current.set(id, item)
      const sending = deliver(id, draft, async (message) => {
        if (unsent.current.get(id) !== item) {
          // Stop already ended this turn in the rail, and another one may run by now.
          return { ok: false, error: 'The turn was stopped.' }
        }
        unsent.current.delete(id)
        return api.send({ chatId: id, root, ...message, ...choice, goal })
      })
      request(
        id,
        sending,
        (current, error) => {
          // A message that comes back waits for Resume, unless the turn stopped for one that the user sent now. One that
          // was sent now itself is an ordinary message again, behind the others that were sent now.
          const urgent = current.urgent.filter((other) => other !== queuedId)
          const stoppedForOther = urgent.length > 0 && urgent.length === current.urgent.length
          const kept = isSending(current, item)
            ? {
                ...giveBack(current, item),
                queue: urgentFirst(current.queue, urgent),
                urgent,
                paused: stoppedForOther ? current.paused : true
              }
            : current
          // The end of the turn can arrive as an event first. It already said why, and another turn may run by now.
          return current.starting !== item
            ? kept
            : {
                ...withItem(kept, 'error', error),
                asks: [],
                status: 'idle',
                starting: null,
                urgentTurn: false,
                paused: pausedAfter(current),
                // Nothing answered yet, so the next turn may choose another agent.
                agent: current.cwd ? current.agent : null
              }
        },
        (current) => taken(current, item)
      )
    },
    [api, deliver, request, root, updateThread]
  )

  const select = useCallback((id: string) => setRail((rail) => railOf(rail.threads, id)), [])

  const choose = useCallback(
    (choice: ModelChoice) => updateThread(activeId, () => ({ choice })),
    [activeId, updateThread]
  )

  const steer = useCallback(
    (thread: ChatThread, entry: QueuedMessage) => {
      const { id } = thread
      const { turnId, queue } = thread.state
      if (!api || turnId === null) {
        return
      }
      const { draft } = entry
      const { refused } = choiceOf(thread, draft, pick.current)
      const chips = sentChips(draft, refused)
      const item: ChatItem = { kind: 'user', text: toMessage(draft).prompt, files: draft.files, chips }
      const unused: ChatItem | null = refused ? { kind: 'note', text: refused } : null
      const queued = queue.includes(entry)
      updateState(id, (current) => ({
        ...(queued ? markSending(current, entry.id, item) : current),
        items: [...current.items, ...(unused ? [unused] : []), item],
        split: true
      }))
      // The agent can go on to another turn while the skills are read, and only the host knows for sure which one runs.
      const sending = deliver(id, draft, (message) => api.steer({ chatId: id, turnId, ...message }))
      request(
        id,
        sending,
        (latest, error) => {
          // The message did not join, so the note about its model comes with its next try.
          const current = { ...latest, items: latest.items.filter((other) => other !== unused) }
          const refusedBy = { ...current.refusedBy, [entry.id]: turnId }
          if (queued) {
            const next = current.urgent.includes(entry.id) ? 'is sent next' : 'stays in the queue'
            return withItem({ ...giveBack(current, item), refusedBy }, 'note', `${error} The message ${next}.`)
          }
          // The agent did not get it. The turn may have just ended, so it waits first in the queue, after the messages
          // that were sent now.
          const kept = { ...current, items: current.items.filter((other) => other !== item), refusedBy }
          return {
            ...withItem(kept, 'note', `${error} The message was queued.`),
            queue: urgentFirst([entry, ...current.queue], current.urgent)
          }
        },
        (current) => taken(current, item)
      )
    },
    [api, deliver, request, updateState]
  )

  const stopTurn = useCallback(
    ({ id, state }: ChatThread, by: 'user' | 'urgent') => {
      if (!api) {
        return
      }
      // After a Stop from the user, the messages that were sent now wait for Resume like the rest of the queue.
      const stopped = (current: ChatState): ChatState => ({
        ...current,
        status: 'stopping',
        ...(by === 'user' ? { urgent: [], paused: true } : {})
      })
      const waiting = unsent.current.get(id)
      if (waiting) {
        unsent.current.delete(id)
        updateState(id, (current) =>
          applyChatEvent(stopped(giveBack(current, waiting)), {
            type: 'session.ended',
            sessionId: '',
            reason: 'cancelled'
          })
        )
        return
      }
      const { paused } = state
      updateState(id, (current) =>
        current.status === 'idle' ? current : stopped(current)
      )
      request(id, api.stop(id), (current, error) =>
        // A refused Stop can be tried again. The turn may also have ended by itself in the meantime.
        // Only the pause of this Stop is undone, not one from before.
        current.status === 'stopping'
          ? {
              ...withItem(current, 'error', error),
              status: 'running',
              paused: current.paused && (by === 'urgent' || paused)
            }
          : current
      )
    },
    [api, request, updateState]
  )

  const stop = useCallback(() => stopTurn(latest.current.active, 'user'), [stopTurn])

  const submit = useCallback(
    (draft: Draft, followUp: FollowUp) => {
      history.current = [...history.current, draft]
      const thread = latest.current.active
      const entry = { id: crypto.randomUUID(), draft }
      if (thread.state.status === 'idle') {
        start(thread, draft)
      } else if (followUp === 'steer' && takesSteer(thread, draft, pick.current)) {
        steer(thread, entry)
      } else {
        updateState(thread.id, (current) => ({ ...current, queue: [...current.queue, entry] }))
      }
    },
    [start, steer, updateState]
  )

  const sendToEach = useCallback(
    (draft: Draft, followUp: FollowUp, others: ModelChoice[]) => {
      const added = others.map((choice) => ({ choice, thread: newThread(choice) }))
      setRail((rail) => railOf([...rail.threads, ...added.map(({ thread }) => thread)], rail.active.id))
      submit(draft, followUp)
      // A model that the message names is for this thread only.
      const plain = { ...draft, chips: draft.chips.filter((chip) => !chip.model) }
      for (const { choice, thread } of added) {
        start(thread, plain, { exact: choice })
      }
    },
    [start, submit]
  )

  const removeQueued = useCallback(
    (id: string) =>
      updateState(activeId, (current) => ({
        ...current,
        queue: current.queue.filter((entry) => entry.id !== id),
        urgent: current.urgent.filter((other) => other !== id),
        editing: current.editing === id ? null : current.editing
      })),
    [activeId, updateState]
  )

  const sendNow = useCallback(
    (id: string) => {
      const thread = latest.current.active
      const { queue, status, sending, changingGoal, urgentTurn } = thread.state
      const entry = queue.find((other) => other.id === id)
      if (!entry || sending.some((sent) => sent.id === id)) {
        return
      }
      updateState(thread.id, (current) => markUrgent(current, id))
      // Only this click can stop a turn. A goal change ends by itself in a moment, and stopping it would undo what the
      // user asked for.
      if (status === 'running' && !changingGoal && !urgentTurn && cannotJoin(thread, entry.draft, pick.current)) {
        stopTurn(thread, 'urgent')
      }
    },
    [stopTurn, updateState]
  )

  // The queue of a thread goes on while the rail shows another one.
  useEffect(() => {
    for (const thread of threads) {
      const { queue, sending, status, paused, urgent, editing, changingGoal, turnId, refusedBy } = thread.state
      if (status === 'idle') {
        const [next] = queue
        // One that is still on its way can come back to its place, so the ones after it wait.
        if (next && editing !== next.id && sending.length === 0 && (urgent.includes(next.id) || !paused)) {
          start(thread, next.draft, { queuedId: next.id })
        }
      } else if (status === 'running' && turnId !== null && !changingGoal && !sendsUrgent(thread.state)) {
        // A message that this turn cannot take waits for its end, and the ones after it can still join.
        const next = queue.find(
          ({ id, draft }) =>
            urgent.includes(id) &&
            editing !== id &&
            refusedBy[id] !== turnId &&
            !cannotJoin(thread, draft, pick.current)
        )
        if (next) {
          steer(thread, next)
        }
      }
    }
  }, [start, steer, threads])

  const editQueued = useCallback(
    (id: string | null) => updateState(activeId, (current) => ({ ...current, editing: id })),
    [activeId, updateState]
  )

  const saveQueued = useCallback(
    (id: string, text: string) =>
      updateState(activeId, (current) => ({
        ...current,
        editing: null,
        queue: current.queue.map((entry) => (entry.id === id ? { id, draft: { ...entry.draft, text } } : entry))
      })),
    [activeId, updateState]
  )

  const resume = useCallback(
    () => updateState(activeId, (current) => ({ ...current, paused: false })),
    [activeId, updateState]
  )

  const answer = useCallback<Chat['answer']>(
    (ask, reply) => {
      if (!api) {
        return
      }
      const { requestId } = ask
      // Two threads can use the same request id.
      const key = `${activeId}:${requestId}`
      if (answering.current.has(key)) {
        return
      }
      answering.current.add(key)
      updateState(activeId, (current) => ({ ...current, answering: [...current.answering, requestId] }))
      const settled = (current: ChatState): ChatState => ({
        ...current,
        answering: current.answering.filter((id) => id !== requestId)
      })
      const answered = api.answer({ chatId: activeId, requestId, ...reply }).finally(() => {
        answering.current.delete(key)
      })
      // The agent can ask before its start is confirmed, and the host refuses an answer until then. The request stays
      // so the user can answer again.
      request(
        activeId,
        answered,
        (current, error) => withItem(settled(current), 'error', error),
        (current) => ({ ...settled(current), asks: current.asks.filter((entry) => entry.requestId !== requestId) })
      )
    },
    [activeId, api, request, updateState]
  )

  const control = useCallback(
    (
      id: string,
      change: ChatControl,
      refused: (state: ChatState) => ChatState,
      accepted?: (state: ChatState) => ChatState
    ) => {
      if (api) {
        request(
          id,
          api.control({ chatId: id, control: change }),
          (current, error) => refused(withItem(current, 'error', error)),
          accepted
        )
      }
    },
    [api, request]
  )

  const compact = useCallback(() => {
    const { id, state } = latest.current.active
    const problem =
      missing(state, 'compact', 'compacting') ??
      (state.status === 'idle' ? null : 'Wait for the current turn to finish, or stop it first.')
    if (problem) {
      note(problem)
      return
    }
    // The end arrives as `session.ended`, like the end of a turn.
    updateState(id, (current) => ({ ...current, status: 'running', turnId: null, suggestion: null }))
    control(id, { type: 'compact' }, (current) => ({ ...current, status: 'idle' }))
  }, [control, note, updateState])

  const setGoal = useCallback<Chat['setGoal']>(
    (objective, paused, draft = EMPTY_DRAFT) => {
      if (objective && paused === undefined) {
        // The composer is emptied now, so a goal that is refused can be recalled with its files and chips.
        history.current = [...history.current, draft]
      }
      const thread = latest.current.active
      const { id, state } = thread
      const problem = missing(state, 'goals', 'goals')
      if (problem) {
        note(problem)
        return false
      }
      const holds = state.status === 'idle'
      if (objective && !paused && holds) {
        // Only a turn makes the agent work, so a goal without one would just sit there.
        const lead = paused === false ? 'Continue with this goal' : 'Work on this goal'
        start(thread, { ...draft, text: `${lead}: ${objective}` }, { goal: objective })
        return true
      }
      if (holds) {
        updateState(id, (current) => ({ ...current, status: 'running', changingGoal: true }))
      }
      // The end of the session can arrive as an event first, and a queued message may have started by then.
      const settled = (current: ChatState): ChatState =>
        holds && current.changingGoal ? { ...current, status: 'idle', changingGoal: false } : current
      const before = state.goal
      const requested = objective ? { objective, status: paused ? 'paused' : 'active' } : null
      control(id, { type: 'goal', objective, paused }, settled, (current) =>
        withItem(
          // What the agent reported in the meantime is newer than this request.
          { ...settled(current), goal: current.goal === before ? requested : current.goal },
          'note',
          !objective ? 'The goal was cleared.' : paused ? 'The goal is paused.' : `Goal: ${objective}`
        )
      )
      return false
    },
    [control, note, start, updateState]
  )

  const clear = useCallback<Chat['clear']>(
    (keepChoice = false) => {
      const { id, state, choice } = latest.current.active
      const conversation = root ? toThread(root, state.items) : null
      if (conversation) {
        setEarlier((current) => [conversation, ...current])
      }
      if (used.current.delete(id)) {
        // Nothing in the rail could stop a turn that still runs.
        api?.stop(id).catch(() => undefined)
      }
      const fresh = newThread(keepChoice ? choice : null)
      setRail((rail) =>
        railOf(
          rail.threads.map((thread) => (thread.id === id ? fresh : thread)),
          rail.active.id === id ? fresh.id : rail.active.id
        )
      )
      return conversation
    },
    [api, root]
  )

  const loadCatalog = useCallback(() => {
    if (api && root) {
      catalogRead.current += 1
      const read = catalogRead.current
      api.catalog(root).then(
        (found) => {
          if (read === catalogRead.current) {
            setCatalog(found)
          }
        },
        () => undefined
      )
    }
    // After a release this is a new function, so an open picker reads the catalog again.
  }, [api, releases, root])

  const loadAgents = useCallback(() => {
    if (api && !loadingAgents.current) {
      loadingAgents.current = true
      api
        .agents()
        // After a failure the earlier list stays, and the next load tries again.
        .then(setAgents, () => undefined)
        .finally(() => {
          loadingAgents.current = false
        })
    }
  }, [api])

  const addChip = useCallback((chip: ContextChip) => setIncoming((current) => [...current, chip]), [])
  const takeIncoming = useCallback(() => setIncoming([]), [])
  const readHistory = useCallback(() => history.current, [])

  return {
    threads,
    activeId,
    select,
    state,
    choice: active.choice,
    sent: active.sent,
    choose,
    pick,
    root,
    submit,
    sendToEach,
    canSteer: (draft) => takesSteer(active, draft, pick.current),
    sendNow,
    editQueued,
    saveQueued,
    removeQueued,
    resume,
    stop,
    answer,
    compact,
    setGoal,
    clear,
    note,
    history: readHistory,
    earlier,
    catalog,
    agents,
    loadCatalog,
    loadAgents,
    incoming,
    addChip,
    takeIncoming
  }
}
