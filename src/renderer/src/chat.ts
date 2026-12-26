import { useCallback, useEffect, useRef, useState } from 'react'
import type { AdapterDescriptor, AdapterEvent, AdapterUsageWindow } from '../../shared/adapters'
import type {
  ChatAgentEvent,
  ChatApi,
  ChatCatalog,
  ChatControl,
  ChatFile,
  ChatMessage,
  ChatResult
} from '../../shared/chat'
import {
  EMPTY_DRAFT,
  draftModel,
  namesUnknownSkill,
  toMessage,
  toThread,
  type ChatThread,
  type ChosenModel,
  type ContextChip,
  type Draft
} from './draft'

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
  /** Queued messages wait for Resume, because the last turn did not end by itself. */
  paused: boolean
  /** The queued message that the user sent now. It starts as soon as the turn ends, also when the queue is paused. */
  urgent: string | null
  /** The queued message that is open for editing. It is not sent until that ends. */
  editing: string | null
  agent: Omit<ChatAgentEvent, 'type'> | null
  model: ChosenModel | null
  /** The folder the agent works in. */
  cwd: string | null
  instructions: string[]
  usage: AdapterUsageWindow[] | null
  goal: { objective: string; status: string | null } | null
  /** The host holds the chat for a goal change without a turn, so messages wait as they do for a turn. */
  changingGoal: boolean
  suggestion: string | null
}

export const EMPTY_CHAT: ChatState = {
  items: [],
  asks: [],
  answering: [],
  status: 'idle',
  split: false,
  queue: [],
  paused: false,
  urgent: null,
  editing: null,
  agent: null,
  model: null,
  cwd: null,
  instructions: [],
  usage: null,
  goal: null,
  changingGoal: false,
  suggestion: null
}

const EMPTY_CATALOG: ChatCatalog = { files: [], skills: [] }

function withItem(state: ChatState, kind: ChatItem['kind'], text: string, more?: Partial<ChatItem>): ChatState {
  return { ...state, items: [...state.items, { kind, text, ...more }], split: true }
}

export function applyChatEvent(state: ChatState, event: AdapterEvent | ChatAgentEvent): ChatState {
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
    return { ...state, agent: { provider, label, capabilities } }
  }
  if (event.type === 'session.started') {
    return { ...state, cwd: event.cwd }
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
      changingGoal: false,
      split: true,
      // A message that was sent now is why the turn stopped, so the rest of the queue goes on after it.
      paused: event.reason === 'completed' || state.urgent ? state.paused : true
    }
    if (event.reason === 'error') {
      return withItem(ended, 'error', event.error ?? 'The agent stopped with an error.')
    }
    return event.reason === 'cancelled' ? withItem(ended, 'note', 'Stopped.') : ended
  }
  return state
}

export type Chat = {
  state: ChatState
  root: string | null
  /** Sends the message, or hands it to the running turn as `followUp` says. */
  submit: (draft: Draft, followUp: FollowUp) => void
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
  /** Starts an empty chat and returns the old one, which can still be mentioned. */
  clear: () => ChatThread | null
  note: (text: string) => void
  /** Prompts from earlier, oldest first. */
  history: () => Draft[]
  threads: ChatThread[]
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

/** One chat for the open project. Another project gets a new chat, and events of the old one are ignored. */
export function useChat(api: ChatApi | undefined, root: string | null): Chat {
  const [state, setState] = useState<ChatState>(EMPTY_CHAT)
  /** Counts the chats that ended while the project stayed open. The same path can lead to another folder. */
  const [epoch, setEpoch] = useState(0)
  const [threads, setThreads] = useState<ChatThread[]>([])
  const [catalog, setCatalog] = useState<ChatCatalog>(EMPTY_CATALOG)
  const [agents, setAgents] = useState<AdapterDescriptor[] | null>(null)
  const [incoming, setIncoming] = useState<ContextChip[]>([])
  const chatId = useRef('')
  const used = useRef(false)
  /** The requests whose answer the host has not taken or refused yet, so a second click sends nothing. */
  const answering = useRef(new Set<string>())
  /** Marks the turn whose message still waits for the skills. The host does not know that turn, so it cannot stop it. */
  const unsent = useRef<object | null>(null)
  /** Marks the newest turn, so a message for an earlier one does not join it. */
  const newestTurn = useRef<object | null>(null)
  const history = useRef<Draft[]>([])
  const latest = useRef(state)
  latest.current = state
  const skills = useRef(catalog.skills)
  skills.current = catalog.skills
  const loadingAgents = useRef(false)
  /** Counts the reads of the catalog, so a slow one does not replace a newer one or reach another project. */
  const catalogRead = useRef(0)

  useEffect(() => {
    setThreads([])
    setCatalog(EMPTY_CATALOG)
    setIncoming([])
    history.current = []
    return () => {
      // An open picker reads the new project's catalog before this effect runs again, but after every cleanup.
      catalogRead.current += 1
    }
  }, [api, root])

  useEffect(() => {
    const id = crypto.randomUUID()
    chatId.current = id
    used.current = false
    unsent.current = null
    setState(EMPTY_CHAT)
    const unsubscribe = api?.onEvent(({ chatId: target, event }) => {
      if (target !== chatId.current) {
        return
      }
      if (event.type === 'chat.released') {
        setThreads([])
        catalogRead.current += 1
        setCatalog(EMPTY_CATALOG)
        setEpoch((count) => count + 1)
      } else {
        setState((current) => applyChatEvent(current, event))
      }
    })
    return () => {
      unsubscribe?.()
      if (used.current) {
        // The same folder can be opened by another path. The host then keeps the turn, but no rail could stop it.
        api?.stop(id).catch(() => undefined)
      }
    }
  }, [api, root, epoch])

  /** Runs one request and gives its result to `refused` or `accepted`, unless the user has left this chat by then. */
  const request = useCallback(
    (
      work: Promise<ChatResult>,
      refused: (state: ChatState, error: string) => ChatState,
      accepted: (state: ChatState) => ChatState = (state) => state
    ) => {
      const id = chatId.current
      const update = (change: (state: ChatState) => ChatState): void => {
        if (id === chatId.current) {
          setState(change)
        }
      }
      work.then(
        (result) => update((current) => (result.ok ? accepted(current) : refused(current, result.error))),
        () => update((current) => refused(current, 'The host did not answer.'))
      )
    },
    []
  )

  const note = useCallback((text: string) => setState((current) => withItem(current, 'note', text)), [])

  /** Skills are only loaded with the picker, so a draft that names another one waits until they are read. */
  const deliver = useCallback(
    async (draft: Draft, send: (message: ChatMessage) => Promise<ChatResult>): Promise<ChatResult> => {
      const known = skills.current
      if (!api || !root || !namesUnknownSkill(draft.text, known)) {
        return send(toMessage(draft, known))
      }
      const id = chatId.current
      const found = await api.catalog(root).then(
        (catalog) => catalog.skills,
        () => []
      )
      // The user left this chat in the meantime, and nobody could stop a turn that starts now.
      return id === chatId.current
        ? send(toMessage(draft, found.length > 0 ? found : known))
        : { ok: false, error: 'The chat was closed.' }
    },
    [api, root]
  )

  const start = useCallback(
    (draft: Draft, goal?: string) => {
      if (!api || !root) {
        return
      }
      used.current = true
      const { agent } = latest.current
      const picked = draftModel(draft)
      // A recalled, stashed, or queued message can carry a model that was picked before this agent was chosen.
      const unusable =
        picked && agent && picked.provider !== agent.provider
          ? `${picked.label} was not used, because this chat works with ${agent.label}.`
          : null
      const chips = unusable ? draft.chips.filter((chip) => !chip.model) : draft.chips
      const { prompt } = toMessage(draft)
      const model = (unusable ? null : picked) ?? latest.current.model
      setState((current) => ({
        ...withItem(unusable ? withItem(current, 'note', unusable) : current, 'user', prompt, {
          files: draft.files,
          chips
        }),
        status: 'running',
        // Without queued messages there is nothing to resume, and a pause would only hold back later ones.
        paused: current.paused && current.queue.length > 0,
        suggestion: null,
        model
      }))
      const chosen = model ? { provider: model.provider, model: model.id } : {}
      const turn = {}
      unsent.current = turn
      newestTurn.current = turn
      const sending = deliver(draft, async (message) => {
        if (unsent.current !== turn) {
          // Stop already ended this turn in the rail, and another one may run by now.
          return { ok: true }
        }
        unsent.current = null
        return api.send({ chatId: chatId.current, root, ...message, ...chosen, goal })
      })
      request(sending, (current, error) =>
        // The end of the turn can arrive as an event first. It already said why.
        current.status === 'idle'
          ? current
          : {
              ...withItem(current, 'error', error),
              asks: [],
              status: 'idle',
              paused: true,
              // Nothing answered yet, so the next turn may choose another agent.
              agent: current.cwd ? current.agent : null
            }
      )
    },
    [api, deliver, request, root]
  )

  const steer = useCallback(
    (entry: QueuedMessage) => {
      if (!api) {
        return
      }
      const { draft } = entry
      const item: ChatItem = { kind: 'user', text: toMessage(draft).prompt, files: draft.files, chips: draft.chips }
      setState((current) => ({ ...current, items: [...current.items, item], split: true }))
      const turn = newestTurn.current
      const sending = deliver(draft, async (message) =>
        turn === newestTurn.current
          ? api.steer({ chatId: chatId.current, ...message })
          : { ok: false, error: 'The turn ended before the message was ready.' }
      )
      request(sending, (current, error) => {
        // The agent did not get it. The turn may have just ended, so it waits first in the queue.
        const kept = { ...current, items: current.items.filter((other) => other !== item) }
        return { ...withItem(kept, 'note', `${error} The message was queued.`), queue: [entry, ...current.queue] }
      })
    },
    [api, deliver, request]
  )

  const stopTurn = useCallback(
    (urgent: string | null) => {
      if (!api) {
        return
      }
      if (unsent.current) {
        unsent.current = null
        setState((current) =>
          applyChatEvent({ ...current, urgent }, { type: 'session.ended', sessionId: '', reason: 'cancelled' })
        )
        return
      }
      const { paused } = latest.current
      setState((current) =>
        current.status === 'idle'
          ? current
          : { ...current, status: 'stopping', urgent, paused: urgent ? current.paused : true }
      )
      request(api.stop(chatId.current), (current, error) =>
        // A refused Stop can be tried again. The turn may also have ended by itself in the meantime.
        // Only the pause of this Stop is undone, not one from before.
        current.status === 'stopping'
          ? {
              ...withItem(current, 'error', error),
              status: 'running',
              urgent: null,
              paused: current.paused && (urgent !== null || paused)
            }
          : current
      )
    },
    [api, request]
  )

  const stop = useCallback(() => stopTurn(null), [stopTurn])

  /** A model takes effect with a new turn, so a message that chooses one cannot join the running turn. */
  const canSteer = useCallback((draft: Draft): boolean => {
    const { status, agent, changingGoal } = latest.current
    return status === 'running' && !changingGoal && agent?.capabilities.steer === true && !draftModel(draft)
  }, [])

  const submit = useCallback(
    (draft: Draft, followUp: FollowUp) => {
      history.current = [...history.current, draft]
      const entry = { id: crypto.randomUUID(), draft }
      if (latest.current.status === 'idle') {
        start(draft)
      } else if (followUp === 'steer' && canSteer(draft)) {
        steer(entry)
      } else {
        setState((current) => ({ ...current, queue: [...current.queue, entry] }))
      }
    },
    [canSteer, start, steer]
  )

  const dequeue = useCallback(
    (id: string) =>
      setState((current) => ({
        ...current,
        queue: current.queue.filter((entry) => entry.id !== id),
        urgent: current.urgent === id ? null : current.urgent,
        editing: current.editing === id ? null : current.editing
      })),
    []
  )

  const sendNow = useCallback(
    (id: string) => {
      const entry = latest.current.queue.find((queued) => queued.id === id)
      if (!entry) {
        return
      }
      if (latest.current.status === 'idle') {
        dequeue(id)
        start(entry.draft)
      } else if (canSteer(entry.draft)) {
        dequeue(id)
        steer(entry)
      } else {
        setState((current) => ({
          ...current,
          queue: [entry, ...current.queue.filter((queued) => queued.id !== id)],
          urgent: id
        }))
        // A goal change ends by itself in a moment, and stopping it would undo what the user asked for.
        if (latest.current.status === 'running' && !latest.current.changingGoal) {
          stopTurn(id)
        }
      }
    },
    [canSteer, dequeue, start, steer, stopTurn]
  )

  const next = state.queue[0]
  const due =
    next && state.status === 'idle' && (!state.paused || state.urgent === next.id) && state.editing !== next.id
      ? next
      : null
  useEffect(() => {
    if (due) {
      dequeue(due.id)
      start(due.draft)
    }
  }, [dequeue, due, start])

  const editQueued = useCallback((id: string | null) => setState((current) => ({ ...current, editing: id })), [])

  const saveQueued = useCallback(
    (id: string, text: string) =>
      setState((current) => ({
        ...current,
        editing: null,
        queue: current.queue.map((entry) => (entry.id === id ? { id, draft: { ...entry.draft, text } } : entry))
      })),
    []
  )

  const resume = useCallback(() => setState((current) => ({ ...current, paused: false })), [])

  const answer = useCallback<Chat['answer']>(
    (ask, reply) => {
      if (!api) {
        return
      }
      const { requestId } = ask
      if (answering.current.has(requestId)) {
        return
      }
      answering.current.add(requestId)
      setState((current) => ({ ...current, answering: [...current.answering, requestId] }))
      const settled = (current: ChatState): ChatState => ({
        ...current,
        answering: current.answering.filter((id) => id !== requestId)
      })
      const answered = api.answer({ chatId: chatId.current, requestId, ...reply }).finally(() => {
        answering.current.delete(requestId)
      })
      // The agent can ask before its start is confirmed, and the host refuses an answer until then. The request stays
      // so the user can answer again.
      request(
        answered,
        (current, error) => withItem(settled(current), 'error', error),
        (current) => ({ ...settled(current), asks: current.asks.filter((entry) => entry.requestId !== requestId) })
      )
    },
    [api, request]
  )

  const control = useCallback(
    (
      change: ChatControl,
      refused: (state: ChatState) => ChatState,
      accepted?: (state: ChatState) => ChatState
    ) => {
      if (api) {
        request(
          api.control({ chatId: chatId.current, control: change }),
          (current, error) => refused(withItem(current, 'error', error)),
          accepted
        )
      }
    },
    [api, request]
  )

  const compact = useCallback(() => {
    const problem =
      missing(latest.current, 'compact', 'compacting') ??
      (latest.current.status === 'idle' ? null : 'Wait for the current turn to finish, or stop it first.')
    if (problem) {
      note(problem)
      return
    }
    newestTurn.current = {}
    // The end arrives as `session.ended`, like the end of a turn.
    setState((current) => ({ ...current, status: 'running', suggestion: null }))
    control({ type: 'compact' }, (current) => ({ ...current, status: 'idle' }))
  }, [control, note])

  const setGoal = useCallback<Chat['setGoal']>(
    (objective, paused, draft = EMPTY_DRAFT) => {
      if (objective && paused === undefined) {
        // The composer is emptied now, so a goal that is refused can be recalled with its files and chips.
        history.current = [...history.current, draft]
      }
      const problem = missing(latest.current, 'goals', 'goals')
      if (problem) {
        note(problem)
        return false
      }
      if (objective && !paused && latest.current.status === 'idle') {
        // Only a turn makes the agent work, so a goal without one would just sit there.
        const lead = paused === false ? 'Continue with this goal' : 'Work on this goal'
        start({ ...draft, text: `${lead}: ${objective}` }, objective)
        return true
      }
      const holds = latest.current.status === 'idle'
      if (holds) {
        setState((current) => ({ ...current, status: 'running', changingGoal: true }))
      }
      // The end of the session can arrive as an event first, and a queued message may have started by then.
      const settled = (current: ChatState): ChatState =>
        holds && current.changingGoal ? { ...current, status: 'idle', changingGoal: false } : current
      const before = latest.current.goal
      const requested = objective ? { objective, status: paused ? 'paused' : 'active' } : null
      control({ type: 'goal', objective, paused }, settled, (current) =>
        withItem(
          // What the agent reported in the meantime is newer than this request.
          { ...settled(current), goal: current.goal === before ? requested : current.goal },
          'note',
          !objective ? 'The goal was cleared.' : paused ? 'The goal is paused.' : `Goal: ${objective}`
        )
      )
      return false
    },
    [control, note, start]
  )

  const clear = useCallback((): ChatThread | null => {
    const thread = root ? toThread(root, latest.current.items) : null
    if (thread) {
      setThreads((current) => [thread, ...current])
    }
    setEpoch((count) => count + 1)
    return thread
  }, [root])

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
  }, [api, root])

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
    state,
    root,
    submit,
    sendNow,
    editQueued,
    saveQueued,
    removeQueued: dequeue,
    resume,
    stop,
    answer,
    compact,
    setGoal,
    clear,
    note,
    history: readHistory,
    threads,
    catalog,
    agents,
    loadCatalog,
    loadAgents,
    incoming,
    addChip,
    takeIncoming
  }
}
