import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { readBoundedFile } from './instructions'

export type RestrictingRules = { deny?: string[]; ask?: string[] }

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

function readPermissions(cwd: string, file: string): Record<string, unknown> {
  try {
    const settings = JSON.parse(readBoundedFile(cwd, join(cwd, file))?.text ?? '{}')
    return settings?.permissions ?? {}
  } catch {
    return {}
  }
}

/**
 * The project's `deny` and `ask` rules. They can only restrict Claude, so they apply before the project is trusted.
 * Nothing else in these files is returned, because the rest can grant access or run commands.
 */
export function projectRestrictions(cwd: string): RestrictingRules {
  const sources = SETTINGS_FILES.map((file) => readPermissions(cwd, file))
  const rules: RestrictingRules = {}
  for (const kind of ['deny', 'ask'] as const) {
    const listed = sources
      .flatMap((source) => (Array.isArray(source[kind]) ? (source[kind] as unknown[]) : []))
      .filter((rule): rule is string => typeof rule === 'string')
      // These rules are passed on from outside the project's settings, where a single slash has another anchor.
      .map((rule) => rule.replace(ANCHORED_RULE, (_, tool: string) => `${tool}(${rulePath(realpathSync(cwd))}/`))
    if (listed.length > 0) {
      rules[kind] = listed
    }
  }
  return rules
}
