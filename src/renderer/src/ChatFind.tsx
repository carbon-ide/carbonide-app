import { useEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from 'react'
import type { ChatItem } from './chat'
import { findMatches, type FindMatch } from './transcriptText'
import { Button, IconButton, SearchField } from './ui'
import { XCircleIcon } from './ui/icons/Icon'

const HIGHLIGHT = 'chat-find'

/** The match as a range over the text nodes, because links split a message into several of them. */
function rangeOf(element: Element, { start, length }: FindMatch): Range | null {
  const range = document.createRange()
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  let offset = 0
  let started = false
  while (walker.nextNode()) {
    const node = walker.currentNode
    const size = node.textContent?.length ?? 0
    if (!started && start < offset + size) {
      range.setStart(node, start - offset)
      started = true
    }
    if (started && start + length <= offset + size) {
      range.setEnd(node, start + length - offset)
      return range
    }
    offset += size
  }
  return null
}

export function ChatFind({
  items,
  log,
  onClose
}: {
  items: ChatItem[]
  log: RefObject<HTMLElement | null>
  onClose: () => void
}): ReactElement {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const field = useRef<HTMLDivElement>(null)
  const matches = useMemo(() => findMatches(items, query), [items, query])
  const at = matches.length > 0 ? index % matches.length : 0
  const match = matches[at]
  const { item, start, length } = match ?? {}

  useEffect(() => {
    field.current?.querySelector('input')?.focus()
  }, [])

  useEffect(() => {
    const element = item === undefined ? null : log.current?.querySelector(`[data-item="${item}"]`)
    if (!element || item === undefined || start === undefined || length === undefined) {
      return
    }
    element.setAttribute('data-found', 'true')
    element.scrollIntoView?.({ block: 'center' })
    const range = rangeOf(element, { item, start, length })
    const marks = typeof CSS === 'undefined' ? undefined : CSS.highlights
    if (range) {
      marks?.set(HIGHLIGHT, new Highlight(range))
    }
    return () => {
      element.removeAttribute('data-found')
      marks?.delete(HIGHLIGHT)
    }
  }, [item, length, log, start])

  const step = (by: 1 | -1): void => {
    if (matches.length > 0) {
      setIndex((at + by + matches.length) % matches.length)
    }
  }

  return (
    <div
      ref={field}
      className="chat-find"
      role="search"
      aria-label="Find in chat"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          onClose()
        } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
          event.preventDefault()
          step(event.shiftKey ? -1 : 1)
        }
      }}
    >
      <SearchField
        label="Find in chat"
        placeholder="Find in chat"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
          setIndex(0)
        }}
      />
      <span className="chat-find__count" role="status">
        {query ? `${matches.length > 0 ? at + 1 : 0} of ${matches.length}` : ''}
      </span>
      <Button size="small" kind="ghost" disabled={matches.length === 0} onClick={() => step(-1)}>
        Previous
      </Button>
      <Button size="small" kind="ghost" disabled={matches.length === 0} onClick={() => step(1)}>
        Next
      </Button>
      <IconButton label="Close find" onClick={onClose}>
        <XCircleIcon size={12} />
      </IconButton>
    </div>
  )
}
