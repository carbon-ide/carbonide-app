import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EMPTY_THREAD_STORE, THREADS_VERSION, isThreadStore, type ThreadStore, type ThreadsLoad } from '../shared/threads'
import { pathExists, projectLayoutHash, setAside, writeJsonFile } from './layout'

const UNREADABLE = 'Saved threads could not be read.'

export function threadsFilePath(userDataDir: string, key: string): string {
  return join(userDataDir, 'threads', `${key}.json`)
}

export function readProjectThreads(userDataDir: string, projectRoot: string): ThreadsLoad {
  const key = projectLayoutHash(projectRoot)
  const path = threadsFilePath(userDataDir, key)
  const load = (fields: Partial<ThreadsLoad> = {}): ThreadsLoad => {
    for (const notice of fields.notices ?? []) {
      console.error(notice)
    }
    return { key, store: EMPTY_THREAD_STORE, notices: [], writable: true, ...fields }
  }
  if (!pathExists(path)) {
    return load()
  }
  const saved = parseThreads(path)
  if (isThreadStore(saved)) {
    return load({ store: saved })
  }
  const version = (saved as { version?: unknown } | null)?.version
  if (typeof version === 'number' && Number.isInteger(version) && version > THREADS_VERSION) {
    return load({
      notices: [
        `Saved threads use a newer format and were left unchanged at ${path}. Changes to threads will not be saved.`
      ],
      writable: false
    })
  }
  const aside = setAside(path)
  if (aside === 'missing') {
    return load({ notices: [`${UNREADABLE} The damaged file at ${path} is no longer there.`] })
  }
  return aside
    ? load({ notices: [`${UNREADABLE} The damaged file was set aside at ${aside}.`] })
    : load({
        notices: [
          `${UNREADABLE} The damaged file at ${path} could not be set aside. Changes to threads will not be saved.`
        ],
        writable: false
      })
}

export function writeProjectThreads(userDataDir: string, key: string, store: ThreadStore): void {
  writeJsonFile(threadsFilePath(userDataDir, key), JSON.stringify(store))
}

/** Undefined when the file is not a plain file with JSON in it. */
function parseThreads(path: string): unknown {
  if (!lstatSync(path).isFile()) {
    return undefined
  }
  const text = readFileSync(path, 'utf8')
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}
