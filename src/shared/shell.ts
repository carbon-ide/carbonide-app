export const APP_NAME = 'Carbonide'

export type CarbonideApi = {
  appName: typeof APP_NAME
}

export const GRAPHITE_BACKGROUND = '#101114'
export const DEFAULT_WINDOW_WIDTH = 1100
export const DEFAULT_WINDOW_HEIGHT = 720
export const MIN_WINDOW_WIDTH = 640
export const MIN_WINDOW_HEIGHT = 480

export function shouldQuitOnAllWindowsClosed(platform: string): boolean {
  return platform !== 'darwin'
}

export function resolvePreloadPath(preloadPath: string): string {
  const trimmed = preloadPath.trim()
  if (trimmed.length === 0) {
    throw new Error('Preload path is required')
  }
  return trimmed
}

export function resolveDevRendererUrl(
  rendererDevUrl: string | undefined,
  isPackaged: boolean
): string | undefined {
  if (isPackaged || !rendererDevUrl) {
    return undefined
  }

  try {
    const parsed = new URL(rendererDevUrl)
    const isLocalHost =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]'

    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLocalHost) {
      return rendererDevUrl
    }
  } catch {
    return undefined
  }

  return undefined
}

export function isAllowedRendererUrl(url: string, rendererDevUrl?: string): boolean {
  if (url.startsWith('file:')) {
    return true
  }

  if (!rendererDevUrl) {
    return false
  }

  try {
    return new URL(url).origin === new URL(rendererDevUrl).origin
  } catch {
    return false
  }
}
