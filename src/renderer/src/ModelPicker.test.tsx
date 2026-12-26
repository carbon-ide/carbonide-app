import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useCallback, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import {
  EMPTY_CAPABILITIES,
  type AdapterDescriptor,
  type AdapterEvent,
  type AdapterLoginState,
  type VendorProvider
} from '../../shared/adapters'
import type { ChatApi, ChatEvent, ChatPreferences } from '../../shared/chat'
import { useChat } from './chat'
import { ChatAnnouncer, ChatInput, ChatTranscript } from './ChatRail'
import { shortcutOf, stepEffort, useModelChoices } from './modelChoice'
import { ChatThreads, EffortKeyFields, ModelPicker } from './ModelPicker'

const ROOT = '/tmp/one'

const CAPABILITIES: Record<VendorProvider, Partial<AdapterDescriptor['capabilities']>> = {
  claude: {
    customModels: true,
    usageLimits: true,
    models: [
      {
        id: 'opus',
        label: 'Opus',
        efforts: ['low', 'high', 'max'],
        serviceTiers: [
          { id: 'standard', label: 'Standard' },
          { id: 'fast', label: 'Fast' }
        ]
      },
      { id: 'haiku', label: 'Haiku' }
    ]
  },
  codex: { models: [{ id: 'gpt', label: 'GPT', efforts: ['low', 'medium'], defaultEffort: 'medium' }] },
  cursor: { models: [{ id: 'composer', label: 'Composer' }] }
}

function vendors(states: Partial<Record<VendorProvider, AdapterLoginState>>): AdapterDescriptor[] {
  return (['claude', 'codex', 'cursor'] as const).map((provider) => {
    const state = states[provider] ?? 'missing'
    return {
      provider,
      available: true,
      capabilities: { ...EMPTY_CAPABILITIES, permissionModes: ['supervised'], ...CAPABILITIES[provider] },
      login: { provider, state, hint: state === 'ready' ? null : `Run the ${provider} login.` }
    }
  })
}

function Rail({ api, root, initial, onSave }: {
  api: ChatApi
  root: string
  initial: ChatPreferences
  onSave: (preferences: ChatPreferences) => void
}) {
  const chat = useChat(api, root)
  const [preferences, setPreferences] = useState(initial)
  const savePreferences = useCallback(
    (change: (preferences: ChatPreferences) => ChatPreferences) => setPreferences((current) => change(current)),
    []
  )
  onSave(preferences)
  const models = useModelChoices({ api, root, chat, preferences, savePreferences })
  return (
    <>
      <ChatThreads chat={chat} models={models} />
      <ChatTranscript key={chat.activeId} chat={chat} models={models} />
      <ModelPicker chat={chat} models={models} root={root} />
      <ChatInput chat={chat} enabled models={models} />
      <ChatAnnouncer chat={chat} />
      <EffortKeyFields preferences={preferences} savePreferences={savePreferences} />
    </>
  )
}

function setup(
  states: Partial<Record<VendorProvider, AdapterLoginState>>,
  initial: ChatPreferences = {},
  options: ChatApi['options'] = async () => vendors(states)
) {
  let listener: ((event: ChatEvent) => void) | undefined
  let saved = initial
  const api = {
    options: vi.fn<ChatApi['options']>(options),
    limits: vi.fn<ChatApi['limits']>(async () => []),
    send: vi.fn<ChatApi['send']>(async () => ({ ok: true })),
    stop: vi.fn<ChatApi['stop']>(async () => ({ ok: true })),
    answer: vi.fn<ChatApi['answer']>(async () => ({ ok: true })),
    agent: vi.fn<ChatApi['agent']>(async () => ({ ok: false, error: 'No agent is ready.' })),
    pickFiles: vi.fn<ChatApi['pickFiles']>(async () => []),
    onEvent: (next: (event: ChatEvent) => void) => {
      listener = next
      return () => undefined
    }
  }
  const user = userEvent.setup()
  const rail = (root: string) => (
    <Rail
      api={api}
      root={root}
      initial={initial}
      onSave={(preferences) => {
        saved = preferences
      }}
    />
  )
  const view = render(rail(ROOT))
  return {
    api,
    user,
    open: (root: string) => view.rerender(rail(root)),
    preferences: () => saved,
    pick: async (label: string, option: string) => {
      await user.click(await screen.findByRole('combobox', { name: label }))
      await user.click(screen.getByRole('option', { name: option }))
    },
    send: async (text: string, button = 'Send') => {
      await user.type(screen.getByLabelText('Message'), text)
      await user.click(screen.getByRole('button', { name: button }))
      return api.send.mock.lastCall?.[0]
    },
    emit: (chatId: string, event: AdapterEvent) => act(() => listener?.({ chatId, event }))
  }
}

/** What every message has while no folder is known and no other mode is chosen. */
const COMMON = { root: ROOT, folder: null, permissionMode: 'supervised' }

const value = async (label: string) => (await screen.findByRole('combobox', { name: label })).textContent

describe('the model picker', () => {
  it('lists only the vendors that are ready', async () => {
    const { user } = setup({ claude: 'missing', codex: 'ready', cursor: 'ready' })
    await user.click(await screen.findByRole('combobox', { name: 'Provider' }))
    const list = screen.getAllByRole('listbox')[0] as HTMLElement
    expect(within(list).getAllByRole('option').map((option) => option.textContent)).toEqual(['Codex', 'Cursor'])
    expect(await value('Provider')).toBe('Codex')
  })

  it("leaves the model and effort to the vendor's own configuration until the user picks a model", async () => {
    const { api, pick, send, emit } = setup({ codex: 'ready' })
    expect(await value('Model')).toBe('Set in Codex')
    expect(screen.queryByRole('combobox', { name: 'Effort' })).not.toBeInTheDocument()
    const { chatId = '' } = (await send('First')) ?? {}
    expect(api.send).toHaveBeenLastCalledWith({ ...COMMON, chatId, prompt: 'First', provider: 'codex' })
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })

    await pick('Model', 'GPT')
    expect(await value('Effort')).toBe('medium')
    expect(await send('Second')).toMatchObject({ model: 'gpt', effort: 'medium' })
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    await pick('Model', 'Set in Codex')
    await send('Third')
    expect(api.send).toHaveBeenLastCalledWith({ ...COMMON, chatId, prompt: 'Third', provider: 'codex' })
  })

  it('goes back to the model that the thread last used when the provider is changed back', async () => {
    const { pick, send, emit } = setup({ claude: 'ready', codex: 'ready' })
    await pick('Model', 'Opus')
    await pick('Effort', 'high')
    const { chatId = '' } = (await send('First')) ?? {}
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    await pick('Model', 'Haiku')
    await pick('Provider', 'Codex')
    expect(await value('Model')).toBe('Set in Codex')
    await pick('Provider', 'Claude')
    expect(await value('Model')).toBe('Opus')
    expect(await send('Second')).toMatchObject({ provider: 'claude', model: 'opus', effort: 'high' })
  })

  it('keeps the model of a thread that started before the vendors answered', async () => {
    let answer: ((listed: AdapterDescriptor[]) => void) | undefined
    const { api, send, emit } = setup({}, {}, () => new Promise((resolve) => (answer = resolve)))
    const { chatId = '' } = (await send('First')) ?? {}
    emit(chatId, { type: 'session.started', sessionId: 'a', provider: 'claude', cwd: '/tmp' })
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    await act(async () => answer?.(vendors({ claude: 'ready' })))
    await send('Second')
    expect(api.send).toHaveBeenLastCalledWith({ ...COMMON, chatId, prompt: 'Second', provider: 'claude' })
  })

  it('skips a vendor that allows no permission mode for chat, and says so', async () => {
    const listed = vendors({ codex: 'ready', cursor: 'ready' }).map((adapter) =>
      adapter.provider === 'codex'
        ? { ...adapter, capabilities: { ...adapter.capabilities, permissionModes: ['auto' as const, 'full-access' as const] } }
        : adapter
    )
    const { send } = setup({}, {}, async () => listed)
    expect(await value('Provider')).toBe('Cursor')
    expect(screen.getByText('Codex allows no permission mode that chat can use.')).toBeInTheDocument()
    expect(await send('Hello')).toMatchObject({ provider: 'cursor' })
  })

  it('cannot send without a login, and says how to sign in', async () => {
    const { api, user } = setup({})
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Claude: Run the claude login.')
    await user.type(screen.getByLabelText('Message'), 'Hello{Enter}')
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(api.send).not.toHaveBeenCalled()

    api.options.mockResolvedValue(vendors({ cursor: 'ready' }))
    await user.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.type(screen.getByLabelText('Message'), '{Enter}')
    expect(api.send).toHaveBeenCalledWith(expect.objectContaining({ provider: 'cursor' }))
  })

  it('leaves the login check to the host when the vendors could not be asked', async () => {
    const { api, send } = setup({ claude: 'ready' }, { lastChoice: { provider: 'codex', model: 'gpt' } })
    api.options.mockResolvedValue([])
    await screen.findByRole('combobox', { name: 'Provider' })
    api.options.mockRejectedValueOnce(new Error('Host stopped'))
    fireEvent.click(screen.getByText('More model options'))
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByText('The models could not be loaded.')).toBeInTheDocument()
    expect(await send('Hello')).toMatchObject({ provider: 'claude' })
  })

  it('sends the chosen model, effort and speed, and keeps the transcript when the provider changes', async () => {
    const { api, pick, send, emit } = setup({ claude: 'ready', codex: 'ready' })
    await pick('Model', 'Opus')
    await pick('Effort', 'high')
    await pick('Speed', 'Fast')
    const first = await send('Build it')
    const chatId = first?.chatId ?? ''
    expect(first).toEqual({ ...COMMON, chatId, prompt: 'Build it', provider: 'claude', model: 'opus', effort: 'high', serviceTier: 'fast' })
    emit(chatId, { type: 'session.started', sessionId: 'a', provider: 'claude', cwd: '/tmp' })
    emit(chatId, { type: 'text', sessionId: 'a', text: 'Built.' })
    emit(chatId, { type: 'context-usage', sessionId: 'a', usedTokens: 50_000, maxTokens: 200_000 })
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    expect(screen.getByText('Context: 50k of 200k tokens (25%)')).toBeInTheDocument()

    await pick('Provider', 'Codex')
    await pick('Model', 'GPT')
    expect(await send('Test it')).toEqual({ ...COMMON, chatId, prompt: 'Test it', provider: 'codex', model: 'gpt', effort: 'medium' })
    expect(api.send).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('log')).toHaveTextContent(/Build it.*Built\..*Test it/)
    emit(chatId, { type: 'session.started', sessionId: 'b', provider: 'codex', cwd: '/tmp' })
    expect(screen.queryByText(/^Context:/)).not.toBeInTheDocument()
  })

  it('does not move a thread to another vendor when its own is signed out', async () => {
    const { api, user, send, emit } = setup({ claude: 'ready', codex: 'ready' })
    await screen.findByRole('combobox', { name: 'Provider' })
    const { chatId = '' } = (await send('Build it')) ?? {}
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    api.options.mockResolvedValue(vendors({ codex: 'ready' }))
    fireEvent.click(screen.getByText('More model options'))
    await user.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('choose another provider')
    await user.type(screen.getByLabelText('Message'), 'More{Enter}')
    expect(api.send).toHaveBeenCalledOnce()
  })

  it('remembers the last choice for new threads, and a project default comes first', async () => {
    const { user, open, pick, preferences } = setup({ claude: 'ready', codex: 'ready', cursor: 'ready' })
    await pick('Provider', 'Cursor')
    fireEvent.click(screen.getByText('More model options'))
    await user.click(screen.getByRole('checkbox', { name: 'Use for new threads in this project' }))
    await pick('Provider', 'Codex')
    await pick('Model', 'GPT')
    expect(preferences()).toEqual({
      lastChoice: { provider: 'codex', model: 'gpt', effort: 'medium' },
      projectChoices: { [ROOT]: { provider: 'cursor' } }
    })
    open('/tmp/two')
    expect(await value('Provider')).toBe('Codex')
    open(ROOT)
    expect(await value('Provider')).toBe('Cursor')
  })

  it('adds a model that the vendor does not list', async () => {
    const { user, send, preferences, pick } = setup({ claude: 'ready', cursor: 'ready' })
    fireEvent.click(await screen.findByText('More model options'))
    await user.type(screen.getByLabelText('Other Claude model ID'), 'claude-next')
    await user.type(screen.getByLabelText('Display name'), 'Next')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(preferences().customModels).toEqual([{ provider: 'claude', id: 'claude-next', label: 'Next' }])
    expect(await value('Model')).toBe('Next')
    expect(await send('Hello')).toMatchObject({ provider: 'claude', model: 'claude-next' })

    await user.click(screen.getByRole('button', { name: 'Remove this model' }))
    expect(await value('Model')).toBe('Set in Claude')
    // Cursor takes only the models it lists.
    await pick('Provider', 'Cursor')
    expect(screen.queryByRole('button', { name: 'Add' })).not.toBeInTheDocument()
  })

  it('starts one thread for each chosen model with the same prompt', async () => {
    const { api, user, pick, send, emit } = setup({ claude: 'ready', codex: 'ready' })
    await pick('Model', 'Opus')
    fireEvent.click(await screen.findByText('More model options'))
    await user.click(screen.getByRole('checkbox', { name: 'Claude Haiku' }))
    await user.click(screen.getByRole('checkbox', { name: 'Codex GPT' }))
    await send('Compare', 'Send to 3 threads')
    const sent = api.send.mock.calls.map(([request]) => request)
    expect(sent.map(({ prompt, model }) => [prompt, model])).toEqual([
      ['Compare', 'opus'],
      ['Compare', 'haiku'],
      ['Compare', 'gpt']
    ])
    expect(new Set(sent.map(({ chatId }) => chatId)).size).toBe(3)

    emit(sent[2]?.chatId ?? '', { type: 'text', sessionId: 'c', text: 'From GPT' })
    emit(sent[2]?.chatId ?? '', { type: 'session.ended', sessionId: 'c', reason: 'completed' })
    expect(screen.getByRole('log')).not.toHaveTextContent('From GPT')
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Claude Opus (running)',
      'Claude Haiku (running)',
      'Codex GPT'
    ])
    await user.click(screen.getByRole('tab', { name: 'Codex GPT' }))
    expect(screen.getByRole('log')).toHaveTextContent('CompareFrom GPT')
    // The other models were for that one message.
    expect(await send('Go on')).toMatchObject({ chatId: sent[2]?.chatId, model: 'gpt' })
  })

  it('goes on in a used thread when other models get the message too', async () => {
    const { api, user, send, emit } = setup({ claude: 'ready', codex: 'ready' })
    fireEvent.click(await screen.findByText('More model options'))
    const { chatId = '' } = (await send('Build it')) ?? {}
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    await user.click(screen.getByRole('checkbox', { name: 'Codex GPT' }))
    await send('Add tests', 'Send to 2 threads')
    const [, second, third] = api.send.mock.calls.map(([request]) => request)
    expect(api.send).toHaveBeenCalledTimes(3)
    expect(second).toMatchObject({ chatId, prompt: 'Add tests', provider: 'claude' })
    expect(third).toMatchObject({ prompt: 'Add tests', provider: 'codex' })
    expect(third?.chatId).not.toBe(chatId)
    expect(screen.getByRole('log')).toHaveTextContent('Build itAdd tests')
  })

  it('offers the permission modes of the picked provider, and falls back when it lacks the chosen one', async () => {
    const listed = vendors({ claude: 'ready', codex: 'ready' }).map((adapter) => {
      const other = adapter.provider === 'claude' ? ('full-access' as const) : ('auto' as const)
      return { ...adapter, capabilities: { ...adapter.capabilities, permissionModes: ['supervised' as const, other] } }
    })
    const { user, pick, send, emit } = setup({}, {}, async () => listed)
    await pick('Permissions for Claude', 'Full access')
    const first = await send('First')
    expect(first).toMatchObject({ provider: 'claude', permissionMode: 'full-access' })
    emit(first?.chatId ?? '', { type: 'session.ended', sessionId: 'a', reason: 'completed' })

    await pick('Provider', 'Codex')
    expect(screen.queryByRole('combobox', { name: 'Permissions for Claude' })).not.toBeInTheDocument()
    expect(await value('Permissions for Codex')).toBe('Supervised')
    await user.click(screen.getByRole('combobox', { name: 'Permissions for Codex' }))
    expect(screen.getByRole('option', { name: 'Auto' })).toBeInTheDocument()
    await user.click(screen.getByRole('option', { name: 'Supervised' }))
    expect(await send('Second')).toMatchObject({ provider: 'codex', permissionMode: 'supervised' })
  })

  it('keeps the mode, requests and citations of each thread apart, and announces the others', async () => {
    const listed = vendors({ claude: 'ready', codex: 'ready' }).map((adapter) => ({
      ...adapter,
      capabilities: { ...adapter.capabilities, permissionModes: ['supervised' as const, 'full-access' as const] }
    }))
    const { api, user, pick, send, emit } = setup({}, {}, async () => listed)
    await pick('Permissions for Claude', 'Full access')
    fireEvent.click(screen.getByText('More model options'))
    await user.click(screen.getByRole('checkbox', { name: 'Codex GPT' }))
    await send('Plan it', 'Send to 2 threads')
    const [first, second] = api.send.mock.calls.map(([request]) => request)
    expect(first).toMatchObject({ provider: 'claude', permissionMode: 'full-access' })
    // Full access was chosen for Claude only.
    expect(second).toMatchObject({ provider: 'codex', permissionMode: 'supervised' })

    emit(first?.chatId ?? '', { type: 'plan', sessionId: 'a', explanation: 'The plan', steps: [] })
    await user.click(screen.getByRole('button', { name: 'Cite' }))
    emit(second?.chatId ?? '', { type: 'permission', sessionId: 'b', requestId: 'p1', tool: 'Run', detail: 'ls' })
    expect(screen.queryByRole('region', { name: 'Permission request' })).not.toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Chat status' })).toHaveTextContent('Thread 2: Approval needed.')

    await user.click(screen.getByRole('tab', { name: /^Codex GPT/ }))
    expect(screen.queryByRole('list', { name: 'Cited in your message' })).not.toBeInTheDocument()
    expect(await value('Permissions for Codex')).toBe('Supervised')
    await user.type(screen.getByLabelText('Message'), 'Not this{Enter}')
    expect(api.answer).toHaveBeenLastCalledWith({
      chatId: second?.chatId,
      requestId: 'p1',
      decision: 'deny',
      feedback: 'Not this'
    })
  })

  it('goes on with the picked provider after a usage limit', async () => {
    const listed = vendors({ claude: 'ready', codex: 'ready' }).map((adapter) => ({
      ...adapter,
      capabilities: { ...adapter.capabilities, resume: true }
    }))
    const { api, user, pick, send, emit } = setup({}, {}, async () => listed)
    await screen.findByRole('combobox', { name: 'Provider' })
    const { chatId = '' } = (await send('Work')) ?? {}
    emit(chatId, { type: 'text', sessionId: 'a', text: 'Half' })
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'error', error: 'Limit', usagePause: { resetsAt: null } })
    await pick('Provider', 'Codex')
    await pick('Model', 'GPT')
    await user.click(screen.getByRole('button', { name: 'Resume' }))
    expect(api.send).toHaveBeenLastCalledWith({
      ...COMMON,
      chatId,
      prompt: 'Continue where you stopped.',
      original: 'Work',
      provider: 'codex',
      model: 'gpt',
      effort: 'medium'
    })
  })

  it('retries with the choice that the picker shows after the failed model was removed', async () => {
    const custom = { provider: 'claude' as const, id: 'claude-wrong', label: 'Wrong' }
    const { api, user, pick, send, emit } = setup({ claude: 'ready' }, { customModels: [custom] })
    await pick('Model', 'Wrong')
    const { chatId = '', model } = (await send('Work')) ?? {}
    expect(model).toBe('claude-wrong')
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'error', error: 'No such model' })
    fireEvent.click(screen.getByText('More model options'))
    await user.click(screen.getByRole('button', { name: 'Remove this model' }))
    expect(await value('Model')).toBe('Set in Claude')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(api.send).toHaveBeenCalledTimes(2)
    expect(api.send).toHaveBeenLastCalledWith({ ...COMMON, chatId, prompt: 'Work', provider: 'claude' })
  })

  it('retries without a model that the vendor no longer lists', async () => {
    let listed = vendors({ claude: 'ready' })
    const { api, user, pick, send, emit } = setup({}, {}, async () => listed)
    await pick('Model', 'Haiku')
    const { chatId = '' } = (await send('Work')) ?? {}
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'error', error: 'No such model' })
    listed = listed.map((adapter) => ({
      ...adapter,
      capabilities: { ...adapter.capabilities, models: adapter.capabilities.models.filter(({ id }) => id !== 'haiku') }
    }))
    fireEvent.click(screen.getByText('More model options'))
    await user.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(async () => expect(await value('Model')).toBe('Set in Claude'))
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(api.send).toHaveBeenLastCalledWith({ ...COMMON, chatId, prompt: 'Work', provider: 'claude' })
  })

  it('shows the usage limits of the model, and asks again after a turn', async () => {
    const { api, pick, send, emit } = setup({ claude: 'ready', codex: 'ready' })
    api.limits.mockResolvedValue([{ label: '5 hours', usedPercent: 41.6, windowMinutes: 300, resetsAt: null }])
    await pick('Model', 'Opus')
    expect(await screen.findByText('5 hours: 42% used')).toBeInTheDocument()
    expect(api.limits).toHaveBeenLastCalledWith({ provider: 'claude', model: 'opus' })
    const { chatId = '' } = (await send('Work')) ?? {}
    const asked = api.limits.mock.calls.length
    emit(chatId, { type: 'session.ended', sessionId: 'a', reason: 'completed' })
    await waitFor(() => expect(api.limits).toHaveBeenCalledTimes(asked + 1))
    // Codex does not report limits here.
    await pick('Provider', 'Codex')
    expect(screen.queryByText('5 hours: 42% used')).not.toBeInTheDocument()
    expect(api.limits).toHaveBeenCalledTimes(asked + 1)
  })

  it('changes the effort with the keys that the user set', async () => {
    const { pick, preferences } = setup({ claude: 'ready' })
    await pick('Model', 'Opus')
    const up = { key: 'ArrowUp', ctrlKey: true, shiftKey: true }
    fireEvent.keyDown(window, up)
    expect(await value('Effort')).toBe('Default')

    const increase = screen.getByLabelText('Increase effort shortcut')
    fireEvent.keyDown(increase, { key: 'k', ctrlKey: true })
    expect(increase).toHaveValue('')
    fireEvent.keyDown(increase, up)
    expect(increase).toHaveValue('Ctrl+Shift+ArrowUp')
    fireEvent.keyDown(screen.getByLabelText('Decrease effort shortcut'), { ...up, key: 'ArrowDown' })
    // Recording a key does not use it.
    expect(await value('Effort')).toBe('Default')

    // Claude does not say which level its default is, so a step could go the wrong way.
    const hint = 'Choose an effort to change it with the shortcuts.'
    fireEvent.keyDown(window, up)
    expect(await value('Effort')).toBe('Default')
    expect(screen.getByText(hint)).toBeInTheDocument()
    await pick('Effort', 'low')
    expect(screen.queryByText(hint)).not.toBeInTheDocument()
    fireEvent.keyDown(window, up)
    expect(await value('Effort')).toBe('high')
    fireEvent.keyDown(window, { ...up, key: 'ArrowDown' })
    expect(await value('Effort')).toBe('low')
    fireEvent.keyDown(increase, { key: 'Backspace' })
    expect(preferences().effortKeys).toEqual({ decrease: 'Ctrl+Shift+ArrowDown' })
  })
})

describe('stepEffort and shortcutOf', () => {
  it('stop at the ends, and take only combinations with a modifier', () => {
    const model = { id: 'm', label: 'M', efforts: ['low', 'high'] }
    expect(stepEffort({ provider: 'claude', effort: 'high' }, model, 1)).toBeNull()
    expect(stepEffort({ provider: 'claude', effort: 'low' }, model, -1)).toBeNull()
    expect(stepEffort({ provider: 'claude' }, { id: 'm', label: 'M' }, 1)).toBeNull()
    // Without a chosen level, a step starts from the default when the vendor reports it.
    const all = { ...model, efforts: ['low', 'medium', 'high', 'max'] }
    expect(stepEffort({ provider: 'codex' }, { ...all, defaultEffort: 'high' }, 1)?.effort).toBe('max')
    expect(stepEffort({ provider: 'claude' }, all, 1)).toBeNull()
    expect(stepEffort({ provider: 'claude' }, all, -1)).toBeNull()
    const none = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }
    expect(shortcutOf({ ...none, key: 'e' })).toBeNull()
    expect(shortcutOf({ ...none, key: 'Control', ctrlKey: true })).toBeNull()
    expect(shortcutOf({ ...none, key: 'v', metaKey: true })).toBeNull()
    expect(shortcutOf({ ...none, key: 'e', altKey: true })).toBe('Alt+E')
  })
})
