import { useCallback, useEffect, useRef, useState } from 'react'
import {
  PERMISSION_MODES,
  PERMISSION_MODE_LABELS,
  type AdapterProvider,
  type PermissionDecision,
  type PermissionMode
} from '../../shared/adapters'
import type { ChatAgent, ChatApi, ChatResult, ModelChoice } from '../../shared/chat'
import { matchesFolder, type FolderIdentity } from '../../shared/folder'
import {
  EMPTY_CHAT,
  addFiles,
  applyChatEvent,
  finishAsk,
  refuseTurn,
  removeFile,
  startTurn,
  withItem,
  type ChatAsk,
  type ChatState
} from './chatState'

export type ChatReply =
  | { decision: PermissionDecision; feedback?: string }
  | { answer: string; files?: string[] }

export type ChatThread = {
  id: string
  state: ChatState
  /** The model that the user or the host picked for this thread. */
  choice: ModelChoice | null
  /** The choice that was last sent to each provider. */
  sent: Partial<Record<AdapterProvider, ModelChoice>>
  /** The agent that the host named for this thread. Null until then, and while no agent is ready. */
  hostAgent: ChatAgent | null
  /** Null until the user picks a mode or sends a message, so the default of the project applies. */
  chosenMode: PermissionMode | null
  /** Plan texts that go with the next message. */
  citations: string[]
}

/** What the model picker knows about the next message. */
export type ChatTarget = {
  /** Null while no provider is picked, so the host decides. */
  provider: AdapterProvider | null
  /** The agents that can take a message. */
  agents: ChatAgent[]
}

export type Chat = {
  threads: ChatThread[]
  /** The thread that the rail shows. The rest of this type is about that thread, unless it says otherwise. */
  activeId: string
  select: (id: string) => void
  state: ChatState
  choice: ModelChoice | null
  sent: ChatThread['sent']
  choose: (choice: ModelChoice) => void
  /** Tells every thread which agent the picker chose, so the modes on screen belong to that agent. */
  follow: (target: ChatTarget) => void
  /** The agent of the next message. Null until it is known, and while none is ready. */
  agent: ChatAgent | null
  /** Null when the agent offers neither the default mode nor Supervised, so the user must choose. */
  mode: PermissionMode | null
  setMode: (mode: PermissionMode) => void
  /** Asks again which agent is ready, when none was. */
  findAgent: () => void
  citations: string[]
  cite: (text: string) => void
  uncite: (index: number) => void
  /** Without a choice, the host keeps the model of the thread or picks one. */
  send: (text: string, choice?: ModelChoice) => void
  /** Sends the text in this thread, and starts a new thread with it for each of the other models. */
  sendToEach: (text: string, choice: ModelChoice, others: ModelChoice[]) => void
  stop: () => void
  /** Resolves true when the host took the answer. */
  answer: (ask: ChatAsk, reply: ChatReply) => Promise<boolean>
  attach: (ask: ChatAsk) => void
  detach: (ask: ChatAsk, path: string) => void
  /** Set when the project of the threads is no longer open, for example because its folder is missing. */
  lost: { error: string | null } | null
  /**
   * Opens a lost project again, or goes on after a turn that ended early. The choice is the one the picker shows.
   * Without it, the last choice of the thread is sent, which the vendor may not offer any more.
   */
  retry: (choice?: ModelChoice) => void
}

export type ChatOptions = {
  /** The mode a new chat of the project starts in. */
  defaultMode?: PermissionMode
  /** The folder that was opened. Another one at the same path gets a new chat, so it does not get the chosen mode. */
  folder?: FolderIdentity | null
  /** Opens a project again. Resolves with the reason when it cannot. */
  reopen?: (root: string) => Promise<string | null>
}

/** Supervised while no agent is known, because the rail cannot show a mode then. */
export function effectiveMode(wanted: PermissionMode, agent: ChatAgent | null): PermissionMode | null {
  if (!agent) {
    return 'supervised'
  }
  if (agent.permissionModes.includes(wanted)) {
    return wanted
  }
  return agent.permissionModes.includes('supervised') ? 'supervised' : null
}

/** Only the modes that the agent enforces. */
export function permissionModeOptions(agent: ChatAgent): Array<{ value: PermissionMode; label: string }> {
  return PERMISSION_MODES.filter((mode) => agent.permissionModes.includes(mode)).map((mode) => ({
    value: mode,
    label: PERMISSION_MODE_LABELS[mode]
  }))
}

/** What the user must know before choosing a mode that the agent's own service can weaken. */
export function modeCaution(agent: ChatAgent, mode: PermissionMode | null): string | null {
  // The Cursor SDK does not report the team's setting, so the rail cannot know whether it applies.
  return agent.provider === 'cursor' && mode === 'auto'
    ? 'If your Cursor team turned Auto-review off, Auto can run everything without review or a prompt. Choose Supervised if you need to be asked.'
    : null
}

function quoted(citations: string[], text: string): string {
  const quotes = citations.map((citation) =>
    citation
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')
  )
  return [...quotes, text].join('\n\n')
}

type Rail = { threads: ChatThread[]; active: ChatThread }

function newThread(choice: ModelChoice | null = null): ChatThread {
  return {
    id: crypto.randomUUID(),
    state: EMPTY_CHAT,
    choice,
    sent: {},
    hostAgent: null,
    chosenMode: null,
    citations: []
  }
}

function railOf(threads: ChatThread[], activeId?: string): Rail {
  const [first = newThread(), ...rest] = threads
  const all = [first, ...rest]
  return { threads: all, active: all.find(({ id }) => id === activeId) ?? first }
}

const NO_TARGET: ChatTarget = { provider: null, agents: [] }

function agentFor(
  { hostAgent }: ChatThread,
  agents: ChatAgent[],
  provider: AdapterProvider | null | undefined
): ChatAgent | null {
  if (!provider) {
    return hostAgent
  }
  const listed = agents.find((agent) => agent.provider === provider)
  return listed ?? (hostAgent?.provider === provider ? hostAgent : null)
}

/**
 * The threads of the open project. Another project gets a new one, and events of the old ones are ignored. A project
 * that is no longer open keeps its threads, because its folder can come back.
 */
export function useChat(api: ChatApi | undefined, root: string | null, options: ChatOptions = {}): Chat {
  const { defaultMode = 'supervised', folder = null, reopen } = options
  const [{ threads, active }, setRail] = useState<Rail>(() => railOf([]))
  const { id: activeId, state, choice, sent, citations } = active
  const [chatRoot, setChatRoot] = useState(root)
  const [chatFolder, setChatFolder] = useState(folder)
  /** Counts how often another folder was found at the same path. */
  const [replaced, setReplaced] = useState(0)
  const [target, follow] = useState(NO_TARGET)
  const [reopenError, setReopenError] = useState<string | null>(null)
  /** The threads that the host knows. */
  const used = useRef(new Set<string>())
  const reopening = useRef(false)
  /** The requests whose answer the host has not taken or refused yet, so a second click sends nothing. */
  const answering = useRef(new Set<string>())
  if (root !== null && root !== chatRoot) {
    setChatRoot(root)
    setRail(railOf([]))
  }
  if (folder && !matchesFolder(folder, chatFolder)) {
    setChatFolder(folder)
    if (chatFolder && root === chatRoot) {
      // The host does not know a chat without a message, so it cannot say that this one ended.
      setReplaced((count) => count + 1)
      setRail(railOf([]))
    }
  }
  const isLost = root === null && chatRoot !== null
  const agent = agentFor(active, target.agents, target.provider)
  const mode = effectiveMode(active.chosenMode ?? defaultMode, agent)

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

  const findAgentOf = useCallback(
    (id: string) => {
      const found = (hostAgent: ChatAgent | null): void => updateThread(id, () => ({ hostAgent }))
      api?.agent(id).then(
        (result) => found(result.ok ? result.agent : null),
        () => found(null)
      )
    },
    [api, updateThread]
  )

  useEffect(() => {
    if (chatRoot !== null) {
      findAgentOf(activeId)
    }
  }, [activeId, chatRoot, findAgentOf])

  useEffect(() => {
    const known = new Set<string>()
    used.current = known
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
  }, [api, chatRoot, replaced, updateThread])

  useEffect(() => {
    setReopenError(null)
    if (isLost) {
      // The user cannot see what the turns change any more.
      for (const id of used.current) {
        api?.stop(id).catch(() => undefined)
      }
      used.current.clear()
    }
  }, [api, isLost])

  /** Runs one request and gives its result to `refused` or `accepted`, unless the user has left the thread by then. */
  const request = useCallback(
    async (
      id: string,
      work: Promise<ChatResult>,
      refused: (state: ChatState, error: string) => ChatState,
      accepted: (state: ChatState) => ChatState = (state) => state
    ): Promise<boolean> => {
      const result = await work.catch((): ChatResult => ({ ok: false, error: 'The host did not answer.' }))
      updateState(id, (current) => (result.ok ? accepted(current) : refused(current, result.error)))
      return result.ok
    },
    [updateState]
  )

  const sendTo = useCallback(
    (thread: ChatThread, prompt: string, next?: ModelChoice, original: string | null = null) => {
      if (!api || !root) {
        return
      }
      const { id } = thread
      const taker = agentFor(thread, target.agents, next?.provider ?? target.provider)
      const wanted = thread.chosenMode ?? defaultMode
      const taken = effectiveMode(wanted, taker)
      used.current.add(id)
      updateThread(id, (current) => ({
        state: startTurn(current.state, prompt, original),
        choice: next ?? current.choice,
        sent: next ? { ...current.sent, [next.provider]: next } : current.sent,
        // A later change of the project's default is for new chats. While no agent is known, Supervised is only for
        // this message, so the chat keeps the mode that the user wants.
        chosenMode: taker && taken ? taken : wanted
      }))
      void request(
        id,
        api.send({
          chatId: id,
          root,
          folder,
          prompt,
          ...(original === null ? {} : { original }),
          // The host refuses this for an agent without Supervised, and the thread then says to choose a mode.
          permissionMode: taken ?? 'supervised',
          // The user chose from the modes of this agent, so the turn must not go to another one.
          ...(next ?? (taker ? { provider: taker.provider } : {}))
        }),
        refuseTurn
      ).then((ok) => {
        if (!ok || !taker) {
          findAgentOf(id)
        }
      })
    },
    [api, defaultMode, findAgentOf, folder, request, root, target, updateThread]
  )

  const setCitations = useCallback(
    (id: string, change: (citations: string[]) => string[]) =>
      updateThread(id, (thread) => ({ citations: change(thread.citations) })),
    [updateThread]
  )

  const sendToEach = useCallback(
    (text: string, next: ModelChoice | undefined, others: ModelChoice[]) => {
      if (!mode) {
        return
      }
      const prompt = quoted(citations, text)
      // The mode on screen is for the agent of this thread, so the new ones start in the default of the project.
      const added = others.map((other) => newThread(other))
      if (added.length > 0) {
        setRail((rail) => railOf([...rail.threads, ...added], rail.active.id))
      }
      sendTo(active, prompt, next)
      setCitations(activeId, () => [])
      for (const thread of added) {
        sendTo(thread, prompt, thread.choice ?? undefined)
      }
    },
    [active, activeId, citations, mode, sendTo, setCitations]
  )

  const send = useCallback((text: string, next?: ModelChoice) => sendToEach(text, next, []), [sendToEach])

  const select = useCallback((id: string) => setRail((rail) => railOf(rail.threads, id)), [])

  const choose = useCallback(
    (next: ModelChoice) => updateThread(activeId, () => ({ choice: next })),
    [activeId, updateThread]
  )

  const stop = useCallback(() => {
    if (!api) {
      return
    }
    updateState(activeId, (current) =>
      current.status === 'running' ? { ...current, status: 'stopping' } : current
    )
    void request(activeId, api.stop(activeId), (current, error) =>
      // A refused Stop can be tried again. The turn may also have ended by itself in the meantime.
      current.status === 'stopping'
        ? { ...withItem(current, { kind: 'error', text: error }), status: 'running' }
        : current
    )
  }, [activeId, api, request, updateState])

  const answer = useCallback<Chat['answer']>(
    async (ask, reply) => {
      const { requestId } = ask
      // Two threads can use the same request id.
      const key = `${activeId}:${requestId}`
      if (!api || answering.current.has(key)) {
        return false
      }
      const feedback = 'decision' in reply && reply.feedback ? quoted(citations, reply.feedback) : null
      answering.current.add(key)
      updateState(activeId, (current) => ({ ...current, answering: [...current.answering, requestId] }))
      const settled = (current: ChatState): ChatState => ({
        ...current,
        answering: current.answering.filter((id) => id !== requestId)
      })
      const sending = api
        .answer({ chatId: activeId, requestId, ...reply, ...(feedback ? { feedback } : {}) })
        .finally(() => answering.current.delete(key))
      // The agent can ask before its start is confirmed, and the host refuses an answer until then. The request stays
      // so the user can answer again.
      const ok = await request(
        activeId,
        sending,
        (current, error) => withItem(settled(current), { kind: 'error', text: error }),
        (current) => {
          const done = finishAsk(settled(current), ask, 'files' in reply ? (reply.files?.length ?? 0) : 0)
          return feedback ? withItem(done, { kind: 'user', text: feedback }) : done
        }
      )
      if (ok && feedback) {
        // What the user cited since then was not sent.
        setCitations(activeId, (current) => current.filter((citation) => !citations.includes(citation)))
      }
      return ok
    },
    [activeId, api, citations, request, setCitations, updateState]
  )

  const attach = useCallback<Chat['attach']>(
    ({ requestId }) => {
      api?.pickFiles().then(
        (paths) => updateState(activeId, (current) => addFiles(current, requestId, paths)),
        () =>
          updateState(activeId, (current) =>
            withItem(current, { kind: 'error', text: 'The files could not be chosen.' })
          )
      )
    },
    [activeId, api, updateState]
  )

  const retry = useCallback((next?: ModelChoice) => {
    if (!isLost) {
      if (state.recovery && state.status === 'idle' && mode) {
        sendTo(active, state.recovery.prompt, next ?? choice ?? undefined, state.recovery.original)
      }
      return
    }
    if (!reopen || !chatRoot || reopening.current) {
      return
    }
    reopening.current = true
    void reopen(chatRoot)
      .then(setReopenError, () => setReopenError('The project could not be opened.'))
      .finally(() => {
        reopening.current = false
      })
  }, [active, chatRoot, choice, isLost, mode, reopen, sendTo, state.recovery, state.status])

  return {
    threads,
    activeId,
    select,
    state,
    choice,
    sent,
    choose,
    follow,
    agent,
    mode,
    setMode: (next) => updateThread(activeId, () => ({ chosenMode: next })),
    findAgent: () => findAgentOf(activeId),
    citations,
    cite: (text) => setCitations(activeId, (current) => (current.includes(text) ? current : [...current, text])),
    uncite: (index) => setCitations(activeId, (current) => current.filter((_, position) => position !== index)),
    send,
    sendToEach,
    stop,
    answer,
    attach,
    detach: ({ requestId }, path) => updateState(activeId, (current) => removeFile(current, requestId, path)),
    lost: isLost ? { error: reopenError } : null,
    retry
  }
}
