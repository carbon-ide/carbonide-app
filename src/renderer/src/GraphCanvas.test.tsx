import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OnNodeDrag } from '@xyflow/react'
import type { GraphSnapshot, LayoutFile } from '../../shared/ipc'
import { GraphCanvas } from './GraphCanvas'
import type { CarbonFlowNode } from './CarbonNode'

let dragStop: OnNodeDrag<CarbonFlowNode> | undefined
let flowNodes: CarbonFlowNode[] | undefined

vi.mock('@xyflow/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xyflow/react')>()
  return {
    ...actual,
    ReactFlow: (props: Parameters<typeof actual.ReactFlow>[0]) => {
      dragStop = props.onNodeDragStop as OnNodeDrag<CarbonFlowNode> | undefined
      flowNodes = props.nodes as CarbonFlowNode[] | undefined
      return <actual.ReactFlow {...props} />
    }
  }
})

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
        group: 'feat:pages:(root)',
        doc: null,
        symbol: null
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
        group: null,
        doc: null,
        symbol: 'Page'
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
  beforeEach(() => {
    dragStop = undefined
    flowNodes = undefined
  })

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

  it('saves only the dragged card and rounds a fractional drop', async () => {
    const onLayoutChange = vi.fn()
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={onLayoutChange} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    expect(dragStop).toBeTypeOf('function')
    act(() => {
      dragStop?.(
        {} as never,
        { id: 'cap:pages', position: { x: 40.6, y: 80.2 } } as CarbonFlowNode,
        []
      )
    })

    await waitFor(() => {
      expect(onLayoutChange).toHaveBeenCalledWith('app', { 'cap:pages': [41, 80] })
    })
    expect(onLayoutChange).toHaveBeenCalledTimes(1)
  })

  it('saves every card moved by one drag', async () => {
    const onLayoutChange = vi.fn()
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={LAYOUT} onLayoutChange={onLayoutChange} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('Pages')).toBeInTheDocument()
    })
    const pages = { id: 'cap:pages', position: { x: 40, y: 80 } } as CarbonFlowNode
    const api = { id: 'cap:api', position: { x: 12.4, y: 24.6 } } as CarbonFlowNode
    act(() => {
      dragStop?.({} as never, pages, [pages, api])
    })

    await waitFor(() => {
      expect(onLayoutChange).toHaveBeenCalledWith('app', {
        'cap:pages': [40, 80],
        'cap:api': [12, 25]
      })
    })
    expect(onLayoutChange).toHaveBeenCalledTimes(1)
  })

  it('keeps a drag made while Reset layout is still saving', async () => {
    const pending: Array<(error: Error) => void> = []
    const onLayoutChange = vi.fn().mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          pending.push(reject)
        })
    )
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

    act(() => {
      dragStop?.(
        {} as never,
        { id: 'cap:pages', position: { x: 12, y: 24 } } as CarbonFlowNode,
        []
      )
    })
    await waitFor(() => {
      expect(onLayoutChange).toHaveBeenCalledWith('app', { 'cap:pages': [12, 24] })
    })

    pending[0]?.(new Error('The layout could not be saved.'))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reset layout' })).toBeEnabled()
    })
    const pages = document.querySelector('.react-flow__node[data-id="cap:pages"]')
    expect(pages?.getAttribute('style') ?? '').toContain('translate(12px,24px)')
  })

  it('puts moved cards back on their defaults when Reset layout is saved', async () => {
    const onLayoutChange = vi.fn().mockResolvedValue(undefined)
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
    const moved = document.querySelector('.react-flow__node[data-id="cap:pages"]')
    expect(moved?.getAttribute('style') ?? '').toContain('translate(40px,80px)')

    fireEvent.click(screen.getByRole('button', { name: 'Reset layout' }))
    await waitFor(() => {
      expect(onLayoutChange).toHaveBeenCalledWith('app', {})
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reset layout' })).toBeDisabled()
    })
    const pages = document.querySelector('.react-flow__node[data-id="cap:pages"]')
    expect(pages?.getAttribute('style') ?? '').toContain('translate(0px,130px)')
  })

  it('draws a moved card above the card whose default slot it covers', async () => {
    const layout: LayoutFile = { version: 4, canvases: { app: { 'cap:api': [0, 130] } } }
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas snapshot={SNAPSHOT} layout={layout} onLayoutChange={vi.fn()} />
      </div>
    )

    await waitFor(() => {
      expect(screen.getByText('API')).toBeInTheDocument()
    })
    const ids = flowNodes?.map((node) => node.id) ?? []
    const api = flowNodes?.find((node) => node.id === 'cap:api')
    const pages = flowNodes?.find((node) => node.id === 'cap:pages')
    expect(ids.at(-1)).toBe('cap:api')
    expect(api?.zIndex).toBeGreaterThan(pages?.zIndex ?? 0)
    expect(api?.position).toEqual({ x: 0, y: 130 })
    expect(pages?.position).toEqual({ x: 0, y: 130 })
  })

  it('reloads saved positions only when the layout epoch changes', async () => {
    const saved: LayoutFile = { version: 4, canvases: { app: { 'cap:pages': [40, 80] } } }
    const canvas = (layout: LayoutFile, layoutEpoch: number) => (
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas
          snapshot={SNAPSHOT}
          layout={layout}
          layoutEpoch={layoutEpoch}
          onLayoutChange={vi.fn()}
        />
      </div>
    )
    const pagesStyle = () =>
      document.querySelector('.react-flow__node[data-id="cap:pages"]')?.getAttribute('style') ?? ''

    const { rerender } = render(canvas(LAYOUT, 1))
    await waitFor(() => {
      expect(pagesStyle()).toContain('translate(0px,130px)')
    })

    rerender(canvas(saved, 1))
    expect(pagesStyle()).toContain('translate(0px,130px)')

    rerender(canvas(saved, 2))
    await waitFor(() => {
      expect(pagesStyle()).toContain('translate(40px,80px)')
    })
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
    await waitFor(() => {
      const pages = document.querySelector('.react-flow__node[data-id="cap:pages"]')
      expect(pages?.getAttribute('style') ?? '').toContain('translate(40px,80px)')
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
