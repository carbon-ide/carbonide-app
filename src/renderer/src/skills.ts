import { useCallback, useEffect, useRef, useState } from 'react'
import type { SkillsApi, SkillsCheck, SkillsResult } from '../../shared/skills'

export type SkillsDialogKind = 'offer' | 'remove'

export type Skills = {
  state: SkillsCheck | null
  /** The question on screen, with the files as they were when it was asked. */
  asking: { kind: SkillsDialogKind; state: SkillsCheck } | null
  /** Looks at the files again, because git or an agent can have changed them. */
  refresh: () => void
  ask: (kind: SkillsDialogKind) => void
  confirm: () => void
  cancel: () => void
}

const PASTE_HINT = 'Choose "Add brief skills" in the command palette to see the text to paste.'

/**
 * The brief skills of the project whose map is showing. `root` is null until then. `report` writes to the console, and
 * `fail` shows an error, or clears it with null.
 */
export function useSkills(
  api: SkillsApi | undefined,
  root: string | null,
  report: (line: string) => void,
  fail: (error: string | null) => void
): Skills {
  const [state, setState] = useState<SkillsCheck | null>(null)
  const [asking, setAsking] = useState<Skills['asking']>(null)
  const shownRoot = useRef<string | null>(null)

  /** Null when there is no answer, or when it came after the user left the project. */
  const check = useCallback(async (): Promise<SkillsCheck | null> => {
    const next = api && root ? await api.check(root).catch(() => null) : null
    if (!next || shownRoot.current !== root) {
      return null
    }
    setState(next)
    return next
  }, [api, root])

  useEffect(() => {
    shownRoot.current = root
    void check().then((next) => {
      if (next?.ask) {
        setAsking({ kind: 'offer', state: next })
      } else if (next && next.present.length > 0) {
        for (const notice of next.notices) {
          report(notice)
        }
      }
    })
    return () => {
      shownRoot.current = null
      setState(null)
      setAsking(null)
    }
  }, [check, report, root])

  const refresh = useCallback(() => void check(), [check])

  const ask = (kind: SkillsDialogKind): void => {
    void check().then((next) => {
      if (!next) {
        return
      }
      const nothing = kind === 'remove' ? next.present.length === 0 : next.offer === 'none' && !next.paste
      if (nothing) {
        report('The brief skills changed in the meantime, so there is nothing to do.')
      } else {
        setAsking({ kind, state: next })
      }
    })
  }

  const confirm = (): void => {
    setAsking(null)
    if (!api || !asking || (asking.kind === 'offer' && asking.state.changes.length === 0)) {
      return
    }
    const { kind, state: seen } = asking
    const paths = seen.changes.map(({ path }) => path)
    const work: Promise<SkillsResult> = kind === 'remove' ? api.remove(seen.root) : api.add(seen.root, paths)
    void work
      .catch((): SkillsResult => ({ ok: false, changed: [], error: 'The host did not answer.' }))
      .then((result) => {
        if (result.ok) {
          fail(null)
          report(`${kind === 'remove' ? 'Removed' : 'Added'} ${result.changed.join(', ') || 'nothing'}`)
        } else {
          fail(result.error)
          report(result.error)
        }
        if (kind === 'offer' && seen.paste) {
          report(`${seen.paste.path} was left alone, because ${seen.paste.reason}. ${PASTE_HINT}`)
        }
        refresh()
      })
  }

  const cancel = (): void => {
    setAsking(null)
    if (asking?.kind === 'offer' && asking.state.offer !== 'none') {
      api?.notNow(asking.state.root, asking.state.version).catch(() => {
        report('Your answer could not be saved, so Carbonide will ask again.')
      })
    }
  }

  return { state, asking, refresh, ask, confirm, cancel }
}
