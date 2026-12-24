import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { GraphSnapshot, LayoutFile } from '../../shared/ipc'
import { GraphCanvas } from './GraphCanvas'

const SNAPSHOT: GraphSnapshot = {
  root: '/tmp/mini-next',
  generation: 1,
  hostId: 'host-a',
  graph: {
    nodes: [
      {
        id: 'layout:app/layout.tsx',
        kind: 'layout',
        role: '',
        label: 'layout /',
        file: 'app/layout.tsx',
        snippet: '',
        badges: ['server'],
        parent: null,
        showOnApp: true,
        group: 'feat:pages:(root)'
      },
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
        group: 'feat:pages:(root)'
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
        group: 'feat:api:hello'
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
        group: 'feat:shared:lib'
      },
      {
        id: 'fn:app/page.tsx::Page:0',
        kind: 'function',
        role: '',
        label: 'Page',
        file: 'app/page.tsx',
        snippet: 'export default function Page()',
        badges: [],
        parent: 'file:app/page.tsx',
        showOnApp: false,
        group: null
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

const LAYOUT: LayoutFile = { version: 4, canvases: {} }

describe('GraphCanvas', () => {
  it('keeps the next stop on the canvas after a capability click', async () => {
    const onLayoutChange = vi.fn()
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={onLayoutChange} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    expect(screen.getByText('API')).toBeInTheDocument()
    expect(screen.getByText('Shared')).toBeInTheDocument()

    fireEvent.click(screen.getByText('Pages'))

    await waitFor(() => {
      expect(screen.getByText('(root)')).toBeInTheDocument()
    })
    expect(screen.queryByText('Pages')).toBeInTheDocument()
    expect(screen.queryByText('API')).not.toBeInTheDocument()
    expect(onLayoutChange).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Reset layout' })).toBeDisabled()
  })

  it('returns to capabilities from the App breadcrumb', async () => {
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={vi.fn()} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('Pages'))
    await waitFor(() => {
      expect(screen.getByText('(root)')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'App' }))
    await waitFor(() => {
      expect(screen.getByText('API')).toBeInTheDocument()
    })
    expect(screen.getByText('Shared')).toBeInTheDocument()
    expect(screen.queryByText('(root)')).not.toBeInTheDocument()
  })

  it('does not save layout on open, drill, jump, or a plain refresh of the same graph', async () => {
    const onLayoutChange = vi.fn()
    const { rerender } = render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={onLayoutChange} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('Pages'))
    await waitFor(() => {
      expect(screen.getByText('(root)')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'App' }))
    await waitFor(() => {
      expect(screen.getByText('API')).toBeInTheDocument()
    })
    rerender(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas
          snapshot={{ ...SNAPSHOT, generation: 2 }}
          layout={LAYOUT}
          onLayoutChange={onLayoutChange}
        />
      </div>
    )
    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    expect(onLayoutChange).not.toHaveBeenCalled()
  })

  it('jumps back to Pages features from the Pages breadcrumb', async () => {
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={vi.fn()} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('Pages'))
    await waitFor(() => {
      expect(screen.getByText('(root)')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('(root)'))
    await waitFor(() => {
      expect(screen.getByText('/')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Pages' }))
    await waitFor(() => {
      expect(screen.getByText('(root)')).toBeInTheDocument()
    })
    expect(screen.queryByText('/')).not.toBeInTheDocument()
    expect(screen.queryByText('layout /')).not.toBeInTheDocument()
  })

  it('drills on Enter from a focused node card', async () => {
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={vi.fn()} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    const pages = screen.getByRole('button', { name: /Pages/ })
    pages.focus()
    fireEvent.keyDown(pages, { key: 'Enter' })
    await waitFor(() => {
      expect(screen.getByText('(root)')).toBeInTheDocument()
    })
    expect(screen.queryByText('API')).not.toBeInTheDocument()
  })

  it('puts moved cards back when Reset layout cannot be saved', async () => {
    const onLayoutChange = vi.fn().mockRejectedValue(new Error('The layout could not be saved.'))
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas
          snapshot={SNAPSHOT}
          layout={{ version: 4, canvases: { app: { 'cap:pages': [40, 80] } } }}
          onLayoutChange={onLayoutChange}
        />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reset layout' })).toBeEnabled()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Reset layout' }))
    await waitFor(() => {
      expect(onLayoutChange).toHaveBeenCalledWith('app', {})
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reset layout' })).toBeEnabled()
    })
  })

  it('adopts a replacement graph when the host lifetime changes at the same generation', async () => {
    const { rerender } = render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={vi.fn()} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })

    const replacement: GraphSnapshot = {
      ...SNAPSHOT,
      hostId: 'host-b',
      graph: {
        nodes: SNAPSHOT.graph.nodes.filter((node) => node.kind !== 'endpoint'),
        edges: [],
        groups: SNAPSHOT.graph.groups
      }
    }
    rerender(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={replacement} layout={LAYOUT} onLayoutChange={vi.fn()} />
      </div>
    )

    await waitFor(() => {
      expect(screen.queryByText('API')).not.toBeInTheDocument()
    })
    expect(screen.getByText('Pages')).toBeInTheDocument()
  })
})
