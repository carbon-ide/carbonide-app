import { useCallback, useEffect, useRef, useState } from 'react'
import {
  SKILLS_CHECK_FAILED,
  approvalsOf,
  type SkillsApi,
  type SkillsCheck,
  type SkillsRefusal,
  type SkillsResult
} from '../../shared/skills'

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
 * The brief skills of the project whose map is showing. `root` is null until then. `report` writes to the console.
 * `fail` shows an error, or clears it with null, and is told when the error is a git error that a check found.
 * `clearGitCheckError` clears only such an error, and leaves any other one on screen.
 */
export function useSkills(
  api: SkillsApi | undefined,
  root: string | null,
  report: (line: string) => void,
  fail: (error: string | null, fromGitCheck?: boolean) => void,
  clearGitCheckError: () => void
): Skills {
  const [state, setState] = useState<SkillsCheck | null>(null)
  const [asking, setAsking] = useState<Skills['asking']>(null)
  const shownRoot = useRef<string | null>(null)

  /**
   * Null when no project is showing, or when the answer came after the user left it. The host can close the project
   * before the window shows the next one, and that is no error either.
   */
  const check = useCallback(async (): Promise<SkillsCheck | SkillsRefusal | null> => {
    if (!api || !root) {
      return null
    }
    const next = await api.check(root).catch((): SkillsRefusal => ({ error: SKILLS_CHECK_FAILED }))
    if (!next || shownRoot.current !== root) {
      return null
    }
    if (!('error' in next)) {
      setState(next)
      if (!next.gitError) {
        // Git works again, and the command whose check failed may no longer be in the palette. An error that Add or
        // Remove returned stays, because it says that the command was refused.
        clearGitCheckError()
      }
    }
    return next
  }, [api, clearGitCheckError, root])

  useEffect(() => {
    shownRoot.current = root
    void check().then((next) => {
      // The user did not ask for this check, so a refusal is not shown.
      if (!next || 'error' in next) {
        return
      }
      if (next.ask) {
        setAsking({ kind: 'offer', state: next })
        return
      }
      // With nothing to offer or paste, no command shows the reasons.
      if (next.removals.length > 0 || (next.offer === 'none' && !next.paste)) {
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
      if ('error' in next) {
        fail(next.error)
        report(next.error)
        return
      }
      if (next.gitError) {
        fail(next.gitError, true)
        report(next.gitError)
        return
      }
      // The reason of an earlier command that could not check is no longer true.
      fail(null)
      const nothing = kind === 'remove' ? next.removals.length === 0 : next.offer === 'none' && !next.paste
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
    const work: Promise<SkillsResult> =
      kind === 'remove'
        ? api.remove(seen.root, seen.folder, approvalsOf(seen.removals))
        : api.add(seen.root, seen.folder, approvalsOf(seen.changes))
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
          report(`AGENTS.md was left alone, because ${seen.paste.reason}. ${PASTE_HINT}`)
        }
        void check()
      })
  }

  const cancel = (): void => {
    setAsking(null)
    if (asking?.kind === 'offer' && asking.state.offer !== 'none') {
      api?.notNow(asking.state.folder, asking.state.version).catch(() => {
        report('Your answer could not be saved, so Carbonide will ask again.')
      })
    }
  }

  return { state, asking, refresh, ask, confirm, cancel }
}
