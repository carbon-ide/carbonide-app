import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EMPTY_DRAFT, EMPTY_THREAD_STORE, isThreadStore, type Thread, type ThreadStore } from '../shared/threads'
import { projectLayoutHash } from './layout'
import { readProjectThreads, threadsFilePath, writeProjectThreads } from './threads'

const THREAD: Thread = {
  id: 'thread-1',
  title: 'Rename the page',
  titleFixed: false,
  provider: 'claude',
  model: null,
  branch: 'main',
  runId: 'run-1',
  items: [{ kind: 'user', text: 'Rename the page', files: ['/tmp/a.png'] }],
  context: [],
  undelivered: [{ from: 'context', text: 'A result' }],
  draft: EMPTY_DRAFT,
  createdAt: 1,
  activeAt: 2,
  running: false,
  unread: true,
  pinned: 0,
  settledAt: null,
  neverSettle: true,
  snoozedUntil: 5,
  archivedAt: null,
  limit: { resetsAt: 9, resume: true },
  parentId: null
}

const STORE: ThreadStore = { ...EMPTY_THREAD_STORE, openThreadId: 'thread-1', threads: [THREAD] }

const temporary = (): string => mkdtempSync(join(tmpdir(), 'carbonide-threads-'))

describe('project threads', () => {
  it('keeps the threads of each project apart, and reads them back as they were', () => {
    const dir = temporary()
    const one = temporary()
    const { key, store } = readProjectThreads(dir, one)
    expect(store).toEqual(EMPTY_THREAD_STORE)
    writeProjectThreads(dir, key, STORE)
    expect(readProjectThreads(dir, one)).toEqual({ key, store: STORE, notices: [], writable: true })
    expect(readProjectThreads(dir, temporary()).store.threads).toEqual([])
    expect(readdirSync(join(dir, 'threads'))).toEqual([`${projectLayoutHash(one)}.json`])
  })

  it.each([
    ['text that is not JSON', '{nope'],
    ['a thread without a title', JSON.stringify({ ...STORE, threads: [{ ...THREAD, title: undefined }] })],
    ['two threads with one id', JSON.stringify({ ...STORE, threads: [THREAD, THREAD] })]
  ])('sets %s aside', (_name, text) => {
    const dir = temporary()
    const root = temporary()
    const path = threadsFilePath(dir, projectLayoutHash(root))
    mkdirSync(join(dir, 'threads'))
    writeFileSync(path, text)
    const loaded = readProjectThreads(dir, root)
    expect(loaded).toMatchObject({ store: EMPTY_THREAD_STORE, writable: true })
    expect(loaded.notices[0]).toContain('set aside')
    expect(existsSync(path)).toBe(false)
    expect(readFileSync(`${path}.damaged`, 'utf8')).toBe(text)
  })

  it('leaves a newer format alone and says that nothing is saved', () => {
    const dir = temporary()
    const root = temporary()
    const path = threadsFilePath(dir, projectLayoutHash(root))
    mkdirSync(join(dir, 'threads'))
    writeFileSync(path, '{"version":99}')
    expect(readProjectThreads(dir, root)).toMatchObject({ writable: false, store: EMPTY_THREAD_STORE })
    expect(readFileSync(path, 'utf8')).toBe('{"version":99}')
  })

  it('accepts only complete stores', () => {
    expect(isThreadStore(STORE)).toBe(true)
    for (const change of [{ id: '' }, { items: [{ kind: 'other', text: '' }] }, { limit: {} }, { snoozedUntil: 'x' }]) {
      expect(isThreadStore({ ...STORE, threads: [{ ...THREAD, ...change }] })).toBe(false)
    }
  })
})
