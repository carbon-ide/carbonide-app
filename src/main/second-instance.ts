export function reopenWindowOnSecondInstance(options: {
  getWindow: () => { isMinimized: () => boolean; restore: () => void; focus: () => void } | null
  createWindow: () => void
}): void {
  const window = options.getWindow()
  if (!window) {
    options.createWindow()
    return
  }
  if (window.isMinimized()) {
    window.restore()
  }
  window.focus()
}
