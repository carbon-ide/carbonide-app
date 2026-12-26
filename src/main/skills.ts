import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { SkillsState } from '../shared/skills'
import { projectLayoutHash } from './layout'

/** One small file per project in Carbonide's app data, so the answer holds for this person only. */
function answerPath(userDataDir: string, root: string): string {
  return join(userDataDir, 'skills', `${projectLayoutHash(root)}.json`)
}

/** The version of the skills that the user said "Not now" to, or null when they never did. */
export function declinedSkills(userDataDir: string, root: string): number | null {
  try {
    const saved = JSON.parse(readFileSync(answerPath(userDataDir, root), 'utf8')) as { declined?: unknown } | null
    return typeof saved?.declined === 'number' ? saved.declined : null
  } catch {
    return null
  }
}

export function declineSkills(userDataDir: string, root: string, version: number): void {
  const path = answerPath(userDataDir, root)
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify({ declined: version })}\n`)
  renameSync(temp, path)
}

/** Adding is asked once per project, and an update once for each new version. */
export function shouldAsk({ offer, version }: SkillsState, declined: number | null): boolean {
  return offer === 'add' ? declined === null : offer === 'update' && (declined ?? 0) < version
}
