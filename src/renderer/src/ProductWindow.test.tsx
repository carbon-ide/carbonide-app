import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProductWindow } from './ProductWindow'

function stubApi(overrides?: Partial<Window['carbonide']['project']>): void {
  window.carbonide = {
    appName: 'Carbonide',
    host: {
      heartbeat: vi.fn().mockResolvedValue({ at: 10, count: 2 }),
      onHeartbeat: vi.fn().mockImplementation((listener) => {
        listener({ at: 11, count: 3 })
        return () => undefined
      })
    },
    project: {
      open: vi.fn().mockResolvedValue({ ok: true, root: '/tmp/mini-next' }),
      openPath: vi.fn(),
      get: vi.fn().mockResolvedValue({ root: null }),
      recents: vi.fn().mockResolvedValue([]),
      onChanged: vi.fn().mockReturnValue(() => undefined),
      ...overrides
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
    app: {
      about: vi.fn()
    }
  }
}

afterEach(() => {
  delete (window as { carbonide?: unknown }).carbonide
})

describe('ProductWindow', () => {
  it('shows A5 empty copy, chat chrome, and a live host heartbeat', async () => {
    stubApi()
    render(<ProductWindow />)

    expect(screen.getByText('No graph yet')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open project' })).toBeInTheDocument()
    expect(screen.getByText('The folder must be a Next.js app.')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Find a node')).toBeInTheDocument()
    expect(screen.getByRole('complementary', { name: 'Chat' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Run' })).not.toBeInTheDocument()

    await waitFor(() => {
      expect(screen.getByText('Host 3')).toBeInTheDocument()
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
})
