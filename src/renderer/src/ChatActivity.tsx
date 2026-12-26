import { useId, useState, type ReactElement, type ReactNode } from 'react'
import type { ChatSubagent, ChatTool } from './chatState'
import { callStatus, groupSummary, matches, type ChatEntry } from './chatView'
import { Button, Dialog } from './ui'
import { CaretDownIcon, CaretRightIcon } from './ui/icons/Icon'

type Group = Extract<ChatEntry, { kind: 'group' }>

/**
 * Opens by itself while `active`, until the user opens or closes it. Each search that matches inside opens it too, and
 * what the user chose before counts again after the search.
 */
function Disclosure({
  title,
  active,
  found,
  className = '',
  children
}: {
  title: ReactNode
  active: boolean
  /** The search that matches something inside, or null. */
  found: string | null
  className?: string
  children: ReactNode
}): ReactElement {
  const id = useId()
  const [chosen, setChosen] = useState<boolean | null>(null)
  const [chosenInSearch, setChosenInSearch] = useState<{ found: string; open: boolean } | null>(null)
  if (chosenInSearch && chosenInSearch.found !== found) {
    setChosenInSearch(null)
  }
  const open = found === null ? (chosen ?? active) : (chosenInSearch?.open ?? true)
  return (
    <div className={`chat-rail__disclosure ${className}`.trim()}>
      <button
        type="button"
        className="chat-rail__toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => (found === null ? setChosen(!open) : setChosenInSearch({ found, open: !open }))}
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
  found: string | null
  onOpenDiff: () => void
}): ReactElement {
  const title = <CallTitle call={call} subagent={subagent} />
  if (call.kind === 'subagent' || !(call.output || call.diff)) {
    return <div className="chat-rail__call">{title}</div>
  }
  return (
    <Disclosure title={title} active={call.status === 'running'} found={found} className="chat-rail__call">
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
    found: matches(item, query) ? query : null,
    subagent: item.kind === 'tool' && item.subagentId ? subagentName(item.subagentId) : null
  }))
  const [only] = calls
  if (only && calls.length === 1) {
    return (
      <div data-item={only.index}>
        <Call
          call={only.item}
          subagent={only.subagent}
          found={only.found}
          onOpenDiff={() => onOpenDiff(only.index)}
        />
      </div>
    )
  }
  const items = calls.map(({ item }) => item)
  const active = items.some(({ status }) => status === 'running')
  const found = calls.some((call) => call.found !== null) ? query : null
  return (
    <Disclosure title={groupSummary(items)} active={active} found={found} className="chat-rail__group">
      <ul className="chat-rail__calls" aria-label="Tool calls">
        {calls.map(({ index, item, subagent, found }) => (
          <li key={index} data-item={index}>
            <Call call={item} subagent={subagent} found={found} onOpenDiff={() => onOpenDiff(index)} />
          </li>
        ))}
      </ul>
    </Disclosure>
  )
}

export function ChatReasoning({
  text,
  index,
  active,
  found
}: {
  text: string
  index: number
  active: boolean
  found: string | null
}): ReactElement {
  return (
    <Disclosure title="Reasoning" active={active} found={found}>
      <div data-item={index} className="chat-rail__reasoning">
        {text}
      </div>
    </Disclosure>
  )
}
