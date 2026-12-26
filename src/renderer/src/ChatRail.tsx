import { memo, useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { TOO_MANY_FILES, type FilesApi } from '../../shared/chat'
import { DEFAULT_CHAT_VIEW, TOOL_DISPLAYS, type ChatViewPreferences, type ToolDisplay } from '../../shared/ipc'
import { APP_NAME } from '../../shared/shell'
import type { Chat } from './chat'
import { ChatReasoning, ChatToolGroup, DiffDialog } from './ChatActivity'
import { ChatFind } from './ChatFind'
import { EMPTY_CHAT, type ChatAsk, type ChatMedia, type ChatText } from './chatState'
import { TOOL_DISPLAY_LABELS, announcements, chatEntries, chatStatus, matches } from './chatView'
import { CommentForm } from './CommentForm'
import { quoteChip } from './draft'
import { InlineMedia } from './FilePreview'
import type { ModelChoices } from './modelChoice'
import { shownMedia, textParts } from './transcriptText'
import { Button, Checkbox, Field, Select } from './ui'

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

type PreviewProps = {
  files?: FilesApi
  /** The folders that a relative path in a reply can belong to. */
  bases?: string[]
  onPreview?: (path: string) => void
}

/** The text the user selected inside the message, or all of it. */
function selectedIn(element: HTMLElement | null, text: string): string {
  const selection = window.getSelection()
  const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
  const inside = range && element?.contains(range.commonAncestorContainer)
  return (inside ? selection?.toString().trim() : '') || text
}

const TranscriptItem = memo(function TranscriptItem({
  item,
  index,
  files,
  bases = [],
  addChip,
  cite,
  resend,
  canSend,
  onPreview
}: PreviewProps & {
  item: ChatText | ChatMedia
  index: number
  addChip: Chat['addChip']
  cite: Chat['cite']
  resend: Chat['resend']
  canSend: boolean
}): ReactElement {
  const [quote, setQuote] = useState<string | null>(null)
  const line = useRef<HTMLParagraphElement>(null)
  if (item.kind === 'media') {
    return <InlineMedia files={files} path={item.text} bases={bases} onPreview={onPreview} />
  }
  const isPlan = item.kind === 'plan'
  const fromAgent = item.kind === 'agent' || isPlan
  const message = (
    <>
      <p ref={line} data-item={index} className={`chat-rail__item chat-rail__item--${item.kind}`}>
        {fromAgent && onPreview
          ? textParts(item.text).map(({ text, path }, part) =>
              path ? (
                <button key={part} type="button" className="chat-link" title={path} onClick={() => onPreview(path)}>
                  {text}
                </button>
              ) : (
                text
              )
            )
          : item.text}
      </p>
      {item.files?.length || item.chips?.length ? (
        <ul className="chat-composer__chips" aria-label="Sent with the message">
          {item.files?.map((file) => (
            <li key={file.path} className="chat-chip">
              {file.kind === 'folder' || !onPreview ? (
                <span className="chat-chip__label">{file.name}</span>
              ) : (
                <button type="button" className="chat-chip__label chat-link" onClick={() => onPreview(file.path)}>
                  {file.name}
                </button>
              )}
            </li>
          ))}
          {item.chips?.map((chip) => (
            <li key={chip.id} className="chat-chip">
              <span className="chat-chip__label">{chip.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {item.delivery ? (
        <p className="chat-rail__item chat-rail__item--note">It is not known if the agent got this message.</p>
      ) : null}
      {item.delivery === 'unknown' ? (
        <div className="chat-rail__actions">
          <Button size="small" kind="secondary" disabled={!canSend} onClick={() => resend(item)}>
            Send again
          </Button>
        </div>
      ) : null}
      {fromAgent
        ? shownMedia(item.text).map((path) => (
            <InlineMedia key={path} files={files} path={path} bases={bases} onPreview={onPreview} />
          ))
        : null}
      {!fromAgent ? null : quote === null ? (
        // A press would clear the selection before the click can read it.
        <div className="chat-rail__actions" onMouseDown={(event) => event.preventDefault()}>
          {isPlan ? (
            <Button
              size="small"
              kind="secondary"
              title="Quotes the selected part of the plan, or all of it, in your next message"
              onClick={() => cite(selectedIn(line.current, item.text))}
            >
              Cite
            </Button>
          ) : null}
          <Button size="small" kind="ghost" onClick={() => setQuote(selectedIn(line.current, item.text))}>
            Quote
          </Button>
        </div>
      ) : (
        <>
          <blockquote className="chat-rail__quoted">{quote}</blockquote>
          <CommentForm
            label="Comment (optional)"
            confirmLabel="Add quote"
            optional
            onAdd={(comment) => {
              addChip(quoteChip(isPlan ? 'plan' : 'reply', quote, comment))
              setQuote(null)
            }}
            onCancel={() => setQuote(null)}
          />
        </>
      )}
    </>
  )
  return isPlan ? (
    <section className="chat-rail__ask" aria-label="Plan from the agent">
      {message}
    </section>
  ) : (
    <div className="chat-rail__message">{message}</div>
  )
})

export function ChatTranscript({
  chat,
  models,
  display = 'all',
  onDisplayChange,
  files,
  bases,
  onPreview
}: PreviewProps & {
  chat: Chat
  models?: ModelChoices
  display?: ToolDisplay
  onDisplayChange?: (display: ToolDisplay) => void
}): ReactElement {
  const { items, asks, answering, status } = chat.state
  const [query, setQuery] = useState('')
  /** How often the user asked for the search since it was closed. Zero when it is closed. */
  const [finding, setFinding] = useState(0)
  /** The index of the call whose diff is open. */
  const [diffIndex, setDiffIndex] = useState<number | null>(null)
  const diffCall = diffIndex === null ? undefined : items[diffIndex]
  const log = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (document.querySelector('[aria-modal="true"]')) {
        // The search is behind the dialog and would take the focus out of it.
        return
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        setFinding((count) => count + 1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const closeFind = useCallback(() => {
    setFinding(0)
    setQuery('')
  }, [])

  const subagentName = (id: string): string => {
    const subagent = items.find((item) => item.kind === 'subagent' && item.id === id)
    return subagent?.kind === 'subagent' ? subagent.text : 'a subagent'
  }

  const renderText = (item: ChatText | ChatMedia, index: number): ReactElement => {
    if (item.kind === 'reasoning') {
      const streams = status !== 'idle' && index === items.length - 1
      return <ChatReasoning text={item.text} index={index} active={streams} found={matches(item, query) ? query : null} />
    }
    return (
      <TranscriptItem
        item={item}
        index={index}
        files={files}
        bases={bases}
        addChip={chat.addChip}
        cite={chat.cite}
        resend={chat.resend}
        canSend={chat.lost === null && (status !== 'idle' || chat.mode !== null)}
        onPreview={onPreview}
      />
    )
  }

  return (
    <>
      <div className="chat-rail__tools">
        <ChatFind
          items={items}
          log={log}
          query={query}
          onQueryChange={setQuery}
          asked={finding}
          onClose={closeFind}
        />
        <Select
          label="Tool calls"
          value={display}
          options={TOOL_DISPLAYS.map((value) => ({ value, label: TOOL_DISPLAY_LABELS[value] }))}
          onValueChange={(value) => onDisplayChange?.(value as ToolDisplay)}
        />
      </div>
      {/* The status region says what matters, so the text does not interrupt a screen reader while it streams. */}
      <div ref={log} className="chat-rail__transcript" role="log" aria-label="Conversation" aria-live="off">
        {chatEntries(items, display, query).map((entry) => (
          <div
            key={entry.index}
            className="chat-rail__entry"
            data-items={entry.kind === 'group' ? entry.calls.map(({ index }) => index).join(' ') : entry.index}
          >
            {entry.kind === 'group' ? (
              <ChatToolGroup group={entry} subagentName={subagentName} query={query} onOpenDiff={setDiffIndex} />
            ) : (
              renderText(entry.item, entry.index)
            )}
          </div>
        ))}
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
