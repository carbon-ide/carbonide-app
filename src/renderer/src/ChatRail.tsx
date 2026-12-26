import { useState, type ReactElement } from 'react'
import type { Chat, ChatAsk } from './chat'
import type { ModelChoices } from './modelChoice'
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

export function ChatTranscript({ chat }: { chat: Chat }): ReactElement {
  const { items, asks, answering } = chat.state
  return (
    <div className="chat-rail__transcript" role="log" aria-label="Conversation">
      {items.map((item, index) => (
        <p key={index} className={`chat-rail__item chat-rail__item--${item.kind}`}>
          {item.text}
        </p>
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
  )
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
  const { status } = chat.state
  const ready = enabled && !models?.blocked && status === 'idle' && text.trim().length > 0
  const choice = models?.choice ?? undefined
  const targets = choice && models?.extras.length ? [choice, ...models.extras] : []
  return (
    <form
      className="chat-rail__form chat-rail__form--input"
      onSubmit={(event) => {
        event.preventDefault()
        if (ready) {
          if (targets.length > 0) {
            chat.sendToEach(text.trim(), targets)
            models?.setExtras([])
          } else {
            chat.send(text.trim(), choice)
          }
          setText('')
        }
      }}
    >
      <Field
        label="Message"
        placeholder={enabled ? 'Ask anything' : 'Open a project to chat'}
        autoComplete="off"
        disabled={!enabled}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      {status === 'idle' ? (
        <Button type="submit" size="small" disabled={!ready}>
          {targets.length > 0 ? `Start ${targets.length} threads` : 'Send'}
        </Button>
      ) : (
        <Button size="small" kind="secondary" disabled={status === 'stopping'} onClick={chat.stop}>
          {status === 'stopping' ? 'Stopping' : 'Stop turn'}
        </Button>
      )}
    </form>
  )
}
