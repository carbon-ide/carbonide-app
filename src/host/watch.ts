import { watch, type FSWatcher } from 'chokidar'
import { WATCH_DEBOUNCE_MS, isSkippedWatchPath } from './project'

export type ProjectChangeListener = (paths: string[]) => void

export type ProjectWatcher = {
  close: () => Promise<void>
}

export function watchProject(
  root: string,
  onChange: ProjectChangeListener,
  debounceMs = WATCH_DEBOUNCE_MS
): ProjectWatcher {
  const pending = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | null = null

  const flush = (): void => {
    timer = null
    const paths = [...pending]
    pending.clear()
    if (paths.length > 0) {
      onChange(paths)
    }
  }

  const watcher: FSWatcher = watch(root, {
    ignoreInitial: true,
    ignored: (filePath: string) => isSkippedWatchPath(root, filePath),
    awaitWriteFinish: {
      stabilityThreshold: 50,
      pollInterval: 20
    }
  })

  const enqueue = (filePath: string): void => {
    if (isSkippedWatchPath(root, filePath)) {
      return
    }
    pending.add(filePath)
    if (timer) {
      clearTimeout(timer)
    }
    timer = setTimeout(flush, debounceMs)
  }

  watcher.on('add', enqueue)
  watcher.on('change', enqueue)
  watcher.on('unlink', enqueue)

  return {
    close: async () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      pending.clear()
      await watcher.close()
    }
  }
}
