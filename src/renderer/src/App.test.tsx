import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { App } from './App'

describe('App', () => {
  it('shows the A4.F1 forms gallery', () => {
    render(<App />)

    expect(screen.getByRole('heading', { name: 'A4.F1 — Forms & inputs' })).toBeInTheDocument()
  })

  it('renders the seven F1 form controls', () => {
    render(<App />)

    expect(screen.getAllByRole('button', { name: 'Run' }).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument()
    expect(screen.getByLabelText('Name')).toBeInTheDocument()
    expect(screen.getByRole('searchbox', { name: 'Search' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Enabled' })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Accept' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Theme' })).toBeInTheDocument()
  })
})
