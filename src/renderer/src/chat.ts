import { useCallback, useEffect, useRef, useState } from 'react'
import type { AdapterEvent } from '../../shared/adapters'
import type { ChatApi, ChatResult } from '../../shared/chat'

export type ChatItem = { kind: 'user' | 'agent' | 'note' | 'error'; text: string }

export type ChatAsk = Extract<AdapterEvent, { type: 'permission' | 'question' }>

export type ChatState = {
  items: ChatItem[]
  /** Requests that wait for an answer from the user. */
  asks: ChatAsk[]
  status: 'idle' | 'running' | 'stopping'
  /** The agent did something between two texts, so the next text is a new message. */
  split: boolean
}

export const EMPTY_CHAT: ChatState = { items: [], asks: [], status: 'idle', split: false }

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
  if (event.type === 'session.ended') {
    const ended: ChatState = { ...state, asks: [], status: 'idle', split: true }
    if (event.reason === 'error') {
      return withItem(ended, 'error', event.error ?? 'The agent stopped with an error.')
    }
    return event.reason === 'cancelled' ? withItem(ended, 'note', 'Stopped.') : ended
  }
  return state
}

export type Chat = {
  state: ChatState
  send: (prompt: string) => void
  stop: () => void
  answer: (ask: ChatAsk, answer: { decision: 'allow' | 'deny' } | { answer: string }) => void
}

/** One chat for the open project. Another project gets a new chat, and events of the old one are ignored. */
export function useChat(api: ChatApi | undefined, root: string | null): Chat {
  const [state, setState] = useState<ChatState>(EMPTY_CHAT)
  /** Counts the chats that the host forgot. The same path can lead to another folder, so `root` does not show it. */
  const [released, setReleased] = useState(0)
  const chatId = useRef('')
  const used = useRef(false)

  useEffect(() => {
    const id = crypto.randomUUID()
    chatId.current = id
    used.current = false
    setState(EMPTY_CHAT)
    const unsubscribe = api?.onEvent(({ chatId: target, event }) => {
      if (target !== chatId.current) {
        return
      }
      if (event.type === 'chat.released') {
        setReleased((count) => count + 1)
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
  }, [api, root, released])

  /** Runs one request and gives its refusal to `refused`, unless the user has left this chat by then. */
  const request = useCallback(
    (work: Promise<ChatResult>, refused: (state: ChatState, error: string) => ChatState) => {
      const id = chatId.current
      const refuse = (error: string): void => {
        if (id === chatId.current) {
          setState((current) => refused(current, error))
        }
      }
      work.then(
        (result) => {
          if (!result.ok) {
            refuse(result.error)
          }
        },
        () => refuse('The host did not answer.')
      )
    },
    []
  )

  const send = useCallback(
    (prompt: string) => {
      if (!api || !root) {
        return
      }
      used.current = true
      setState((current) => ({ ...withItem(current, 'user', prompt), status: 'running' }))
      request(api.send({ chatId: chatId.current, root, prompt }), (current, error) =>
        // The end of the turn can arrive as an event first. It already said why.
        current.status === 'idle' ? current : { ...withItem(current, 'error', error), asks: [], status: 'idle' }
      )
    },
    [api, request, root]
  )

  const stop = useCallback(() => {
    if (!api) {
      return
    }
    setState((current) => (current.status === 'running' ? { ...current, status: 'stopping' } : current))
    request(api.stop(chatId.current), (current, error) =>
      // A refused Stop can be tried again. The turn may also have ended by itself in the meantime.
      current.status === 'stopping' ? { ...withItem(current, 'error', error), status: 'running' } : current
    )
  }, [api, request])

  const answer = useCallback<Chat['answer']>(
    (ask, reply) => {
      if (!api) {
        return
      }
      const { requestId } = ask
      setState((current) => ({ ...current, asks: current.asks.filter((entry) => entry.requestId !== requestId) }))
      request(api.answer({ chatId: chatId.current, requestId, ...reply }), (current, error) =>
        withItem(current, 'error', error)
      )
    },
    [api, request]
  )

  return { state, send, stop, answer }
}
