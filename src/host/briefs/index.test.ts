import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BriefSnapshot } from '../../shared/briefs'
import type { Graph } from '../../shared/graph'
import { loadCompiledProject } from '../compilers'
import { inventory } from '../graph/discover'
import { createBriefIndex, type BriefIndex } from './index'
import {
  GREET,
  GREET_DRAFTS,
  briefFile,
  commitAll,
  git,
  makeProject,
  put,
  waitFor,
  writeBriefs
} from './testkit'

const GREET_PATH = 'lib/greet.ts'
const FILE = `file:${GREET_PATH}`
const HI = `fn:${GREET_PATH}::greet:0`
const BYE = `fn:${GREET_PATH}::bye:0`
const CHANGED = GREET.replace('"hi"', '"hello"')

type Opened = BriefIndex & {
  updates: BriefSnapshot[]
  reload: () => Promise<void>
  status: (id: string) => string | undefined
}

const indexes: BriefIndex[] = []

afterEach(() => {
  for (const index of indexes.splice(0)) {
    index.close()
  }
})

async function open(
  root: string,
  cleanupDelayMs = 60000,
  change: (graph: Graph) => Graph = (graph) => graph
): Promise<Opened> {
  let shown: { graph: Graph; unreadable: string[] } | null = null
  const updates: BriefSnapshot[] = []
  const index = createBriefIndex({
    root,
    hostId: 'host-a',
    graph: () => shown,
    publish: (snapshot) => updates.push(snapshot),
    onGitMoved: () => void index.refresh(),
    cleanupDelayMs,
    gitPollMs: 20
  })
  indexes.push(index)
  const reload = async (): Promise<void> => {
    const loaded = await loadCompiledProject(root)
    if (!loaded.ok) {
      throw new Error(loaded.error)
    }
    shown = { ...loaded, graph: change(loaded.graph) }
    await index.refresh(true)
  }
  await reload()
  return { ...index, updates, reload, status: (id) => index.snapshot()?.briefs[id]?.status }
}

function read(root: string, path: string): string {
  return readFileSync(join(root, path), 'utf8')
}

describe('saving briefs', () => {
  it('leaves byte-identical files when the same briefs are saved twice', async () => {
    const root = makeProject()
    const index = await open(root)
    const request = { target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS } as const
    expect(await index.save(request)).toEqual({ ok: true, kept: [] })
    const first = read(root, briefFile(GREET_PATH))
    const { mtimeMs } = statSync(join(root, briefFile(GREET_PATH)))
    const updates = index.updates.length

    expect(await index.save(request)).toEqual({ ok: true, kept: [] })
    expect(read(root, briefFile(GREET_PATH))).toBe(first)
    expect(statSync(join(root, briefFile(GREET_PATH))).mtimeMs).toBe(mtimeMs)
    expect(index.updates).toHaveLength(updates)
    expect(index.snapshot()?.briefs[HI]).toEqual({ status: 'current', line: 'Says hi' })
    expect(readdirSync(join(root, '.carbon/briefs/files/lib'))).toEqual(['greet.ts.json'])
  })

  it('leaves the styling of a formatter alone', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const styled = JSON.stringify(JSON.parse(read(root, briefFile(GREET_PATH))), null, 4)
    put(root, briefFile(GREET_PATH), styled)
    const index = await open(root)
    await index.save({ target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS })
    expect(read(root, briefFile(GREET_PATH))).toBe(styled)
  })

  it('saves files with brackets in their names and groups', async () => {
    const page = 'app/blog/[slug]/page.tsx'
    const root = makeProject({ [page]: 'export default function Post() { return null }\n' })
    const index = await open(root)
    await index.save({ target: { kind: 'file', path: page }, drafts: { brief: { line: 'One post' } } })
    await index.save({ target: { kind: 'group', id: 'feat:pages:blog' }, drafts: { brief: { line: 'The blog' } } })
    expect(existsSync(join(root, '.carbon/briefs/files/app/blog/[slug]/page.tsx.json'))).toBe(true)
    expect(existsSync(join(root, '.carbon/briefs/groups/feat/pages/blog.json'))).toBe(true)
    expect(index.status(`file:${page}`)).toBe('current')
    expect(index.snapshot()?.briefs['feat:pages:blog']).toEqual({ status: 'current', line: 'The blog' })
  })

  it('refuses a draft with a text field, a path outside the project, and an unknown target', async () => {
    const root = makeProject()
    const index = await open(root)
    const drafts = { brief: { line: 'Greets', text: 'More' } } as never
    expect((await index.save({ target: { kind: 'file', path: GREET_PATH }, drafts })).ok).toBe(false)
    const brief = { brief: { line: 'Greets' } }
    expect((await index.save({ target: { kind: 'file', path: '../x.ts' }, drafts: brief })).ok).toBe(false)
    expect((await index.save({ target: { kind: 'file', path: 'lib/no.ts' }, drafts: brief })).ok).toBe(false)
    expect((await index.save({ target: { kind: 'group', id: 'cap:no' }, drafts: brief })).ok).toBe(false)
    expect(existsSync(join(root, '.carbon'))).toBe(false)
  })

  it('refuses symlinked folders and files', async () => {
    const root = makeProject()
    const outside = mkdtempSync(join(tmpdir(), 'carbonide-outside-'))
    symlinkSync(outside, join(root, '.carbon'))
    const index = await open(root)
    const request = { target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS } as const
    expect((await index.save(request)).ok).toBe(false)
    expect(readdirSync(outside)).toEqual([])
    expect(index.snapshot()?.notices.join()).toContain('symlink')

    unlinkSync(join(root, '.carbon'))
    writeBriefs(root, 'app/page.tsx', { brief: { line: 'Home' } })
    renameSync(join(root, briefFile('app/page.tsx')), join(outside, 'page.json'))
    symlinkSync(join(outside, 'page.json'), join(root, briefFile('app/page.tsx')))
    await index.refresh()
    expect(index.status('file:app/page.tsx')).toBe('missing')
    expect(index.snapshot()?.notices.join()).toContain('page.tsx.json is a symlink')
  })

  it('leaves conflicts and invalid files alone and names them', async () => {
    const root = makeProject()
    const conflict = '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> other\n'
    put(root, briefFile(GREET_PATH), conflict)
    put(root, briefFile('app/page.tsx'), '{ nope')
    const index = await open(root, 0)
    expect(index.snapshot()?.notices).toEqual([
      `${briefFile('app/page.tsx')} is not valid JSON. It was left alone.`,
      `${briefFile(GREET_PATH)} has conflict markers. It was left alone.`
    ])
    const request = { target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS } as const
    expect((await index.save(request)).ok).toBe(false)
    expect(read(root, briefFile(GREET_PATH))).toBe(conflict)
    expect(read(root, briefFile('app/page.tsx'))).toBe('{ nope')
  })
})

describe('marking briefs', () => {
  it('marks only the changed function and its file, and keeps a reformat current', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const index = await open(root)
    expect([FILE, HI, BYE].map(index.status)).toEqual(['current', 'current', 'current'])
    expect(index.status('file:app/page.tsx')).toBe('missing')

    put(root, GREET_PATH, `// A comment\n${GREET.replace('  return "hi"', "    return 'hi';")}`)
    await index.refresh()
    expect([FILE, HI, BYE].map(index.status)).toEqual(['current', 'current', 'current'])

    put(root, GREET_PATH, CHANGED)
    await index.refresh()
    expect([FILE, HI, BYE].map(index.status)).toEqual(['stale', 'stale', 'current'])
  })

  it('stays current when only the line endings change', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    put(root, GREET_PATH, GREET.replaceAll('\n', '\r\n'))
    const index = await open(root)
    expect([FILE, HI, BYE].map(index.status)).toEqual(['current', 'current', 'current'])
  })

  for (const [name, folder, initArgs, ending] of [
    ['Windows line endings', '', [], '\r\n'],
    ['Windows line endings in a folder of the repository', 'packages/web', [], '\r\n'],
    ['SHA-256', '', ['--object-format=sha256'], '\n']
  ] as const) {
    it(`finds the old version of a file that git stores with ${name}`, async () => {
      const top = folder ? mkdtempSync(join(tmpdir(), 'carbonide-top-')) : makeProject()
      const root = join(top, folder)
      if (folder) {
        put(root, 'package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }))
        put(root, 'app/page.tsx', 'export default function Page() { return null }\n')
      }
      const path = 'lib/[id] (1).ts'
      const text = (source: string): string => source.replaceAll('\n', ending)
      put(root, path, text(GREET))
      writeBriefs(root, path, GREET_DRAFTS)
      git(top, 'init', '-q', '-b', 'main', ...initArgs)
      commitAll(top)
      put(root, path, text(`// A comment\n${CHANGED}`))
      commitAll(top)
      const index = await open(root)
      const nodes = [`file:${path}`, `fn:${path}::greet:0`, `fn:${path}::bye:0`]
      expect(nodes.map(index.status)).toEqual(['stale', 'stale', 'current'])
      put(root, path, text(`// A comment\n${GREET}`))
      await index.refresh()
      expect(nodes.map(index.status)).toEqual(['current', 'current', 'current'])
    })
  }

  it('marks the whole file when the old version was never committed or there is no git', async () => {
    const plain = makeProject()
    const repository = makeProject()
    commitAll(repository)
    put(repository, GREET_PATH, GREET.replace('"bye"', '"see you"'))
    // Staging stores the version in this clone only, so it must not count.
    git(repository, 'add', '-A')
    for (const root of [plain, repository]) {
      writeBriefs(root, GREET_PATH, GREET_DRAFTS)
      const index = await open(root)
      expect(index.status(BYE)).toBe('current')
      put(root, GREET_PATH, CHANGED.replace('"bye"', '"see you"'))
      await index.refresh()
      expect([FILE, HI, BYE].map(index.status)).toEqual(['stale', 'stale', 'stale'])
    }
  })

  it('marks the same briefs in two clones', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    put(root, GREET_PATH, CHANGED)
    commitAll(root)
    const clone = join(mkdtempSync(join(tmpdir(), 'carbonide-clone-')), 'clone')
    git(root, 'clone', '-q', root, clone)
    const [first, second] = [await open(root), await open(clone)]
    expect(second.snapshot()?.briefs).toEqual(first.snapshot()?.briefs)
    expect([FILE, HI, BYE].map(second.status)).toEqual(['stale', 'stale', 'current'])
  })

  it('marks a group when a member joins or leaves, not when one is edited', async () => {
    const root = makeProject({ 'app/blog/page.tsx': 'export default function Blog() { return null }\n' })
    const index = await open(root)
    const blog = 'feat:pages:blog'
    await index.save({ target: { kind: 'group', id: blog }, drafts: { brief: { line: 'The blog' } } })
    put(root, 'app/blog/page.tsx', 'export default function Blog() { return 1 }\n')
    await index.reload()
    expect(index.status(blog)).toBe('current')
    put(root, 'app/blog/new/page.tsx', 'export default function New() { return null }\n')
    await index.reload()
    expect(index.status(blog)).toBe('stale')
    rmSync(join(root, 'app/blog/new'), { recursive: true })
    await index.reload()
    expect(index.status(blog)).toBe('current')
  })

  it('keeps a line a person wrote after the code changes', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    put(root, briefFile(GREET_PATH), read(root, briefFile(GREET_PATH)).replace('Says hi', 'My own words'))
    put(root, GREET_PATH, CHANGED)
    const index = await open(root)
    expect(index.snapshot()?.briefs[HI]).toEqual({ status: 'stale', line: 'My own words' })
    const saved = await index.save({ target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS })
    expect(saved).toEqual({ ok: true, kept: ['greet'] })
    expect(index.snapshot()?.briefs[HI]).toEqual({ status: 'stale', line: 'My own words' })
    expect(index.status(FILE)).toBe('current')
  })

  it('says when git ignores the briefs', async () => {
    const root = makeProject({ '.gitignore': '.carbon/\n' })
    commitAll(root)
    const index = await open(root)
    expect(index.snapshot()?.notices).toEqual([
      'Git ignores .carbon/ in this project, so teammates will not get its briefs.'
    ])
  })

  it('never lists .carbon files in the inventory', () => {
    const root = makeProject({ 'packages/web/.carbon/briefs/files/a.ts.json': '{}' })
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    expect(inventory(root).files.filter((path) => path.includes('.carbon'))).toEqual([])
  })
})

describe('moving briefs', () => {
  it('moves the briefs of a moved file, with and without git', async () => {
    for (const commit of [true, false]) {
      const root = makeProject()
      writeBriefs(root, GREET_PATH, GREET_DRAFTS)
      if (commit) {
        commitAll(root)
      }
      const index = await open(root)
      renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
      await index.reload()
      expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(false)
      expect(index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']).toEqual({ status: 'current', line: 'Says hi' })
      expect(index.status('file:lib/hello.ts')).toBe('current')
    }
  })

  it('moves the brief of a renamed function, also before its first commit', async () => {
    for (const commit of [true, false]) {
      const root = makeProject()
      writeBriefs(root, GREET_PATH, GREET_DRAFTS)
      if (commit) {
        commitAll(root)
      }
      const index = await open(root)
      put(root, GREET_PATH, GREET.replace('greet', 'welcome'))
      await index.reload()
      const renamed = `fn:${GREET_PATH}::welcome:0`
      expect(index.snapshot()?.briefs[renamed]).toEqual({ status: 'current', line: 'Says hi' })
      expect(read(root, briefFile(GREET_PATH))).not.toContain('"greet"')
    }
  })

  it('follows a rename that only changes case on a disk that ignores case', async () => {
    const button = 'export function Button() { return null }\n'
    const root = makeProject({ 'components/button.tsx': button })
    writeBriefs(root, 'components/button.tsx', { symbols: { Button: { line: 'A button' } } })
    let renamed = false
    // A second name for one file stands in for such a disk. The graph lists only the real name.
    const index = await open(root, 0, (graph) => ({
      ...graph,
      nodes: graph.nodes.filter((node) => !renamed || node.file !== 'components/button.tsx')
    }))
    renamed = true
    if (existsSync(join(root, 'Components'))) {
      renameSync(join(root, 'components'), join(root, 'Components'))
      renameSync(join(root, 'Components/button.tsx'), join(root, 'Components/Button.tsx'))
    } else {
      mkdirSync(join(root, 'Components'))
      linkSync(join(root, 'components/button.tsx'), join(root, 'Components/Button.tsx'))
    }
    await index.reload()
    expect(index.snapshot()?.briefs['fn:Components/Button.tsx::Button:0']).toEqual({
      status: 'current',
      line: 'A button'
    })
    expect(readdirSync(join(root, '.carbon/briefs/files'))).toEqual(['Components'])
    expect(readdirSync(join(root, '.carbon/briefs/files/Components'))).toEqual(['Button.tsx.json'])
  })

  it('leaves two files alone whose names differ only in case', async (context) => {
    const root = makeProject({ 'lib/Greet.ts': 'export function other() { return 1 }\n' })
    if (read(root, GREET_PATH) !== GREET) {
      // This disk ignores case, so there is only one file.
      context.skip()
    }
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const index = await open(root)
    rmSync(join(root, GREET_PATH))
    await index.reload()
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(true)
    expect(index.status('file:lib/Greet.ts')).toBe('missing')
  })

  describe('with a copy that was already there', () => {
    const modal = 'app/@modal/default.tsx'
    const team = 'app/@team/default.tsx'
    const empty = 'export default function Default() { return null }\n'
    const drafts = { brief: { line: 'Empty modal' }, symbols: { Default: { line: 'Keeps the modal empty' } } }

    function twins(): string {
      const root = makeProject({ [modal]: empty, [team]: empty })
      writeBriefs(root, modal, drafts)
      commitAll(root)
      return root
    }

    it('does not hand the brief to the copy', async () => {
      const root = twins()
      const index = await open(root)
      const before = read(root, briefFile(modal))
      rmSync(join(root, modal))
      await index.reload()
      expect(existsSync(join(root, briefFile(team)))).toBe(false)
      put(root, modal, empty)
      await index.reload()
      expect(read(root, briefFile(modal))).toBe(before)
      expect(index.status(`fn:${modal}::Default:0`)).toBe('current')
    })

    for (const commit of [true, false]) {
      it(`does not hand it over when the code was deleted while closed, ${commit ? '' : 'not '}committed`, async () => {
        const root = twins()
        rmSync(join(root, modal))
        if (commit) {
          commitAll(root)
        }
        const index = await open(root)
        expect(existsSync(join(root, briefFile(team)))).toBe(false)
        expect(existsSync(join(root, briefFile(modal)))).toBe(true)
        index.close()
      })

      it(`still follows a rename made while closed, ${commit ? '' : 'not '}committed`, async () => {
        const root = twins()
        put(root, 'app/@side/default.tsx', empty)
        rmSync(join(root, modal))
        if (commit) {
          commitAll(root)
        }
        await open(root)
        expect(read(root, briefFile('app/@side/default.tsx'))).toContain('Keeps the modal empty')
        expect(existsSync(join(root, briefFile(modal)))).toBe(false)
      })
    }
  })

  it('moves briefs back when a rename is undone, and follows a copy whose original goes a moment later', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const index = await open(root)
    renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
    await index.reload()
    renameSync(join(root, 'lib/hello.ts'), join(root, GREET_PATH))
    await index.reload()
    expect([FILE, HI, BYE].map(index.status)).toEqual(['current', 'current', 'current'])

    put(root, 'lib/copy.ts', GREET)
    await index.reload()
    rmSync(join(root, GREET_PATH))
    await index.reload()
    expect(index.status('fn:lib/copy.ts::greet:0')).toBe('current')
  })

  for (const closed of [false, true]) {
    it(`moves briefs to a name that had other code before${closed ? ', also while closed' : ''}`, async () => {
      const date = (first: string, second: string): string =>
        `export function ${first}() {\n  return 1\n}\n\nexport function ${second}() {\n  return 2\n}\n`
      const card = (text: string): string =>
        `export function Card() { return "${text}" }\n\nexport function CardHeader() { return null }\n`
      const root = makeProject({
        'lib/date.ts': date('formatDate', 'formatDateV2'),
        'components/Card.tsx': card('old'),
        'components/NewCard.tsx': card('new')
      })
      writeBriefs(root, 'lib/date.ts', { symbols: { formatDateV2: { line: 'Formats a date' } } })
      writeBriefs(root, 'components/NewCard.tsx', {
        brief: { line: 'Cards' },
        symbols: { Card: { line: 'A card' }, CardHeader: { line: 'Its header' } }
      })
      commitAll(root)
      let index = await open(root)
      if (closed) {
        index.close()
      }
      put(root, 'lib/date.ts', date('formatDate', 'x').split('\n\n')[0]?.replace('1', '2') + '\n')
      renameSync(join(root, 'components/NewCard.tsx'), join(root, 'components/Card.tsx'))
      if (closed) {
        index = await open(root)
      } else {
        await index.reload()
      }
      const line = (id: string): unknown => index.snapshot()?.briefs[id]
      expect(line('fn:lib/date.ts::formatDate:0')).toEqual({ status: 'current', line: 'Formats a date' })
      expect(line('file:components/Card.tsx')).toEqual({ status: 'current', line: 'Cards' })
      expect(line('fn:components/Card.tsx::Card:0')).toEqual({ status: 'current', line: 'A card' })
      // Both files had this function, so its code is not new there. The file is.
      expect(line('fn:components/Card.tsx::CardHeader:0')).toEqual({ status: 'current', line: 'Its header' })
    })
  }

  it('moves a brief that is merged in after its code was renamed, but not to an older copy', async () => {
    for (const copy of [false, true]) {
      const root = makeProject(copy ? { 'lib/hello.ts': GREET } : {})
      writeBriefs(root, 'app/page.tsx', { brief: { line: 'Home' } })
      commitAll(root)
      git(root, 'switch', '-q', '-c', 'teammate')
      writeBriefs(root, GREET_PATH, GREET_DRAFTS)
      commitAll(root)
      git(root, 'switch', '-q', 'main')
      put(root, 'lib/hello.ts', GREET)
      rmSync(join(root, GREET_PATH))
      commitAll(root)
      const index = await open(root)
      git(root, 'merge', '-q', '--no-edit', 'teammate')
      await index.reload()
      expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(copy)
      const moved = index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']
      expect(moved).toEqual(copy ? { status: 'missing', line: null } : { status: 'current', line: 'Says hi' })
    }
  })

  it('follows a file that only a merged branch had, but not to an older copy', async () => {
    const renamed = makeProject()
    commitAll(renamed)
    git(renamed, 'switch', '-q', '-c', 'feature')
    const wave = 'lib/wave.ts'
    const code = 'export function wave() { return "wave" }\n'
    put(renamed, wave, code)
    writeBriefs(renamed, wave, { symbols: { wave: { line: 'Waves' } } })
    commitAll(renamed)
    put(renamed, wave, code.replace('"wave"', '"waves"'))
    commitAll(renamed)
    renameSync(join(renamed, wave), join(renamed, 'lib/hand.ts'))
    commitAll(renamed)
    git(renamed, 'switch', '-q', 'main')
    git(renamed, 'merge', '-q', '--no-ff', '--no-edit', 'feature')
    let index = await open(renamed)
    expect(index.snapshot()?.briefs['fn:lib/hand.ts::wave:0']).toEqual({ status: 'stale', line: 'Waves' })

    const copied = makeProject({ 'lib/hand.ts': code })
    writeBriefs(copied, 'app/page.tsx', { brief: { line: 'Home' } })
    commitAll(copied)
    git(copied, 'switch', '-q', '-c', 'feature')
    put(copied, wave, code)
    writeBriefs(copied, wave, { symbols: { wave: { line: 'Waves' } } })
    commitAll(copied)
    rmSync(join(copied, wave))
    commitAll(copied)
    git(copied, 'switch', '-q', 'main')
    index = await open(copied)
    git(copied, 'merge', '-q', '--no-ff', '--no-edit', 'feature')
    await index.reload()
    expect(existsSync(join(copied, briefFile('lib/hand.ts')))).toBe(false)
    expect(existsSync(join(copied, briefFile(wave)))).toBe(true)
  })

  it('keeps a brief where it is while git cannot tell where its code went', async (context) => {
    if (process.platform === 'win32') {
      context.skip()
    }
    const root = makeProject({ 'lib/hello.ts': GREET })
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    rmSync(join(root, GREET_PATH))
    const path = process.env.PATH ?? ''
    const real = path.split(delimiter).map((folder) => join(folder, 'git')).find((file) => existsSync(file))
    const tools = mkdtempSync(join(tmpdir(), 'carbonide-git-'))
    put(tools, 'git', `#!/bin/sh\ncase "$*" in *--full-history*) exit 1;; esac\nexec '${real}' "$@"\n`)
    chmodSync(join(tools, 'git'), 0o755)
    process.env.PATH = `${tools}${delimiter}${path}`
    try {
      const index = await open(root, 0)
      await index.refresh()
      expect(existsSync(join(root, briefFile('lib/hello.ts')))).toBe(false)
      expect(read(root, briefFile(GREET_PATH))).toContain('Says hi')
    } finally {
      process.env.PATH = path
    }
  })

  it('follows code whose old place goes long after the new one appeared', async () => {
    const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60))
    // Written first, and the old file is deleted after more than the cleanup delay.
    const copied = makeProject()
    writeBriefs(copied, GREET_PATH, GREET_DRAFTS)
    let index = await open(copied, 20)
    put(copied, 'lib/hello.ts', GREET)
    await index.reload()
    await pause()
    rmSync(join(copied, GREET_PATH))
    await index.reload()
    expect(index.snapshot()?.briefs['fn:lib/hello.ts::greet:0']).toEqual({ status: 'current', line: 'Says hi' })

    // Renamed while another function does not parse for longer than that.
    const typing = makeProject()
    writeBriefs(typing, GREET_PATH, GREET_DRAFTS)
    index = await open(typing, 20)
    const welcome = GREET.replace('greet', 'welcome')
    put(typing, GREET_PATH, `${welcome}export function half( {\n`)
    await index.reload()
    await pause()
    put(typing, GREET_PATH, welcome)
    await index.reload()
    expect(index.snapshot()?.briefs[`fn:${GREET_PATH}::welcome:0`]).toEqual({ status: 'current', line: 'Says hi' })
  })

  describe('with a copy that is a few minutes old', () => {
    const minutes = (count: number): void => void vi.setSystemTime(Date.now() + count * 60 * 1000)

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('prefers the place that appeared when the old code went away', async () => {
      const root = makeProject()
      writeBriefs(root, GREET_PATH, GREET_DRAFTS)
      commitAll(root)
      const index = await open(root)
      put(root, 'lib/copy.ts', GREET.replace('"bye"', '"see you"'))
      await index.reload()
      minutes(1)
      // The brief of this one is stale by now, and the copy still has the code it was written for.
      put(root, GREET_PATH, CHANGED)
      await index.reload()
      minutes(1)
      put(root, GREET_PATH, CHANGED.replace('greet', 'welcome'))
      await index.reload()
      expect(index.snapshot()?.briefs[`fn:${GREET_PATH}::welcome:0`]).toEqual({ status: 'stale', line: 'Says hi' })
      expect(existsSync(join(root, briefFile('lib/copy.ts')))).toBe(false)

      minutes(1)
      put(root, 'lib/copy.ts', CHANGED)
      await index.reload()
      minutes(2)
      put(root, GREET_PATH, CHANGED.replace('greet', 'welcome').replace('bye', 'leave'))
      await index.reload()
      expect(index.snapshot()?.briefs[`fn:${GREET_PATH}::leave:0`]).toEqual({ status: 'current', line: 'Says bye' })
      expect(existsSync(join(root, briefFile('lib/copy.ts')))).toBe(false)
    })

    it('follows it when the original goes, unless a commit has both', async () => {
      for (const pulled of [false, true]) {
        const root = makeProject()
        writeBriefs(root, GREET_PATH, GREET_DRAFTS)
        commitAll(root)
        const index = await open(root)
        put(root, 'lib/copy.ts', GREET)
        if (pulled) {
          commitAll(root)
        }
        await index.reload()
        minutes(5)
        rmSync(join(root, GREET_PATH))
        await index.reload()
        expect(existsSync(join(root, briefFile('lib/copy.ts')))).toBe(!pulled)
        expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(pulled)
      }
    })
  })

  it('does not take an older copy for new code when its file changes elsewhere', async () => {
    const [greet = ''] = GREET.split('\n\n')
    const root = makeProject({ 'lib/b.ts': `${greet}\n` })
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const index = await open(root)
    put(root, 'lib/b.ts', `${greet}\n\nexport function more() {\n  return 3\n}\n`)
    rmSync(join(root, GREET_PATH))
    await index.reload()
    expect(existsSync(join(root, briefFile('lib/b.ts')))).toBe(false)
  })

  for (const closed of [false, true]) {
    it(`moves a stale line a person wrote, ${closed ? 'also when the rename happened while closed' : 'and keeps it stale'}`, async () => {
      for (const rename of ['function', 'file'] as const) {
        const root = makeProject()
        writeBriefs(root, GREET_PATH, GREET_DRAFTS)
        put(root, briefFile(GREET_PATH), read(root, briefFile(GREET_PATH)).replace('Says hi', 'My own words'))
        commitAll(root)
        put(root, GREET_PATH, CHANGED)
        commitAll(root)
        let index = await open(root)
        expect(index.status(HI)).toBe('stale')
        if (closed) {
          index.close()
        }
        if (rename === 'function') {
          put(root, GREET_PATH, CHANGED.replace('greet', 'welcome'))
        } else {
          renameSync(join(root, GREET_PATH), join(root, 'lib/hello.ts'))
        }
        if (closed) {
          index = await open(root)
        } else {
          await index.reload()
        }
        const id = rename === 'function' ? `fn:${GREET_PATH}::welcome:0` : 'fn:lib/hello.ts::greet:0'
        expect(index.snapshot()?.briefs[id]).toEqual({ status: 'stale', line: 'My own words' })
        const bye = rename === 'function' ? BYE : 'fn:lib/hello.ts::bye:0'
        expect(index.status(bye)).toBe('current')
      }
    })
  }

  it('moves the stale brief of a file that is not code when it was renamed while closed', async () => {
    const [about, company] = ['content/about.mdx', 'content/company.mdx']
    for (const committed of [true, false]) {
      const root = makeProject({
        [about]: '# About\n',
        'app/about/page.tsx': 'import About from "../../content/about.mdx"\nexport default function Page() { return About }\n'
      })
      writeBriefs(root, about, { brief: { line: 'Who we are' } })
      commitAll(root)
      put(root, about, '# About us\r\n')
      commitAll(root)
      renameSync(join(root, about), join(root, company))
      put(root, 'app/about/page.tsx', read(root, 'app/about/page.tsx').replace('about.mdx', 'company.mdx'))
      if (committed) {
        commitAll(root)
      }
      const index = await open(root)
      expect(index.snapshot()?.briefs[`content:${company}`]).toEqual({ status: 'stale', line: 'Who we are' })
      expect(existsSync(join(root, briefFile(about)))).toBe(false)
    }
  })

  for (const committed of [true, false]) {
    it(`looks past a later change of the file, ${committed ? '' : 'not '}committed`, async () => {
      const [greet = '', bye = ''] = GREET.split('\n\n')
      const change = (root: string, text: string, commit = true): void => {
        put(root, GREET_PATH, text)
        if (commit) {
          commitAll(root)
        }
      }
      // The copy was always there, so the deleted function did not move to it.
      const twins = makeProject({ 'lib/b.ts': `${greet}\n` })
      writeBriefs(twins, GREET_PATH, GREET_DRAFTS)
      commitAll(twins)
      change(twins, bye)
      change(twins, bye.replace('"bye"', '"see you"'), committed)
      await open(twins)
      expect(existsSync(join(twins, briefFile('lib/b.ts')))).toBe(false)
      expect(read(twins, briefFile(GREET_PATH))).toContain('Says hi')

      // The brief is stale, so only the version right before the rename leads to the new name.
      const renamed = makeProject()
      writeBriefs(renamed, GREET_PATH, GREET_DRAFTS)
      commitAll(renamed)
      const welcome = CHANGED.replace('greet', 'welcome')
      change(renamed, CHANGED)
      change(renamed, welcome)
      change(renamed, welcome.replace('"bye"', '"see you"'), committed)
      const index = await open(renamed)
      expect(index.snapshot()?.briefs[`fn:${GREET_PATH}::welcome:0`]).toEqual({ status: 'stale', line: 'Says hi' })
    })
  }

  it('moves the brief of a file whose import paths changed with it, and marks it stale', async () => {
    const card = (from: string): string =>
      `import { Button } from "${from}"\nexport function Card() { return Button() }\n`
    const root = makeProject({
      'components/Button.tsx': 'export function Button() { return null }\n',
      'components/Card.tsx': card('./Button')
    })
    writeBriefs(root, 'components/Card.tsx', { brief: { line: 'Cards' }, symbols: { Card: { line: 'One card' } } })
    commitAll(root)
    const index = await open(root)
    rmSync(join(root, 'components/Card.tsx'))
    put(root, 'components/cards/Card.tsx', card('../Button'))
    await index.reload()
    const moved = 'components/cards/Card.tsx'
    expect(index.snapshot()?.briefs[`file:${moved}`]).toEqual({ status: 'stale', line: 'Cards' })
    expect(index.snapshot()?.briefs[`fn:${moved}::Card:0`]).toEqual({ status: 'current', line: 'One card' })
    expect(existsSync(join(root, briefFile('components/Card.tsx')))).toBe(false)
  })

  it('moves nothing when two places match', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const index = await open(root)
    const before = read(root, briefFile(GREET_PATH))
    rmSync(join(root, GREET_PATH))
    put(root, 'lib/one.ts', GREET)
    put(root, 'lib/two.ts', GREET)
    await index.reload()
    expect(read(root, briefFile(GREET_PATH))).toBe(before)
    expect(index.status('file:lib/one.ts')).toBe('missing')
    expect(index.status('file:lib/two.ts')).toBe('missing')
  })
})

describe('removing briefs', () => {
  it('removes the brief of deleted code only after the delay', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    const index = await open(root, 300)
    put(root, GREET_PATH, 'export function greet() {\n  return "hi"\n}\n')
    await index.reload()
    expect(read(root, briefFile(GREET_PATH))).toContain('Says bye')
    await waitFor(() => !read(root, briefFile(GREET_PATH)).includes('Says bye'))
    expect(read(root, briefFile(GREET_PATH))).toContain('Says hi')

    rmSync(join(root, GREET_PATH))
    await index.reload()
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(true)
    await waitFor(() => !existsSync(join(root, briefFile(GREET_PATH))))
  })

  it('keeps briefs after a failed load and while the file has syntax errors', async () => {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const index = await open(root, 0)
    put(root, GREET_PATH, 'export function greet( {\n')
    await index.reload()
    await index.refresh()
    expect(read(root, briefFile(GREET_PATH))).toContain('Says bye')
    rmSync(join(root, GREET_PATH))
    await index.refresh(false)
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(true)
    await index.refresh(true)
    expect(existsSync(join(root, briefFile(GREET_PATH)))).toBe(false)
  })

  it('never removes the brief of a file that cannot be read', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const index = await open(root, 0)
    for (const path of [GREET_PATH, 'lib']) {
      const mode = statSync(join(root, path)).mode
      chmodSync(join(root, path), 0)
      try {
        await index.reload()
        await index.refresh()
      } finally {
        chmodSync(join(root, path), mode)
      }
      expect(read(root, briefFile(GREET_PATH))).toContain('Says bye')
    }
  })

  it('keeps the brief of a shared group without imports, and removes it with its files', async () => {
    const root = makeProject()
    const index = await open(root, 0)
    const groups = ['feat:shared:lib', 'cap:shared']
    for (const id of groups) {
      expect((await index.save({ target: { kind: 'group', id }, drafts: { brief: { line: 'Shared' } } })).ok).toBe(true)
    }
    const page = read(root, 'app/page.tsx')
    put(root, 'app/page.tsx', 'export default function Page() { return null }\n')
    await index.reload()
    await index.refresh()
    expect(index.snapshot()?.briefs['feat:shared:lib']).toBeUndefined()
    put(root, 'app/page.tsx', page)
    await index.reload()
    expect(groups.map(index.status)).toEqual(['current', 'current'])

    rmSync(join(root, GREET_PATH))
    await index.reload()
    await index.refresh()
    expect(existsSync(join(root, '.carbon/briefs/groups/feat/shared/lib.json'))).toBe(false)
  })

  it('keeps the brief of a group while its files cannot be read, and removes it when they are gone', async (context) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      context.skip()
    }
    const root = makeProject({ 'app/blog/page.tsx': 'export default function Blog() { return null }\n' })
    const index = await open(root, 0)
    const file = join(root, '.carbon/briefs/groups/feat/pages/blog.json')
    await index.save({ target: { kind: 'group', id: 'feat:pages:blog' }, drafts: { brief: { line: 'The blog' } } })
    chmodSync(join(root, 'app/blog'), 0)
    try {
      await index.reload()
      await index.refresh()
    } finally {
      chmodSync(join(root, 'app/blog'), 0o755)
    }
    expect(existsSync(file)).toBe(true)
    rmSync(join(root, 'app/blog'), { recursive: true })
    await index.reload()
    await index.refresh()
    expect(existsSync(file)).toBe(false)
  })

  it('keeps briefs when a branch is switched and switched back', async () => {
    const root = makeProject()
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'without')
    rmSync(join(root, GREET_PATH))
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    const before = read(root, briefFile(GREET_PATH))
    const index = await open(root, 400)

    git(root, 'switch', '-q', 'without')
    await index.reload()
    git(root, 'switch', '-q', 'main')
    await index.reload()
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(read(root, briefFile(GREET_PATH))).toBe(before)
    expect(index.status(HI)).toBe('current')
  })
})

describe('git operations', () => {
  function conflicted(): string {
    const root = makeProject()
    writeBriefs(root, GREET_PATH, GREET_DRAFTS)
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'other')
    put(root, GREET_PATH, CHANGED)
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    put(root, GREET_PATH, GREET.replace('"hi"', '"hey"'))
    commitAll(root)
    return root
  }

  for (const place of ['checkout', 'worktree'] as const) {
    for (const operation of ['merge', 'rebase', 'cherry-pick'] as const) {
      it(`writes nothing during a ${operation} in a ${place}, and settles when it is finished`, async () => {
        const main = conflicted()
        let root = main
        if (place === 'worktree') {
          root = join(mkdtempSync(join(tmpdir(), 'carbonide-worktree-')), 'tree')
          git(main, 'worktree', 'add', '-q', '-b', 'tree', root)
        }
        const index = await open(root, 0)
        expect(index.snapshot()?.settled).toBe(true)
        expect(() => git(root, operation, 'other')).toThrow()

        put(root, GREET_PATH, 'export function greet() {\n  return "both"\n}\n')
        const before = read(root, briefFile(GREET_PATH))
        await index.reload()
        await index.refresh()
        expect(index.snapshot()?.settled).toBe(false)
        const request = { target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS } as const
        expect((await index.save(request)).ok).toBe(false)
        expect(read(root, briefFile(GREET_PATH))).toBe(before)

        git(root, 'add', '-A')
        git(root, operation, '--continue')
        // Nothing in the working tree changes here. The index has to notice git itself.
        await waitFor(() => index.snapshot()?.settled === true)
        expect(index.status(HI)).toBe('stale')
        expect(read(root, briefFile(GREET_PATH))).not.toContain('Says bye')
      })
    }
  }

  for (const operation of ['squash merge', 'stash pop'] as const) {
    it(`writes nothing while a ${operation} has conflicts, and settles when they are resolved`, async () => {
      const root = conflicted()
      if (operation === 'stash pop') {
        put(root, GREET_PATH, CHANGED)
        git(root, 'stash', 'push', '-q')
        put(root, GREET_PATH, GREET.replace('"hi"', '"hey there"'))
        commitAll(root)
      }
      const index = await open(root, 0)
      const args = operation === 'stash pop' ? ['stash', 'pop'] : ['merge', '--squash', 'other']
      expect(() => git(root, ...args)).toThrow()

      put(root, GREET_PATH, 'export function greet() {\n  return "both"\n}\n')
      const before = read(root, briefFile(GREET_PATH))
      await index.reload()
      await index.refresh()
      expect(index.snapshot()?.settled).toBe(false)
      const request = { target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS } as const
      expect((await index.save(request)).ok).toBe(false)
      expect(read(root, briefFile(GREET_PATH))).toBe(before)

      git(root, 'add', '-A')
      await waitFor(() => index.snapshot()?.settled === true)
      expect(read(root, briefFile(GREET_PATH))).not.toContain('Says bye')
    })
  }

  it('sees conflicts outside a project that is a folder of the repository', async () => {
    const root = conflicted()
    put(root, 'packages/web/package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }))
    put(root, 'packages/web/app/page.tsx', 'export default function Page() { return null }\n')
    commitAll(root)
    const index = await open(join(root, 'packages/web'), 0)
    expect(index.snapshot()?.settled).toBe(true)
    expect(() => git(root, 'merge', '--squash', 'other')).toThrow()
    await index.refresh()
    expect(index.snapshot()?.settled).toBe(false)
  })

  it('notices a cherry-pick in a repository with the reftable format', async (context) => {
    const root = makeProject()
    try {
      git(root, 'init', '-q', '-b', 'main', '--ref-format=reftable')
    } catch {
      // Git before 2.45 does not know this format.
      context.skip()
    }
    commitAll(root)
    git(root, 'switch', '-q', '-c', 'other')
    put(root, GREET_PATH, CHANGED)
    commitAll(root)
    git(root, 'switch', '-q', 'main')
    put(root, GREET_PATH, GREET.replace('"hi"', '"hey"'))
    commitAll(root)
    const index = await open(root)
    expect(() => git(root, 'cherry-pick', 'other')).toThrow()
    // Resolved but not finished, so only the ref tells that the operation goes on.
    git(root, 'add', '-A')
    await index.refresh()
    expect(index.snapshot()?.settled).toBe(false)
    git(root, 'cherry-pick', '--skip')
    await waitFor(() => index.snapshot()?.settled === true)
  })

  it('still sees an operation when git cannot run', async () => {
    const root = conflicted()
    expect(() => git(root, 'merge', 'other')).toThrow()
    const path = process.env.PATH
    process.env.PATH = mkdtempSync(join(tmpdir(), 'carbonide-no-git-'))
    try {
      const index = await open(root)
      expect(index.snapshot()?.settled).toBe(false)
    } finally {
      process.env.PATH = path
    }
  })

  it('marks new source as missing and matching briefs as current after a pull', async () => {
    const upstream = makeProject()
    commitAll(upstream)
    const root = join(mkdtempSync(join(tmpdir(), 'carbonide-pull-')), 'clone')
    git(upstream, 'clone', '-q', upstream, root)
    const index = await open(root)

    put(upstream, 'lib/extra.ts', 'export function extra() { return 1 }\n')
    writeBriefs(upstream, GREET_PATH, GREET_DRAFTS)
    commitAll(upstream)
    git(root, 'pull', '-q', '--ff-only')
    await index.reload()
    expect(index.status('file:lib/extra.ts')).toBe('missing')
    expect(index.status('fn:lib/extra.ts::extra:0')).toBe('missing')
    expect([FILE, HI, BYE].map(index.status)).toEqual(['current', 'current', 'current'])
    expect(index.snapshot()?.settled).toBe(true)

    put(upstream, GREET_PATH, CHANGED)
    commitAll(upstream)
    git(root, 'pull', '-q', '--ff-only')
    await index.reload()
    expect([FILE, HI, BYE].map(index.status)).toEqual(['stale', 'stale', 'current'])
    expect(git(root, 'status', '--porcelain')).toBe('')
  })

  it('leaves the git index alone when it saves', async () => {
    const root = makeProject()
    commitAll(root)
    const index = await open(root)
    await index.save({ target: { kind: 'file', path: GREET_PATH }, drafts: GREET_DRAFTS })
    expect(git(root, 'status', '--porcelain')).toBe('?? .carbon/\n')
    expect(git(root, 'rev-list', '--count', 'HEAD').trim()).toBe('1')
  })
})
