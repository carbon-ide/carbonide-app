import { useCallback, useEffect, useRef, useState } from 'react'
import {
  PERMISSION_MODES,
  PERMISSION_MODE_LABELS,
  type PermissionDecision,
  type PermissionMode
} from '../../shared/adapters'
import type { ChatAgent, ChatApi, ChatResult } from '../../shared/chat'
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

export type Chat = {
  state: ChatState
  /** Null until the host names it, and while no agent is ready. */
  agent: ChatAgent | null
  /** Null when the agent offers neither the default mode nor Supervised, so the user must choose. */
  mode: PermissionMode | null
  setMode: (mode: PermissionMode) => void
  /** Asks again which agent is ready, when none was. */
  findAgent: () => void
  /** Plan texts that go with the next message. */
  citations: string[]
  cite: (text: string) => void
  uncite: (index: number) => void
  send: (text: string) => void
  stop: () => void
  /** Resolves true when the host took the answer. */
  answer: (ask: ChatAsk, reply: ChatReply) => Promise<boolean>
  attach: (ask: ChatAsk) => void
  detach: (ask: ChatAsk, path: string) => void
  /** Set when the project of this chat is no longer open, for example because its folder is missing. */
  lost: { error: string | null } | null
  /** Opens a lost project again, or goes on after a turn that ended early. */
  retry: () => void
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

/**
 * One chat for the open project. Another project gets a new chat, and events of the old one are ignored. A project
 * that is no longer open keeps its chat, because its folder can come back.
 */
export function useChat(api: ChatApi | undefined, root: string | null, options: ChatOptions = {}): Chat {
  const { defaultMode = 'supervised', folder = null, reopen } = options
  const [state, setState] = useState<ChatState>(EMPTY_CHAT)
  const [chatRoot, setChatRoot] = useState(root)
  const [chatFolder, setChatFolder] = useState(folder)
  /** Counts the chats that ended with the root unchanged: the host forgot it, or another folder is at the path. */
  const [released, setReleased] = useState(0)
  const [agent, setAgent] = useState<ChatAgent | null>(null)
  const [chosenMode, setMode] = useState<PermissionMode | null>(null)
  const [citations, setCitations] = useState<string[]>([])
  const [reopenError, setReopenError] = useState<string | null>(null)
  const chatId = useRef('')
  const used = useRef(false)
  const reopening = useRef(false)
  /** The requests whose answer the host has not taken or refused yet, so a second click sends nothing. */
  const answering = useRef(new Set<string>())
  if (root !== null && root !== chatRoot) {
    setChatRoot(root)
  }
  if (folder && !matchesFolder(folder, chatFolder)) {
    setChatFolder(folder)
    if (chatFolder && root === chatRoot) {
      // The host does not know a chat without a message, so it cannot say that this one ended.
      setReleased((count) => count + 1)
    }
  }
  const isLost = root === null && chatRoot !== null
  const wantedMode = chosenMode ?? defaultMode
  const mode = effectiveMode(wantedMode, agent)

  /** Applies a late result only while its chat is still the one on screen. */
  const forThisChat = useCallback(<Args extends unknown[]>(work: (...args: Args) => void) => {
    const id = chatId.current
    return (...args: Args): void => {
      if (id === chatId.current) {
        work(...args)
      }
    }
  }, [])

  const findAgent = useCallback(() => {
    if (!api || !chatId.current) {
      return
    }
    const found = forThisChat(setAgent)
    api.agent(chatId.current).then(
      (result) => found(result.ok ? result.agent : null),
      () => found(null)
    )
  }, [api, forThisChat])

  useEffect(() => {
    const id = crypto.randomUUID()
    chatId.current = id
    used.current = false
    setState(EMPTY_CHAT)
    setAgent(null)
    setMode(null)
    setCitations([])
    setReopenError(null)
    if (chatRoot !== null) {
      findAgent()
    }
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
  }, [api, chatRoot, findAgent, released])

  useEffect(() => {
    setReopenError(null)
    if (isLost && used.current) {
      // The user cannot see what the turn changes any more.
      used.current = false
      api?.stop(chatId.current).catch(() => undefined)
    }
  }, [api, isLost])

  /** Runs one request and gives its result to `refused` or `accepted`, unless the user has left this chat by then. */
  const request = useCallback(
    async (
      work: Promise<ChatResult>,
      refused: (state: ChatState, error: string) => ChatState,
      accepted: (state: ChatState) => ChatState = (state) => state
    ): Promise<boolean> => {
      const update = forThisChat(setState)
      const result = await work.catch((): ChatResult => ({ ok: false, error: 'The host did not answer.' }))
      update((current) => (result.ok ? accepted(current) : refused(current, result.error)))
      return result.ok
    },
    [forThisChat]
  )

  const submit = useCallback(
    (prompt: string) => {
      if (!api || !root || !mode) {
        return
      }
      used.current = true
      // A later change of the project's default is for new chats. While no agent is known, Supervised is only for this
      // message, so the chat keeps the mode that the user wants.
      setMode(agent ? mode : wantedMode)
      setState((current) => startTurn(current, prompt))
      const refreshAgent = forThisChat(findAgent)
      void request(
        api.send({
          chatId: chatId.current,
          root,
          folder,
          prompt,
          permissionMode: mode,
          // The user chose from the modes of this agent, so the turn must not go to another one.
          ...(agent ? { provider: agent.provider } : {})
        }),
        refuseTurn
      ).then((ok) => {
        if (!ok || !agent) {
          refreshAgent()
        }
      })
    },
    [agent, api, findAgent, folder, forThisChat, mode, request, root, wantedMode]
  )

  const send = useCallback(
    (text: string) => {
      submit(quoted(citations, text))
      setCitations([])
    },
    [citations, submit]
  )

  const stop = useCallback(() => {
    if (!api) {
      return
    }
    setState((current) => (current.status === 'running' ? { ...current, status: 'stopping' } : current))
    void request(api.stop(chatId.current), (current, error) =>
      // A refused Stop can be tried again. The turn may also have ended by itself in the meantime.
      current.status === 'stopping'
        ? { ...withItem(current, { kind: 'error', text: error }), status: 'running' }
        : current
    )
  }, [api, request])

  const answer = useCallback<Chat['answer']>(
    async (ask, reply) => {
      const { requestId } = ask
      if (!api || answering.current.has(requestId)) {
        return false
      }
      const feedback = 'decision' in reply && reply.feedback ? quoted(citations, reply.feedback) : null
      answering.current.add(requestId)
      setState((current) => ({ ...current, answering: [...current.answering, requestId] }))
      const settled = (current: ChatState): ChatState => ({
        ...current,
        answering: current.answering.filter((id) => id !== requestId)
      })
      const sending = api
        .answer({ chatId: chatId.current, requestId, ...reply, ...(feedback ? { feedback } : {}) })
        .finally(() => answering.current.delete(requestId))
      const updateCitations = forThisChat(setCitations)
      // The agent can ask before its start is confirmed, and the host refuses an answer until then. The request stays
      // so the user can answer again.
      const ok = await request(
        sending,
        (current, error) => withItem(settled(current), { kind: 'error', text: error }),
        (current) => {
          const done = finishAsk(settled(current), ask, 'files' in reply ? (reply.files?.length ?? 0) : 0)
          return feedback ? withItem(done, { kind: 'user', text: feedback }) : done
        }
      )
      if (ok && feedback) {
        // What the user cited since then was not sent.
        updateCitations((current) => current.filter((citation) => !citations.includes(citation)))
      }
      return ok
    },
    [api, citations, forThisChat, request]
  )

  const attach = useCallback<Chat['attach']>(
    ({ requestId }) => {
      const update = forThisChat(setState)
      api?.pickFiles().then(
        (paths) => update((current) => addFiles(current, requestId, paths)),
        () => update((current) => withItem(current, { kind: 'error', text: 'The files could not be chosen.' }))
      )
    },
    [api, forThisChat]
  )

  const retry = useCallback(() => {
    if (!isLost) {
      if (state.recovery && state.status === 'idle') {
        submit(state.recovery.prompt)
      }
      return
    }
    if (!reopen || !chatRoot || reopening.current) {
      return
    }
    reopening.current = true
    const report = forThisChat(setReopenError)
    void reopen(chatRoot)
      .then(report, () => report('The project could not be opened.'))
      .finally(() => {
        reopening.current = false
      })
  }, [chatRoot, forThisChat, isLost, reopen, state.recovery, state.status, submit])

  return {
    state,
    agent,
    mode,
    setMode,
    findAgent,
    citations,
    cite: (text) => setCitations((current) => (current.includes(text) ? current : [...current, text])),
    uncite: (index) => setCitations((current) => current.filter((_, position) => position !== index)),
    send,
    stop,
    answer,
    attach,
    detach: ({ requestId }, path) => setState((current) => removeFile(current, requestId, path)),
    lost: isLost ? { error: reopenError } : null,
    retry
  }
}
