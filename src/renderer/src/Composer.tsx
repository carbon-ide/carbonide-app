import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactElement
} from 'react'
import { PERMISSION_MODES } from '../../shared/adapters'
import {
  LARGE_PASTE_BYTES,
  MESSAGE_LIMIT,
  attachmentsProblem,
  fileProblem,
  mediaKind,
  type ChatFile,
  type FilesApi,
  type FilesResult
} from '../../shared/chat'
import { DEFAULT_CHAT_SETTINGS, type ChatSettings } from '../../shared/ipc'
import { permissionModeOptions,type Chat, type FollowUp } from './chat'
import { ChatQueue } from './ChatQueue'
import { describeContext, describeUsage, menuOptions, triggerAt, typedCommand, type MenuOption } from './composerMenu'
import {
  EMPTY_DRAFT,
  chipProblem,
  draftModel,
  draftProblem,
  isEmptyDraft,
  readStash,
  threadChip,
  toMessage,
  toReply,
  withChip,
  withCitations,
  writeStash,
  type Draft,
  type StashedDraft
} from './draft'
import { LIVE_MARKDOWN_LIMIT, markdownParts } from './liveMarkdown'
import type { ModelChoices } from './modelChoice'
import { Button, IconButton, Select, dialogJustClosed } from './ui'
import { FileIcon, FolderIcon, PlusIcon, XCircleIcon } from './ui/icons/Icon'

/**
 * A single full path. A network path is left out, because only looking at it can send a login to that server. Windows
 * takes both slashes for one.
 */
const ONE_PATH = /^(?:~?\/(?![\\/])|[A-Za-z]:[\\/])[^\n]*$/

type Selection = { start: number; end: number }

/** Where a selection is after the text was edited, or null when the edit touched it. */
function movedSelection(before: string, after: string, { start, end }: Selection): Selection | null {
  if (after.startsWith(before.slice(0, end))) {
    return { start, end }
  }
  const moved = after.length - before.length
  return start + moved >= 0 && after.endsWith(before.slice(start)) ? { start: start + moved, end: end + moved } : null
}

const TEXT_INPUT =
  'textarea, select, [contenteditable]:not([contenteditable="false"]), input:not([type="checkbox"]):not([type="radio"]):not([type="button"])'

/** Escape stops the turn, unless it could mean something else where the focus is. */
function useEscapeToStop(running: boolean, stop: () => void): void {
  useEffect(() => {
    if (!running) {
      return
    }
    const onKey = (event: globalThis.KeyboardEvent): void => {
      const typing = document.activeElement?.closest(TEXT_INPUT)
      const forDialog = document.querySelector('[aria-modal="true"]') !== null || dialogJustClosed()
      // A held key repeats, also after it closed a dialog.
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented || typing || forDialog) {
        return
      }
      event.preventDefault()
      stop()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [running, stop])
}

export type ComposerProps = {
  chat: Chat
  enabled: boolean
  files?: FilesApi
  settings?: ChatSettings
  models?: ModelChoices
  onPreview?: (path: string) => void
}

export function Composer({
  chat,
  enabled,
  files: filesApi,
  settings = DEFAULT_CHAT_SETTINGS,
  models,
  onPreview
}: ComposerProps): ReactElement {
  const { state, root, incoming, takeIncoming, loadCatalog, loadAgents, agent, mode, citations } = chat
  const { status, suggestion, asks, answering } = state
  /** A typed message declines this request and says what to do instead. */
  const approval = status === 'running' ? asks.find((ask) => ask.type === 'permission') : undefined
  const declining = approval !== undefined && answering.includes(approval.requestId)
  useEscapeToStop(status === 'running', chat.stop)
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)
  const [caret, setCaret] = useState(0)
  const [problem, setProblem] = useState<string | null>(null)
  /** Files that are still being read. A message sent now would leave them out. */
  const [reading, setReading] = useState(0)
  const [recalled, setRecalled] = useState<{ index: number; original: Draft } | null>(null)
  const [stash, setStash] = useState<StashedDraft[]>([])
  const [stashOpen, setStashOpen] = useState(false)
  const [activeOption, setActiveOption] = useState(0)
  /** Where the picker was closed with Escape, so it stays closed for that word. */
  const [dismissed, setDismissed] = useState<number | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const backdrop = useRef<HTMLDivElement>(null)
  /** Where the caret goes after a change that was not typed. */
  const nextCaret = useRef<number | null>(null)
  const latest = useRef(draft)
  latest.current = draft
  const openRoot = useRef(root)
  openRoot.current = root
  const inputId = useId()
  const menuId = useId()

  useEffect(() => {
    setStash(readStash(root))
    setStashOpen(false)
    // Files and chips were chosen for the agent of the project that was open.
    setDraft((current) =>
      current.files.length + current.chips.length > 0 ? { ...current, files: [], chips: [] } : current
    )
    setRecalled(null)
  }, [root])

  useEffect(() => {
    if (incoming.length > 0) {
      setDraft((current) => incoming.filter((chip) => chipProblem(chip) === null).reduce(withChip, current))
      const refused = incoming.map(chipProblem).find((reason) => reason !== null)
      if (refused) {
        setProblem(refused)
      }
      takeIncoming()
      input.current?.focus()
    }
  }, [incoming, takeIncoming])

  useLayoutEffect(() => {
    if (nextCaret.current !== null) {
      input.current?.setSelectionRange(nextCaret.current, nextCaret.current)
      setCaret(nextCaret.current)
      nextCaret.current = null
    }
  }, [draft])

  const found = enabled ? triggerAt(draft.text, caret) : null
  const trigger = found && found.start !== dismissed ? found : null
  const kind = trigger?.kind ?? null
  const query = trigger?.query
  const { earlier, agents, catalog } = chat
  const provider = models?.choice?.provider
  const takesGoal = chat.takesGoal(draft)
  const options = useMemo(
    () =>
      menuOptions(
        kind === null ? null : { kind, query: query ?? '', start: 0 },
        { state, root, earlier, agents, catalog },
        provider,
        takesGoal
      ),
    [agents, catalog, earlier, kind, provider, query, root, state, takesGoal]
  )
  const active = options[Math.min(activeOption, options.length - 1)]
  useEffect(() => setActiveOption(0), [kind, query])
  useEffect(() => {
    if (found === null) {
      setDismissed(null)
    }
  }, [found === null])

  useEffect(() => {
    if (kind === '@' || kind === '$') {
      loadCatalog()
    }
    if (kind === '@') {
      loadAgents()
    }
  }, [kind, loadAgents, loadCatalog])

  const replaceDraft = (next: Draft): void => {
    nextCaret.current = next.text.length
    setDraft(next)
    setProblem(null)
  }

  /** `pasted` is the message and its selection at the time of the paste, when the text comes later than that. */
  const insertText = (text: string, pasted?: Selection & { value: string }): void => {
    const caret = input.current?.selectionStart ?? latest.current.text.length
    const selected = { start: caret, end: input.current?.selectionEnd ?? caret }
    // When the user edited that very place, nothing is replaced and the text goes to the caret.
    const { start, end } = pasted
      ? (movedSelection(pasted.value, latest.current.text, pasted) ?? { start: caret, end: caret })
      : selected
    // A caret that the user moved away stays where it is in the message.
    nextCaret.current =
      caret < start ? caret : caret > end ? caret + text.length - (end - start) : start + text.length
    setRecalled(null)
    setDraft((current) => ({ ...current, text: current.text.slice(0, start) + text + current.text.slice(end) }))
  }

  const addFiles = (result: FilesResult): void => {
    const { files } = latest.current
    const accepted: ChatFile[] = []
    const problems = [...result.errors]
    for (const file of result.files) {
      if ([...files, ...accepted].some((other) => other.path === file.path)) {
        continue
      }
      const refused = attachmentsProblem([...files, ...accepted, file])
      if (refused) {
        problems.push(refused)
      } else {
        accepted.push(file)
      }
    }
    setProblem(problems.length > 0 ? [...new Set(problems)].join(' ') : null)
    if (accepted.length > 0) {
      latest.current = { ...latest.current, files: [...files, ...accepted] }
      setDraft((current) => ({ ...current, files: [...current.files, ...accepted] }))
    }
  }

  /** Changes the draft with what `read` found, unless another project was opened by then. */
  const reads = async (read: () => Promise<() => void>): Promise<void> => {
    const applyIfOpen = (apply: () => void): void => {
      if (openRoot.current === root) {
        apply()
      }
    }
    setReading((count) => count + 1)
    try {
      applyIfOpen(await read())
    } catch {
      applyIfOpen(() => setProblem('The files could not be read.'))
    } finally {
      setReading((count) => count - 1)
    }
  }

  const attach = (dropped: File[]): void => {
    if (!filesApi) {
      return
    }
    void reads(async () => {
      const onDisk = dropped.map(filesApi.pathFor).filter(Boolean)
      const results = onDisk.length > 0 ? [await filesApi.describe(onDisk)] : []
      for (const file of dropped.filter((entry) => !filesApi.pathFor(entry))) {
        const name = file.name || 'pasted-file'
        const refused = fileProblem({ kind: mediaKind(name) ?? 'file', name, size: file.size })
        results.push(
          refused
            ? { files: [], errors: [refused] }
            : await filesApi.save(name, new Uint8Array(await file.arrayBuffer()))
        )
      }
      const files = results.flatMap((result) => result.files)
      return () => addFiles({ files, errors: results.flatMap((result) => result.errors) })
    })
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (!filesApi) {
      return
    }
    const pasted = [...event.clipboardData.files]
    const text = event.clipboardData.getData('text/plain')
    // A spreadsheet copies its cells as text and also as a picture. The text is what the user means.
    if (pasted.length > 0 && (!text || pasted.some((file) => filesApi.pathFor(file)))) {
      event.preventDefault()
      attach(pasted)
      return
    }
    const { selectionStart, selectionEnd, value } = event.currentTarget
    const bytes = new TextEncoder().encode(text)
    if (
      bytes.byteLength >= LARGE_PASTE_BYTES ||
      value.length - (selectionEnd - selectionStart) + text.length > MESSAGE_LIMIT
    ) {
      event.preventDefault()
      void reads(async () => {
        const saved = await filesApi.save('pasted-text.txt', bytes)
        return () => addFiles(saved)
      })
      return
    }
    const path = text.trim()
    if (ONE_PATH.test(path)) {
      event.preventDefault()
      void reads(async () => {
        const result = await filesApi.describe([path]).catch((): FilesResult => ({ files: [], errors: [] }))
        const folder = result.files.filter((file) => file.kind === 'folder')
        return () =>
          folder.length > 0
            ? addFiles({ files: folder, errors: [] })
            : insertText(text, { value, start: selectionStart, end: selectionEnd })
      })
    }
  }

  const pasteInline = (): void => {
    void reads(async () => {
      const text = await navigator.clipboard.readText().catch(() => null)
      return () => (text === null ? setProblem('The clipboard could not be read.') : insertText(text))
    })
  }

  const pick = (what: 'files' | 'folder'): void => {
    if (filesApi) {
      void reads(async () => {
        const picked = await filesApi.pick(what)
        return () => addFiles(picked)
      })
    }
  }

  /** `rest` is the message after the command. Only a goal takes text, so any other text stays in the composer. */
  const runCommand = (typed: string, rest = ''): boolean => {
    const command = typedCommand(typed)
    if (!command) {
      return false
    }
    const { name, text } = command
    let next: Draft = { ...latest.current, text: rest || (name === 'goal' ? '' : text) }
    if (name === 'compact') {
      chat.compact()
    } else if (name === 'context') {
      chat.note(describeContext(chat, models))
    } else if (name === 'usage-limits') {
      chat.note(describeUsage(state, models?.limits))
    } else if (name === 'goal') {
      const { goal } = state
      if (text === 'clear') {
        chat.setGoal(null)
      } else if (goal && (text === 'pause' || text === 'resume')) {
        chat.setGoal(goal.objective, text === 'pause')
      } else if (text && text !== 'pause' && text !== 'resume') {
        next = chat.setGoal(text, undefined, latest.current) ? EMPTY_DRAFT : next
      } else {
        chat.note(goal ? `Goal: ${goal.objective}` : 'There is no goal. Write one after /goal.')
      }
    } else if (status !== 'idle') {
      chat.note('Wait for the current turn to finish, or stop it first.')
    } else {
      const thread = chat.clear(name === 'fork')
      if (name === 'fork' && thread) {
        next = withChip(next, threadChip(thread))
      }
    }
    setRecalled(null)
    replaceDraft(next)
    return true
  }

  const limitProblem = useMemo(
    () => draftProblem(withCitations(draft, citations), catalog.skills),
    [catalog.skills, citations, draft]
  )
  const empty = isEmptyDraft(draft)
  // While a turn runs, the message can wait in the queue until an agent is ready again.
  const blocked = (models?.blocked === true || mode === null) && status === 'idle'
  const ready = enabled && !blocked && !empty && reading === 0 && limitProblem === null
  const caution = enabled ? chat.cautionFor(draft) : null
  const named = draftModel(draft)
  /** The other models that get this message, without the one that the message itself names. */
  const others = (models?.extras ?? []).filter(
    (extra) => extra.provider !== named?.provider || extra.model !== named.id
  )

  const send = (followUp: FollowUp): void => {
    if (!ready || runCommand(draft.text)) {
      return
    }
    chat.sendToEach(draft, followUp, others)
    models?.setExtras([])
    setRecalled(null)
    replaceDraft(EMPTY_DRAFT)
  }

  /** What the send key and the first button do. */
  const submit = (): void => {
    if (!approval) {
      send(settings.followUp)
      return
    }
    if (!ready || declining || runCommand(draft.text)) {
      return
    }
    void chat.answer(approval, { decision: 'deny', feedback: toReply(draft, catalog.skills) }).then((ok) => {
      // What the user typed since then stays.
      if (ok && latest.current === draft) {
        setRecalled(null)
        replaceDraft(EMPTY_DRAFT)
      }
    })
  }

  const choose = (option: MenuOption): void => {
    const { text } = draft
    if (option.type === 'command') {
      const after = text.slice(caret)
      const word = /^\S*/.exec(after)?.[0] ?? ''
      // With the caret inside the command, the end of its word is not part of the message.
      const rest = option.command.startsWith(`${trigger?.query ?? ''}${word}`) ? after.slice(word.length) : after
      runCommand(`/${option.command}`, rest.trimStart())
      return
    }
    const start = trigger?.start ?? caret
    const inserted = option.type === 'insert' ? option.text : ''
    const next = { ...draft, text: text.slice(0, start) + inserted + text.slice(caret) }
    const refused = option.type === 'chip' ? chipProblem(option.chip) : null
    replaceDraft(option.type === 'chip' && !refused ? withChip(next, option.chip) : next)
    setProblem(refused)
    nextCaret.current = start + inserted.length
    input.current?.focus()
  }

  /** Goes to an earlier or later prompt. Going past the newest one brings the unsent draft back. */
  const recall = (step: -1 | 1): boolean => {
    const history = chat.history()
    const index = (recalled?.index ?? history.length) + step
    const original = recalled?.original ?? draft
    if (step === 1 && !recalled) {
      return false
    }
    const earlier = history[index]
    if (!earlier && index !== history.length) {
      return recalled !== null
    }
    setRecalled(earlier ? { index, original } : null)
    replaceDraft(earlier ?? original)
    return true
  }

  const saveStash = (next: StashedDraft[]): boolean => {
    if (!root || !writeStash(root, next)) {
      setProblem('The draft could not be stashed.')
      return false
    }
    setStash(next)
    setStashOpen((open) => open && next.length > 0)
    return true
  }

  const stashDraft = (): void => {
    if (saveStash([{ id: crypto.randomUUID(), draft }, ...stash])) {
      replaceDraft(EMPTY_DRAFT)
    }
  }

  const restore = (entry: StashedDraft): void => {
    const others = stash.filter((other) => other.id !== entry.id)
    // Text that is in the composer now takes the place of the restored draft.
    if (saveStash(empty ? others : [{ id: crypto.randomUUID(), draft }, ...others])) {
      replaceDraft(entry.draft)
      input.current?.focus()
    }
  }

  const opposite: FollowUp = settings.followUp === 'queue' ? 'steer' : 'queue'
  const suggested = status === 'idle' && draft.text === '' ? suggestion : null

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) {
      return
    }
    const { key, shiftKey } = event
    const mod = event.ctrlKey || event.metaKey
    const plain = !mod && !shiftKey && !event.altKey
    if (active && plain) {
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault()
        const step = key === 'ArrowDown' ? 1 : -1
        setActiveOption((Math.min(activeOption, options.length - 1) + step + options.length) % options.length)
        return
      }
      if (key === 'Enter' || key === 'Tab') {
        event.preventDefault()
        choose(active)
        return
      }
      if (key === 'Escape') {
        event.preventDefault()
        setDismissed(trigger?.start ?? null)
        return
      }
    }
    if (mod && shiftKey && key.toLowerCase() === 'v') {
      event.preventDefault()
      pasteInline()
      return
    }
    if (key === 'Enter') {
      const sendsOnEnter = settings.sendKey === 'enter'
      if (mod && (shiftKey || sendsOnEnter)) {
        event.preventDefault()
        send(opposite)
      } else if (sendsOnEnter ? !shiftKey : mod) {
        event.preventDefault()
        submit()
      }
      return
    }
    if (suggested && plain && (key === 'Tab' || key === 'ArrowRight')) {
      event.preventDefault()
      replaceDraft({ ...draft, text: suggested })
      return
    }
    const { selectionStart, selectionEnd } = event.currentTarget
    const atStart = selectionStart === 0 && selectionEnd === 0
    if (plain && ((key === 'ArrowUp' && (atStart || recalled)) || (key === 'ArrowDown' && recalled))) {
      if (recall(key === 'ArrowUp' ? -1 : 1)) {
        event.preventDefault()
      }
    }
  }

  const styled = settings.liveMarkdown && draft.text.length <= LIVE_MARKDOWN_LIMIT
  const parts = useMemo(() => (styled ? markdownParts(draft.text) : []), [draft.text, styled])
  const followUpLabel = settings.followUp === 'steer' && chat.canSteer(draft) ? 'Steer' : 'Queue'
  const threadCount = others.length === 1 ? '1 new thread' : `${others.length} new threads`
  const shownProblem = problem ?? limitProblem
  const placeholder = !enabled
    ? 'Open a project to chat'
    : approval
      ? 'Decline and say what to do instead'
      : (suggested ?? 'Ask anything')

  return (
    <>
      <ChatQueue chat={chat} />
      <form
        className="chat-composer"
        aria-label="Composer"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
        onDragOver={(event: DragEvent) => {
          if (enabled && event.dataTransfer.types.includes('Files')) {
            event.preventDefault()
          }
        }}
        onDrop={(event: DragEvent) => {
          if (event.dataTransfer.files.length > 0) {
            event.preventDefault()
            if (enabled) {
              attach([...event.dataTransfer.files])
            }
          }
        }}
      >
        {stashOpen ? (
          <ul className="chat-composer__stash" aria-label="Stashed drafts">
            {stash.map((entry) => (
              <li key={entry.id} className="chat-composer__stashed">
                <span className="chat-queue__text">{toMessage(entry.draft).prompt}</span>
                <Button size="small" kind="ghost" onClick={() => restore(entry)}>
                  Restore
                </Button>
                <Button
                  size="small"
                  kind="ghost"
                  onClick={() => saveStash(stash.filter((other) => other.id !== entry.id))}
                >
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {citations.length > 0 ? (
          <ul className="chat-rail__files" aria-label="Cited in your message">
            {citations.map((citation, index) => (
              <li key={citation}>
                <blockquote className="chat-rail__citation">{citation}</blockquote>
                <Button size="small" kind="ghost" aria-label="Remove citation" onClick={() => chat.uncite(index)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {draft.files.length + draft.chips.length > 0 ? (
          <ul className="chat-composer__chips" aria-label="Attached">
            {draft.files.map((file) => (
              <li key={file.path} className="chat-chip">
                {file.kind === 'folder' ? <FolderIcon size={12} /> : <FileIcon size={12} />}
                {file.kind === 'folder' || !onPreview ? (
                  <span className="chat-chip__label" title={file.path}>
                    {file.name}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="chat-chip__label chat-link"
                    title={file.path}
                    onClick={() => onPreview(file.path)}
                  >
                    {file.name}
                  </button>
                )}
                <IconButton
                  label={`Remove ${file.name}`}
                  onClick={() =>
                    setDraft((current) => ({
                      ...current,
                      files: current.files.filter((other) => other.path !== file.path)
                    }))
                  }
                >
                  <XCircleIcon size={12} />
                </IconButton>
              </li>
            ))}
            {draft.chips.map((chip) => (
              <li key={chip.id} className="chat-chip">
                <span className="chat-chip__label" title={chip.text}>
                  {chip.label}
                </span>
                <IconButton
                  label={`Remove ${chip.label}`}
                  onClick={() =>
                    setDraft((current) => ({
                      ...current,
                      chips: current.chips.filter((other) => other.id !== chip.id)
                    }))
                  }
                >
                  <XCircleIcon size={12} />
                </IconButton>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="chat-composer__field">
          {options.length > 0 ? (
            <ul id={menuId} className="chat-composer__menu" role="listbox" aria-label="Suggestions">
              {options.map((option, index) => (
                <li
                  key={option.key}
                  id={`${menuId}-${index}`}
                  ref={option === active ? (element) => element?.scrollIntoView?.({ block: 'nearest' }) : undefined}
                  role="option"
                  aria-selected={option === active}
                  className="chat-composer__option"
                  // Keeps the caret in the message.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(option)}
                >
                  <span className="chat-composer__option-label">{option.label}</span>
                  <span className="chat-composer__option-detail">{option.detail}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <label className="chat-composer__label" htmlFor={inputId}>
            Message
          </label>
          <div className={`chat-composer__text${styled ? ' chat-composer__text--styled' : ''}`}>
            {styled ? (
              <div ref={backdrop} className="chat-composer__backdrop" aria-hidden="true">
                {parts.map((part, index) => (
                  <span key={index} className={`chat-markdown chat-markdown--${part.kind}`}>
                    {part.text}
                  </span>
                ))}
                {'\n'}
              </div>
            ) : null}
            <textarea
              ref={input}
              id={inputId}
              className="chat-composer__input"
              rows={2}
              placeholder={placeholder}
              disabled={!enabled}
              value={draft.text}
              aria-autocomplete="list"
              aria-controls={options.length > 0 ? menuId : undefined}
              aria-activedescendant={active ? `${menuId}-${options.indexOf(active)}` : undefined}
              onChange={(event) => {
                const { value, selectionStart } = event.target
                setRecalled(null)
                setProblem(null)
                setCaret(selectionStart)
                setDraft((current) => ({ ...current, text: value }))
              }}
              onFocus={() => {
                if (!agent) {
                  chat.findAgent()
                }
              }}
              onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
              onScroll={(event) => {
                if (backdrop.current) {
                  backdrop.current.scrollTop = event.currentTarget.scrollTop
                }
              }}
              onPaste={onPaste}
              onKeyDown={onKeyDown}
            />
          </div>
        </div>
        {suggested ? <p className="chat-composer__hint">Press Tab to use the suggestion.</p> : null}
        {shownProblem ? (
          <p className="chat-composer__problem" role="alert">
            {shownProblem}
          </p>
        ) : null}
        <div className="chat-composer__bar">
          <IconButton label="Attach files" disabled={!enabled || !filesApi} onClick={() => pick('files')}>
            <PlusIcon size={16} />
          </IconButton>
          <IconButton label="Attach folder" disabled={!enabled || !filesApi} onClick={() => pick('folder')}>
            <FolderIcon size={16} />
          </IconButton>
          {enabled && !empty ? (
            <Button size="small" kind="ghost" disabled={reading > 0} onClick={stashDraft}>
              Stash
            </Button>
          ) : null}
          {stash.length > 0 ? (
            <Button
              size="small"
              kind="ghost"
              aria-expanded={stashOpen}
              onClick={() => setStashOpen((open) => !open)}
            >
              Stashed ({stash.length})
            </Button>
          ) : null}
          <span className="chat-composer__space" />
          {status === 'idle' ? (
            <Button type="submit" size="small" disabled={!ready}>
              {others.length > 0 ? `Send to ${others.length + 1} threads` : 'Send'}
            </Button>
          ) : (
            <>
              {approval ? (
                <Button type="submit" size="small" disabled={!ready || declining}>
                  Decline and send
                </Button>
              ) : null}
              {empty ? null : (
                <Button
                  type={approval ? 'button' : 'submit'}
                  size="small"
                  kind={approval ? 'secondary' : 'primary'}
                  disabled={!ready}
                  onClick={approval ? () => send(settings.followUp) : undefined}
                >
                  {others.length > 0 ? `${followUpLabel}, and send to ${threadCount}` : followUpLabel}
                </Button>
              )}
              <Button size="small" kind="secondary" disabled={status === 'stopping'} onClick={chat.stop}>
                {status === 'stopping' ? 'Stopping' : 'Stop turn'}
              </Button>
            </>
          )}
        </div>
        {enabled && agent ? (
          <Select
            label={`Permissions for ${agent.label}`}
            disabled={status !== 'idle'}
            value={mode ?? ''}
            placeholder="Choose a permission mode"
            options={permissionModeOptions(agent)}
            onValueChange={(value) => {
              const next = PERMISSION_MODES.find((entry) => entry === value)
              if (next) {
                chat.setMode(next)
              }
            }}
          />
        ) : null}
        {caution ? <p className="chat-rail__weak">{caution}</p> : null}
      </form>
    </>
  )
}
