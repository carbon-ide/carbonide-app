import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { Console, type ConsoleLine } from './Console'
import { GraphGallery } from './GraphGallery'
import { Inspector } from './Inspector'
import { NodeCard } from './NodeCard'
import { Port } from './Port'
import { resolveFlowRole } from './flowRole'

const LINES: ConsoleLine[] = [
  { text: '> cargo check', tone: 'command' },
  { text: '    Checking carbon-ui v0.1.0', tone: 'output' }
]

describe('resolveFlowRole', () => {
  it('maps aliases and unknown names onto the locked role set', () => {
    expect(resolveFlowRole('If')).toBe('if')
    expect(resolveFlowRole('catch')).toBe('try')
    expect(resolveFlowRole('finally')).toBe('try')
    expect(resolveFlowRole('throw')).toBe('return')
    expect(resolveFlowRole('unknown')).toBe('other')
    expect(resolveFlowRole()).toBe('plain')
  })
})

describe('NodeCard', () => {
  it('renders the plain fn badge and weak snippet', () => {
    render(<NodeCard title="compute" kind="fn" snippet="let x = 1;" />)

    const card = screen.getByText('compute').closest('.ui-node-card')
    expect(card).toHaveClass('ui-node-card--plain')
    expect(screen.getByText('fn')).toHaveClass('ui-node-card__kind')
    expect(screen.getByText('let x = 1;')).toHaveClass('ui-node-card__snippet')
  })

  it('renders role titles without a kind badge and marks selection', () => {
    const { rerender } = render(
      <NodeCard title="if" role="if" snippet="if { … }" selected />
    )

    const card = screen.getByText('if').closest('.ui-node-card')
    expect(card).toHaveClass('ui-node-card--if', 'ui-node-card--selected')
    expect(screen.queryByText('fn')).not.toBeInTheDocument()

    rerender(<NodeCard title="merge" role="merge" snippet="merge { … }" />)
    expect(screen.getByText('merge').closest('.ui-node-card')).toHaveClass('ui-node-card--merge')
  })

  it('selects with click and keyboard when interactive', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(
      <NodeCard title="compute" kind="fn" snippet="let x = 1;" interactive onClick={onClick} />
    )

    const card = screen.getByRole('button', { name: /compute/ })
    await user.click(card)
    expect(onClick).toHaveBeenCalledTimes(1)

    card.focus()
    await user.keyboard('{Enter}')
    expect(onClick).toHaveBeenCalledTimes(2)
    await user.keyboard(' ')
    expect(onClick).toHaveBeenCalledTimes(3)
  })
})

describe('Port', () => {
  it('renders hollow and filled sockets', () => {
    const { rerender } = render(<Port />)
    const open = screen.getByRole('button', { name: 'Open port' })
    expect(open).toHaveClass('ui-port--open')
    expect(open.querySelector('.ui-port__dot')).toBeNull()

    rerender(<Port connected />)
    const connected = screen.getByRole('button', { name: 'Connected port' })
    expect(connected).toHaveClass('ui-port--connected')
    expect(connected).toHaveAttribute('aria-pressed', 'true')
    expect(connected.querySelector('.ui-port__dot')).toBeTruthy()
  })
})

describe('Console', () => {
  it('renders command and output lines in JetBrains body classes', () => {
    render(<Console lines={LINES} />)

    expect(screen.getByRole('region', { name: 'Console' })).toHaveClass('ui-console')
    expect(screen.getByText('> cargo check')).toHaveClass('ui-console__line--command')
    expect(screen.getByText('Checking carbon-ui v0.1.0', { exact: false })).toHaveClass(
      'ui-console__line--output'
    )
  })

  it('shows the empty terminal state', () => {
    render(<Console lines={[]} />)

    expect(screen.getByRole('region', { name: 'Console' })).toHaveClass('ui-console--empty')
    expect(screen.getByText('No output yet.')).toBeInTheDocument()
  })

  it('switches to Problems and reports play, copy, and clear', async () => {
    const user = userEvent.setup()
    const onPlay = vi.fn()
    const onCopy = vi.fn()
    const onClear = vi.fn()
    const onTabChange = vi.fn()
    render(
      <Console
        lines={LINES}
        problems={[{ text: 'warning: unused variable `layout`', tone: 'output' }]}
        onPlay={onPlay}
        onCopy={onCopy}
        onClear={onClear}
        onTabChange={onTabChange}
      />
    )

    await user.click(screen.getByRole('tab', { name: 'Problems' }))
    expect(onTabChange).toHaveBeenCalledWith('problems')
    expect(screen.getByText('warning: unused variable `layout`')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Run' }))
    expect(onPlay).toHaveBeenCalledTimes(1)

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    await user.click(screen.getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith('warning: unused variable `layout`')
    expect(onCopy).toHaveBeenCalledWith('warning: unused variable `layout`')

    await user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('copies the visible console text when no copy handler is provided', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    render(<Console lines={LINES} />)

    await user.click(screen.getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith('> cargo check\n    Checking carbon-ui v0.1.0')
  })
})

describe('Inspector', () => {
  it('renders property rows and selects a child', async () => {
    const user = userEvent.setup()
    const onSelectedChange = vi.fn()
    render(
      <Inspector
        title="compute"
        subtitle="fn · selected"
        properties={[
          { label: 'Kind', value: 'fn' },
          { label: 'Snippet', value: 'let x = 1;', mono: true }
        ]}
        items={[
          { id: 'compute', title: 'compute', meta: 'fn' },
          { id: 'layout', title: 'layout', meta: 'if' }
        ]}
        selectedId="compute"
        onSelectedChange={onSelectedChange}
      />
    )

    expect(screen.getByRole('complementary', { name: 'Inspector' })).toBeInTheDocument()
    expect(screen.getByText('NODE')).toBeInTheDocument()
    expect(screen.getByText('compute', { selector: '.ui-inspector__title' })).toBeInTheDocument()
    expect(screen.getByText('Kind')).toHaveClass('ui-inspector__property-label')
    expect(screen.getByText('let x = 1;')).toHaveClass('ui-inspector__property-value--mono')
    expect(screen.getByRole('button', { name: /compute/ })).toHaveAttribute('aria-pressed', 'true')

    await user.click(screen.getByRole('button', { name: /layout/ }))
    expect(onSelectedChange).toHaveBeenCalledWith('layout')
  })
})

describe('GraphGallery', () => {
  it('renders the F6 specimen set and selects a canvas node', async () => {
    const user = userEvent.setup()
    render(<GraphGallery />)

    expect(screen.getByRole('heading', { name: 'A4.F6 — Graph / IDE' })).toBeInTheDocument()
    expect(screen.getAllByText('fn').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Connected=False' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Connected=True' })).toBeInTheDocument()
    expect(screen.getByText('node = if')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Build console' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Graph canvas' }).querySelector('.graph-gallery__edges')).toHaveAttribute(
      'viewBox',
      '0 0 1028 240'
    )
    expect(screen.getByText('No output yet.')).toBeInTheDocument()
    expect(screen.getByRole('complementary', { name: 'Inspector' })).toBeInTheDocument()

    const canvas = screen.getByRole('group', { name: 'Graph canvas' })
    await user.click(within(canvas).getByRole('button', { name: /compute/ }))
    expect(screen.getByText('node = compute')).toBeInTheDocument()
    expect(
      within(screen.getByRole('complementary', { name: 'Inspector' })).getByText('compute', {
        selector: '.ui-inspector__title'
      })
    ).toBeInTheDocument()

    await user.click(within(canvas).getByRole('button', { name: /return/ }))
    expect(screen.getByText('node = return')).toBeInTheDocument()
    expect(
      within(screen.getByRole('complementary', { name: 'Inspector' })).getByText('return', {
        selector: '.ui-inspector__title'
      })
    ).toBeInTheDocument()
  })

  it('runs, copies, clears, and selects an inspector child', async () => {
    const user = userEvent.setup()
    render(<GraphGallery />)

    const empty = screen.getByRole('region', { name: 'Empty console' })
    await user.click(within(empty).getByRole('button', { name: 'Run' }))
    expect(within(empty).getByText('> cargo check')).toBeInTheDocument()

    const build = screen.getByRole('region', { name: 'Build console' })
    await user.click(within(build).getByRole('button', { name: 'Copy' }))
    expect(screen.getByText('copy = copied')).toBeInTheDocument()

    await user.click(within(build).getByRole('button', { name: 'Clear' }))
    expect(within(build).getByText('No output yet.')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /layout/ }))
    expect(screen.getByText('child = layout')).toBeInTheDocument()
  })
})
