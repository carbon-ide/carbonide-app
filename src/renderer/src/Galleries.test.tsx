import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Galleries } from './Galleries'

describe('Galleries', () => {
  it('keeps a single main landmark around the galleries', () => {
    render(<Galleries />)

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
})
