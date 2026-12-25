import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readBoundedFile } from './instructions'

export type RestrictingRules = { deny?: string[]; ask?: string[] }

export type ProjectRestrictions = {
  rules: RestrictingRules
  /** Settings files that exist but could not be used, so any rules in them are missing from `rules`. */
  unusable: string[]
}

const SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'] as const
/** A file rule whose path starts at the folder of the settings that define it. Two slashes mean the filesystem root. */
const ANCHORED_RULE = /^(Read|Edit|Write|NotebookEdit|Glob|Grep)\(\/(?!\/)/

/** The folder as an absolute rule path: `/home/me/app` becomes `//home/me/app`, and `C:\app` becomes `//c/app`. */
export function rulePath(cwd: string, platform: NodeJS.Platform = process.platform): string {
  const posix =
    platform === 'win32'
      ? cwd.replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`).replace(/\\/g, '/')
      : cwd
  return `/${posix.replace(/[\\*?[\]]/g, '\\$&')}`
}

/** The nearest folder at or above `cwd` that holds a `.git` entry, or null outside a repository. */
function checkoutRoot(cwd: string): string | null {
  for (let folder = cwd; ; folder = dirname(folder)) {
    if (existsSync(join(folder, '.git'))) {
      return folder
    }
    if (dirname(folder) === folder) {
      return null
    }
  }
}

function isMissing(path: string): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isFile() && stat.size === 0
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR'
  }
}

/** The file's permission settings, or null when the file exists but cannot be used. A link may not leave `root`. */
function readPermissions(root: string, path: string): Record<string, unknown> | null {
  if (isMissing(path)) {
    return {}
  }
  try {
    // Windows PowerShell saves UTF-8 with a byte order mark, which Claude accepts and JSON.parse does not.
    const settings = JSON.parse(readBoundedFile(root, path)?.text.replace(/^\uFEFF/, '') ?? 'null')
    return settings && typeof settings === 'object' ? (settings.permissions ?? {}) : null
  } catch {
    return null
  }
}

/**
 * The project's `deny` and `ask` rules. They can only restrict Claude, so they apply before the project is trusted.
 * Nothing else in these files is returned, because the rest can grant access or run commands.
 */
export function projectRestrictions(cwd: string): ProjectRestrictions {
  const folder = realpathSync(cwd)
  const root = checkoutRoot(folder) ?? folder
  const files = SETTINGS_FILES.map((file) => join(folder, file))
  const unusable: string[] = []
  const sources = files.map((file) => {
    const permissions = readPermissions(root, file)
    if (!permissions) {
      unusable.push(file)
    }
    return permissions ?? {}
  })
  const rules: RestrictingRules = {}
  for (const kind of ['deny', 'ask'] as const) {
    const listed = sources
      .flatMap((source) => (Array.isArray(source[kind]) ? (source[kind] as unknown[]) : []))
      .filter((rule): rule is string => typeof rule === 'string')
      // These rules are passed on from outside the project's settings, where a single slash has another anchor.
      .map((rule) => rule.replace(ANCHORED_RULE, (_, tool: string) => `${tool}(${rulePath(folder)}/`))
    if (listed.length > 0) {
      rules[kind] = listed
    }
  }
  return { rules, unusable }
}
