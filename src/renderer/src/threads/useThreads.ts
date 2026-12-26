import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ChatApi } from '../../../shared/chat'
import type { ChatPreferences, ThreadsApi } from '../../../shared/threads'
import { createThreadManager, type ThreadManager, type ThreadsState } from './manager'

export type OpenThreads = { manager: ThreadManager; state: ThreadsState }

const noSubscription = () => () => undefined
const noState = (): null => null

/** The threads of the open project. Null while no project is open, or while its saved threads are read. */
export function useThreads(
  api: { chat: ChatApi; threads: ThreadsApi } | undefined,
  root: string | null,
  preferences: ChatPreferences,
  notice: (text: string) => void
): OpenThreads | null {
  const [manager, setManager] = useState<ThreadManager | null>(null)
  /** Counts how often the host forgot the chats. The same path can lead to another folder, so `root` does not show it. */
  const [released, setReleased] = useState(0)
  const latest = useRef({ preferences, notice })
  latest.current = { preferences, notice }

  useEffect(() => {
    if (!api || !root) {
      return
    }
    const next = createThreadManager({
      root,
      chat: api.chat,
      store: api.threads,
      onLimit: () => latest.current.preferences.onLimit,
      hasTitleModel: () => {
        const { endpoint, model } = latest.current.preferences.titles
        return Boolean(endpoint.trim() && model.trim())
      },
      notice: (text) => latest.current.notice(text),
      onReleased: () => setReleased((count) => count + 1)
    })
    setManager(next)
    window.addEventListener('pagehide', next.flush)
    return () => {
      window.removeEventListener('pagehide', next.flush)
      next.dispose()
      setManager(null)
    }
  }, [api, root, released])

  const state = useSyncExternalStore<ThreadsState | null>(
    manager?.subscribe ?? noSubscription,
    manager?.getState ?? noState
  )
  return manager && state?.ready ? { manager, state } : null
}
