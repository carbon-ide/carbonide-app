import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type {
  CarbonideSettings,
  HeartbeatPayload,
  ProjectChangedEvent,
  ThemeName
} from '../../shared/ipc'
import {
  CommandPalette,
  Console,
  Dialog,
  EmptyState,
  IconButton,
  Kbd,
  SearchField,
  Select,
  Status,
  Toolbar,
  ToolbarSeparator,
  type CommandItem,
  type ConsoleLine
} from './ui'
import {
  ArrowClockwiseIcon,
  FolderOpenIcon,
  GearIcon,
  PlayIcon,
  SidebarIcon,
  StopIcon
} from './ui/icons/Icon'

const EMPTY_SETTINGS: CarbonideSettings = {
  theme: 'graphite',
  lastProjectPath: null,
  recentProjects: [],
  windowBounds: null
}

function formatHeartbeat(payload: HeartbeatPayload | null): string {
  if (!payload) {
    return 'Host starting'
  }
  return `Host ${payload.count}`
}

export function ProductWindow(): ReactElement {
  const api = typeof window === 'undefined' ? undefined : window.carbonide
  const [settings, setSettings] = useState<CarbonideSettings>(EMPTY_SETTINGS)
  const [projectRoot, setProjectRoot] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [heartbeat, setHeartbeat] = useState<HeartbeatPayload | null>(null)
  const [lines, setLines] = useState<ConsoleLine[]>([])
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [recents, setRecents] = useState<string[]>([])
  const heartbeatCount = useRef<number | null>(null)

  const applyTheme = useCallback((theme: ThemeName) => {
    document.documentElement.dataset.theme = theme
  }, [])

  const pushLine = useCallback((text: string) => {
    setLines((current) => [...current, { text, tone: 'output' }])
  }, [])

  const refreshProject = useCallback(async () => {
    if (!api) {
      return
    }
    const snapshot = await api.project.get()
    setProjectRoot(snapshot.root)
    setRecents(await api.project.recents())
  }, [api])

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

    const stopHeartbeat = api.host.onHeartbeat((payload) => {
      if (heartbeatCount.current !== null && payload.count < heartbeatCount.current) {
        void refreshProject()
      }
      heartbeatCount.current = payload.count
      setHeartbeat(payload)
    })
    const stopChanged = api.project.onChanged((event: ProjectChangedEvent) => {
      const paths = event.paths.join(', ')
      pushLine(`project.changed ${event.root} ${paths}`)
    })

    return () => {
      stopHeartbeat()
      stopChanged()
    }
  }, [api, applyTheme, pushLine, refreshProject])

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

  const openProject = useCallback(async () => {
    if (!api) {
      return
    }
    const result = await api.project.open()
    if (!result.ok && 'canceled' in result && result.canceled) {
      return
    }
    if (!result.ok) {
      setError(result.error)
      pushLine(result.error)
      return
    }
    setError(null)
    setProjectRoot(result.root)
    pushLine(`Opened ${result.root}`)
    setRecents(await api.project.recents())
  }, [api, pushLine])

  const openRecent = useCallback(
    async (path: string) => {
      if (!api) {
        return
      }
      const result = await api.project.openPath(path)
      if (!result.ok) {
        if (!result.canceled) {
          setError(result.error)
          pushLine(result.error)
        }
        return
      }
      setError(null)
      setProjectRoot(result.root)
      pushLine(`Opened ${result.root}`)
      setRecents(await api.project.recents())
    },
    [api, pushLine]
  )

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
        <p className="product-shell__wordmark">Carbonide</p>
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
            <div className="product-shell__project">
              <EmptyState
                title="No graph yet"
                description="The map lands in a later stage. File changes still appear in the console."
              />
            </div>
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
        </section>
        <div className="product-shell__sash product-shell__sash--vertical" role="separator" />
        <aside className="product-shell__chat" aria-label="Chat">
          <div className="product-shell__chat-tab">Start the first graph</div>
          <div className="product-shell__chat-body" />
          <div className="product-shell__composer">Ask anything</div>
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
        description="Theme is saved on this machine."
        kind="form"
        confirmLabel="Done"
        cancelLabel="Close"
        onOpenChange={setSettingsOpen}
        onConfirm={() => setSettingsOpen(false)}
      >
        <Select
          label="Theme"
          value={settings.theme}
          options={[
            { value: 'graphite', label: 'Graphite' },
            { value: 'docs', label: 'Docs' }
          ]}
          onValueChange={(value) => {
            const theme = value === 'docs' ? 'docs' : 'graphite'
            void api?.settings.set({ theme }).then((next) => {
              setSettings(next)
              applyTheme(next.theme)
            })
          }}
        />
      </Dialog>
    </div>
  )
}
