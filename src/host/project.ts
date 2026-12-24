export const SKIP_DIRS = [
  'node_modules',
  '.git',
  '.next',
  '.carbonide',
  '.claude',
  'dist',
  'coverage',
  'out',
  '.turbo',
  '.vercel'
] as const

export const WATCH_DEBOUNCE_MS = 180

export function isSkippedWatchPath(root: string, filePath: string): boolean {
  const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const normalizedPath = filePath.replace(/\\/g, '/').replace(/\/+$/, '')
  if (normalizedPath === normalizedRoot) {
    return false
  }
  if (!normalizedPath.startsWith(`${normalizedRoot}/`)) {
    return true
  }
  const relative = normalizedPath.slice(normalizedRoot.length + 1)
  const segments = relative.split('/').filter(Boolean)
  return segments.some((segment, index) => {
    if ((segment === 'dist' || segment === 'coverage' || segment === 'out') && index > 0) {
      return false
    }
    return (SKIP_DIRS as readonly string[]).includes(segment)
  })
}
