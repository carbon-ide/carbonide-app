import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { App } from './App'

describe('App', () => {
  it('shows the Carbonide wordmark', () => {
    render(<App />)

    expect(screen.getByRole('heading', { name: 'Carbonide' })).toBeInTheDocument()
  })

  it('does not render extra product chrome in the starter shell', () => {
    render(<App />)

    expect(screen.queryByRole('navigation')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByText(/terminal/i)).not.toBeInTheDocument()
  })
})
