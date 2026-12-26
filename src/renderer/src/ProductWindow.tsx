import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { PERMISSION_MODES } from '../../shared/adapters'
import { pathProblem, type LeftOutSkill } from '../../shared/chat'
import { matchesFolder, type FolderIdentity } from '../../shared/folder'
import {
  DEFAULT_SETTINGS,
  type AgentRunSnapshot,
  type BriefSnapshot,
  type CarbonideSettings,
  type ChatPreferences,
  type GraphFailedEvent,
  type GraphSnapshot,
  type HeartbeatPayload,
  type LayoutLoad,
  type LayoutPositions,
  type ProjectChangedEvent,
  type ProjectOpenResult,
  type SettingsPatch,
  type ThemeName
} from '../../shared/ipc'
import logoMark from './assets/logo-mark.svg'
import { effectiveMode, modeCaution, permissionModeOptions, useChat } from './chat'
import { ChatAnnouncer, ChatTranscript } from './ChatRail'
import { CommentForm } from './CommentForm'
import { Composer } from './Composer'
import { reviewChip } from './draft'
import { FilePreviewDialog } from './FilePreview'
import { GraphCanvas } from './GraphCanvas'
import { ChatThreads, EffortKeyFields, ModelPicker } from './ModelPicker'
import { useModelChoices } from './modelChoice'
import {
  Button,
  Checkbox,
  CommandPalette,
  Console,
  Dialog,
  EmptyState,
  IconButton,
  Kbd,
  SearchField,
  Select,
  Status,
  Toggle,
  Toolbar,
  ToolbarSeparator,
  type CommandItem,
  type ConsoleLine
} from './ui'
import { LAYOUT_VERSION } from '../../shared/graph'
import {
  ArrowClockwiseIcon,
  FolderOpenIcon,
  GearIcon,
  PlayIcon,
  SidebarIcon,
  StopIcon
} from './ui/icons/Icon'

const NO_PREFERENCES: ChatPreferences = {}

const EMPTY_LAYOUT: LayoutLoad = { version: LAYOUT_VERSION, canvases: {}, notices: [], writable: true }

function formatHeartbeat(payload: HeartbeatPayload | null): string {
  if (!payload) {
    return 'Host starting'
  }
  return `Host ${payload.count}`
}

export function ProductWindow(): ReactElement {
  const api = typeof window === 'undefined' ? undefined : window.carbonide
  const [settings, setSettings] = useState<CarbonideSettings>(DEFAULT_SETTINGS)
  const [projectRoot, setProjectRoot] = useState<string | null>(null)
  const [projectFolder, setProjectFolder] = useState<FolderIdentity | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [heartbeat, setHeartbeat] = useState<HeartbeatPayload | null>(null)
  const [lines, setLines] = useState<ConsoleLine[]>([])
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [recents, setRecents] = useState<string[]>([])
  const [graph, setGraph] = useState<GraphSnapshot | null>(null)
  const [briefs, setBriefs] = useState<BriefSnapshot | null>(null)
  const [layout, setLayout] = useState<LayoutLoad>(EMPTY_LAYOUT)
  const [layoutRoot, setLayoutRoot] = useState<string | null>(null)
  const [layoutEpoch, setLayoutEpoch] = useState(0)
  const [graphError, setGraphError] = useState<string | null>(null)
  const [graphLoading, setGraphLoading] = useState(false)
  const [agentRuns, setAgentRuns] = useState<AgentRunSnapshot[]>([])
  const [runError, setRunError] = useState<{ runId: string; text: string } | null>(null)
  const [busyRunIds, setBusyRunIds] = useState<string[]>([])
  /** The changed file of a run that the user is commenting on. */
  const [commenting, setCommenting] = useState<{ runId: string; path: string } | null>(null)
  /** Keeps the folders from when it was opened, so another project does not swap in its own file of that name. */
  const [preview, setPreview] = useState<{ path: string; bases: string[] } | null>(null)
  const heartbeatCount = useRef<number | null>(null)
  const graphRef = useRef<GraphSnapshot | null>(null)
  const layoutRootRef = useRef<string | null>(null)
  const layoutReadyRef = useRef(true)
  const layoutWritableRef = useRef(true)
  const reportedLayoutNotice = useRef<string | null>(null)
  const loadSeq = useRef(0)
  const reportedUnreadable = useRef<string | null>(null)
  const reportedBriefs = useRef<{ root: string; notices: string[] } | null>(null)
  /** The left-out skills that the console already named, with their project. */
  const reportedSkills = useRef(new Set<string>())
  const newestBriefs = useRef<BriefSnapshot | null>(null)
  graphRef.current = graph
  layoutRootRef.current = layoutRoot

  const applyTheme = useCallback((theme: ThemeName) => {
    document.documentElement.dataset.theme = theme
  }, [])

  const pushLine = useCallback((text: string) => {
    setLines((current) => [...current, { text, tone: 'output' }])
  }, [])

  const saving = useRef(Promise.resolve())
  const savePreferences = useCallback(
    (change: (preferences: ChatPreferences) => ChatPreferences) => {
      if (!api) {
        return
      }
      setSettings((current) => ({ ...current, chat: change(current.chat ?? {}) }))
      // One at a time and from the saved state, because a save replaces all chat preferences.
      saving.current = saving.current
        .then(async () => {
          const saved = await api.settings.get()
          await api.settings.set({ chat: change(saved.chat ?? {}) })
        })
        .catch(() => pushLine('The chat preferences could not be saved.'))
    },
    [api, pushLine]
  )

  const reportLayoutNotices = useCallback(
    (root: string | null, notices: string[]) => {
      const noticeKey = notices.join('\n')
      if (!root || !noticeKey || reportedLayoutNotice.current === `${root}:${noticeKey}`) {
        return
      }
      reportedLayoutNotice.current = `${root}:${noticeKey}`
      for (const notice of notices) {
        pushLine(notice)
      }
    },
    [pushLine]
  )

  const reportUnreadable = useCallback(
    (snapshot: GraphSnapshot) => {
      const key = `${snapshot.hostId}:${snapshot.root}:${snapshot.unreadable.join('\0')}`
      if (reportedUnreadable.current === key) {
        return
      }
      reportedUnreadable.current = key
      for (const path of snapshot.unreadable) {
        pushLine(`unreadable ${path}`)
      }
    },
    [pushLine]
  )

  const takeBriefs = useCallback(
    (snapshot: BriefSnapshot | null) => {
      const newest = newestBriefs.current
      // A message can be late, also one of the project that was open before.
      if (!snapshot || (newest?.hostId === snapshot.hostId && newest.revision >= snapshot.revision)) {
        return
      }
      newestBriefs.current = snapshot
      setBriefs(snapshot)
      const { root, notices } = snapshot
      const reported = reportedBriefs.current?.root === root ? reportedBriefs.current.notices : []
      reportedBriefs.current = { root, notices }
      for (const notice of notices) {
        if (!reported.includes(notice)) {
          pushLine(notice)
        }
      }
    },
    [pushLine]
  )

  const loadGraph = useCallback(
    async (quiet = false) => {
      if (!api) {
        return
      }
      const seq = ++loadSeq.current
      if (!quiet) {
        setGraphLoading(true)
      }
      try {
        const snapshot = await api.project.get()
        const nextGraph = await api.graph.get()
        const nextRoot = nextGraph?.root ?? snapshot.root
        let nextLayout: LayoutLoad = EMPTY_LAYOUT
        let layoutError: string | null = null
        try {
          nextLayout = nextRoot ? await api.layout.get(nextRoot) : EMPTY_LAYOUT
        } catch (error) {
          layoutError =
            error instanceof Error ? error.message : 'Saved positions could not be read.'
        }
        if (layoutError === null) {
          // A damaged file is set aside on the first read. A later load of the
          // same open can replace this one before the notice is shown.
          reportLayoutNotices(nextRoot, nextLayout.notices)
        }
        if (seq !== loadSeq.current) {
          return
        }
        const recoveredWritable =
          layoutRootRef.current === nextRoot &&
          layoutReadyRef.current &&
          !layoutWritableRef.current &&
          nextLayout.writable &&
          Object.values(nextLayout.canvases).some((positions) => Object.keys(positions).length > 0)
        const shouldReloadLayout =
          layoutError === null &&
          (layoutRootRef.current !== nextRoot || !layoutReadyRef.current || recoveredWritable)
        setGraph(nextGraph)
        setLayout(nextLayout)
        setLayoutRoot(nextRoot)
        layoutReadyRef.current = layoutError === null
        layoutWritableRef.current = layoutError === null && nextLayout.writable
        if (nextGraph) {
          reportUnreadable(nextGraph)
        }
        if (layoutError) {
          setGraphError(`Saved positions could not be read. ${layoutError}`)
        } else {
          if (shouldReloadLayout) {
            setLayoutEpoch((value) => value + 1)
          }
          if (nextGraph) {
            setGraphError(null)
          }
        }
      } catch (loadError) {
        if (seq !== loadSeq.current) {
          return
        }
        setGraphError(loadError instanceof Error ? loadError.message : 'The map could not be loaded.')
      } finally {
        if (seq === loadSeq.current) {
          setGraphLoading(false)
        }
      }
    },
    [api, pushLine, reportLayoutNotices, reportUnreadable]
  )

  const refreshProject = useCallback(async () => {
    if (!api) {
      return
    }
    const snapshot = await api.project.get()
    if (!snapshot.unknown) {
      setProjectRoot(snapshot.root)
      setProjectFolder(snapshot.folder ?? null)
    }
    // These do not come from the host, so the user can pick another project while it is slow to answer.
    setRecents(await api.project.recents())
    if (snapshot.unknown) {
      // The project can still be open, and clearing it would stop its chat turn. The next heartbeat asks again.
      return
    }
    if (!snapshot.root) {
      loadSeq.current += 1
      setGraph(null)
      setLayout(EMPTY_LAYOUT)
      setLayoutRoot(null)
      layoutReadyRef.current = true
      layoutWritableRef.current = true
      reportedLayoutNotice.current = null
      setGraphError(null)
      setGraphLoading(false)
      reportedUnreadable.current = null
      return
    }
    if (!graphRef.current && layoutRootRef.current !== snapshot.root) {
      setGraphLoading(true)
    }
    const nextGraph = await api.graph.get()
    const current = graphRef.current
    if (
      current &&
      nextGraph &&
      current.root === nextGraph.root &&
      current.hostId === nextGraph.hostId &&
      current.generation === nextGraph.generation &&
      layoutRootRef.current === nextGraph.root &&
      layoutReadyRef.current
    ) {
      return
    }
    if (!current && !nextGraph && layoutRootRef.current === snapshot.root) {
      setGraphLoading(false)
      return
    }
    await loadGraph(Boolean(current))
  }, [api, loadGraph])

  useEffect(() => {
    applyTheme(settings.theme)
  }, [applyTheme, settings.theme])

  useEffect(() => {
    if (!api) {
      return
    }

    void api.settings.get().then((next) => {
      setSettings(next)
      applyTheme(next.theme)
    })
    void api.host
      .heartbeat()
      .then((payload) => {
        heartbeatCount.current = payload.count
        setHeartbeat(payload)
      })
      .catch(() => undefined)
    void refreshProject()
    void api.agentRun.list().then((list) => {
      setAgentRuns(list.runs)
    })

    const stopHeartbeat = api.host.onHeartbeat((payload) => {
      heartbeatCount.current = payload.count
      setHeartbeat(payload)
      void refreshProject()
    })
    const stopChanged = api.project.onChanged((event: ProjectChangedEvent) => {
      const paths = event.paths.join(', ')
      pushLine(`project.changed ${event.root} ${paths}`)
    })
    const stopGraph = api.graph.onUpdated((_snapshot: GraphSnapshot) => {
      loadSeq.current += 1
      void loadGraph(true)
    })
    const stopGraphFailed = api.graph.onFailed((event: GraphFailedEvent) => {
      loadSeq.current += 1
      setGraphError(event.error)
      setGraphLoading(false)
      pushLine(event.error)
    })
    const stopBriefs = api.briefs.onUpdated(takeBriefs)
    const stopRuns = api.agentRun.onUpdated((list) => {
      setAgentRuns(list.runs)
      // An error about a run goes away when that run is finished, also when the host finished it after a restart.
      setRunError((current) =>
        list.runs.some((run) => run.id === current?.runId && !run.settled) ? current : null
      )
    })

    return () => {
      stopBriefs()
      stopHeartbeat()
      stopChanged()
      stopGraph()
      stopGraphFailed()
      stopRuns()
    }
  }, [api, applyTheme, pushLine, refreshProject, takeBriefs])

  // Read them all when the window or a project opens. Updates bring the rest.
  useEffect(() => {
    void api?.briefs.get().then(takeBriefs)
  }, [api, graph?.root, graph?.hostId, takeBriefs])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setPaletteOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /** Shows the project that was opened. Returns the reason when none was. */
  const showOpened = useCallback(
    async (result: ProjectOpenResult): Promise<string | null> => {
      if (!result.ok) {
        if (result.canceled) {
          return null
        }
        setError(result.error)
        pushLine(result.error)
        return result.error
      }
      setError(null)
      setProjectRoot(result.root)
      setProjectFolder(result.folder ?? null)
      pushLine(`Opened ${result.root}`)
      setRecents((await api?.project.recents()) ?? [])
      await loadGraph()
      return null
    },
    [api, loadGraph, pushLine]
  )

  const openProject = useCallback(async () => {
    if (api) {
      await showOpened(await api.project.open())
    }
  }, [api, showOpened])

  const openRecent = useCallback(
    async (path: string) => (api ? showOpened(await api.project.openPath(path)) : null),
    [api, showOpened]
  )

  const savedMode = projectRoot ? settings.permissionModes[projectRoot] : undefined
  // Another folder can be at the path that the mode was saved for.
  const defaultMode = savedMode && matchesFolder(projectFolder, savedMode.folder) ? savedMode.mode : 'supervised'
  const reportLeftOut = (root: string, skills: LeftOutSkill[]): void => {
    for (const { name, reason } of skills) {
      const key = JSON.stringify([root, name, reason])
      if (!reportedSkills.current.has(key)) {
        reportedSkills.current.add(key)
        pushLine(`Left out the skill "${name}". ${reason}`)
      }
    }
  }
  const chat = useChat(api?.chat, projectRoot, {
    defaultMode,
    folder: projectFolder,
    reopen: openRecent,
    onLeftOut: reportLeftOut
  })
  const chatFolder = chat.state.cwd
  // The agent names files in its own copy first. A file it did not change is also in the project.
  const chatBases = useMemo(
    () => [chatFolder, projectRoot].filter((folder): folder is string => folder !== null),
    [chatFolder, projectRoot]
  )
  const openPreview = useCallback((path: string) => setPreview({ path, bases: chatBases }), [chatBases])
  const models = useModelChoices({
    api: api?.chat,
    root: projectRoot,
    chat,
    preferences: settings.chat ?? NO_PREFERENCES,
    savePreferences
  })

  const defaultCaution =
    projectRoot && chat.agent ? modeCaution(chat.agent, effectiveMode(defaultMode, chat.agent)) : null

  const saveSettings = (patch: SettingsPatch): void => {
    // A changed model choice can still wait to be saved, so the answer may not have it yet.
    void api?.settings.set(patch).then((next) => setSettings((current) => ({ ...next, chat: current.chat ?? next.chat })))
  }

  const saveLayout = useCallback(
    async (canvas: string, positions: LayoutPositions) => {
      const root = layoutRootRef.current
      if (!root || !layoutReadyRef.current || !api) {
        throw new Error('The layout could not be saved.')
      }
      if (!layoutWritableRef.current) {
        return
      }
      try {
        const next = await api.layout.set(root, canvas, positions)
        reportLayoutNotices(root, next.notices)
        if (layoutRootRef.current === root) {
          setLayout((current) => ({
            ...next,
            notices: next.notices.length > 0 ? next.notices : current.notices,
            writable: next.writable
          }))
        }
      } catch (saveError) {
        pushLine(saveError instanceof Error ? saveError.message : 'The layout could not be saved.')
        throw saveError instanceof Error ? saveError : new Error('The layout could not be saved.')
      }
    },
    [api, pushLine, reportLayoutNotices]
  )

  const runAction = (runId: string, action: 'stop' | 'accept' | 'discard'): void => {
    setBusyRunIds((current) => (current.includes(runId) ? current : [...current, runId]))
    void api?.agentRun[action](runId)
      .then((result) => setRunError(result.ok ? null : { runId, text: result.error }))
      .finally(() => setBusyRunIds((current) => current.filter((id) => id !== runId)))
  }

  const commands = useMemo(() => {
    const items: CommandItem[] = [
      { id: 'open', title: 'Open project', shortcut: '⌘O', group: 'Project' },
      { id: 'settings', title: 'Settings', group: 'App' },
      { id: 'about', title: 'About Carbonide', group: 'App' }
    ]
    for (const path of recents) {
      items.push({
        id: `recent:${path}`,
        title: path,
        subtitle: 'Recent project',
        group: 'Recent'
      })
    }
    if (import.meta.env.DEV) {
      items.push({ id: 'galleries', title: 'Open component galleries', group: 'Dev' })
    }
    return items
  }, [recents])

  const onCommand = (id: string): void => {
    if (id === 'open') {
      void openProject()
      return
    }
    if (id === 'settings') {
      setSettingsOpen(true)
      return
    }
    if (id === 'about') {
      void api?.app.about()
      return
    }
    if (id === 'galleries') {
      window.location.search = '?gallery=1'
      return
    }
    if (id.startsWith('recent:')) {
      void openRecent(id.slice('recent:'.length))
    }
  }

  const statusKind = error ? 'error' : projectRoot ? 'ready' : 'idle'
  const statusLabel = error ? 'Needs attention' : projectRoot ? 'Ready' : 'Idle'

  return (
    <div className="product-shell">
      <header className="product-shell__top">
        <p className="product-shell__wordmark">
          <img src={logoMark} alt="" width={18} height={18} />
          Carbonide
        </p>
        <div className="product-shell__top-end">
          <label className="product-shell__search">
            <SearchField
              label="Find a node"
              placeholder="Find a node"
              readOnly
              onClick={() => setPaletteOpen(true)}
            />
            <Kbd>Cmd K</Kbd>
          </label>
          <Toolbar label="Window controls">
            <IconButton label="Sidebar">
              <SidebarIcon size={16} />
            </IconButton>
            <IconButton label="Play" variant="filled">
              <PlayIcon size={16} />
            </IconButton>
            <IconButton label="Stop">
              <StopIcon size={16} />
            </IconButton>
            <IconButton label="Refresh">
              <ArrowClockwiseIcon size={16} />
            </IconButton>
            <ToolbarSeparator />
            <IconButton label="Open folder" onClick={() => void openProject()}>
              <FolderOpenIcon size={16} />
            </IconButton>
            <IconButton label="Settings" onClick={() => setSettingsOpen(true)}>
              <GearIcon size={16} />
            </IconButton>
          </Toolbar>
        </div>
      </header>
      <div className="product-shell__sash product-shell__sash--horizontal" role="separator" />
      <div className="product-shell__mid">
        <section className="product-shell__center" aria-label="Canvas">
          {projectRoot ? (
            graph && layoutRoot === graph.root && projectRoot === graph.root ? (
              <GraphCanvas
                snapshot={graph}
                briefs={briefs?.root === graph.root && briefs.hostId === graph.hostId ? briefs : null}
                layout={layout}
                layoutEpoch={layoutEpoch}
                onLayoutChange={saveLayout}
              />
            ) : (
              <EmptyState
                title={graphLoading ? 'Loading map' : 'Map unavailable'}
                description={
                  graphError ??
                  (graphLoading
                    ? 'Reading the Next.js project into the graph.'
                    : 'The last good map stays on screen after a failed reload.')
                }
              />
            )
          ) : (
            <EmptyState
              title="No graph yet"
              description="The folder must be a Next.js app."
              action={
                <button type="button" className="product-shell__text-link" onClick={() => void openProject()}>
                  <FolderOpenIcon size={16} />
                  Open project
                </button>
              }
            />
          )}
          {error ? <p className="product-shell__error">{error}</p> : null}
          {projectRoot && graph && graphError ? (
            <p className="product-shell__error">{graphError}</p>
          ) : null}
        </section>
        <div className="product-shell__sash product-shell__sash--vertical" role="separator" />
        <aside className="product-shell__chat" aria-label="Chat">
          <div className="product-shell__chat-tab">Start the first graph</div>
          <ChatThreads chat={chat} models={models} />
          <div className="product-shell__chat-body">
            <ChatTranscript
              key={chat.activeId}
              chat={chat}
              models={models}
              display={settings.chatView.toolDisplay}
              onDisplayChange={(toolDisplay) => saveSettings({ chatView: { toolDisplay } })}
              files={api?.files}
              bases={chatBases}
              onPreview={openPreview}
            />
            {agentRuns
              .filter(
                (run) =>
                  !projectRoot ||
                  run.projectRoot === projectRoot ||
                  run.canonicalRoot === projectRoot ||
                  // Its folder cannot be opened, so the run must stay in reach from any project.
                  run.projectMissing
              )
              .map((run) => {
                const busy = busyRunIds.includes(run.id)
                const keptForBackups = run.settled === 'accepted' && run.backups.length > 0
                return (
                  <section key={run.id} className="product-shell__run" aria-label="Agent run review">
                    {run.warning ? (
                      <p className="product-shell__run-warning" role="alert">
                        {run.warning}
                      </p>
                    ) : null}
                    <p className="product-shell__run-project">{run.projectRoot}</p>
                    {keptForBackups && !run.copyLeft ? null : (
                      <p className="product-shell__run-copy">Isolated copy: {run.cwd}</p>
                    )}
                    <p className="product-shell__run-copy">
                      {keptForBackups
                        ? run.copyLeft
                          ? 'This run is finished. Dismissing this message removes the isolated copy and keeps the backups.'
                          : 'This run is finished. Dismissing this message keeps the backups.'
                        : run.settled
                          ? 'This run is finished. Remove the isolated copy.'
                          : run.status === 'running'
                            ? 'This run is editing an isolated copy. The open project stays unchanged until you accept.'
                            : run.acceptUnreadable
                              ? 'This run cannot be accepted. The isolated edits stay here until you discard it.'
                              : 'Review the isolated edits, then accept or discard.'}
                    </p>
                    {run.changes.length > 0 ? (
                      <ul className="product-shell__run-files">
                        {run.changes.map((change) => (
                          <li key={change.path}>
                            {change.kind} {change.path}
                            {/* Only the agent of this chat knows these changes. */}
                            {run.settled || run.cwd !== chatFolder ? null : commenting?.runId === run.id &&
                              commenting.path === change.path ? (
                              <CommentForm
                                label={`Comment on ${change.path}`}
                                confirmLabel="Add comment"
                                onAdd={(comment) => {
                                  chat.addChip(reviewChip(change.path, comment))
                                  setCommenting(null)
                                }}
                                onCancel={() => setCommenting(null)}
                              />
                            ) : (
                              <Button
                                size="small"
                                kind="ghost"
                                aria-label={`Comment on ${change.path}`}
                                disabled={pathProblem(change.path) !== null}
                                title={pathProblem(change.path) ?? undefined}
                                onClick={() => setCommenting({ runId: run.id, path: change.path })}
                              >
                                Comment
                              </Button>
                            )}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    <div className="product-shell__run-actions">
                      {run.settled ? null : run.status === 'running' ? (
                        <Button
                          kind="secondary"
                          size="small"
                          disabled={busy}
                          onClick={() => runAction(run.id, 'stop')}
                        >
                          Stop
                        </Button>
                      ) : run.acceptUnreadable ? null : (
                        <Button
                          kind="primary"
                          size="small"
                          disabled={busy}
                          onClick={() => runAction(run.id, 'accept')}
                        >
                          Accept
                        </Button>
                      )}
                      <Button
                        kind={keptForBackups ? 'secondary' : 'danger'}
                        size="small"
                        disabled={busy}
                        onClick={() => runAction(run.id, 'discard')}
                      >
                        {keptForBackups ? 'Dismiss' : run.settled ? 'Remove copy' : 'Discard'}
                      </Button>
                    </div>
                  </section>
                )
              })}
            {runError ? <p className="product-shell__error">{runError.text}</p> : null}
          </div>
          {projectRoot ? <ModelPicker chat={chat} models={models} root={projectRoot} /> : null}
          <Composer
            chat={chat}
            enabled={projectRoot !== null}
            files={api?.files}
            settings={settings.composer}
            models={models}
            onPreview={openPreview}
          />
          <ChatAnnouncer chat={chat} preferences={settings.chatView} />
        </aside>
      </div>
      <div className="product-shell__sash product-shell__sash--horizontal" role="separator" />
      <div className="product-shell__console">
        <Console
          lines={lines}
          showPlay={false}
          emptyLabel="No output yet."
          onClear={() => setLines([])}
        />
      </div>
      <footer className="product-shell__status">
        <div className="product-shell__status-left">
          <span>{projectRoot ?? 'No project'}</span>
          <span>{formatHeartbeat(heartbeat)}</span>
        </div>
        <div className="product-shell__status-right">
          <Status kind={statusKind}>{statusLabel}</Status>
        </div>
      </footer>
      <CommandPalette
        open={paletteOpen}
        items={commands}
        placeholder="Find a command"
        onOpenChange={setPaletteOpen}
        onSelect={onCommand}
      />
      <Dialog
        open={settingsOpen}
        title="Settings"
        description="Settings are saved on this machine. Clear a shortcut with Backspace."
        kind="form"
        confirmLabel="Done"
        cancelLabel="Close"
        onOpenChange={setSettingsOpen}
        onConfirm={() => setSettingsOpen(false)}
      >
        <div className="product-shell__preferences">
          <Select
            label="Theme"
            value={settings.theme}
            options={[
              { value: 'graphite', label: 'Graphite' },
              { value: 'docs', label: 'Docs' }
            ]}
            onValueChange={(value) => saveSettings({ theme: value === 'docs' ? 'docs' : 'graphite' })}
          />
          <Toggle
            checked={settings.composer.liveMarkdown}
            onCheckedChange={(liveMarkdown) => saveSettings({ composer: { liveMarkdown } })}
          >
            Style Markdown while typing
          </Toggle>
          <Select
            label="While the agent works"
            value={settings.composer.followUp}
            options={[
              { value: 'queue', label: 'Queue the next message' },
              { value: 'steer', label: 'Steer the running turn' }
            ]}
            onValueChange={(value) => saveSettings({ composer: { followUp: value === 'steer' ? 'steer' : 'queue' } })}
          />
          <Select
            label="Send with"
            value={settings.composer.sendKey}
            options={[
              { value: 'enter', label: 'Enter' },
              { value: 'mod-enter', label: 'Cmd or Ctrl + Enter' }
            ]}
            onValueChange={(value) =>
              saveSettings({ composer: { sendKey: value === 'mod-enter' ? 'mod-enter' : 'enter' } })
            }
          />
          {projectRoot && projectFolder && chat.agent ? (
            <Select
              label="Permissions for new chats in this project"
              value={effectiveMode(defaultMode, chat.agent) ?? ''}
              placeholder="Choose a permission mode"
              options={permissionModeOptions(chat.agent)}
              onValueChange={(value) => {
                const mode = PERMISSION_MODES.find((entry) => entry === value)
                if (mode) {
                  saveSettings({ permissionMode: { root: projectRoot, mode, folder: projectFolder } })
                }
              }}
            />
          ) : null}
          {defaultCaution ? <p className="chat-rail__weak">{defaultCaution}</p> : null}
          <Checkbox
            checked={settings.chatView.announceMessages}
            onChange={(event) => saveSettings({ chatView: { announceMessages: event.target.checked } })}
          >
            Read agent messages to a screen reader
          </Checkbox>
          <Checkbox
            checked={settings.chatView.announceSteps}
            onChange={(event) => saveSettings({ chatView: { announceSteps: event.target.checked } })}
          >
            Read the current step to a screen reader
          </Checkbox>
          <Checkbox
            checked={settings.chatView.titleStatus}
            onChange={(event) => saveSettings({ chatView: { titleStatus: event.target.checked } })}
          >
            Show the chat status in the window title
          </Checkbox>
          <EffortKeyFields preferences={models.preferences} savePreferences={savePreferences} />
        </div>
      </Dialog>
      <FilePreviewDialog
        files={api?.files}
        path={preview?.path ?? null}
        bases={preview?.bases ?? []}
        onClose={() => setPreview(null)}
      />
    </div>
  )
}
