/** Messages about the brief skills that Carbonide can add to the opened project. */

/** The files that belong to Carbonide alone. `AGENTS.md` is not one of them, because it can have other text. */
export const SKILL_PATHS = {
  script: '.carbon/skills/update/scripts/briefs.mjs',
  update: '.carbon/skills/update/SKILL.md',
  initialize: '.carbon/skills/initialize/SKILL.md',
  rule: '.claude/rules/carbonide-briefs.md'
} as const

export function isSkillPath(path: string): boolean {
  return Object.values<string>(SKILL_PATHS).includes(path)
}

export type SkillFileChange = {
  /** Below the project root. For a linked `AGENTS.md` this is the file it leads to. */
  path: string
  /** `replace` is for Carbonide's own older text, and `overwrite` for a file that may not be Carbonide's. */
  action: 'create' | 'append' | 'replace' | 'overwrite'
  /** Exactly what is written. For `AGENTS.md` this is only the marked block. */
  text: string
}

/** The text that the user can paste into the file at `path`, and why Carbonide does not change `AGENTS.md`. */
export type SkillPaste = { path: string; reason: string; text: string }

/** `textIn` is the file that has or can get the text. Null when there is none in the project. */
export type AgentsLocked = { reason: string; textIn: string | null }

export type SkillsState = {
  root: string
  /** The folder that `root` led to when the files were read. `root` can be a link that is changed later. */
  folder: string
  /** The version of the skills in this Carbonide. */
  version: number
  offer: 'add' | 'update' | 'none'
  changes: SkillFileChange[]
  paste: SkillPaste | null
  /** Why `AGENTS.md` is left alone, also when its text is up to date. */
  agentsLocked: AgentsLocked | null
  /** The files that Remove deletes or takes the block out of. */
  present: string[]
  /** What keeps an agent from seeing the text, and what Carbonide leaves alone. */
  notices: string[]
}

/** Why there is no answer about the files of the open project. */
export type SkillsRefusal = { error: string }

/** The error when the host did not answer a check. */
export const SKILLS_CHECK_FAILED = 'The brief skills could not be checked.'

/** `ask` is false once the user said "Not now". */
export type SkillsCheck = SkillsState & { ask: boolean }

/** `changed` names the files that were written or removed, also when a later one failed. */
export type SkillsResult = { ok: true; changed: string[] } | { ok: false; changed: string[]; error: string }

export type SkillsApi = {
  /** Null when that project is not open. */
  check: (root: string) => Promise<SkillsCheck | SkillsRefusal | null>
  /** Writes only the changes whose paths the user saw, and only in the `folder` the user was asked about. */
  add: (root: string, folder: string, paths: string[]) => Promise<SkillsResult>
  /** Changes only the `folder` the user was asked about. */
  remove: (root: string, folder: string) => Promise<SkillsResult>
  /** Remembers the answer for the `folder` the user was asked about, and for this version of the skills. */
  notNow: (folder: string, version: number) => Promise<void>
}

export type SkillsHostRequest =
  | { type: 'skills.check'; root: string }
  | { type: 'skills.add'; root: string; folder: string; paths: string[] }
  | { type: 'skills.remove'; root: string; folder: string }

export function isSkillPaths(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((path) => typeof path === 'string')
}

export function isSkillsHostRequest(value: unknown): value is SkillsHostRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const request = value as SkillsHostRequest
  return (
    typeof request.root === 'string' &&
    request.root.length > 0 &&
    (request.type === 'skills.check' ||
      (typeof request.folder === 'string' &&
        (request.type === 'skills.remove' || (request.type === 'skills.add' && isSkillPaths(request.paths)))))
  )
}
