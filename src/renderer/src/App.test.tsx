import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { App } from './App'

describe('App', () => {
  it('shows the A4.F1 forms gallery', () => {
    render(<App />)

    expect(screen.getByRole('heading', { name: 'A4.F1 — Forms & inputs' })).toBeInTheDocument()
  })

  it('keeps a single main landmark around the galleries', () => {
    render(<App />)

    expect(screen.getAllByRole('main')).toHaveLength(1)
    expect(screen.getByRole('region', { name: 'A4.F1 — Forms & inputs' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'A4.F2 — Feedback & status' })).toBeInTheDocument()
    expect(
      screen.getByRole('region', { name: 'A4.F3 — Navigation & layout chrome' })
    ).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'A4.F4 — Overlays' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'A4.F5 — Data display' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'A4.F6 — Graph / IDE' })).toBeInTheDocument()
  })

  it('renders the seven F1 form controls', () => {
    render(<App />)

    expect(screen.getAllByRole('button', { name: 'Run' }).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument()
    expect(screen.getByDisplayValue('carbon-ui')).toBeInTheDocument()
    expect(screen.getByRole('searchbox', { name: 'Search' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Enabled' })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Accept' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Theme' })).toBeInTheDocument()
  })

  it('shows the A4.F2 feedback gallery', () => {
    render(<App />)

    expect(screen.getByRole('heading', { name: 'A4.F2 — Feedback & status' })).toBeInTheDocument()
    expect(screen.getByText('Neutral')).toBeInTheDocument()
    expect(screen.getByText('No nodes yet')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New node' })).toBeInTheDocument()
  })

  it('shows the A4.F3 navigation and layout gallery', () => {
    render(<App />)

    expect(
      screen.getByRole('heading', { name: 'A4.F3 — Navigation & layout chrome' })
    ).toBeInTheDocument()
    expect(screen.getByRole('toolbar')).toBeInTheDocument()
    expect(screen.getByText('Carbonide')).toBeInTheDocument()
  })

  it('shows the A4.F4 overlays gallery', () => {
    render(<App />)

    expect(screen.getByRole('heading', { name: 'A4.F4 — Overlays' })).toBeInTheDocument()
    expect(screen.getByText('Open in graph')).toBeInTheDocument()
    expect(screen.getAllByRole('dialog', { name: 'Delete this node?' }).length).toBeGreaterThan(0)
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeInTheDocument()
  })

  it('shows the A4.F5 data display gallery', () => {
    render(<App />)

    expect(screen.getByRole('heading', { name: 'A4.F5 — Data display' })).toBeInTheDocument()
    expect(screen.getByRole('tree', { name: 'carbon-ui files' })).toBeInTheDocument()
    expect(screen.getByRole('treeitem', { name: 'Tree.tsx' })).toHaveAttribute('aria-selected', 'true')
  })

  it('shows the A4.F6 graph and IDE gallery', () => {
    render(<App />)

    expect(screen.getByRole('heading', { name: 'A4.F6 — Graph / IDE' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Graph canvas' })).toBeInTheDocument()
    expect(screen.getByRole('complementary', { name: 'Inspector' })).toBeInTheDocument()
  })
})
