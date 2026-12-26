import { useCallback, useEffect, useRef, useState } from 'react'
import type { AdapterEvent, AdapterProvider } from '../../shared/adapters'
import type { ChatApi, ChatResult, ModelChoice } from '../../shared/chat'

export type ChatItem = { kind: 'user' | 'agent' | 'note' | 'error'; text: string }

export type ChatAsk = Extract<AdapterEvent, { type: 'permission' | 'question' }>

export type ChatState = {
  items: ChatItem[]
  /** Requests that wait for an answer from the user. */
  asks: ChatAsk[]
  /** The ids of the requests whose answer is on its way to the host. */
  answering: string[]
  status: 'idle' | 'running' | 'stopping'
  /** The agent did something between two texts, so the next text is a new message. */
  split: boolean
  /** How full the context window was when the vendor last reported it. */
  context: Extract<AdapterEvent, { type: 'context-usage' }> | null
}

export const EMPTY_CHAT: ChatState = {
  items: [],
  asks: [],
  answering: [],
  status: 'idle',
  split: false,
  context: null
}

function withItem(state: ChatState, kind: ChatItem['kind'], text: string): ChatState {
  return { ...state, items: [...state.items, { kind, text }], split: true }
}

export function applyChatEvent(state: ChatState, event: AdapterEvent): ChatState {
  if (event.type === 'text') {
    const last = state.items.at(-1)
    return !state.split && last?.kind === 'agent'
      ? { ...state, items: [...state.items.slice(0, -1), { kind: 'agent', text: last.text + event.text }] }
      : { ...withItem(state, 'agent', event.text), split: false }
  }
  if (event.type === 'plan') {
    // A plan with steps is a progress update that comes again and again. Without steps, it is the answer itself.
    return event.explanation && event.steps.length === 0
      ? withItem(state, 'agent', event.explanation)
      : { ...state, split: true }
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
  if (event.type === 'context-usage') {
    return { ...state, context: event }
  }
  if (event.type === 'session.started') {
    // A new session starts with an empty window.
    return state.context && state.context.sessionId !== event.sessionId ? { ...state, context: null } : state
  }
  if (event.type === 'session.ended') {
    const ended: ChatState = { ...state, asks: [], status: 'idle', split: true }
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
}

export type Chat = {
  threads: ChatThread[]
  /** The thread that the rail shows. The rest of this type is about that thread. */
  activeId: string
  select: (id: string) => void
  state: ChatState
  choice: ModelChoice | null
  sent: ChatThread['sent']
  choose: (choice: ModelChoice) => void
  /** Without a choice, the host keeps the model of the thread or picks one. */
  send: (prompt: string, choice?: ModelChoice) => void
  /** Sends the prompt in this thread, and starts a new thread with it for each of the other models. */
  sendToEach: (prompt: string, choice: ModelChoice, others: ModelChoice[]) => void
  stop: () => void
  answer: (ask: ChatAsk, answer: { decision: 'allow' | 'deny' } | { answer: string }) => void
}

type Rail = { threads: ChatThread[]; active: ChatThread }

function newThread(): ChatThread {
  return { id: crypto.randomUUID(), state: EMPTY_CHAT, choice: null, sent: {} }
}

function railOf(threads: ChatThread[], activeId?: string): Rail {
  const [first = newThread(), ...rest] = threads
  const all = [first, ...rest]
  return { threads: all, active: all.find(({ id }) => id === activeId) ?? first }
}

/** The threads of the open project. Another project gets a new one, and events of the old ones are ignored. */
export function useChat(api: ChatApi | undefined, root: string | null): Chat {
  const [{ threads, active }, setRail] = useState<Rail>(() => railOf([]))
  const { id: activeId, state } = active
  /** The threads that the host knows. */
  const used = useRef(new Set<string>())
  /** The requests whose answer the host has not taken or refused yet, so a second click sends nothing. */
  const answering = useRef(new Set<string>())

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
    setRail(railOf([]))
    const unsubscribe = api?.onEvent(({ chatId, event }) => {
      if (event.type === 'chat.released') {
        // The same path can lead to another folder now, so `root` does not show that the host forgot the thread.
        known.delete(chatId)
        setRail((rail) => railOf(rail.threads.filter(({ id }) => id !== chatId), rail.active.id))
        return
      }
      updateThread(chatId, (thread) => ({
        state: applyChatEvent(thread.state, event),
        choice: thread.choice ?? (event.type === 'session.started' ? { provider: event.provider } : null)
      }))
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

  const sendTo = useCallback(
    (id: string, prompt: string, choice?: ModelChoice) => {
      if (!api || !root) {
        return
      }
      used.current.add(id)
      updateThread(id, (thread) => ({
        state: { ...withItem(thread.state, 'user', prompt), status: 'running' },
        choice: choice ?? thread.choice,
        sent: choice ? { ...thread.sent, [choice.provider]: choice } : thread.sent
      }))
      request(id, api.send({ chatId: id, root, prompt, ...choice }), (current, error) =>
        // The end of the turn can arrive as an event first. It already said why.
        current.status === 'idle' ? current : { ...withItem(current, 'error', error), asks: [], status: 'idle' }
      )
    },
    [api, request, root, updateThread]
  )

  const send = useCallback(
    (prompt: string, choice?: ModelChoice) => sendTo(activeId, prompt, choice),
    [activeId, sendTo]
  )

  const sendToEach = useCallback(
    (prompt: string, choice: ModelChoice, others: ModelChoice[]) => {
      const added = others.map((other) => ({ ...newThread(), choice: other }))
      setRail((rail) => railOf([...rail.threads, ...added], rail.active.id))
      sendTo(activeId, prompt, choice)
      for (const thread of added) {
        sendTo(thread.id, prompt, thread.choice)
      }
    },
    [activeId, sendTo]
  )

  const select = useCallback((id: string) => setRail((rail) => railOf(rail.threads, id)), [])

  const choose = useCallback(
    (choice: ModelChoice) => updateThread(activeId, () => ({ choice })),
    [activeId, updateThread]
  )

  const stop = useCallback(() => {
    if (!api) {
      return
    }
    updateState(activeId, (current) =>
      current.status === 'running' ? { ...current, status: 'stopping' } : current
    )
    request(activeId, api.stop(activeId), (current, error) =>
      // A refused Stop can be tried again. The turn may also have ended by itself in the meantime.
      current.status === 'stopping' ? { ...withItem(current, 'error', error), status: 'running' } : current
    )
  }, [activeId, api, request, updateState])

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

  const { choice, sent } = active
  return { threads, activeId, select, state, choice, sent, choose, send, sendToEach, stop, answer }
}
