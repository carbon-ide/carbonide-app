import { memo, useEffect, useRef, useState, type ReactElement } from 'react'
import type { FilesApi } from '../../shared/chat'
import type { Chat, ChatAsk, ChatItem } from './chat'
import { ChatFind } from './ChatFind'
import { CommentForm } from './CommentForm'
import { quoteChip } from './draft'
import { InlineMedia } from './FilePreview'
import { shownMedia, textParts } from './transcriptText'
import { Button, Checkbox, Field } from './ui'

function ChatAskCard({
  ask,
  answering,
  onAnswer
}: {
  ask: ChatAsk
  /** An answer is on its way to the host, so the card takes no second one. */
  answering: boolean
  onAnswer: Chat['answer']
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

type TranscriptProps = {
  chat: Chat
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
  onPreview
}: Omit<TranscriptProps, 'chat'> & {
  item: ChatItem
  index: number
  addChip: Chat['addChip']
}): ReactElement {
  const [quote, setQuote] = useState<string | null>(null)
  const line = useRef<HTMLParagraphElement>(null)
  if (item.kind === 'media') {
    return <InlineMedia files={files} path={item.text} bases={bases} onPreview={onPreview} />
  }
  const fromAgent = item.kind === 'agent' || item.kind === 'plan'
  return (
    <div className="chat-rail__message">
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
      {fromAgent
        ? shownMedia(item.text).map((path) => (
            <InlineMedia key={path} files={files} path={path} bases={bases} onPreview={onPreview} />
          ))
        : null}
      {!fromAgent ? null : quote === null ? (
        <Button
          size="small"
          kind="ghost"
          className="chat-rail__quote"
          // A press would clear the selection before the click can read it.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setQuote(selectedIn(line.current, item.text))}
        >
          Quote
        </Button>
      ) : (
        <>
          <blockquote className="chat-rail__quoted">{quote}</blockquote>
          <CommentForm
            label="Comment (optional)"
            confirmLabel="Add quote"
            optional
            onAdd={(comment) => {
              addChip(quoteChip(item.kind === 'plan' ? 'plan' : 'reply', quote, comment))
              setQuote(null)
            }}
            onCancel={() => setQuote(null)}
          />
        </>
      )}
    </div>
  )
})

export function ChatTranscript({ chat, files, bases, onPreview }: TranscriptProps): ReactElement {
  const { items, asks, answering } = chat.state
  /** How often the user asked for the search since it was closed. Zero when it is closed. */
  const [finding, setFinding] = useState(0)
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
  return (
    <>
      {finding > 0 ? (
        <ChatFind items={items} log={log} asked={finding} onClose={() => setFinding(0)} />
      ) : items.length > 0 ? (
        <Button size="small" kind="ghost" className="chat-rail__find" onClick={() => setFinding(1)}>
          Find
        </Button>
      ) : null}
      <div ref={log} className="chat-rail__transcript" role="log" aria-label="Conversation">
        {items.map((item, index) => (
          <TranscriptItem
            key={index}
            item={item}
            index={index}
            files={files}
            bases={bases}
            addChip={chat.addChip}
            onPreview={onPreview}
          />
        ))}
        {asks.map((ask) => (
          <ChatAskCard
            key={ask.requestId}
            ask={ask}
            answering={answering.includes(ask.requestId)}
            onAnswer={chat.answer}
          />
        ))}
      </div>
    </>
  )
}
