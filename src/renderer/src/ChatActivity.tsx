import { useId, useRef, useState, type ReactElement, type ReactNode } from 'react'
import type { ChatSubagent, ChatTool } from './chatState'
import { callStatus, groupSummary, matches, type ChatEntry } from './chatView'
import { Button, Dialog } from './ui'
import { CaretDownIcon, CaretRightIcon } from './ui/icons/Icon'

type Group = Extract<ChatEntry, { kind: 'group' }>

/** Opens by itself while `active`, until the user opens or closes it. */
function Disclosure({
  title,
  active,
  className = '',
  children
}: {
  title: ReactNode
  active: boolean
  className?: string
  children: ReactNode
}): ReactElement {
  const id = useId()
  const [chosen, setChosen] = useState<boolean | null>(null)
  const open = chosen ?? active
  return (
    <div className={`chat-rail__disclosure ${className}`.trim()}>
      <button
        type="button"
        className="chat-rail__toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setChosen(!open)}
      >
        {open ? <CaretDownIcon size={12} /> : <CaretRightIcon size={12} />}
        <span className="chat-rail__toggle-text">{title}</span>
      </button>
      <div id={id} className="chat-rail__disclosed" hidden={!open}>
        {open ? children : null}
      </div>
    </div>
  )
}

/** Belongs outside the call, which can close or move into a group while the user reads the diff. */
export function DiffDialog({ tool, onClose }: { tool: ChatTool; onClose: () => void }): ReactElement {
  return (
    <Dialog
      open
      title="File change"
      description={tool.target ?? undefined}
      kind="form"
      className="chat-rail__diff-dialog"
      confirmLabel="Done"
      cancelLabel="Close"
      onOpenChange={onClose}
    >
      <pre className="chat-rail__detail chat-rail__diff" tabIndex={0} aria-label="Diff">
        {(tool.diff ?? '').split('\n').map((line, index) => {
          const added = line.startsWith('+') && !line.startsWith('+++')
          const removed = line.startsWith('-') && !line.startsWith('---')
          return (
            <span key={index} className={added ? 'is-added' : removed ? 'is-removed' : undefined}>
              {`${line}\n`}
            </span>
          )
        })}
      </pre>
    </Dialog>
  )
}

function CallTitle({ call, subagent }: { call: ChatTool | ChatSubagent; subagent: string | null }): ReactElement {
  return (
    <>
      <span>{call.kind === 'tool' ? call.name : 'Subagent'}</span>{' '}
      <code>{call.kind === 'tool' ? call.target : call.text}</code>{' '}
      {subagent ? <span className="chat-rail__weak">by {subagent} </span> : null}
      <span className={`chat-rail__call-status chat-rail__call-status--${call.status}`}>{callStatus(call)}</span>
    </>
  )
}

function Call({
  call,
  subagent,
  found,
  onOpenDiff
}: {
  call: ChatTool | ChatSubagent
  subagent: string | null
  found: boolean
  onOpenDiff: () => void
}): ReactElement {
  const title = <CallTitle call={call} subagent={subagent} />
  if (call.kind === 'subagent' || !(call.output || call.diff)) {
    return <div className="chat-rail__call">{title}</div>
  }
  return (
    <Disclosure title={title} active={call.status === 'running' || found} className="chat-rail__call">
      {call.output ? <pre className="chat-rail__detail">{call.output}</pre> : null}
      {call.diff ? (
        <Button size="small" kind="secondary" onClick={onOpenDiff}>
          Open diff
        </Button>
      ) : null}
    </Disclosure>
  )
}

export function ChatToolGroup({
  group,
  subagentName,
  query,
  onOpenDiff
}: {
  group: Group
  subagentName: (id: string) => string
  query: string
  /** Gets the index of the call in the transcript. */
  onOpenDiff: (index: number) => void
}): ReactElement {
  const calls = group.calls.map(({ index, item }) => ({
    index,
    item,
    found: matches(item, query),
    subagent: item.kind === 'tool' && item.subagentId ? subagentName(item.subagentId) : null
  }))
  const [only] = calls
  if (only && calls.length === 1) {
    return (
      <Call
        call={only.item}
        subagent={only.subagent}
        found={only.found}
        onOpenDiff={() => onOpenDiff(only.index)}
      />
    )
  }
  const items = calls.map(({ item }) => item)
  const active = calls.some(({ item, found }) => found || item.status === 'running')
  return (
    <Disclosure title={groupSummary(items)} active={active} className="chat-rail__group">
      <ul className="chat-rail__calls" aria-label="Tool calls">
        {calls.map(({ index, item, subagent, found }) => (
          <li key={index}>
            <Call call={item} subagent={subagent} found={found} onOpenDiff={() => onOpenDiff(index)} />
          </li>
        ))}
      </ul>
    </Disclosure>
  )
}

export function ChatReasoning({ text, active }: { text: string; active: boolean }): ReactElement {
  return (
    <Disclosure title="Reasoning" active={active}>
      <div className="chat-rail__reasoning">{text}</div>
    </Disclosure>
  )
}

/** The selected part of the plan, or all of it. */
function selectionWithin(element: HTMLElement | null, text: string): string {
  const selection = window.getSelection()
  const selected = selection?.toString().trim()
  return selected && element && selection?.anchorNode && selection.focusNode &&
    element.contains(selection.anchorNode) &&
    element.contains(selection.focusNode)
    ? selected
    : text
}

export function ChatPlan({ text, onCite }: { text: string; onCite: (text: string) => void }): ReactElement {
  const plan = useRef<HTMLParagraphElement>(null)
  return (
    <section className="chat-rail__ask" aria-label="Plan from the agent">
      <p ref={plan} className="chat-rail__item">
        {text}
      </p>
      <div className="chat-rail__actions">
        <Button
          size="small"
          kind="secondary"
          title="Quotes the selected part of the plan, or all of it, in your next message"
          // Keeps the selection, which a press would clear.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onCite(selectionWithin(plan.current, text))}
        >
          Cite
        </Button>
      </div>
    </section>
  )
}
