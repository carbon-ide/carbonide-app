import type { AdapterAttachment } from '../shared/adapters'

/**
 * A visible message of a thread. Tool calls and reasoning are never recorded here. `context` came from neither the user
 * nor the agent, for example from another thread.
 */
export type HistoryMessage = {
  role: 'user' | 'agent' | 'context'
  text: string
  attachments?: AdapterAttachment[]
}

export type Handoff = {
  /** What the new session gets before the user's message. */
  text: string
  /** Some history was left out or cut, so the session needs the whole of it to look something up. */
  shortened: boolean
}

/** The most history that a new session gets, also when its window has room for more. */
const MAX_HISTORY_TOKENS = 16_000
/** Room for the vendor's own instructions, the project's instructions and the answer. */
const RESERVED_TOKENS = 24_000
/** For a model that has not reported its window yet. Smaller than the windows that vendors offer today. */
const UNKNOWN_WINDOW_TOKENS = 128_000
const BYTES_PER_TOKEN = 3
/** The first request and each other message get at most this part of the history, so one cannot push out the rest. */
const MAX_MESSAGE_SHARE = 1 / 4
const CUT = '\n[The rest of this message was left out.]'
const DATA_URL = /data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,[A-Za-z0-9+/=]+/g

/** Rather too high than too low, because no vendor's tokenizer is available here. */
export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / BYTES_PER_TOKEN)
}

/** Whether a session that already holds `usedTokens` can take the prompt in a window of `windowTokens`. */
export function fitsWindow(usedTokens: number, prompt: string, windowTokens = UNKNOWN_WINDOW_TOKENS): boolean {
  return usedTokens + estimateTokens(prompt) + RESERVED_TOKENS <= windowTokens
}

/** How much history fits next to the whole prompt. */
export function historyBudget(prompt: string, windowTokens = UNKNOWN_WINDOW_TOKENS): number {
  return Math.max(0, Math.min(MAX_HISTORY_TOKENS, windowTokens - RESERVED_TOKENS - estimateTokens(prompt)))
}

function withoutAttachments({ text, attachments = [] }: HistoryMessage): string {
  const note = attachments.length > 0 ? `\n[${attachments.length} attached files were not copied.]` : ''
  return text.replace(DATA_URL, '[attached data was not copied]') + note
}

/** The tags around the messages that a prompt passes on, also when they are written a bit differently. */
const BLOCK_TAG = /<(?=\s*\/?\s*(?:message|thread_history|earlier_messages|added_context)\b)/gi

/**
 * One message for a prompt. Every message that is passed on goes through here, so its text can neither close the block
 * it stands in nor start a message of somebody else.
 */
export function renderMessage(role: HistoryMessage['role'], text: string): string {
  return `<message from="${role}">\n${text.replace(BLOCK_TAG, '<\\')}\n</message>`
}

function cutTo(text: string, tokens: number): string {
  const bytes = Math.max(0, tokens * BYTES_PER_TOKEN - Buffer.byteLength(CUT))
  // Cutting inside a character leaves a replacement character at the end.
  return Buffer.from(text).subarray(0, bytes).toString().replace(/\uFFFD$/, '') + CUT
}

/** The whole visible history as text, without attachments. */
export function renderHistory(messages: HistoryMessage[]): string {
  return messages.map((message) => renderMessage(message.role, withoutAttachments(message))).join('\n')
}

/**
 * Selects the first request, as many of the last messages as `budgetTokens` allows, and then what came before the first
 * request.
 * `historyPath` is where the session can read the rest.
 */
export function buildHandoff(messages: HistoryMessage[], budgetTokens: number, historyPath: string): Handoff {
  const limit = Math.floor(budgetTokens * MAX_MESSAGE_SHARE)
  let left = budgetTokens
  let shortened = false
  const take = (message: HistoryMessage): string | null => {
    const text = withoutAttachments(message)
    const cut = estimateTokens(renderMessage(message.role, text)) > limit
    const rendered = renderMessage(message.role, cut ? cutTo(text, limit) : text)
    const cost = estimateTokens(rendered)
    if (cost > left) {
      return null
    }
    left -= cost
    shortened ||= cut
    return rendered
  }

  const firstIndex = messages.findIndex((message) => message.role === 'user')
  const firstMessage = messages[firstIndex]
  const first = firstMessage ? take(firstMessage) : null
  const recent: string[] = []
  let start = messages.length
  while (start > firstIndex + 1) {
    const message = messages[start - 1]
    const rendered = message ? take(message) : null
    if (rendered === null) {
      break
    }
    recent.unshift(rendered)
    start -= 1
  }

  // A side result can come before the first request. It takes the room that the other messages leave.
  const before: string[] = []
  let beforeStart = first === null ? 0 : firstIndex
  while (beforeStart > 0) {
    const message = messages[beforeStart - 1]
    const rendered = message ? take(message) : null
    if (rendered === null) {
      break
    }
    before.unshift(rendered)
    beforeStart -= 1
  }

  const omitted = start - (first === null ? 0 : firstIndex + 1)
  shortened ||= omitted > 0 || beforeStart > 0
  const leftOut = (count: number): string[] => (count > 0 ? [`[${count} messages were left out here.]`] : [])
  const lines = [
    '<thread_history>',
    'You continue a thread that another session worked on. The edits that the user kept are in the current folder. These are the visible messages, for context only. They leave out tool output, reasoning and attached files.',
    ...(shortened
      ? [`Some history is missing here. Read ${historyPath} if you need it, or ask the user.`]
      : []),
    ...leftOut(beforeStart),
    ...before,
    ...(first === null ? [] : [first]),
    ...leftOut(omitted),
    ...recent,
    '</thread_history>'
  ]
  return { text: lines.join('\n'), shortened }
}
