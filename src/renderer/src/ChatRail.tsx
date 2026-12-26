import { useEffect, useRef, useState, type ReactElement } from 'react'
import { PERMISSION_MODES } from '../../shared/adapters'
import { TOO_MANY_FILES } from '../../shared/chat'
import { DEFAULT_CHAT_VIEW, TOOL_DISPLAYS, type ChatViewPreferences, type ToolDisplay } from '../../shared/ipc'
import { APP_NAME } from '../../shared/shell'
import { modeCaution, permissionModeOptions, type Chat } from './chat'
import { EMPTY_CHAT, type ChatAsk, type ChatText } from './chatState'
import { ChatPlan, ChatReasoning, ChatToolGroup, DiffDialog } from './ChatActivity'
import { TOOL_DISPLAY_LABELS, announcements, chatEntries, chatStatus, matches } from './chatView'
import type { ModelChoices } from './modelChoice'
import { Button, Checkbox, Field, SearchField, Select, dialogJustClosed } from './ui'

function fileName(path: string): string {
  return path.split(/[\\/]/).at(-1) || path
}

function PermissionCard({
  ask,
  answering,
  onAnswer
}: {
  ask: Extract<ChatAsk, { type: 'permission' }>
  answering: boolean
  onAnswer: Chat['answer']
}): ReactElement {
  return (
    <section className="chat-rail__ask" aria-label="Permission request">
      <p className="chat-rail__item">
        {ask.subagent ? `The subagent ${ask.subagent}` : 'The agent'} asks to use {ask.tool}.
      </p>
      <pre className="chat-rail__detail">{ask.detail}</pre>
      <div className="chat-rail__actions">
        <Button size="small" disabled={answering} onClick={() => void onAnswer(ask, { decision: 'allow' })}>
          Allow
        </Button>
        <Button
          size="small"
          kind="secondary"
          disabled={answering}
          onClick={() => void onAnswer(ask, { decision: 'deny' })}
        >
          Deny
        </Button>
      </div>
    </section>
  )
}

function QuestionCard({
  ask,
  answering,
  chat
}: {
  ask: Extract<ChatAsk, { type: 'question' }>
  /** An answer is on its way to the host, so the card takes no second one. */
  answering: boolean
  chat: Chat
}): ReactElement {
  const [text, setText] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const files = chat.state.files[ask.requestId] ?? []
  const chosen = (ask.options ?? []).map((option) => option.label).filter((label) => picked.includes(label))
  const answer = chosen.length > 0 ? [...chosen, text.trim()].filter(Boolean).join(', ') : text
  const ready = !answering && (ask.optional === true || answer.trim().length > 0 || files.length > 0)
  const submit = (value: string): void => {
    void chat.answer(ask, { answer: value, ...(files.length > 0 ? { files } : {}) })
  }
  return (
    <section className="chat-rail__ask" aria-label="Question from the agent">
      <p className="chat-rail__item">{ask.prompt}</p>
      {ask.options?.length ? (
        <div className="chat-rail__actions">
          {ask.options.map((option) =>
            ask.multiSelect ? (
              <Checkbox
                key={option.label}
                disabled={answering}
                checked={picked.includes(option.label)}
                onChange={(event) => {
                  const { checked } = event.target
                  setPicked((current) =>
                    checked ? [...current, option.label] : current.filter((label) => label !== option.label)
                  )
                }}
              >
                <span title={option.description || undefined}>{option.label}</span>
              </Checkbox>
            ) : (
              <Button
                key={option.label}
                size="small"
                kind="secondary"
                title={option.description || undefined}
                disabled={answering}
                onClick={() => submit(option.label)}
              >
                {option.label}
              </Button>
            )
          )}
        </div>
      ) : null}
      {files.length > 0 ? (
        <ul className="chat-rail__files" aria-label="Attached files">
          {files.map((path) => (
            <li key={path}>
              <span title={path}>{fileName(path)}</span>
              <Button
                size="small"
                kind="ghost"
                disabled={answering}
                aria-label={`Remove ${fileName(path)}`}
                onClick={() => chat.detach(ask, path)}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {chat.state.tooManyFiles === ask.requestId ? (
        <p className="chat-rail__item chat-rail__item--error" role="alert">
          {TOO_MANY_FILES}
        </p>
      ) : null}
      <form
        className="chat-rail__form"
        onSubmit={(event) => {
          event.preventDefault()
          if (ready) {
            submit(answer)
          }
        }}
      >
        <Field
          label={ask.optional ? 'Your answer (optional)' : 'Your answer'}
          type={ask.secret ? 'password' : 'text'}
          autoComplete="off"
          disabled={answering}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        {ask.files ? (
          <Button size="small" kind="secondary" disabled={answering} onClick={() => chat.attach(ask)}>
            Attach files
          </Button>
        ) : null}
        <Button type="submit" size="small" disabled={!ready}>
          Answer
        </Button>
      </form>
    </section>
  )
}

/** What to do about a turn that ended early, or a project that is gone. */
function ChatRecovery({ chat, models }: { chat: Chat; models?: ModelChoices }): ReactElement | null {
  const { lost, agent, mode } = chat
  const retry = (): void => chat.retry(models?.choice ?? undefined)
  const { status, recovery, began, unsent } = chat.state
  if (lost) {
    return (
      <div className="chat-rail__recovery">
        <p className="chat-rail__item chat-rail__item--error" role="alert">
          The project of this chat is no longer open. If its folder is missing, put it back, then retry.
          {lost.error ? ` ${lost.error}` : ''}
        </p>
        <Button size="small" kind="secondary" onClick={retry}>
          Retry
        </Button>
      </div>
    )
  }
  if (status !== 'idle' || !recovery) {
    return null
  }
  // The prompt of a turn that never began can always be sent again. To go on, the agent must resume the conversation.
  const possible = !began || agent?.resume !== false
  if (!recovery.pause) {
    return possible ? (
      <div className="chat-rail__recovery">
        <Button size="small" kind="secondary" disabled={mode === null} onClick={retry}>
          {unsent.length > 0 ? 'Send reply again' : 'Retry'}
        </Button>
      </div>
    ) : null
  }
  const { resetsAt } = recovery.pause
  return (
    <div className="chat-rail__recovery">
      <p className="chat-rail__item">
        {resetsAt === null
          ? 'The agent is paused, because the usage limit is reached.'
          : `The agent is paused, because the usage limit is reached. It resets on ${new Date(resetsAt * 1000).toLocaleString()}.`}
      </p>
      {agent?.resume ? (
        <Button size="small" kind="secondary" disabled={mode === null} onClick={retry}>
          Resume
        </Button>
      ) : null}
    </div>
  )
}

export function ChatTranscript({
  chat,
  models,
  display = 'all',
  onDisplayChange
}: {
  chat: Chat
  models?: ModelChoices
  display?: ToolDisplay
  onDisplayChange?: (display: ToolDisplay) => void
}): ReactElement {
  const { items, asks, answering, status } = chat.state
  const [query, setQuery] = useState('')
  const [position, setPosition] = useState(0)
  /** The index of the call whose diff is open. */
  const [diffIndex, setDiffIndex] = useState<number | null>(null)
  const diffCall = diffIndex === null ? undefined : items[diffIndex]
  const log = useRef<HTMLDivElement>(null)
  const found = items.flatMap((item, index) => (matches(item, query) ? [index] : []))
  const current = found.length > 0 ? found[position % found.length] : undefined

  useEffect(() => {
    if (current !== undefined) {
      log.current?.querySelector('.is-current')?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [current])

  const subagentName = (id: string): string => {
    const subagent = items.find((item) => item.kind === 'subagent' && item.id === id)
    return subagent?.kind === 'subagent' ? subagent.text : 'a subagent'
  }

  const renderText = (item: ChatText, index: number): ReactElement => {
    if (item.kind === 'plan') {
      return <ChatPlan text={item.text} onCite={chat.cite} />
    }
    if (item.kind === 'reasoning') {
      const streams = status !== 'idle' && index === items.length - 1
      return <ChatReasoning text={item.text} active={streams || matches(item, query)} />
    }
    return <p className={`chat-rail__item chat-rail__item--${item.kind}`}>{item.text}</p>
  }

  return (
    <>
      <div className="chat-rail__tools">
        <SearchField
          label="Find in chat"
          placeholder="Find in chat"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setPosition(0)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && found.length > 0) {
              setPosition((position + (event.shiftKey ? found.length - 1 : 1)) % found.length)
            } else if (event.key === 'Escape') {
              setQuery('')
            }
          }}
        />
        {query.trim() ? (
          <span className="chat-rail__weak">
            {found.length === 0 ? 'No matches' : `${(position % found.length) + 1} of ${found.length}`}
          </span>
        ) : null}
        <Select
          label="Tool calls"
          value={display}
          options={TOOL_DISPLAYS.map((value) => ({ value, label: TOOL_DISPLAY_LABELS[value] }))}
          onValueChange={(value) => onDisplayChange?.(value as ToolDisplay)}
        />
      </div>
      {/* The status region says what matters, so the text does not interrupt a screen reader while it streams. */}
      <div ref={log} className="chat-rail__transcript" role="log" aria-label="Conversation" aria-live="off">
        {chatEntries(items, display, query).map((entry) => {
          const indexes = entry.kind === 'group' ? entry.calls.map(({ index }) => index) : [entry.index]
          const isCurrent = current !== undefined && indexes.includes(current)
          return (
            <div key={entry.index} className={isCurrent ? 'chat-rail__entry is-current' : 'chat-rail__entry'}>
              {entry.kind === 'group' ? (
                <ChatToolGroup
                  group={entry}
                  subagentName={subagentName}
                  query={query}
                  onOpenDiff={setDiffIndex}
                />
              ) : (
                renderText(entry.item, entry.index)
              )}
            </div>
          )
        })}
        {asks.map((ask) =>
          ask.type === 'permission' ? (
            <PermissionCard
              key={ask.requestId}
              ask={ask}
              answering={answering.includes(ask.requestId)}
              onAnswer={chat.answer}
            />
          ) : (
            <QuestionCard
              key={ask.requestId}
              ask={ask}
              answering={answering.includes(ask.requestId)}
              chat={chat}
            />
          )
        )}
        <ChatRecovery chat={chat} models={models} />
      </div>
      {diffCall?.kind === 'tool' && diffCall.diff ? (
        <DiffDialog tool={diffCall} onClose={() => setDiffIndex(null)} />
      ) : null}
    </>
  )
}

const TEXT_INPUT =
  'textarea, select, [contenteditable]:not([contenteditable="false"]), input:not([type="checkbox"]):not([type="radio"]):not([type="button"])'

/** Escape stops the turn, unless it could mean something else where the focus is. */
function useEscapeToStop(running: boolean, stop: () => void): void {
  useEffect(() => {
    if (!running) {
      return
    }
    const onKey = (event: KeyboardEvent): void => {
      const typing = document.activeElement?.closest(TEXT_INPUT)
      const forDialog = document.querySelector('[aria-modal="true"]') !== null || dialogJustClosed()
      // A held key repeats, also after it closed a dialog.
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented || typing || forDialog) {
        return
      }
      event.preventDefault()
      stop()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [running, stop])
}

export function ChatInput({
  chat,
  enabled,
  models
}: {
  chat: Chat
  enabled: boolean
  models?: ModelChoices
}): ReactElement {
  const [text, setText] = useState('')
  const choice = models?.choice ?? undefined
  const others = choice ? (models?.extras ?? []) : []
  const { agent, mode, citations } = chat
  const { status, asks, answering } = chat.state
  const approval = status === 'running' ? asks.find((ask) => ask.type === 'permission') : undefined
  const declining = approval !== undefined && answering.includes(approval.requestId)
  const written = enabled && text.trim().length > 0
  const ready = written && (approval ? !declining : status === 'idle' && mode !== null && !models?.blocked)
  const caution = enabled && agent ? modeCaution(agent, mode) : null
  useEscapeToStop(status === 'running', chat.stop)

  const submit = (): void => {
    const message = text.trim()
    if (!approval) {
      if (choice && others.length > 0) {
        chat.sendToEach(message, choice, others)
        models?.setExtras([])
      } else {
        chat.send(message, choice)
      }
      setText('')
      return
    }
    void chat.answer(approval, { decision: 'deny', feedback: message }).then((ok) => {
      if (ok) {
        // What the user typed since then stays.
        setText((current) => (current.trim() === message ? '' : current))
      }
    })
  }

  return (
    <div className="chat-rail__input">
      {citations.length > 0 ? (
        <ul className="chat-rail__files" aria-label="Cited in your message">
          {citations.map((citation, index) => (
            <li key={citation}>
              <blockquote className="chat-rail__citation">{citation}</blockquote>
              <Button size="small" kind="ghost" aria-label="Remove citation" onClick={() => chat.uncite(index)}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        className="chat-rail__form"
        onSubmit={(event) => {
          event.preventDefault()
          if (ready) {
            submit()
          }
        }}
      >
        <Field
          label="Message"
          placeholder={
            !enabled ? 'Open a project to chat' : approval ? 'Decline and say what to do instead' : 'Ask anything'
          }
          autoComplete="off"
          disabled={!enabled}
          value={text}
          onFocus={() => {
            if (!agent) {
              chat.findAgent()
            }
          }}
          onChange={(event) => setText(event.target.value)}
        />
        {approval ? (
          <Button type="submit" size="small" disabled={!ready}>
            Decline and send
          </Button>
        ) : null}
        {status === 'idle' ? (
          <Button type="submit" size="small" disabled={!ready}>
            {others.length > 0 ? `Send to ${others.length + 1} threads` : 'Send'}
          </Button>
        ) : (
          <Button size="small" kind="secondary" disabled={status === 'stopping'} onClick={chat.stop}>
            {status === 'stopping' ? 'Stopping' : 'Stop turn'}
          </Button>
        )}
      </form>
      {enabled && agent ? (
        <Select
          label={`Permissions for ${agent.label}`}
          disabled={status !== 'idle'}
          value={mode ?? ''}
          placeholder="Choose a permission mode"
          options={permissionModeOptions(agent)}
          onValueChange={(value) => {
            const next = PERMISSION_MODES.find((entry) => entry === value)
            if (next) {
              chat.setMode(next)
            }
          }}
        />
      ) : null}
      {caution ? <p className="chat-rail__weak">{caution}</p> : null}
    </div>
  )
}

/** Old lines are dropped. A screen reader has read them by then. */
const MAX_ANNOUNCED = 20

/** Says what happens in the chat to a screen reader, and in the window title when the user wants that. */
export function ChatAnnouncer({
  chat,
  preferences = DEFAULT_CHAT_VIEW
}: {
  chat: Chat
  preferences?: ChatViewPreferences
}): ReactElement {
  const { state, threads, activeId } = chat
  const { announceMessages, announceSteps, titleStatus } = preferences
  const [lines, setLines] = useState<Array<{ id: number; text: string }>>([])
  const previous = useRef(threads)
  const nextId = useRef(0)

  useEffect(() => {
    const said = threads.flatMap((thread, index) => {
      const before = previous.current.find(({ id }) => id === thread.id)?.state ?? EMPTY_CHAT
      if (thread.id === activeId) {
        return announcements(before, thread.state, { announceMessages, announceSteps })
      }
      // A thread that is not on screen can still need the user, but its messages would mix with the ones on screen.
      const quiet = { announceMessages: false, announceSteps: false }
      return announcements(before, thread.state, quiet).map((text) => `Thread ${index + 1}: ${text}`)
    })
    previous.current = threads
    if (said.length > 0) {
      const added = said.map((text) => ({ id: nextId.current++, text }))
      setLines((current) => [...current, ...added].slice(-MAX_ANNOUNCED))
    }
  }, [activeId, announceMessages, announceSteps, threads])

  const status = titleStatus ? chatStatus(state) : null
  useEffect(() => {
    document.title = status ? `${status} · ${APP_NAME}` : APP_NAME
    return () => {
      document.title = APP_NAME
    }
  }, [status])

  return (
    <div className="ui-visually-hidden" role="status" aria-label="Chat status" aria-atomic="false">
      {lines.map(({ id, text }) => (
        <div key={id}>{text}</div>
      ))}
    </div>
  )
}
