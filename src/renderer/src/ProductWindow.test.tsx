import { useState } from 'react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_CAPABILITIES } from '../../shared/adapters'
import type { BriefSnapshot, GraphSnapshot } from '../../shared/ipc'
import { GIT_UNREADABLE, type SkillsResult } from '../../shared/skills'
import { ProductWindow } from './ProductWindow'
import { Scene } from './scene'

vi.mock('./GraphCanvas', () => ({
  GraphCanvas: ({
    snapshot,
    briefs,
    layout,
    layoutEpoch,
    onLayoutChange
  }: {
    snapshot: GraphSnapshot
    briefs?: BriefSnapshot | null
    layout?: { canvases?: Record<string, Record<string, [number, number]>> }
    layoutEpoch?: number
    onLayoutChange: (canvas: string, positions: Record<string, [number, number]>) => void | Promise<void>
  }) => {
    const scene = new Scene(snapshot.graph)
    const [resetOutcome, setResetOutcome] = useState('')
    return (
      <div>
        {scene.visibleIds().map((id) => (
          <button key={id} type="button">
            {scene.groupInfo(id)?.label ?? scene.node(id)?.label ?? id}
          </button>
        ))}
        <button
          type="button"
          onClick={() => {
            void Promise.resolve(onLayoutChange('app', { 'cap:pages': [1, 2] })).catch(() => undefined)
          }}
        >
          Save layout
        </button>
        <button
          type="button"
          onClick={() => {
            void Promise.resolve(onLayoutChange('app', {})).then(
              () => setResetOutcome('resolved'),
              () => setResetOutcome('rejected')
            )
          }}
        >
          Reset layout
        </button>
        <span data-testid="reset-outcome">{resetOutcome}</span>
        <span data-testid="brief">{briefs?.briefs['cap:pages']?.line ?? 'none'}</span>
        <span data-testid="layout-epoch">{layoutEpoch ?? 0}</span>
        <span data-testid="saved-pages">
          {JSON.stringify(layout?.canvases?.app?.['cap:pages'] ?? null)}
        </span>
      </div>
    )
  }
}))

const SAMPLE_GRAPH: GraphSnapshot = {
  root: '/tmp/mini-next',
  generation: 1,
  hostId: 'host-a',
  graph: {
    nodes: [
      {
        id: 'route:/',
        kind: 'route',
        role: '',
        label: '/',
        file: 'app/page.tsx',
        snippet: '',
        badges: ['server'],
        parent: null,
        showOnApp: true,
        group: 'feat:pages:(root)',
        doc: null,
        symbol: null
      },
      {
        id: 'endpoint:/api/hello',
        kind: 'endpoint',
        role: '',
        label: '/api/hello',
        file: 'app/api/hello/route.ts',
        snippet: '',
        badges: ['GET'],
        parent: null,
        showOnApp: true,
        group: 'feat:api:hello',
        doc: null,
        symbol: null
      },
      {
        id: 'file:lib/greet.ts',
        kind: 'module',
        role: '',
        label: 'greet.ts',
        file: 'lib/greet.ts',
        snippet: '',
        badges: ['server'],
        parent: null,
        showOnApp: true,
        group: 'feat:shared:lib',
        doc: null,
        symbol: null
      }
    ],
    edges: [],
    groups: [
      { id: 'cap:pages', kind: 'cap', label: 'Pages', parent: null },
      { id: 'feat:pages:(root)', kind: 'feat', label: '(root)', parent: 'cap:pages' },
      { id: 'cap:api', kind: 'cap', label: 'API', parent: null },
      { id: 'feat:api:hello', kind: 'feat', label: 'hello', parent: 'cap:api' },
      { id: 'cap:shared', kind: 'cap', label: 'Shared', parent: null },
      { id: 'feat:shared:lib', kind: 'feat', label: 'lib', parent: 'cap:shared' }
    ]
  },
  unreadable: []
}

function briefsOf(root: string, fields: Partial<BriefSnapshot> = {}): BriefSnapshot {
  return { root, hostId: 'host-a', settled: true, briefs: {}, marks: [], revision: 1, notices: [], ...fields }
}

function stubApi(overrides?: Partial<Window['carbonide']['project']>): {
  emitHeartbeat: (count: number) => void
} {
  let heartbeatListener: ((payload: { at: number; count: number }) => void) | undefined
  let openRoot: string | null = null
  window.carbonide = {
    appName: 'Carbonide',
    host: {
      heartbeat: vi.fn().mockResolvedValue({ at: 10, count: 2 }),
      onHeartbeat: vi.fn().mockImplementation((listener) => {
        heartbeatListener = listener
        return () => undefined
      })
    },
    project: {
      open: vi.fn().mockImplementation(async () => {
        openRoot = '/tmp/mini-next'
        return { ok: true, root: openRoot }
      }),
      openPath: vi.fn(),
      get: vi.fn().mockImplementation(async () => ({ root: openRoot })),
      recents: vi.fn().mockResolvedValue([]),
      onChanged: vi.fn().mockReturnValue(() => undefined),
      ...overrides
    },
    graph: {
      get: vi.fn().mockResolvedValue(SAMPLE_GRAPH),
      onUpdated: vi.fn().mockReturnValue(() => undefined),
      onFailed: vi.fn().mockReturnValue(() => undefined)
    },
    briefs: {
      get: vi.fn().mockResolvedValue(null),
      onUpdated: vi.fn().mockReturnValue(() => undefined)
    },
    skills: {
      check: vi.fn().mockResolvedValue(null),
      add: vi.fn().mockResolvedValue({ ok: true, changed: [] }),
      remove: vi.fn().mockResolvedValue({ ok: true, changed: [] }),
      notNow: vi.fn().mockResolvedValue(undefined)
    },
    layout: {
      get: vi.fn().mockResolvedValue({ version: 4, canvases: {}, notices: [], writable: true }),
      set: vi.fn().mockResolvedValue({ version: 4, canvases: {}, notices: [], writable: true })
    },
    settings: {
      get: vi.fn().mockResolvedValue({
        theme: 'graphite',
        lastProjectPath: null,
        recentProjects: [],
        windowBounds: null
      }),
      set: vi.fn().mockImplementation(async (patch) => ({
        theme: patch.theme ?? 'graphite',
        lastProjectPath: null,
        recentProjects: [],
        windowBounds: null
      }))
    },
    agentRun: {
      start: vi.fn(),
      stop: vi.fn().mockResolvedValue({ ok: true, run: null }),
      list: vi.fn().mockResolvedValue({ runs: [] }),
      accept: vi.fn().mockResolvedValue({ ok: true, run: null }),
      discard: vi.fn().mockResolvedValue({ ok: true, run: null }),
      onUpdated: vi.fn().mockReturnValue(() => undefined)
    },
    chat: {
      options: vi.fn().mockResolvedValue([]),
      limits: vi.fn().mockResolvedValue([]),
      send: vi.fn().mockResolvedValue({ ok: true }),
      stop: vi.fn().mockResolvedValue({ ok: true }),
      answer: vi.fn().mockResolvedValue({ ok: true }),
      onEvent: vi.fn().mockReturnValue(() => undefined)
    },
    app: {
      about: vi.fn()
    }
  }

  return {
    emitHeartbeat: (count: number) => {
      heartbeatListener?.({ at: 11, count })
    }
  }
}

afterEach(() => {
  delete (window as { carbonide?: unknown }).carbonide
})

describe('ProductWindow', () => {
  it('shows A5 empty copy, chat chrome, and a live host heartbeat', async () => {
    const api = stubApi()
    render(<ProductWindow />)

    expect(screen.getByText('No graph yet')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open project' })).toBeInTheDocument()
    expect(screen.getByText('The folder must be a Next.js app.')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Find a node')).toBeInTheDocument()
    expect(screen.getByRole('complementary', { name: 'Chat' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Run' })).not.toBeInTheDocument()

    await waitFor(() => {
      expect(screen.getByText('Host 2')).toBeInTheDocument()
    })
    act(() => {
      api.emitHeartbeat(3)
    })
    expect(screen.getByText('Host 3')).toBeInTheDocument()
  })

  it('sends a chat turn for the open project from the rail', async () => {
    stubApi()
    const user = userEvent.setup()
    render(<ProductWindow />)
    expect(screen.getByLabelText('Message')).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled())
    await user.type(screen.getByLabelText('Message'), 'Explain the Pages node{Enter}')
    expect(window.carbonide.chat.send).toHaveBeenCalledWith(
      expect.objectContaining({ root: '/tmp/mini-next', prompt: 'Explain the Pages node' })
    )
  })

  it('saves the chosen model with the other chat preferences', async () => {
    stubApi()
    const saved = { theme: 'graphite', lastProjectPath: null, recentProjects: [], windowBounds: null }
    const effortKeys = { increase: 'Alt+E' }
    window.carbonide.settings.get = vi.fn().mockResolvedValue({ ...saved, chat: { effortKeys } })
    window.carbonide.chat.options = vi.fn().mockResolvedValue([
      {
        provider: 'claude',
        available: true,
        capabilities: {
          ...EMPTY_CAPABILITIES,
          permissionModes: ['accept-edits'],
          models: [
            { id: 'opus', label: 'Opus' },
            { id: 'haiku', label: 'Haiku' }
          ]
        },
        login: { provider: 'claude', state: 'ready', hint: null }
      }
    ])
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await user.click(await screen.findByRole('combobox', { name: 'Model' }))
    await user.click(screen.getByRole('option', { name: 'Haiku' }))
    const lastChoice = { provider: 'claude', model: 'haiku' }
    await waitFor(() =>
      expect(window.carbonide.settings.set).toHaveBeenCalledWith({ chat: { effortKeys, lastChoice } })
    )
    await user.type(screen.getByLabelText('Message'), 'Hello{Enter}')
    expect(window.carbonide.chat.send).toHaveBeenCalledWith(expect.objectContaining(lastChoice))
  })

  it('keeps the chat and its turn while the host cannot say what is open', async () => {
    const { emitHeartbeat } = stubApi()
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled())
    await user.type(screen.getByLabelText('Message'), 'Explain the Pages node{Enter}')

    const unanswered = vi.fn().mockResolvedValue({ root: null, unknown: true })
    window.carbonide.project.get = unanswered
    await act(async () => emitHeartbeat(3))
    expect(unanswered).toHaveBeenCalled()
    expect(window.carbonide.chat.stop).not.toHaveBeenCalled()
    expect(screen.getByText('Explain the Pages node')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop turn' })).toBeInTheDocument()

    window.carbonide.project.get = vi.fn().mockResolvedValue({ root: null })
    await act(async () => emitHeartbeat(4))
    expect(window.carbonide.chat.stop).toHaveBeenCalledOnce()
    expect(screen.getByText('No graph yet')).toBeInTheDocument()
  })

  it('lists the recent projects while the host cannot say what is open', async () => {
    stubApi({
      get: vi.fn().mockResolvedValue({ root: null, unknown: true }),
      recents: vi.fn().mockResolvedValue(['/tmp/other-next'])
    })
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.keyboard('{Control>}k{/Control}')
    expect(await screen.findByText('Recent project')).toBeInTheDocument()
  })

  it('names each brief notice once and leaves the map alone', async () => {
    stubApi()
    const ignored = 'Git ignores .carbon/ in this project, so teammates will not get its briefs.'
    const snapshot = briefsOf('/tmp/mini-next', { notices: [ignored] })
    let updated: ((next: typeof snapshot) => void) | undefined
    window.carbonide.briefs.get = vi.fn().mockResolvedValue(snapshot)
    window.carbonide.briefs.onUpdated = vi.fn().mockImplementation((listener) => {
      updated = listener
      return () => undefined
    })
    render(<ProductWindow />)

    expect(await screen.findByText(ignored)).toBeInTheDocument()
    const graphReads = vi.mocked(window.carbonide.graph.get).mock.calls.length
    act(() => {
      updated?.({ ...snapshot, hostId: 'host-b', notices: [ignored, 'a.json is not valid JSON.'] })
    })
    expect(screen.getAllByText(ignored)).toHaveLength(1)
    expect(screen.getByText('a.json is not valid JSON.')).toBeInTheDocument()
    expect(vi.mocked(window.carbonide.graph.get).mock.calls.length).toBe(graphReads)
  })

  it('shows briefs that arrive after the map, and never those of the previous project', async () => {
    stubApi()
    const lineOf = (root: string, revision: number, line: string): BriefSnapshot =>
      briefsOf(root, { revision, briefs: { 'cap:pages': { status: 'current', line } } })
    let updated: ((next: BriefSnapshot) => void) | undefined
    window.carbonide.briefs.onUpdated = vi.fn().mockImplementation((listener) => {
      updated = listener
      return () => undefined
    })
    const send = (snapshot: BriefSnapshot): void => act(() => updated?.(snapshot))
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    expect(await screen.findByTestId('brief')).toHaveTextContent('none')

    send(lineOf('/tmp/mini-next', 1, 'First'))
    expect(screen.getByTestId('brief')).toHaveTextContent('First')
    send(lineOf('/tmp/mini-next', 3, 'Third'))
    send(lineOf('/tmp/mini-next', 2, 'Second'))
    expect(screen.getByTestId('brief')).toHaveTextContent('Third')

    window.carbonide.project.open = vi.fn().mockResolvedValue({ ok: true, root: '/tmp/other' })
    window.carbonide.project.get = vi.fn().mockResolvedValue({ root: '/tmp/other' })
    window.carbonide.graph.get = vi.fn().mockResolvedValue({ ...SAMPLE_GRAPH, root: '/tmp/other' })
    await user.click(screen.getByRole('button', { name: 'Open folder' }))
    await waitFor(() => expect(screen.getByTestId('brief')).toHaveTextContent('none'))
    // Late, and nothing of the new project has arrived yet.
    send(lineOf('/tmp/mini-next', 4, 'Late'))
    expect(screen.getByTestId('brief')).toHaveTextContent('none')
    send(lineOf('/tmp/other', 6, 'Other'))
    send(lineOf('/tmp/mini-next', 5, 'Later'))
    expect(screen.getByTestId('brief')).toHaveTextContent('Other')
  })

  it('drops the briefs of a host that was restarted until the new one sends its own', async () => {
    stubApi()
    const lineOf = (hostId: string, line: string): BriefSnapshot =>
      briefsOf('/tmp/mini-next', { hostId, briefs: { 'cap:pages': { status: 'current', line } } })
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    expect(await screen.findByTestId('brief')).toHaveTextContent('none')
    const sendBriefs = vi.mocked(window.carbonide.briefs.onUpdated).mock.calls[0]?.[0]
    const sendGraph = vi.mocked(window.carbonide.graph.onUpdated).mock.calls[0]?.[0]
    act(() => sendBriefs?.(lineOf('host-a', 'Old')))
    expect(screen.getByTestId('brief')).toHaveTextContent('Old')

    const restarted = { ...SAMPLE_GRAPH, hostId: 'host-b' }
    window.carbonide.graph.get = vi.fn().mockResolvedValue(restarted)
    act(() => sendGraph?.(restarted))
    await waitFor(() => expect(screen.getByTestId('brief')).toHaveTextContent('none'))
    act(() => sendBriefs?.(lineOf('host-b', 'New')))
    expect(screen.getByTestId('brief')).toHaveTextContent('New')
  })

  it('reads all briefs when a project opens', async () => {
    stubApi()
    const user = userEvent.setup()
    render(<ProductWindow />)
    window.carbonide.briefs.get = vi.fn().mockResolvedValue(
      briefsOf('/tmp/mini-next', { briefs: { 'cap:pages': { status: 'current', line: 'Every page' } } })
    )
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => expect(screen.getByTestId('brief')).toHaveTextContent('Every page'))
  })

  it('asks about the brief skills after the map shows, and has the same actions in the palette', async () => {
    stubApi()
    const state = {
      root: '/tmp/mini-next',
      folder: '/work/mini-next',
      version: 1,
      offer: 'add' as const,
      ask: true,
      changes: [{ path: 'AGENTS.md', action: 'create' as const, hash: null, older: false, text: 'Text' }],
      paste: null,
      agentsLocked: null,
      removals: [{ path: '.carbon/skills/update/SKILL.md', action: 'delete' as const, hash: 'a1', differs: false }],
      notices: []
    }
    window.carbonide.skills.check = vi.fn().mockResolvedValue(state)
    const user = userEvent.setup()
    render(<ProductWindow />)
    expect(window.carbonide.skills.check).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await user.click(await screen.findByRole('button', { name: 'Not now' }))
    expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()

    await user.keyboard('{Control>}k{/Control}')
    await screen.findByText('Remove brief skills')
    for (const title of ['Open project', 'Add brief skills', 'Remove brief skills', 'Settings', 'About Carbonide']) {
      expect(screen.getByRole('option', { selected: true })).toHaveTextContent(title)
      await user.keyboard('{ArrowDown}')
    }
    await user.click(screen.getByText('Remove brief skills'))
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    await user.keyboard('{Control>}k{/Control}')
    await user.click(await screen.findByText('Add brief skills'))
    await user.click(await screen.findByRole('button', { name: 'Add files' }))
    expect(window.carbonide.skills.add).toHaveBeenCalledWith('/tmp/mini-next', '/work/mini-next', [
      { path: 'AGENTS.md', action: 'create', hash: null }
    ])
    expect(window.carbonide.skills.remove).not.toHaveBeenCalled()
  })

  it('looks at the brief skills again when the palette opens', async () => {
    stubApi()
    const without = {
      root: '/tmp/mini-next',
      folder: '/work/mini-next',
      version: 1,
      offer: 'add' as const,
      ask: false,
      changes: [{ path: 'AGENTS.md', action: 'create' as const, hash: null, older: false, text: 'Text' }],
      paste: null,
      agentsLocked: null,
      removals: [],
      notices: []
    }
    const check = vi.fn().mockResolvedValue(without)
    window.carbonide.skills.check = check
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => expect(check).toHaveBeenCalled())
    await user.keyboard('{Control>}k{/Control}')
    expect(await screen.findByText('Add brief skills')).toBeInTheDocument()
    expect(screen.queryByText('Remove brief skills')).not.toBeInTheDocument()
    await user.keyboard('{Escape}')

    // A git pull brings the files in.
    const removals = [{ path: 'AGENTS.md', action: 'edit', hash: 'a1', differs: false }]
    check.mockResolvedValue({ ...without, offer: 'none', changes: [], removals })
    await user.keyboard('{Control>}k{/Control}')
    expect(await screen.findByText('Remove brief skills')).toBeInTheDocument()
    expect(screen.queryByText('Add brief skills')).not.toBeInTheDocument()
  })

  it.each(['Add brief skills', 'Remove brief skills'])('says from %s that git could not be read', async (title) => {
    stubApi()
    const gitError = 'Carbonide could not read git.'
    window.carbonide.skills.check = vi.fn().mockResolvedValue({
      root: '/tmp/mini-next',
      folder: '/work/mini-next',
      version: 1,
      offer: 'none',
      ask: false,
      changes: [],
      paste: null,
      agentsLocked: null,
      removals: [],
      // Left out here, so only the command can show the reason.
      notices: [],
      gitError
    })
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => expect(window.carbonide.skills.check).toHaveBeenCalled())
    await user.keyboard('{Control>}k{/Control}')
    await user.click(await screen.findByText(title))
    expect((await screen.findAllByText(gitError)).length).toBeGreaterThan(0)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it.each([
    ['clears the git error', null],
    ['keeps another error', 'That folder is not a Next.js app.']
  ])('%s when the palette opens after git works again', async (_what, otherError) => {
    stubApi()
    // The project has the current skills, so without the git error there is nothing to add.
    const current = {
      root: '/tmp/mini-next',
      folder: '/work/mini-next',
      version: 1,
      offer: 'none' as const,
      ask: false,
      changes: [],
      paste: null,
      agentsLocked: null,
      removals: [{ path: 'AGENTS.md', action: 'edit' as const, hash: 'a1', differs: false }],
      notices: []
    }
    const check = vi.fn().mockResolvedValue({ ...current, removals: [], gitError: GIT_UNREADABLE })
    window.carbonide.skills.check = check
    const shownError = (): string | null => document.querySelector('.product-shell__error')?.textContent ?? null
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => expect(check).toHaveBeenCalled())
    await user.keyboard('{Control>}k{/Control}')
    await user.click(await screen.findByText('Add brief skills'))
    await waitFor(() => expect(shownError()).toBe(GIT_UNREADABLE))
    expect(screen.getByText('Needs attention')).toBeInTheDocument()
    if (otherError) {
      window.carbonide.project.open = vi.fn().mockResolvedValue({ ok: false, error: otherError })
      await user.click(screen.getByRole('button', { name: 'Open folder' }))
      await waitFor(() => expect(shownError()).toBe(otherError))
    }

    // Git still fails, so the error stays.
    const checks = check.mock.calls.length
    await user.keyboard('{Control>}k{/Control}')
    await waitFor(() => expect(check).toHaveBeenCalledTimes(checks + 1))
    await act(async () => undefined)
    expect(shownError()).toBe(otherError ?? GIT_UNREADABLE)
    expect(screen.getByText('Needs attention')).toBeInTheDocument()
    await user.keyboard('{Escape}')

    check.mockResolvedValue(current)
    await user.keyboard('{Control>}k{/Control}')
    await waitFor(() => expect(screen.queryByText('Add brief skills')).not.toBeInTheDocument())
    expect(screen.getByText('Remove brief skills')).toBeInTheDocument()
    expect(shownError()).toBe(otherError)
    expect(screen.queryAllByText('Needs attention')).toHaveLength(otherError ? 1 : 0)
  })

  it.each([
    ['add', 'Add brief skills', 'Add files'],
    ['remove', 'Remove brief skills', 'Remove files']
  ] as const)('keeps the git error of a refused %s until the next command', async (method, title, button) => {
    stubApi()
    const state = {
      root: '/tmp/mini-next',
      folder: '/work/mini-next',
      version: 1,
      offer: 'add',
      ask: false,
      changes: [{ path: 'AGENTS.md', action: 'create', hash: null, older: false, text: 'Text' }],
      paste: null,
      agentsLocked: null,
      removals: [{ path: '.carbon/skills/update/SKILL.md', action: 'delete', hash: 'a1', differs: false }],
      notices: []
    }
    const check = vi.fn().mockResolvedValue(state)
    window.carbonide.skills.check = check
    // Git fails only for the command itself, and works for every check.
    let refuse = (): void => undefined
    window.carbonide.skills[method] = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        refuse = () => resolve({ ok: false, changed: [], error: GIT_UNREADABLE })
      })
    )
    const shownError = (): string | null => document.querySelector('.product-shell__error')?.textContent ?? null
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => expect(check).toHaveBeenCalled())
    await user.keyboard('{Control>}k{/Control}')
    await user.click(await screen.findByText(title))
    const confirm = await screen.findByRole('button', { name: button })
    await user.click(confirm)

    // The palette opens while the command still runs, and the host answers its check after the command.
    let answerCheck = (): void => undefined
    check.mockReturnValueOnce(
      new Promise((resolve) => {
        answerCheck = () => resolve(state)
      })
    )
    const checks = check.mock.calls.length
    await user.keyboard('{Control>}k{/Control}')
    await waitFor(() => expect(check).toHaveBeenCalledTimes(checks + 1))
    expect(shownError()).toBeNull()
    await act(async () => refuse())
    // The refused command looks at the files again itself.
    await waitFor(() => expect(check).toHaveBeenCalledTimes(checks + 2))
    expect(shownError()).toBe(GIT_UNREADABLE)
    await act(async () => answerCheck())
    expect(shownError()).toBe(GIT_UNREADABLE)

    // A check that starts after the refusal leaves the error too.
    await user.keyboard('{Escape}')
    await user.keyboard('{Control>}k{/Control}')
    await waitFor(() => expect(check).toHaveBeenCalledTimes(checks + 3))
    await act(async () => undefined)
    expect(shownError()).toBe(GIT_UNREADABLE)
    expect(screen.getByText('Needs attention')).toBeInTheDocument()

    await user.click(await screen.findByText(title))
    await waitFor(() => expect(shownError()).toBeNull())
    expect(screen.queryByText('Needs attention')).not.toBeInTheDocument()
  })

  describe.each([
    ['add', 'Add brief skills', 'Add files', 'Adding brief skills'],
    ['remove', 'Remove brief skills', 'Remove files', 'Removing brief skills']
  ] as const)('while %s of the brief skills runs', (method, title, button, status) => {
    it.each([
      ['it succeeds', null],
      ['it is refused', GIT_UNREADABLE],
      ['the host exits', 'It is not known which files were changed: Host process exited'],
      ['another project is opened', null],
      ['another project is opened, with the old answer before its map', null],
      ['another project is opened, with the old answer before it renders', null],
      ['another project is opened from the palette, with the old answer before it renders', null]
    ])('offers neither command until %s', async (end, error) => {
      stubApi({ recents: vi.fn().mockResolvedValue(['/tmp/other']) })
      const check = vi.fn().mockImplementation(async (root: string) => ({
        root,
        folder: root,
        version: 1,
        offer: 'add',
        ask: false,
        changes: [{ path: 'AGENTS.md', action: 'create', hash: null, older: false, text: 'Text' }],
        paste: null,
        agentsLocked: null,
        removals: [{ path: '.carbon/skills/update/SKILL.md', action: 'delete', hash: 'a1', differs: false }],
        notices: []
      }))
      window.carbonide.skills.check = check
      let answer: (result: SkillsResult) => void = () => undefined
      window.carbonide.skills[method] = vi.fn().mockReturnValue(new Promise((resolve) => (answer = resolve)))
      const user = userEvent.setup()
      render(<ProductWindow />)
      await user.click(screen.getByRole('button', { name: 'Open project' }))
      await waitFor(() => expect(check).toHaveBeenCalled())
      await user.keyboard('{Control>}k{/Control}')
      await user.click(await screen.findByText(title))
      await user.click(await screen.findByRole('button', { name: button }))

      expect(screen.getByText(status)).toBeInTheDocument()
      await user.keyboard('{Control>}k{/Control}')
      await act(async () => undefined)
      expect(screen.getByRole('option', { name: /Settings/ })).toBeInTheDocument()
      expect(screen.queryByText('Add brief skills')).not.toBeInTheDocument()
      expect(screen.queryByText('Remove brief skills')).not.toBeInTheDocument()

      if (end.startsWith('another project is opened')) {
        const late = 'That project is no longer open.'
        const answerLate = async (answerFirst = (): void => undefined): Promise<void> => {
          await act(async () => {
            answerFirst()
            answer({ ok: false, changed: [], error: late })
          })
          expect(screen.getByText(`/tmp/mini-next: ${late}`)).toBeInTheDocument()
          expect(screen.queryByText(late)).not.toBeInTheDocument()
          expect(screen.getByText('Ready')).toBeInTheDocument()
        }
        const other = { root: '/tmp/other' }
        let answerOpen = (): void => undefined
        const opened = new Promise((resolve) => (answerOpen = () => resolve({ ok: true, ...other })))
        window.carbonide.project.open = vi.fn().mockReturnValue(opened)
        window.carbonide.project.openPath = vi.fn().mockReturnValue(opened)
        window.carbonide.project.get = vi.fn().mockResolvedValue(other)
        let showMap = (): void => undefined
        window.carbonide.graph.get = vi.fn().mockReturnValue(
          new Promise((resolve) => (showMap = () => resolve({ ...SAMPLE_GRAPH, ...other })))
        )
        if (end.includes('from the palette')) {
          await user.click(screen.getByText('/tmp/other'))
          expect(window.carbonide.project.openPath).toHaveBeenCalledExactlyOnceWith('/tmp/other')
        } else {
          await user.keyboard('{Escape}')
          await user.click(screen.getByRole('button', { name: 'Open folder' }))
        }
        if (end.endsWith('before it renders')) {
          // The host sends both answers together, and React renders only after them.
          await answerLate(() => answerOpen())
        } else {
          await act(async () => answerOpen())
        }
        await screen.findByText('/tmp/other')
        if (end.endsWith('before its map')) {
          await answerLate()
        }
        expect(check).not.toHaveBeenCalledWith('/tmp/other')
        await act(async () => showMap())
        await waitFor(() => expect(check).toHaveBeenCalledWith('/tmp/other'))
        if (end === 'another project is opened') {
          await answerLate()
        }
        await user.keyboard('{Control>}k{/Control}')
      } else {
        // When the host exits, the main process answers with an error.
        await act(async () => answer(error ? { ok: false, changed: [], error } : { ok: true, changed: ['AGENTS.md'] }))
      }

      expect(await screen.findByText('Add brief skills')).toBeInTheDocument()
      expect(screen.getByText('Remove brief skills')).toBeInTheDocument()
      expect(screen.queryByText(status)).not.toBeInTheDocument()
      expect(screen.getByText(error ? 'Needs attention' : 'Ready')).toBeInTheDocument()
      expect(document.querySelector('.product-shell__error')?.textContent ?? null).toBe(error)
    })
  })

  it('closes the command palette after it was opened from Find a node', async () => {
    stubApi()
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByPlaceholderText('Find a node'))
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument()
  })

  it('reads and saves the layout for the project that is open', async () => {
    stubApi()
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })
    expect(window.carbonide.layout.get).toHaveBeenLastCalledWith('/tmp/mini-next')

    await user.click(screen.getByRole('button', { name: 'Save layout' }))
    await waitFor(() => {
      expect(window.carbonide.layout.set).toHaveBeenLastCalledWith('/tmp/mini-next', 'app', {
        'cap:pages': [1, 2]
      })
    })

    window.carbonide.project.open = vi.fn().mockResolvedValue({ ok: true, root: '/tmp/other' })
    window.carbonide.project.get = vi.fn().mockResolvedValue({ root: '/tmp/other' })
    window.carbonide.graph.get = vi.fn().mockResolvedValue({ ...SAMPLE_GRAPH, root: '/tmp/other' })

    await user.click(screen.getByRole('button', { name: 'Open folder' }))
    await waitFor(() => {
      expect(screen.getByText('/tmp/other')).toBeInTheDocument()
    })
    expect(window.carbonide.layout.get).toHaveBeenLastCalledWith('/tmp/other')

    await user.click(screen.getByRole('button', { name: 'Save layout' }))
    await waitFor(() => {
      expect(window.carbonide.layout.set).toHaveBeenLastCalledWith('/tmp/other', 'app', {
        'cap:pages': [1, 2]
      })
    })
  })

  it('opens a project from the empty state and shows the path', async () => {
    stubApi()
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))

    await waitFor(() => {
      expect(screen.getByText('/tmp/mini-next')).toBeInTheDocument()
    })
    expect(screen.getByText('Opened /tmp/mini-next')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'API' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Shared' })).toBeInTheDocument()
    expect(screen.queryByText('The map lands in a later stage. File changes still appear in the console.')).not.toBeInTheDocument()
  })

  it('returns to the empty state when a restarted host no longer has the project', async () => {
    const api = stubApi({
      get: vi.fn().mockResolvedValue({ root: null })
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByText('/tmp/mini-next')).toBeInTheDocument()
    })

    act(() => {
      api.emitHeartbeat(1)
    })
    await waitFor(() => {
      expect(screen.getByText('No project')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Open project' })).toBeInTheDocument()
    expect(screen.queryByText('/tmp/mini-next')).not.toBeInTheDocument()
  })

  it('keeps the map in place when a heartbeat finds the same graph generation', async () => {
    const api = stubApi()
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })
    const graphReads = vi.mocked(window.carbonide.graph.get).mock.calls.length
    const layoutReads = vi.mocked(window.carbonide.layout.get).mock.calls.length

    act(() => {
      api.emitHeartbeat(4)
    })

    await waitFor(() => {
      expect(screen.getByText('Host 4')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    expect(vi.mocked(window.carbonide.graph.get).mock.calls.length).toBe(graphReads + 1)
    expect(vi.mocked(window.carbonide.layout.get).mock.calls.length).toBe(layoutReads)
  })

  it('does not flash Loading map on a heartbeat when the current project has no graph', async () => {
    stubApi({
      open: vi.fn().mockImplementation(async () => ({ ok: true, root: '/tmp/mini-next' })),
      get: vi.fn().mockResolvedValue({ root: '/tmp/mini-next' })
    })
    window.carbonide.graph.get = vi.fn().mockResolvedValue(null)
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByText('Map unavailable')).toBeInTheDocument()
    })

    const heartbeat = vi.mocked(window.carbonide.host.onHeartbeat).mock.calls[0]?.[0]
    act(() => {
      heartbeat?.({ at: 12, count: 5 })
    })
    await waitFor(() => {
      expect(screen.getByText('Host 5')).toBeInTheDocument()
    })
    expect(screen.getByText('Map unavailable')).toBeInTheDocument()
    expect(screen.queryByText('Loading map')).not.toBeInTheDocument()
  })

  it('still shows the map when saved positions cannot be read', async () => {
    stubApi()
    window.carbonide.layout.get = vi.fn().mockRejectedValue(new Error('The layout file could not be read.'))
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })
    expect(screen.getByText('Saved positions could not be read. The layout file could not be read.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save layout' }))
    expect(window.carbonide.layout.set).not.toHaveBeenCalled()
  })

  it('keeps the damaged-layout notice when opening also receives a graph update', async () => {
    const notice =
      'Saved positions could not be read. The damaged file was set aside at /tmp/layout.json.damaged.'
    let reads = 0
    let finishFirst: ((value: {
      version: number
      canvases: Record<string, never>
      notices: string[]
      writable: boolean
    }) => void) | undefined
    let updated: ((snapshot: GraphSnapshot) => void) | undefined
    stubApi({
      open: vi.fn().mockImplementation(async () => {
        updated?.(SAMPLE_GRAPH)
        await waitFor(() => {
          expect(window.carbonide.layout.get).toHaveBeenCalled()
        })
        return { ok: true, root: '/tmp/mini-next' }
      })
    })
    window.carbonide.graph.onUpdated = vi.fn().mockImplementation((listener) => {
      updated = listener
      return () => undefined
    })
    window.carbonide.layout.get = vi.fn().mockImplementation(() => {
      reads += 1
      if (reads === 1) {
        return new Promise((resolve) => {
          finishFirst = resolve
        })
      }
      return Promise.resolve({ version: 4, canvases: {}, notices: [], writable: true })
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(window.carbonide.layout.get).toHaveBeenCalledTimes(2)
    })
    finishFirst?.({ version: 4, canvases: {}, notices: [notice], writable: true })

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })
    expect(screen.getByText(notice)).toBeInTheDocument()
  })

  it('names a damaged layout file in the console and still shows the map', async () => {
    stubApi()
    window.carbonide.layout.get = vi.fn().mockResolvedValue({
      version: 4,
      canvases: {},
      notices: ['Saved positions could not be read. The damaged file was set aside at /tmp/layout.json.damaged.'],
      writable: true
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })
    expect(
      screen.getByText(
        'Saved positions could not be read. The damaged file was set aside at /tmp/layout.json.damaged.'
      )
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save layout' }))
    expect(window.carbonide.layout.set).toHaveBeenCalled()
  })

  it('does not save over a newer layout file and names it in the console', async () => {
    stubApi()
    window.carbonide.layout.get = vi.fn().mockResolvedValue({
      version: 4,
      canvases: {},
      notices: ['Saved positions use a newer format and were left unchanged at /tmp/layout.json.'],
      writable: false
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })
    expect(
      screen.getByText('Saved positions use a newer format and were left unchanged at /tmp/layout.json.')
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save layout' }))
    expect(window.carbonide.layout.set).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Reset layout' }))
    await waitFor(() => {
      expect(screen.getByTestId('reset-outcome')).toHaveTextContent('resolved')
    })
    expect(window.carbonide.layout.set).not.toHaveBeenCalled()
  })

  it('names a damaged file discovered while saving', async () => {
    const notice =
      'Saved positions could not be read. The damaged file was set aside at /tmp/layout.json.damaged.'
    stubApi()
    window.carbonide.layout.set = vi.fn().mockResolvedValue({
      version: 4,
      canvases: { app: { 'cap:pages': [1, 2] } },
      notices: [notice],
      writable: true
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: 'Save layout' }))
    await waitFor(() => {
      expect(screen.getByText(notice)).toBeInTheDocument()
    })
  })

  it('reloads recovered positions before writes are allowed again', async () => {
    stubApi()
    window.carbonide.layout.get = vi.fn().mockResolvedValue({
      version: 4,
      canvases: {},
      notices: ['Saved positions use a newer format and were left unchanged at /tmp/layout.json.'],
      writable: false
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })
    const openedEpoch = screen.getByTestId('layout-epoch').textContent
    expect(screen.getByTestId('saved-pages')).toHaveTextContent('null')

    window.carbonide.layout.get = vi.fn().mockResolvedValue({
      version: 4,
      canvases: { app: { 'cap:pages': [40, 80] } },
      notices: [],
      writable: true
    })
    window.carbonide.graph.get = vi.fn().mockResolvedValue({
      ...SAMPLE_GRAPH,
      generation: 2
    })
    const updated = vi.mocked(window.carbonide.graph.onUpdated).mock.calls[0]?.[0]
    act(() => {
      updated?.({ ...SAMPLE_GRAPH, generation: 2 })
    })

    await waitFor(() => {
      expect(screen.getByTestId('saved-pages')).toHaveTextContent('[40,80]')
    })
    expect(screen.getByTestId('layout-epoch').textContent).not.toBe(openedEpoch)
    await user.click(screen.getByRole('button', { name: 'Save layout' }))
    expect(window.carbonide.layout.set).toHaveBeenCalled()
  })

  it('keeps cards moved while the layout was read-only when nothing was recovered', async () => {
    stubApi()
    window.carbonide.layout.get = vi.fn().mockResolvedValue({
      version: 4,
      canvases: {},
      notices: ['Saved positions use a newer format and were left unchanged at /tmp/layout.json.'],
      writable: false
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })
    const openedEpoch = screen.getByTestId('layout-epoch').textContent

    window.carbonide.layout.get = vi.fn().mockResolvedValue({
      version: 4,
      canvases: {},
      notices: [],
      writable: true
    })
    window.carbonide.graph.get = vi.fn().mockResolvedValue({
      ...SAMPLE_GRAPH,
      generation: 2
    })
    const updated = vi.mocked(window.carbonide.graph.onUpdated).mock.calls[0]?.[0]
    act(() => {
      updated?.({ ...SAMPLE_GRAPH, generation: 2 })
    })

    await waitFor(() => {
      expect(window.carbonide.graph.get).toHaveBeenCalled()
    })
    expect(screen.getByTestId('layout-epoch').textContent).toBe(openedEpoch)
    await user.click(screen.getByRole('button', { name: 'Save layout' }))
    expect(window.carbonide.layout.set).toHaveBeenCalled()
  })

  it('keeps cards moved while the layout was read-only when recovered canvases are empty', async () => {
    stubApi()
    window.carbonide.layout.get = vi.fn().mockResolvedValue({
      version: 4,
      canvases: {},
      notices: ['Saved positions use a newer format and were left unchanged at /tmp/layout.json.'],
      writable: false
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })
    const openedEpoch = screen.getByTestId('layout-epoch').textContent

    window.carbonide.layout.get = vi.fn().mockResolvedValue({
      version: 4,
      canvases: { app: {} },
      notices: [],
      writable: true
    })
    window.carbonide.graph.get = vi.fn().mockResolvedValue({
      ...SAMPLE_GRAPH,
      generation: 2
    })
    const updated = vi.mocked(window.carbonide.graph.onUpdated).mock.calls[0]?.[0]
    act(() => {
      updated?.({ ...SAMPLE_GRAPH, generation: 2 })
    })

    await waitFor(() => {
      expect(window.carbonide.graph.get).toHaveBeenCalled()
    })
    expect(screen.getByTestId('layout-epoch').textContent).toBe(openedEpoch)
    await user.click(screen.getByRole('button', { name: 'Save layout' }))
    expect(window.carbonide.layout.set).toHaveBeenCalled()
  })

  it('keeps the current canvas when a writable layout is read again', async () => {
    stubApi()
    window.carbonide.layout.get = vi.fn().mockResolvedValue({
      version: 4,
      canvases: { app: { 'cap:pages': [40, 80] } },
      notices: [],
      writable: true
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByTestId('saved-pages')).toHaveTextContent('[40,80]')
    })
    const openedEpoch = screen.getByTestId('layout-epoch').textContent

    window.carbonide.graph.get = vi.fn().mockResolvedValue({
      ...SAMPLE_GRAPH,
      generation: 2
    })
    const updated = vi.mocked(window.carbonide.graph.onUpdated).mock.calls[0]?.[0]
    act(() => {
      updated?.({ ...SAMPLE_GRAPH, generation: 2 })
    })

    await waitFor(() => {
      expect(window.carbonide.graph.get).toHaveBeenCalled()
    })
    expect(screen.getByTestId('layout-epoch').textContent).toBe(openedEpoch)
    expect(screen.getByTestId('saved-pages')).toHaveTextContent('[40,80]')
  })

  it('keeps a newer layout file stable across heartbeats', async () => {
    const api = stubApi()
    window.carbonide.layout.get = vi.fn().mockResolvedValue({
      version: 4,
      canvases: {},
      notices: ['Saved positions use a newer format and were left unchanged at /tmp/layout.json.'],
      writable: false
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })
    const layoutReads = vi.mocked(window.carbonide.layout.get).mock.calls.length

    act(() => {
      api.emitHeartbeat(4)
    })

    await waitFor(() => {
      expect(screen.getByText('Host 4')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    expect(vi.mocked(window.carbonide.layout.get).mock.calls.length).toBe(layoutReads)
  })

  it('lists unreadable paths even when saved positions cannot be read', async () => {
    stubApi()
    window.carbonide.graph.get = vi.fn().mockResolvedValue({
      ...SAMPLE_GRAPH,
      unreadable: ['lib/secret.ts']
    })
    window.carbonide.layout.get = vi.fn().mockRejectedValue(new Error('The layout file could not be read.'))
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))

    await waitFor(() => {
      expect(screen.getByText('unreadable lib/secret.ts')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    expect(
      screen.getByText('Saved positions could not be read. The layout file could not be read.')
    ).toBeInTheDocument()
  })

  it('shows Map unavailable when a project switch cannot load the layout', async () => {
    stubApi()
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })

    window.carbonide.project.open = vi.fn().mockResolvedValue({ ok: true, root: '/tmp/other' })
    window.carbonide.project.get = vi.fn().mockResolvedValue({ root: '/tmp/other' })
    window.carbonide.graph.get = vi.fn().mockResolvedValue({ ...SAMPLE_GRAPH, root: '/tmp/other' })
    window.carbonide.layout.get = vi.fn().mockRejectedValue(new Error('The layout file could not be read.'))

    await user.click(screen.getByRole('button', { name: 'Open folder' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })
    expect(screen.getByText('Saved positions could not be read. The layout file could not be read.')).toBeInTheDocument()
    expect(screen.queryByText('Loading map')).not.toBeInTheDocument()
  })

  it('clears the open project when a heartbeat finds no live root', async () => {
    let root: string | null = null
    const api = stubApi({
      open: vi.fn().mockImplementation(async () => {
        root = '/tmp/mini-next'
        return { ok: true, root }
      }),
      get: vi.fn().mockImplementation(async () => ({ root }))
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByText('/tmp/mini-next')).toBeInTheDocument()
    })

    root = null
    act(() => {
      api.emitHeartbeat(3)
    })
    await waitFor(() => {
      expect(screen.getByText('No project')).toBeInTheDocument()
    })
  })

  it('shows a readable error when a non-Next folder is rejected', async () => {
    stubApi({
      open: vi.fn().mockResolvedValue({
        ok: false,
        canceled: false,
        error: 'This folder is not a Next.js app. The folder must list next in package.json.'
      })
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))

    await waitFor(() => {
      expect(
        screen.getAllByText(
          'This folder is not a Next.js app. The folder must list next in package.json.'
        ).length
      ).toBeGreaterThan(0)
    })
    expect(screen.getByText('No graph yet')).toBeInTheDocument()
  })

  it('reloads the map when a restarted host reuses the same generation', async () => {
    stubApi()
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
    })

    window.carbonide.graph.get = vi.fn().mockResolvedValue({
      ...SAMPLE_GRAPH,
      hostId: 'host-b',
      unreadable: ['lib/secret.ts']
    })
    const updated = vi.mocked(window.carbonide.graph.onUpdated).mock.calls[0]?.[0]
    act(() => {
      updated?.({ ...SAMPLE_GRAPH, hostId: 'host-b', unreadable: ['lib/secret.ts'] })
    })

    await waitFor(() => {
      expect(screen.getByText('unreadable lib/secret.ts')).toBeInTheDocument()
    })
    expect(window.carbonide.graph.get).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
  })

  it('does not repeat the same unreadable paths after a later generation', async () => {
    stubApi()
    window.carbonide.graph.get = vi.fn().mockResolvedValue({
      ...SAMPLE_GRAPH,
      unreadable: ['lib/secret.ts']
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))
    await waitFor(() => {
      expect(screen.getByText('unreadable lib/secret.ts')).toBeInTheDocument()
    })

    window.carbonide.graph.get = vi.fn().mockResolvedValue({
      ...SAMPLE_GRAPH,
      generation: 2,
      unreadable: ['lib/secret.ts']
    })
    const updated = vi.mocked(window.carbonide.graph.onUpdated).mock.calls[0]?.[0]
    act(() => {
      updated?.({ ...SAMPLE_GRAPH, generation: 2, unreadable: ['lib/secret.ts'] })
    })

    await waitFor(() => {
      expect(window.carbonide.graph.get).toHaveBeenCalled()
    })
    expect(screen.getAllByText('unreadable lib/secret.ts')).toHaveLength(1)
  })

  it('lists unreadable paths in the console and still shows the map', async () => {
    stubApi()
    window.carbonide.graph.get = vi.fn().mockResolvedValue({
      ...SAMPLE_GRAPH,
      unreadable: ['lib/secret.ts']
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    await user.click(screen.getByRole('button', { name: 'Open project' }))

    await waitFor(() => {
      expect(screen.getByText('unreadable lib/secret.ts')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Pages' })).toBeInTheDocument()
  })

  it('writes project.changed lines into the debug console', async () => {
    stubApi()
    let changed: ((event: { root: string; paths: string[] }) => void) | undefined
    window.carbonide.project.onChanged = vi.fn().mockImplementation((listener) => {
      changed = listener
      return () => undefined
    })

    render(<ProductWindow />)
    changed?.({ root: '/tmp/mini-next', paths: ['/tmp/mini-next/app/page.tsx'] })

    await waitFor(() => {
      expect(
        screen.getByText('project.changed /tmp/mini-next /tmp/mini-next/app/page.tsx')
      ).toBeInTheDocument()
    })
  })

  it('shows a non-git warning and accept or discard for a finished run', async () => {
    stubApi()
    window.carbonide.agentRun.list = vi.fn().mockResolvedValue({
      runs: [
        {
          id: 'run-1',
          projectRoot: '/tmp/plain',
          canonicalRoot: '/tmp/plain',
          settled: null,
          copyLeft: false,
          backups: [],
          projectMissing: false,
          cwd: '/tmp/carbonide-runs/run-1/workspace',
          isolation: 'copy',
          warning:
            'This folder is not a git repository. Carbonide copied the files the agent may edit.',
          status: 'review',
          changed: ['app/page.tsx'],
          changes: [{ path: 'app/page.tsx', kind: 'edited' }]
        }
      ]
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    expect(await screen.findByRole('alert')).toHaveTextContent('not a git repository')
    expect(screen.getByText('/tmp/plain')).toBeInTheDocument()
    expect(screen.getByText('Isolated copy: /tmp/carbonide-runs/run-1/workspace')).toBeInTheDocument()
    expect(screen.getByText('edited app/page.tsx')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Accept' }))
    expect(window.carbonide.agentRun.accept).toHaveBeenCalledWith('run-1')
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(window.carbonide.agentRun.discard).toHaveBeenCalledWith('run-1')
  })

  it('hides Accept until a run is ready for review and filters other projects', async () => {
    stubApi()
    window.carbonide.agentRun.list = vi.fn().mockResolvedValue({
      runs: [
        {
          id: 'run-running',
          projectRoot: '/tmp/mini-next',
          canonicalRoot: '/tmp/mini-next',
          settled: null,
          copyLeft: false,
          backups: [],
          projectMissing: false,
          cwd: '/tmp/carbonide-runs/run-running/workspace',
          isolation: 'worktree',
          warning: null,
          status: 'running',
          changed: [],
          changes: []
        },
        {
          id: 'run-other',
          projectRoot: '/tmp/other',
          canonicalRoot: '/tmp/other',
          settled: null,
          copyLeft: false,
          backups: [],
          projectMissing: false,
          cwd: '/tmp/carbonide-runs/run-other/workspace',
          isolation: 'worktree',
          warning: null,
          status: 'review',
          changed: ['app/page.tsx'],
          changes: [{ path: 'app/page.tsx', kind: 'edited' }]
        }
      ]
    })
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))

    const review = await screen.findByRole('region', { name: 'Agent run review' })
    expect(review).toHaveTextContent('/tmp/mini-next')
    expect(review).toHaveTextContent('Stop')
    expect(review).not.toHaveTextContent('Accept')
    expect(screen.queryByText('/tmp/other')).not.toBeInTheDocument()
    await user.click(within(review).getByRole('button', { name: 'Stop' }))
    expect(window.carbonide.agentRun.stop).toHaveBeenCalledWith('run-running')
  })

  it('shows Accept when the host publishes a run that is ready for review', async () => {
    stubApi()
    let publish: ((list: { runs: Array<Record<string, unknown>> }) => void) | undefined
    window.carbonide.agentRun.onUpdated = vi.fn().mockImplementation((listener) => {
      publish = listener
      return () => undefined
    })
    window.carbonide.agentRun.list = vi.fn().mockResolvedValue({
      runs: [
        {
          id: 'run-running',
          projectRoot: '/tmp/mini-next',
          canonicalRoot: '/tmp/mini-next',
          settled: null,
          copyLeft: false,
          backups: [],
          projectMissing: false,
          cwd: '/tmp/carbonide-runs/run-running/workspace',
          isolation: 'worktree',
          warning: null,
          status: 'running',
          changed: [],
          changes: []
        }
      ]
    })
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    const review = await screen.findByRole('region', { name: 'Agent run review' })
    expect(review).toHaveTextContent('Stop')
    expect(review).not.toHaveTextContent('Accept')
    act(() => {
      publish?.({
        runs: [
          {
            id: 'run-running',
            projectRoot: '/tmp/mini-next',
            canonicalRoot: '/tmp/mini-next',
            settled: null,
            copyLeft: false,
            backups: [],
            projectMissing: false,
            cwd: '/tmp/carbonide-runs/run-running/workspace',
            isolation: 'worktree',
            warning: null,
            status: 'review',
            changed: ['app/page.tsx'],
            changes: [{ path: 'app/page.tsx', kind: 'edited' }]
          }
        ]
      })
    })
    expect(await screen.findByRole('button', { name: 'Accept' })).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Agent run review' })).queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  it('does not list agent runs again on each heartbeat', async () => {
    const api = stubApi()
    render(<ProductWindow />)
    await waitFor(() => {
      expect(window.carbonide.agentRun.list).toHaveBeenCalledTimes(1)
    })
    act(() => {
      api.emitHeartbeat(3)
    })
    expect(window.carbonide.agentRun.list).toHaveBeenCalledTimes(1)
  })

  it('shows a refused stop, accept, or discard error and ignores a second accept click', async () => {
    stubApi()
    window.carbonide.agentRun.list = vi.fn().mockResolvedValue({
      runs: [
        {
          id: 'run-1',
          projectRoot: '/tmp/plain',
          canonicalRoot: '/tmp/plain',
          settled: null,
          copyLeft: false,
          backups: [],
          projectMissing: false,
          cwd: '/tmp/carbonide-runs/run-1/workspace',
          isolation: 'copy',
          warning: null,
          status: 'review',
          changed: ['app/page.tsx'],
          changes: [{ path: 'app/page.tsx', kind: 'deleted' }]
        }
      ]
    })
    let finishAccept: ((result: { ok: false; error: string }) => void) | undefined
    window.carbonide.agentRun.accept = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          finishAccept = resolve
        })
    )
    window.carbonide.agentRun.discard = vi.fn().mockResolvedValue({
      ok: false,
      error: 'That agent run is not available.'
    })
    const user = userEvent.setup()
    render(<ProductWindow />)

    expect(await screen.findByText('deleted app/page.tsx')).toBeInTheDocument()
    const accept = await screen.findByRole('button', { name: 'Accept' })
    await user.click(accept)
    expect(accept).toBeDisabled()
    await user.click(accept)
    expect(window.carbonide.agentRun.accept).toHaveBeenCalledTimes(1)
    finishAccept?.({ ok: false, error: 'The open project changed app/page.tsx while this run was isolated.' })
    expect(await screen.findByText('The open project changed app/page.tsx while this run was isolated.')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(await screen.findByText('That agent run is not available.')).toBeInTheDocument()
  })

  it('shows a refused stop error', async () => {
    stubApi()
    window.carbonide.agentRun.list = vi.fn().mockResolvedValue({
      runs: [
        {
          id: 'run-running',
          projectRoot: '/tmp/mini-next',
          canonicalRoot: '/tmp/mini-next',
          settled: null,
          copyLeft: false,
          backups: [],
          projectMissing: false,
          cwd: '/tmp/carbonide-runs/run-running/workspace',
          isolation: 'worktree',
          warning: null,
          status: 'running',
          changed: [],
          changes: []
        }
      ]
    })
    window.carbonide.agentRun.stop = vi.fn().mockResolvedValue({
      ok: false,
      error: 'The isolated copy could not be read.'
    })
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    const review = await screen.findByRole('region', { name: 'Agent run review' })
    await user.click(within(review).getByRole('button', { name: 'Stop' }))
    expect(await screen.findByText('The isolated copy could not be read.')).toBeInTheDocument()
  })

  it('keeps each run busy on its own and clears a stop error after a later success', async () => {
    stubApi()
    window.carbonide.agentRun.list = vi.fn().mockResolvedValue({
      runs: [
        {
          id: 'run-a',
          projectRoot: '/tmp/mini-next',
          canonicalRoot: '/tmp/mini-next',
          settled: null,
          copyLeft: false,
          backups: [],
          projectMissing: false,
          cwd: '/tmp/carbonide-runs/run-a/tree',
          isolation: 'worktree',
          warning: null,
          status: 'review',
          changed: ['app/page.tsx'],
          changes: [{ path: 'app/page.tsx', kind: 'edited' }]
        },
        {
          id: 'run-b',
          projectRoot: '/tmp/mini-next',
          canonicalRoot: '/tmp/mini-next',
          settled: null,
          copyLeft: false,
          backups: [],
          projectMissing: false,
          cwd: '/tmp/carbonide-runs/run-b/tree',
          isolation: 'worktree',
          warning: null,
          status: 'review',
          changed: ['app/other.tsx'],
          changes: [{ path: 'app/other.tsx', kind: 'edited' }]
        }
      ]
    })
    let finishAccept: ((result: { ok: true; run: null }) => void) | undefined
    window.carbonide.agentRun.accept = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          finishAccept = resolve
        })
    )
    window.carbonide.agentRun.discard = vi.fn().mockResolvedValue({ ok: true, run: null })
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))

    const reviews = await screen.findAllByRole('region', { name: 'Agent run review' })
    const acceptA = within(reviews[0]!).getByRole('button', { name: 'Accept' })
    await user.click(acceptA)
    expect(acceptA).toBeDisabled()
    await user.click(within(reviews[1]!).getByRole('button', { name: 'Discard' }))
    expect(acceptA).toBeDisabled()
    finishAccept?.({ ok: true, run: null })
    await waitFor(() => {
      expect(acceptA).not.toBeDisabled()
    })
  })

  it('shows a run whose canonical path matches the open project', async () => {
    stubApi()
    window.carbonide.agentRun.list = vi.fn().mockResolvedValue({
      runs: [
        {
          id: 'run-link',
          projectRoot: '/tmp/linked-app',
          canonicalRoot: '/tmp/mini-next',
          settled: null,
          copyLeft: false,
          backups: [],
          projectMissing: false,
          cwd: '/tmp/carbonide-runs/run-link/tree',
          isolation: 'worktree',
          warning: null,
          status: 'review',
          changed: ['app/page.tsx'],
          changes: [{ path: 'app/page.tsx', kind: 'edited' }]
        }
      ]
    })
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    expect(await screen.findByRole('region', { name: 'Agent run review' })).toHaveTextContent('/tmp/linked-app')
  })

  it('offers only removing the copy after a discard could not delete it', async () => {
    stubApi()
    window.carbonide.agentRun.list = vi.fn().mockResolvedValue({
      runs: [
        {
          id: 'run-settled',
          projectRoot: '/tmp/mini-next',
          canonicalRoot: '/tmp/mini-next',
          settled: 'discarded',
          copyLeft: true,
          backups: [],
          projectMissing: false,
          cwd: '/tmp/carbonide-runs/run-settled/tree',
          isolation: 'worktree',
          warning: 'This run was discarded. The isolated copy still needs to be removed.',
          status: 'review',
          changed: [],
          changes: []
        }
      ]
    })
    const user = userEvent.setup()
    render(<ProductWindow />)
    await user.click(screen.getByRole('button', { name: 'Open project' }))
    const review = await screen.findByRole('region', { name: 'Agent run review' })
    expect(review).toHaveTextContent('Remove copy')
    expect(review).not.toHaveTextContent('Accept')
    expect(review).not.toHaveTextContent('Stop')
    expect(review).not.toHaveTextContent('Discard')
    await user.click(screen.getByRole('button', { name: 'Remove copy' }))
    expect(window.carbonide.agentRun.discard).toHaveBeenCalledWith('run-settled')
  })

  describe('after an accept', () => {
    const run = {
      id: 'run-1',
      projectRoot: '/tmp/mini-next',
      canonicalRoot: '/tmp/mini-next',
      settled: null as 'accepted' | null,
      copyLeft: false,
      backups: [] as string[],
      projectMissing: false,
      cwd: '/tmp/carbonide-runs/run-1/tree',
      isolation: 'worktree' as const,
      warning: null as string | null,
      status: 'review' as const,
      changed: ['a.txt', 'b.txt', 'c.txt'],
      changes: [
        { path: 'a.txt', kind: 'added' as const },
        { path: 'b.txt', kind: 'edited' as const },
        { path: 'c.txt', kind: 'deleted' as const }
      ]
    }

    async function showRuns(runs: Array<typeof run>): Promise<(next: Array<typeof run>) => void> {
      stubApi()
      let publish: ((list: { runs: Array<typeof run> }) => void) | undefined
      window.carbonide.agentRun.onUpdated = vi.fn().mockImplementation((listener) => {
        publish = listener
        return () => undefined
      })
      window.carbonide.agentRun.list = vi.fn().mockResolvedValue({ runs })
      render(<ProductWindow />)
      await userEvent.click(screen.getByRole('button', { name: 'Open project' }))
      return (next) => act(() => publish?.({ runs: next }))
    }

    it('names the backups until the user dismisses them', async () => {
      const warning = 'The edits were applied. The agent’s version replaced other changes in a.txt.'
      await showRuns([{ ...run, settled: 'accepted', backups: ['a.txt'], warning, changed: [], changes: [] }])
      const review = await screen.findByRole('region', { name: 'Agent run review' })
      expect(review).toHaveTextContent(warning)
      expect(review).toHaveTextContent('keeps the backups')
      expect(within(review).getAllByRole('button').map((button) => button.textContent)).toEqual(['Dismiss'])
      await userEvent.click(within(review).getByRole('button', { name: 'Dismiss' }))
      expect(window.carbonide.agentRun.discard).toHaveBeenCalledWith('run-1')
    })

    it('says that dismissing also removes an isolated copy that is still there', async () => {
      await showRuns([{ ...run, settled: 'accepted', copyLeft: true, backups: ['a.txt'], changed: [], changes: [] }])
      const review = await screen.findByRole('region', { name: 'Agent run review' })
      expect(review).toHaveTextContent(run.cwd)
      expect(review).toHaveTextContent('removes the isolated copy and keeps the backups')
      expect(within(review).getByRole('button', { name: 'Dismiss' })).toBeInTheDocument()
    })

    it('offers only Discard when the saved state of an accept cannot be read', async () => {
      const unreadable = { ...run, acceptUnreadable: true }
      await showRuns([unreadable])
      const review = await screen.findByRole('region', { name: 'Agent run review' })
      expect(review).toHaveTextContent('This run cannot be accepted')
      expect(review).not.toHaveTextContent('then accept or discard')
      expect(within(review).getAllByRole('button').map((button) => button.textContent)).toEqual(['Discard'])
    })

    it('shows the kind of each change and drops an accept error once the run is finished', async () => {
      const publish = await showRuns([run])
      const error = 'The edits could not all be applied: The disk is full.'
      window.carbonide.agentRun.accept = vi.fn().mockResolvedValue({ ok: false, error })
      const review = await screen.findByRole('region', { name: 'Agent run review' })
      expect(within(review).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
        'added a.txt',
        'edited b.txt',
        'deleted c.txt'
      ])
      await userEvent.click(within(review).getByRole('button', { name: 'Accept' }))
      expect(await screen.findByText(error)).toBeInTheDocument()
      publish([run])
      expect(screen.getByText(error)).toBeInTheDocument()
      publish([])
      expect(screen.queryByText(error)).not.toBeInTheDocument()
    })

    it('lists a run whose project folder is gone, so it can be discarded', async () => {
      await showRuns([{ ...run, projectRoot: '/tmp/gone', canonicalRoot: '/tmp/gone', projectMissing: true }])
      const review = await screen.findByRole('region', { name: 'Agent run review' })
      expect(within(review).getByRole('button', { name: 'Discard' })).toBeInTheDocument()
    })
  })
})
