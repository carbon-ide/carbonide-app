import { useState } from 'react'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { vi } from 'vitest'
import type { AdapterEvent } from '../../../shared/adapters'
import type { ChatApi, ChatEvent } from '../../../shared/chat'
import type { CarbonideApi } from '../../../shared/ipc'
import {
  DEFAULT_CHAT_PREFERENCES,
  EMPTY_THREAD_STORE,
  isThreadStore,
  type ChatPreferences,
  type ThreadStore,
  type ThreadsApi
} from '../../../shared/threads'
import { ThreadRail } from './ThreadRail'
import { useThreads } from './useThreads'

type Unsent = AdapterEvent extends infer Event ? (Event extends AdapterEvent ? Omit<Event, 'sessionId'> : never) : never

/** Saves like the main process does: as JSON, and only what it can read back. */
export function memoryStore(saved: Record<string, ThreadStore> = {}) {
  const write = (key: string, store: ThreadStore): void => {
    const copy: unknown = JSON.parse(JSON.stringify(store))
    if (!isThreadStore(copy)) {
      throw new Error('The saved threads cannot be read back.')
    }
    saved[key] = copy
  }
  return {
    saved,
    load: vi.fn<ThreadsApi['load']>(async (root) => ({
      key: root,
      store: saved[root] ?? EMPTY_THREAD_STORE,
      notices: [],
      writable: true
    })),
    save: vi.fn<ThreadsApi['save']>(async (key, store) => write(key, store)),
    flush: vi.fn<ThreadsApi['flush']>(write),
    title: vi.fn<ThreadsApi['title']>(async () => ({ ok: true, title: 'A title from the model' }))
  }
}

export function fakeChat() {
  const listeners = new Set<(event: ChatEvent) => void>()
  const publish = (event: ChatEvent): void => {
    for (const listener of [...listeners]) {
      listener(event)
    }
  }
  return {
    api: {
      send: vi.fn<ChatApi['send']>(async () => ({ ok: true })),
      stop: vi.fn<ChatApi['stop']>(async () => ({ ok: true })),
      answer: vi.fn<ChatApi['answer']>(async () => ({ ok: true })),
      agents: vi.fn<ChatApi['agents']>(async () => [
        { provider: 'claude', ready: true, hint: null, models: [{ id: 'opus', label: 'Opus' }] },
        { provider: 'codex', ready: true, hint: null, models: [{ id: 'gpt', label: 'GPT' }] },
        { provider: 'cursor', ready: false, hint: 'Sign in with cursor-agent login.', models: [] }
      ]),
      onEvent: (listener: (event: ChatEvent) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    },
    publish,
    emit: (chatId: string, event: Unsent) =>
      publish({ chatId, event: { ...event, sessionId: 's' } as AdapterEvent })
  }
}

type RailApi = Pick<CarbonideApi, 'chat' | 'threads' | 'files'>

function Rail({ api, root, notice }: { api: RailApi; root: string | null; notice: (text: string) => void }) {
  const [preferences, setPreferences] = useState<ChatPreferences>(DEFAULT_CHAT_PREFERENCES)
  const open = useThreads(api, root, preferences, notice)
  return (
    <ThreadRail
      api={api as CarbonideApi}
      open={open}
      preferences={preferences}
      onPreferences={setPreferences}
      runs={[]}
      busyRunIds={[]}
      runError={null}
      onRunAction={() => undefined}
      notice={notice}
    />
  )
}

export async function setupRail(root: string | null = '/tmp/one', store = memoryStore()) {
  const user = userEvent.setup()
  const chat = fakeChat()
  const notice = vi.fn()
  const api: RailApi = {
    chat: chat.api,
    threads: store,
    files: { pathOf: (file) => `/files/${file.name}` }
  }
  const view = render(<Rail api={api} root={root} notice={notice} />)
  // The saved threads are read first.
  await act(async () => undefined)
  return {
    api: chat.api,
    store,
    user,
    notice,
    close: () => view.unmount(),
    release: (chatId: string) => act(async () => chat.publish({ chatId, event: { type: 'chat.released' } })),
    open: (next: string | null) => act(async () => view.rerender(<Rail api={api} root={next} notice={notice} />)),
    emit: (chatId: string, event: Unsent) => act(() => chat.emit(chatId, event)),
    send: async (text: string): Promise<string> => {
      await user.type(screen.getByLabelText('Message'), text)
      await user.click(screen.getByRole('button', { name: 'Send' }))
      return chat.api.send.mock.lastCall?.[0].chatId ?? ''
    }
  }
}

export const log = (name = 'Conversation'): HTMLElement => screen.getByRole('log', { name })

export const lines = (name?: string): Array<string | null> =>
  [...log(name).querySelectorAll('p')].map((line) => line.textContent)
