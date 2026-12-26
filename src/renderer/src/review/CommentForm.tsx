import { useState, type ReactElement } from 'react'
import { Button } from '../ui'

/** Writes one review comment. It becomes a chip of the next message. */
export function CommentForm({
  place,
  onAdd,
  onClose
}: {
  place: string
  onAdd: (text: string) => void
  onClose: () => void
}): ReactElement {
  const [text, setText] = useState('')
  const add = (): void => {
    if (text.trim()) {
      onAdd(text.trim())
      onClose()
    }
  }
  return (
    <form
      className="review__comment"
      onSubmit={(event) => {
        event.preventDefault()
        add()
      }}
    >
      <textarea
        className="review__input"
        aria-label={`Comment on ${place}`}
        placeholder="Goes with your next message"
        rows={3}
        autoFocus
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            onClose()
          } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            add()
          }
        }}
      />
      <div className="chat-rail__actions">
        <Button type="submit" size="small" disabled={!text.trim()}>
          Add comment
        </Button>
        <Button size="small" kind="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
