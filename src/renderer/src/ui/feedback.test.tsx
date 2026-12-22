import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { Badge } from './Badge'
import { EmptyState } from './EmptyState'
import { FeedbackGallery } from './FeedbackGallery'
import { Spinner } from './Spinner'
import { Status } from './Status'

describe('Badge', () => {
  it('renders the label with the default neutral tone', () => {
    render(<Badge>Neutral</Badge>)

    expect(screen.getByText('Neutral')).toHaveClass('ui-badge', 'ui-badge--neutral')
  })

  it('exposes semantic tone class hooks', () => {
    const { rerender } = render(<Badge tone="success">Success</Badge>)
    expect(screen.getByText('Success')).toHaveClass('ui-badge--success')

    rerender(<Badge tone="warning">Warning</Badge>)
    expect(screen.getByText('Warning')).toHaveClass('ui-badge--warning')

    rerender(<Badge tone="danger">Danger</Badge>)
    expect(screen.getByText('Danger')).toHaveClass('ui-badge--danger')

    rerender(<Badge tone="accent">Accent</Badge>)
    expect(screen.getByText('Accent')).toHaveClass('ui-badge--accent')
  })
})

describe('Spinner', () => {
  it('announces loading and uses the small size by default', () => {
    render(<Spinner />)

    const spinner = screen.getByRole('status', { name: 'Loading' })
    expect(spinner).toHaveClass('ui-spinner--sm')
  })

  it('maps md and lg sizes and accepts a custom label', () => {
    const { rerender } = render(<Spinner size="md" label="Saving" />)
    expect(screen.getByRole('status', { name: 'Saving' })).toHaveClass('ui-spinner--md')

    rerender(<Spinner size="lg" label="Saving" />)
    expect(screen.getByRole('status', { name: 'Saving' })).toHaveClass('ui-spinner--lg')
  })
})

describe('Status', () => {
  it('renders the shell-line defaults for each kind', () => {
    const { rerender } = render(<Status />)
    expect(screen.getByText('Idle')).toBeInTheDocument()

    rerender(<Status kind="ready" />)
    expect(screen.getByText('Ready · synced')).toBeInTheDocument()

    rerender(<Status kind="running" />)
    expect(screen.getByText('Running')).toBeInTheDocument()

    rerender(<Status kind="warning" />)
    expect(screen.getByText('Needs attention')).toBeInTheDocument()

    rerender(<Status kind="error" />)
    expect(screen.getByText('Failed')).toBeInTheDocument()
  })

  it('accepts a custom label and kind class', () => {
    render(<Status kind="error">Compile failed</Status>)

    expect(screen.getByText('Compile failed').closest('.ui-status')).toHaveClass('ui-status--error')
  })

  it('announces status updates politely and lets callers override the role', () => {
    const { rerender } = render(<Status kind="running" />)
    expect(screen.getByRole('status')).toHaveTextContent('Running')

    rerender(<Status kind="ready" />)
    expect(screen.getByRole('status')).toHaveTextContent('Ready · synced')

    rerender(<Status kind="ready" role="presentation" />)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.getByText('Ready · synced')).toBeInTheDocument()
  })
})

describe('EmptyState', () => {
  it('renders title, body, illustration slot, and fires the primary CTA', async () => {
    const user = userEvent.setup()
    const onAction = vi.fn()
    render(
      <EmptyState
        title="No nodes yet"
        description="Create a node to start the graph."
        actionLabel="New node"
        onAction={onAction}
      />
    )

    expect(screen.getByText('No nodes yet')).toBeInTheDocument()
    expect(screen.getByText('Create a node to start the graph.')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'New node' }))
    expect(onAction).toHaveBeenCalledTimes(1)
  })

  it('omits body and CTA when they are not provided', () => {
    render(<EmptyState title="Nothing here" />)

    expect(screen.getByText('Nothing here')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('renders a custom illustration and action slot', () => {
    render(
      <EmptyState
        title="No nodes yet"
        icon={<span>glyph</span>}
        action={<button type="button">Import</button>}
      />
    )

    expect(screen.getByText('glyph')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Import' })).toBeInTheDocument()
  })
})

describe('FeedbackGallery', () => {
  it('renders the F2 specimen set and handles the empty-state CTA', async () => {
    const user = userEvent.setup()
    render(<FeedbackGallery />)

    expect(screen.getByRole('heading', { name: 'A4.F2 — Feedback & status' })).toBeInTheDocument()
    expect(screen.getByText('Neutral')).toBeInTheDocument()
    expect(screen.getByText('Danger')).toBeInTheDocument()
    expect(screen.getAllByRole('status', { name: 'Loading' })).toHaveLength(3)
    expect(screen.getByText('Ready · synced')).toBeInTheDocument()
    expect(screen.getByText('No nodes yet')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'New node' }))
    expect(screen.getByText('node created')).toHaveAttribute('role', 'status')
  })
})
