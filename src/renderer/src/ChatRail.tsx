import { useRef, useState, type ReactElement, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import type { Thread } from '../../shared/threads'
import { EMPTY_CHAT, type ChatAnswer, type ChatAsk, type ChatState } from './chat'
import type { ModelChoices } from './modelChoice'
import { chatState, statusOf, type SendMode, type ThreadManager, type ThreadsState } from './threads/manager'
import { STATUS_LABELS, canResumeAtReset, fileName, sideCommand, takeReferences, threadTitle } from './threads/model'
import { dragsFiles, droppedFiles, formatTime } from './threads/ThreadList'
import { Button, Checkbox, Field, IconButton } from './ui'
import { CaretDownIcon, CopyIcon, XCircleIcon } from './ui/icons/Icon'

function ChatAskCard({
  ask,
  answering,
  onAnswer
}: {
  ask: ChatAsk
  /** An answer is on its way to the host, so the card takes no second one. */
  answering: boolean
  onAnswer: (ask: ChatAsk, answer: ChatAnswer) => void
}): ReactElement {
  const [text, setText] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  if (ask.type === 'permission') {
    return (
      <section className="chat-rail__ask" aria-label="Permission request">
        <p className="chat-rail__item">The agent asks to use {ask.tool}.</p>
        <pre className="chat-rail__detail">{ask.detail}</pre>
        <div className="chat-rail__actions">
          <Button size="small" disabled={answering} onClick={() => onAnswer(ask, { decision: 'allow' })}>
            Allow
          </Button>
          <Button
            size="small"
            kind="secondary"
            disabled={answering}
            onClick={() => onAnswer(ask, { decision: 'deny' })}
          >
            Deny
          </Button>
        </div>
      </section>
    )
  }
  const chosen = (ask.options ?? []).map((option) => option.label).filter((label) => picked.includes(label))
  const answer = chosen.length > 0 ? [...chosen, text.trim()].filter(Boolean).join(', ') : text
  const ready = !answering && (ask.optional === true || answer.trim().length > 0)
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
                onClick={() => onAnswer(ask, { answer: option.label })}
              >
                {option.label}
              </Button>
            )
          )}
        </div>
      ) : null}
      <form
        className="chat-rail__form"
        onSubmit={(event) => {
          event.preventDefault()
          if (ready) {
            onAnswer(ask, { answer })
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
        <Button type="submit" size="small" disabled={!ready}>
          Answer
        </Button>
      </form>
    </section>
  )
}

/** A file, a thread or a passage that goes with a message. */
function Chip({ children, title, onRemove }: { children: string; title?: string; onRemove?: () => void }): ReactElement {
  return (
    <span className="chat-rail__chip" title={title}>
      <span className="chat-rail__chip-label">{children}</span>
      {onRemove ? (
        <button type="button" aria-label={`Remove ${children}`} onClick={onRemove}>
          <XCircleIcon size={12} />
        </button>
      ) : null}
    </span>
  )
}

function ChatTranscript({
  chat,
  label,
  onAnswer,
  onFork,
  onOpenThread
}: {
  chat: ChatState
  label: string
  onAnswer: (ask: ChatAsk, answer: ChatAnswer) => void
  onFork: (itemIndex: number) => void
  onOpenThread: (id: string) => void
}): ReactElement {
  const { items, asks, answering, status } = chat
  return (
    <div className="chat-rail__transcript" role="log" aria-label={label}>
      {items.map((item, index) => (
        <div key={index} className="chat-rail__entry">
          {item.kind === 'side' ? <span className="chat-rail__source">From a side chat</span> : null}
          <p
            className={`chat-rail__item chat-rail__item--${item.kind}`}
            {...(item.kind === 'user' && !item.asked ? { 'data-turn': '', tabIndex: -1 } : {})}
          >
            {item.text}
          </p>
          {item.files?.length || item.threads?.length ? (
            <div className="chat-rail__chips">
              {item.files?.map((path) => (
                <Chip key={path} title={path}>
                  {fileName(path)}
                </Chip>
              ))}
              {item.threads?.map((link) => (
                <Button key={link.id} size="small" kind="ghost" onClick={() => onOpenThread(link.id)}>
                  {`Thread: ${link.title}`}
                </Button>
              ))}
            </div>
          ) : null}
          {/* The last reply is not complete while the turn runs. */}
          {item.kind === 'agent' && (status === 'idle' || index < items.length - 1) ? (
            <Button size="small" kind="ghost" className="chat-rail__fork" onClick={() => onFork(index)}>
              Fork from here
            </Button>
          ) : null}
        </div>
      ))}
      {asks.map((ask) => (
        <ChatAskCard
          key={ask.requestId}
          ask={ask}
          answering={answering.includes(ask.requestId)}
          onAnswer={onAnswer}
        />
      ))}
    </div>
  )
}

function ChatInput({
  thread,
  status,
  manager,
  models,
  pathOf
}: {
  thread: Thread | null
  status: ChatState['status']
  manager: ThreadManager | null
  /** Absent in a side chat, which keeps the model it started with. */
  models?: ModelChoices
  pathOf: (file: File) => string | null
}): ReactElement {
  const draft = thread?.draft
  const isSide = thread?.parentId != null
  const text = draft?.text ?? ''
  const isSideQuestion = sideCommand(text) !== null
  // A side question does not wait for the turn.
  const canSend = text.trim().length > 0 && !models?.blocked && (status === 'idle' || isSideQuestion)
  const targets = models?.choice ? [models.choice, ...models.extras] : []

  const send = (mode: SendMode): void => {
    if (canSend && thread) {
      manager?.send(thread.id, mode, targets)
      // A side question goes to one model only, so the others still wait for the next message.
      if (!isSideQuestion) {
        models?.setExtras([])
      }
    }
  }

  return (
    <form
      className="chat-rail__composer"
      onSubmit={(event) => {
        event.preventDefault()
        send('stay')
      }}
      onDragOver={(event) => {
        if (thread && dragsFiles(event)) {
          event.preventDefault()
        }
      }}
      onDrop={(event) => {
        const files = droppedFiles(event, pathOf)
        if (thread && files.length > 0) {
          event.preventDefault()
          manager?.attach(thread.id, files)
        }
      }}
    >
      {thread && draft && (draft.quote !== null || draft.files.length > 0 || draft.threads.length > 0) ? (
        <div className="chat-rail__chips">
          {draft.quote !== null ? (
            <Chip title={draft.quote} onRemove={() => manager?.setDraft(thread.id, { quote: null })}>
              Selected passage
            </Chip>
          ) : null}
          {draft.files.map((path) => (
            <Chip
              key={path}
              title={path}
              onRemove={() => manager?.setDraft(thread.id, { files: draft.files.filter((entry) => entry !== path) })}
            >
              {fileName(path)}
            </Chip>
          ))}
          {draft.threads.map((link) => (
            <Chip
              key={link.id}
              onRemove={() =>
                manager?.setDraft(thread.id, { threads: draft.threads.filter((entry) => entry.id !== link.id) })
              }
            >
              {`Thread: ${link.title}`}
            </Chip>
          ))}
        </div>
      ) : null}
      <div className="chat-rail__form">
        <Field
          label={isSide ? 'Side message' : 'Message'}
          placeholder={thread ? 'Ask anything, or /side for a side chat' : 'Open a project to chat'}
          autoComplete="off"
          disabled={!thread}
          value={text}
          onChange={(event) => thread && manager?.setDraft(thread.id, { text: event.target.value })}
          onPaste={(event) => {
            if (!thread || !draft || !manager) {
              return
            }
            const pasted = takeReferences(event.clipboardData.getData('text/plain'), manager.find)
            if (pasted.threads.length === 0) {
              return
            }
            event.preventDefault()
            const input = event.currentTarget
            const start = input.selectionStart ?? text.length
            const end = input.selectionEnd ?? start
            // The field has a single line and would drop line breaks, so they become spaces, as in a normal paste.
            const line = pasted.text.replace(/\r\n|\r|\n/g, ' ')
            const known = new Set(draft.threads.map((link) => link.id))
            // The new text must be in the field before the cursor is placed, or the cursor would go to its end.
            flushSync(() =>
              manager.setDraft(thread.id, {
                text: text.slice(0, start) + line + text.slice(end),
                threads: [...draft.threads, ...pasted.threads.filter((link) => !known.has(link.id))]
              })
            )
            const cursor = start + line.length
            input.setSelectionRange(cursor, cursor)
          }}
        />
        {status === 'idle' ? (
          <Button type="submit" size="small" disabled={!canSend}>
            {targets.length > 1 && !isSideQuestion ? `Send to ${targets.length} threads` : 'Send'}
          </Button>
        ) : (
          <Button
            size="small"
            kind="secondary"
            disabled={status === 'stopping'}
            onClick={() => thread && manager?.stop(thread.id)}
          >
            {status === 'stopping' ? 'Stopping' : 'Stop turn'}
          </Button>
        )}
      </div>
      {thread && !isSide ? (
        <div className="chat-rail__actions">
          <Button size="small" kind="ghost" disabled={!canSend} onClick={() => send('background')}>
            Send in background
          </Button>
          <Button size="small" kind="ghost" disabled={!canSend} onClick={() => send('next')}>
            Send and go to next
          </Button>
        </div>
      ) : null}
    </form>
  )
}

function LimitBar({ thread, manager }: { thread: Thread; manager: ThreadManager }): ReactElement | null {
  const { limit, id } = thread
  if (!limit || thread.running) {
    return null
  }
  const { resetsAt, resume } = limit
  const waits = resetsAt !== null && resetsAt > Date.now()
  return (
    <section className="chat-rail__ask" aria-label="Usage limit">
      <p className="chat-rail__item">
        {resetsAt === null
          ? 'The usage limit of this agent is reached. The agent did not say when it resets.'
          : waits
            ? `The usage limit of this agent is reached. It resets ${formatTime(resetsAt)}.`
            : 'The usage limit of this agent has reset.'}
        {waits && resume ? ' The thread goes on then, if Carbonide is open.' : ''}
      </p>
      <div className="chat-rail__actions">
        <Button size="small" onClick={() => manager.resume(id)}>
          Resume
        </Button>
        {waits ? (
          <>
            {/* Another provider has limits of its own, so this reset says nothing about it. */}
            {canResumeAtReset(thread) ? (
              <Button size="small" kind="secondary" onClick={() => manager.setResumeAtReset(id, !resume)}>
                {resume ? 'Do not resume at reset' : 'Resume at reset'}
              </Button>
            ) : null}
            <Button size="small" kind="secondary" onClick={() => manager.snooze(id, resetsAt)}>
              Snooze until reset
            </Button>
          </>
        ) : null}
      </div>
    </section>
  )
}

export type ThreadPaneProps = {
  manager: ThreadManager | null
  state: ThreadsState | null
  /** Null while no project is open or its threads are read. */
  thread: Thread | null
  /** Absent in a side chat, which keeps the model it started with. */
  models?: ModelChoices
  /** Shown above the message, for the model of the thread. */
  picker?: ReactNode
  pathOf: (file: File) => string | null
  onCopy: (text: string) => void
  /** Shown before the title, for the button that shows or hides the list. */
  lead?: ReactNode
  /** The run reviews of this thread. */
  children?: ReactNode
}

/** One thread: its transcript, what waits for the user, and the message to send next. */
export function ThreadPane({
  manager,
  state,
  thread,
  models,
  picker,
  pathOf,
  onCopy,
  lead,
  children
}: ThreadPaneProps): ReactElement {
  const body = useRef<HTMLDivElement>(null)
  const turn = useRef<{ threadId: string | undefined; element: HTMLElement } | null>(null)
  const [selected, setSelected] = useState<{ threadId: string; text: string } | null>(null)
  // The pane and its elements stay when another thread opens, and neither the turn nor the passage belongs to that one.
  const passage = selected && selected.threadId === thread?.id ? selected.text : null
  const chat = thread && state ? chatState(state, thread) : EMPTY_CHAT
  const isSide = thread?.parentId != null
  const hasTurns = chat.items.some((item) => item.kind === 'user')
  const sides = state?.threads.filter((entry) => thread && entry.parentId === thread.id) ?? []

  const goToTurn = (step: 1 | -1): void => {
    const turns = [...(body.current?.querySelectorAll<HTMLElement>('[data-turn]') ?? [])]
    const at = turn.current && turn.current.threadId === thread?.id ? turns.indexOf(turn.current.element) : -1
    // Without a turn to start from, the user is at the end of the transcript.
    const next = turns[at < 0 ? turns.length - 1 : Math.min(turns.length - 1, Math.max(0, at + step))]
    if (next) {
      turn.current = { threadId: thread?.id, element: next }
      next.scrollIntoView?.({ block: 'start' })
      next.focus({ preventScroll: true })
    }
  }

  const readSelection = (): void => {
    const selection = window.getSelection()
    const log = body.current?.querySelector('[role="log"]')
    const text = selection?.toString().trim() ?? ''
    setSelected(thread && text && log?.contains(selection?.anchorNode ?? null) ? { threadId: thread.id, text } : null)
  }

  return (
    <div
      className={['chat-pane', isSide ? 'chat-pane--side' : ''].filter(Boolean).join(' ')}
      role={isSide ? 'region' : undefined}
      aria-label={isSide ? 'Side chat' : undefined}
      onKeyDown={(event) => {
        if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          event.preventDefault()
          goToTurn(event.key === 'ArrowUp' ? -1 : 1)
        }
      }}
    >
      <div className="chat-pane__top">
        {lead}
        <div className="product-shell__chat-tab" title={thread?.branch ? `Branch ${thread.branch}` : undefined}>
          {thread ? `${isSide ? 'Side chat: ' : ''}${threadTitle(thread)}` : 'Start the first graph'}
        </div>
        {hasTurns ? (
          <>
            <IconButton label="Previous turn" onClick={() => goToTurn(-1)}>
              <CaretDownIcon size={12} className="chat-pane__up" />
            </IconButton>
            <IconButton label="Next turn" onClick={() => goToTurn(1)}>
              <CaretDownIcon size={12} />
            </IconButton>
          </>
        ) : null}
        {thread && manager && hasTurns && !isSide ? (
          <IconButton label="Copy thread reference" onClick={() => onCopy(manager.reference(thread.id))}>
            <CopyIcon size={16} />
          </IconButton>
        ) : null}
        {isSide ? (
          <IconButton label="Close side chat" onClick={() => manager?.closeSide()}>
            <XCircleIcon size={16} />
          </IconButton>
        ) : null}
      </div>
      <div className="product-shell__chat-body" ref={body} onMouseUp={readSelection} onKeyUp={readSelection}>
        <ChatTranscript
          chat={chat}
          label={isSide ? 'Side conversation' : 'Conversation'}
          onAnswer={(ask, answer) => thread && manager?.answer(thread.id, ask, answer)}
          onFork={(index) => thread && manager?.fork(thread.id, index)}
          onOpenThread={(id) => manager?.open(id)}
        />
        {thread && manager ? <LimitBar thread={thread} manager={manager} /> : null}
        {children}
      </div>
      {thread && manager && (passage || sides.length > 0 || isSide) ? (
        <div className="chat-rail__actions chat-pane__extra">
          {passage ? (
            <Button
              size="small"
              kind="secondary"
              // Keeps the selection until the click is handled.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                manager.startSide(thread.id, { quote: passage })
                setSelected(null)
              }}
            >
              Ask in side chat
            </Button>
          ) : null}
          {sides.map((side) => {
            const status = state ? statusOf(state, side) : 'idle'
            return (
              <Button key={side.id} size="small" kind="ghost" onClick={() => manager.open(side.id)}>
                {`Side chat: ${threadTitle(side)}${status === 'idle' ? '' : ` (${STATUS_LABELS[status]})`}`}
              </Button>
            )
          })}
          {isSide ? (
            <Button
              size="small"
              kind="secondary"
              disabled={chat.status !== 'idle' || !chat.items.some((item) => item.kind === 'agent' && !item.asked)}
              onClick={() => manager.addSideResult(thread.id)}
            >
              Add result to thread
            </Button>
          ) : null}
        </div>
      ) : null}
      {picker}
      <ChatInput
        key={thread?.id ?? 'none'}
        thread={thread}
        status={chat.status}
        manager={manager}
        models={models}
        pathOf={pathOf}
      />
    </div>
  )
}
