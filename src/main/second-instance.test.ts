import { describe, expect, it, vi } from 'vitest'
import { reopenWindowOnSecondInstance } from './second-instance'

describe('reopenWindowOnSecondInstance', () => {
  it('opens a window when the previous one is closed', () => {
    const createWindow = vi.fn()
    reopenWindowOnSecondInstance({
      getWindow: () => null,
      createWindow
    })
    expect(createWindow).toHaveBeenCalledOnce()
  })

  it('restores and focuses an existing window', () => {
    const window = {
      isMinimized: () => true,
      restore: vi.fn(),
      focus: vi.fn()
    }
    const createWindow = vi.fn()
    reopenWindowOnSecondInstance({
      getWindow: () => window,
      createWindow
    })
    expect(createWindow).not.toHaveBeenCalled()
    expect(window.restore).toHaveBeenCalledOnce()
    expect(window.focus).toHaveBeenCalledOnce()
  })
})
