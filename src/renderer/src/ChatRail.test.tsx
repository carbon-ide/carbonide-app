import { act, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { ChatResult } from '../../shared/chat'
import { EMPTY_THREAD_STORE } from '../../shared/threads'
import { lines, setupRail as setup } from './threads/rail.fixture'

describe('the chat rail', () => {
  it('sends a turn, shows the text as it streams, and can send again when it ends', async () => {
    const { api, send, emit } = await setup()
    const chatId = await send('Explain the Pages node')
    expect(api.send).toHaveBeenCalledWith({ chatId, root: '/tmp/one', prompt: 'Explain the Pages node', model: null })
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument()

    emit(chatId, { type: 'text', text: 'It lists ' })
    emit(chatId, { type: 'text', text: 'the routes.' })
    expect(lines()).toEqual(['Explain the Pages node', 'It lists the routes.'])
    emit(chatId, { type: 'tool', name: 'Read', target: 'app/page.tsx' })
    emit(chatId, { type: 'text', text: 'Next.' })
    expect(lines()).toEqual(['Explain the Pages node', 'It lists the routes.', 'Next.'])

    emit(chatId, { type: 'session.ended', reason: 'completed' })
    expect(await send('And API?')).toBe(chatId)
  })

  it('stops the turn and waits for it to end', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    await user.click(screen.getByRole('button', { name: 'Stop turn' }))
    expect(api.stop).toHaveBeenCalledWith(chatId)
    expect(screen.getByRole('button', { name: 'Stopping' })).toBeDisabled()
    emit(chatId, { type: 'session.ended', reason: 'cancelled' })
    expect(lines()).toEqual(['Work', 'Stopped.'])
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
  })

  it('answers a permission request and a question', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'npm test' })
    const permission = screen.getByRole('region', { name: 'Permission request' })
    expect(permission).toHaveTextContent('npm test')
    await user.click(within(permission).getByRole('button', { name: 'Allow' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'p1', decision: 'allow' })
    expect(permission).not.toBeInTheDocument()

    emit(chatId, { type: 'question', requestId: 'q1', prompt: 'Which file?', secret: true })
    await user.type(screen.getByLabelText('Your answer'), 'a.ts')
    expect(screen.getByLabelText('Your answer')).toHaveAttribute('type', 'password')
    await user.click(screen.getByRole('button', { name: 'Answer' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'q1', answer: 'a.ts' })

    emit(chatId, { type: 'permission', requestId: 'p2', tool: 'Bash', detail: 'ls' })
    emit(chatId, { type: 'request.resolved', requestId: 'p2' })
    expect(screen.queryByRole('region', { name: 'Permission request' })).not.toBeInTheDocument()
  })

  it('keeps a request until its answer is accepted, and sends one answer at a time', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    let settle: ((result: ChatResult) => void) | undefined
    api.answer.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve
      })
    )
    emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'npm test' })
    const allow = screen.getByRole('button', { name: 'Allow' })
    await user.click(allow)
    await user.click(allow)
    expect(api.answer).toHaveBeenCalledOnce()
    await act(async () => settle?.({ ok: false, error: 'The agent is still starting.' }))
    expect(lines()).toContain('The agent is still starting.')

    await user.click(allow)
    expect(api.answer).toHaveBeenCalledTimes(2)
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'p1', decision: 'allow' })
    expect(allow).not.toBeInTheDocument()
  })

  it('disables a request card, and nothing else, until the host replies to its answer', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    let settle: ((result: ChatResult) => void) | undefined
    api.answer.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve
      })
    )
    emit(chatId, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'npm test' })
    const first = within(screen.getByRole('region', { name: 'Permission request' }))
    emit(chatId, { type: 'question', requestId: 'q1', prompt: 'Which file?', optional: true })
    const second = within(screen.getByRole('region', { name: 'Question from the agent' }))
    await user.click(first.getByRole('button', { name: 'Allow' }))
    expect(first.getByRole('button', { name: 'Allow' })).toBeDisabled()
    expect(first.getByRole('button', { name: 'Deny' })).toBeDisabled()
    expect(second.getByRole('button', { name: 'Answer' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Stop turn' })).toBeEnabled()

    await act(async () => settle?.({ ok: false, error: 'The agent is still starting.' }))
    expect(first.getByRole('button', { name: 'Allow' })).toBeEnabled()
    await user.click(first.getByRole('button', { name: 'Deny' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'p1', decision: 'deny' })
    expect(screen.queryByRole('region', { name: 'Permission request' })).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Question from the agent' })).toBeInTheDocument()
  })

  it.each([true, false])('enables a question again when its answer fails (several choices: %s)', async (multiSelect) => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    let fail: ((error: Error) => void) | undefined
    api.answer.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject
      })
    )
    const options = ['Unit', 'E2E'].map((label) => ({ label, description: '' }))
    emit(chatId, { type: 'question', requestId: 'q1', prompt: 'Which checks?', options, multiSelect })
    const field = screen.getByLabelText('Your answer')
    const controls = [
      ...screen.getAllByRole(multiSelect ? 'checkbox' : 'button', { name: /Unit|E2E/ }),
      field,
      screen.getByRole('button', { name: 'Answer' })
    ]
    expect(controls).toHaveLength(4)
    await user.type(field, 'Types{Enter}')
    for (const control of controls) {
      expect(control).toBeDisabled()
    }

    await act(async () => fail?.(new Error('The host stopped')))
    expect(lines()).toContain('The host did not answer.')
    for (const control of controls) {
      expect(control).toBeEnabled()
    }
    expect(field).toHaveValue('Types')
  })

  it('collects several choices before it answers, and sends a single choice at once', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    const options = ['Unit', 'E2E', 'Lint'].map((label) => ({ label, description: '' }))
    emit(chatId, { type: 'question', requestId: 'q1', prompt: 'Which checks?', options, multiSelect: true })
    expect(screen.getByRole('button', { name: 'Answer' })).toBeDisabled()
    for (const name of ['Lint', 'E2E', 'Unit', 'E2E']) {
      await user.click(screen.getByRole('checkbox', { name }))
    }
    await user.type(screen.getByLabelText('Your answer'), 'Types')
    expect(api.answer).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Answer' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'q1', answer: 'Unit, Lint, Types' })

    emit(chatId, { type: 'question', requestId: 'q2', prompt: 'Which one?', options, multiSelect: false })
    await user.click(screen.getByRole('button', { name: 'E2E' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'q2', answer: 'E2E' })
  })

  it('takes an empty answer only for an optional question', async () => {
    const { api, user, send, emit } = await setup()
    const chatId = await send('Work')
    emit(chatId, { type: 'question', requestId: 'q1', prompt: 'Name' })
    expect(screen.getByRole('button', { name: 'Answer' })).toBeDisabled()
    emit(chatId, { type: 'request.resolved', requestId: 'q1' })
    emit(chatId, { type: 'question', requestId: 'q2', prompt: 'Note', optional: true })
    await user.click(screen.getByRole('button', { name: 'Answer' }))
    expect(api.answer).toHaveBeenLastCalledWith({ chatId, requestId: 'q2', answer: '' })
  })

  it('shows a plan written as text as a message of its own, and no progress updates', async () => {
    const { send, emit } = await setup()
    const chatId = await send('Plan it')
    emit(chatId, { type: 'text', text: 'Here is the plan.' })
    emit(chatId, { type: 'plan', explanation: '1. Edit a.ts', steps: [] })
    emit(chatId, { type: 'text', text: 'Shall I start?' })
    emit(chatId, { type: 'plan', explanation: 'Working', steps: [{ step: 'Edit a.ts', status: 'in-progress' }] })
    expect(lines()).toEqual(['Plan it', 'Here is the plan.', '1. Edit a.ts', 'Shall I start?'])
  })

  it('shows why a turn was refused or failed', async () => {
    const { api, send, emit } = await setup()
    api.send.mockResolvedValueOnce({ ok: false, error: 'No agent is ready.' })
    const chatId = await send('Work')
    expect(await screen.findByText('No agent is ready.')).toBeInTheDocument()
    await send('Again')
    emit(chatId, { type: 'session.ended', reason: 'error', error: 'Model overloaded' })
    expect(lines().at(-1)).toBe('Model overloaded')
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
  })

  it('ignores the events and the refusal of the previous project after a switch', async () => {
    const { api, open, send, emit } = await setup()
    let refuse: ((result: ChatResult) => void) | undefined
    api.send.mockReturnValueOnce(
      new Promise((resolve) => {
        refuse = resolve
      })
    )
    const first = await send('Work')
    emit(first, { type: 'text', text: 'Old answer' })
    await open('/tmp/two')
    expect(api.stop).toHaveBeenCalledExactlyOnceWith(first)
    expect(lines()).toEqual([])
    emit(first, { type: 'text', text: 'Late answer' })
    emit(first, { type: 'permission', requestId: 'p1', tool: 'Bash', detail: 'ls' })
    await act(async () => refuse?.({ ok: false, error: 'Too late' }))
    expect(lines()).toEqual([])

    const second = await send('Hello')
    expect(second).not.toBe(first)
    emit(first, { type: 'session.ended', reason: 'cancelled' })
    expect(lines()).toEqual(['Hello'])
    expect(screen.getByRole('button', { name: 'Stop turn' })).toBeInTheDocument()

    // The first project still has its thread, and its stopped turn adds nothing to it.
    await open('/tmp/one')
    emit(first, { type: 'text', text: 'Late answer' })
    emit(first, { type: 'session.ended', reason: 'cancelled' })
    expect(lines()).toEqual(['Work', 'Old answer', 'Stopped, because the project was closed.'])
  })

  it('reads the threads again when the host forgot them, because the same path can lead to another folder', async () => {
    const { api, store, send, emit, release } = await setup()
    const first = await send('Work')
    emit(first, { type: 'session.ended', reason: 'completed' })
    await release('another-chat')
    expect(lines()).toEqual(['Work'])
    store.load.mockResolvedValueOnce({ key: 'other', store: EMPTY_THREAD_STORE, notices: [], writable: true })
    await release(first)
    expect(store.saved['/tmp/one']?.threads[0]?.items).toHaveLength(1)
    expect(lines()).toEqual([])
    expect(await send('Hello')).not.toBe(first)
    expect(api.send).toHaveBeenLastCalledWith(expect.objectContaining({ root: '/tmp/one', prompt: 'Hello' }))
    expect(lines()).toEqual(['Hello'])
  })

  it('takes no message while no project is open', async () => {
    await setup(null)
    expect(screen.getByLabelText('Message')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  })
})
