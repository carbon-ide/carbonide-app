import { useCallback, useEffect, useState, type ReactElement } from 'react'
import type { AgentRunSnapshot, CarbonideApi } from '../../../shared/ipc'
import { MAX_LIST_WIDTH, MIN_LIST_WIDTH, clampListWidth, type ChatPreferences } from '../../../shared/threads'
import { ThreadPane } from '../ChatRail'
import { RunReview } from '../RunReview'
import { Button, IconButton } from '../ui'
import { SidebarIcon } from '../ui/icons/Icon'
import { ThreadList } from './ThreadList'
import type { OpenThreads } from './useThreads'

const KEY_STEP = 20

function ListResizer({ width, onChange }: { width: number; onChange: (width: number, done: boolean) => void }): ReactElement {
  const [drag, setDrag] = useState<{ x: number; width: number } | null>(null)
  return (
    <div
      className="thread-list__resizer"
      role="separator"
      aria-label="Resize thread list"
      aria-orientation="vertical"
      aria-valuemin={MIN_LIST_WIDTH}
      aria-valuemax={MAX_LIST_WIDTH}
      aria-valuenow={width}
      tabIndex={0}
      onKeyDown={(event) => {
        const step = event.key === 'ArrowLeft' ? -KEY_STEP : event.key === 'ArrowRight' ? KEY_STEP : 0
        if (step) {
          event.preventDefault()
          onChange(clampListWidth(width + step), true)
        }
      }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture?.(event.pointerId)
        setDrag({ x: event.clientX, width })
      }}
      onPointerMove={(event) => {
        if (drag) {
          onChange(clampListWidth(drag.width + event.clientX - drag.x), false)
        }
      }}
      onPointerUp={() => {
        if (drag) {
          setDrag(null)
          onChange(width, true)
        }
      }}
    />
  )
}

/** The rail: the thread list, the open thread, and a side chat next to it. */
export function ThreadRail({
  api,
  open,
  preferences,
  onPreferences,
  runs,
  busyRunIds,
  runError,
  onRunAction,
  notice
}: {
  api: CarbonideApi | undefined
  open: OpenThreads | null
  preferences: ChatPreferences
  onPreferences: (preferences: ChatPreferences) => void
  runs: AgentRunSnapshot[]
  busyRunIds: string[]
  runError: string | null
  onRunAction: (runId: string, action: 'stop' | 'accept' | 'discard') => void
  notice: (text: string) => void
}): ReactElement {
  const { listHidden } = preferences
  const [width, setWidth] = useState(preferences.listWidth)
  useEffect(() => setWidth(preferences.listWidth), [preferences.listWidth])
  const state = open?.state ?? null
  const manager = open?.manager ?? null
  const thread = state?.threads.find((entry) => entry.id === state.openId) ?? null
  const side = state?.threads.find((entry) => entry.id === state.sideId) ?? null

  const loadAgents = useCallback(async () => (await api?.chat.agents()) ?? [], [api])
  const pathOf = useCallback((file: File) => api?.files.pathOf(file) ?? null, [api])
  const onCopy = (text: string): void => {
    void navigator.clipboard.writeText(text).catch(() => notice('The thread reference could not be copied.'))
  }

  const review = (run: AgentRunSnapshot): ReactElement => (
    <RunReview
      key={run.id}
      run={run}
      busy={busyRunIds.includes(run.id)}
      onAction={(action) => onRunAction(run.id, action)}
    />
  )
  // A run of another thread is reviewed there. A run without a thread must stay in reach, so every thread shows it.
  const elsewhere = new Set(state?.threads.flatMap((entry) => (entry !== thread && entry.runId ? [entry.runId] : [])))
  const pane = { manager, state, loadAgents, pathOf, onCopy }

  return (
    <aside className="product-shell__chat" aria-label="Chat">
      {manager && state && !listHidden ? (
        <>
          <ThreadList manager={manager} state={state} width={width} pathOf={pathOf} onCopy={onCopy} />
          <ListResizer
            width={width}
            onChange={(next, done) => {
              setWidth(next)
              if (done) {
                onPreferences({ ...preferences, listWidth: next })
              }
            }}
          />
        </>
      ) : null}
      <ThreadPane
        {...pane}
        thread={thread}
        lead={
          manager ? (
            <IconButton
              label={listHidden ? 'Show thread list' : 'Hide thread list'}
              onClick={() => onPreferences({ ...preferences, listHidden: !listHidden })}
            >
              <SidebarIcon size={16} />
            </IconButton>
          ) : null
        }
      >
        {runs.filter((run) => !elsewhere.has(run.id)).map(review)}
        {runError ? <p className="product-shell__error">{runError}</p> : null}
      </ThreadPane>
      {side ? (
        <ThreadPane {...pane} thread={side}>
          {runs.filter((run) => run.id === side.runId).map(review)}
        </ThreadPane>
      ) : null}
      {/* Always there, so a screen reader announces the text when it appears. */}
      <div className="thread-undo" aria-live="polite">
        {state?.undo ? (
          <>
            <span>{state.undo}</span>
            <Button size="small" kind="secondary" onClick={() => manager?.undo()}>
              Undo
            </Button>
          </>
        ) : null}
      </div>
    </aside>
  )
}
