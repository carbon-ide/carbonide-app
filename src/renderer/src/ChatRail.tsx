import { useState, type ReactElement } from 'react'
import type { Chat, ChatAsk } from './chat'
import { Button, Field } from './ui'

function ChatAskCard({ ask, onAnswer }: { ask: ChatAsk; onAnswer: Chat['answer'] }): ReactElement {
  const [text, setText] = useState('')
  if (ask.type === 'permission') {
    return (
      <section className="chat-rail__ask" aria-label="Permission request">
        <p className="chat-rail__item">The agent asks to use {ask.tool}.</p>
        <pre className="chat-rail__detail">{ask.detail}</pre>
        <div className="chat-rail__actions">
          <Button size="small" onClick={() => onAnswer(ask, { decision: 'allow' })}>
            Allow
          </Button>
          <Button size="small" kind="secondary" onClick={() => onAnswer(ask, { decision: 'deny' })}>
            Deny
          </Button>
        </div>
      </section>
    )
  }
  return (
    <section className="chat-rail__ask" aria-label="Question from the agent">
      <p className="chat-rail__item">{ask.prompt}</p>
      {ask.options?.length ? (
        <div className="chat-rail__actions">
          {ask.options.map((option) => (
            <Button
              key={option.label}
              size="small"
              kind="secondary"
              title={option.description || undefined}
              onClick={() => onAnswer(ask, { answer: option.label })}
            >
              {option.label}
            </Button>
          ))}
        </div>
      ) : null}
      <form
        className="chat-rail__form"
        onSubmit={(event) => {
          event.preventDefault()
          if (text.trim()) {
            onAnswer(ask, { answer: text })
          }
        }}
      >
        <Field
          label="Your answer"
          type={ask.secret ? 'password' : 'text'}
          autoComplete="off"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <Button type="submit" size="small" disabled={!text.trim()}>
          Answer
        </Button>
      </form>
    </section>
  )
}

export function ChatTranscript({ chat }: { chat: Chat }): ReactElement {
  const { items, asks } = chat.state
  return (
    <div className="chat-rail__transcript" role="log" aria-label="Conversation">
      {items.map((item, index) => (
        <p key={index} className={`chat-rail__item chat-rail__item--${item.kind}`}>
          {item.text}
        </p>
      ))}
      {asks.map((ask) => (
        <ChatAskCard key={ask.requestId} ask={ask} onAnswer={chat.answer} />
      ))}
    </div>
  )
}

export function ChatInput({ chat, enabled }: { chat: Chat; enabled: boolean }): ReactElement {
  const [text, setText] = useState('')
  const { status } = chat.state
  const ready = enabled && status === 'idle' && text.trim().length > 0
  return (
    <form
      className="chat-rail__form chat-rail__form--input"
      onSubmit={(event) => {
        event.preventDefault()
        if (ready) {
          chat.send(text.trim())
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
          Send
        </Button>
      ) : (
        <Button size="small" kind="secondary" disabled={status === 'stopping'} onClick={chat.stop}>
          {status === 'stopping' ? 'Stopping' : 'Stop turn'}
        </Button>
      )}
    </form>
  )
}
