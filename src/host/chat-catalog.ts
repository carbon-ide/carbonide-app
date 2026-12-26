import { readdirSync, type Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ChatCatalog, ChatSkill } from '../shared/chat'
import { PROJECT_SKILL_DIRS, USER_SKILL_DIRS } from './agent-setup'
import { readBoundedFile, skillHeader } from './adapters/instructions'
import { RUN_SKIP_DIRS } from './run-files'

const MAX_FILES = 10_000

/** The files and folders of a project, nearest first, so a very large project still lists its top folders. */
async function projectFiles(root: string): Promise<string[]> {
  const found: string[] = []
  let level = ['']
  while (level.length > 0 && found.length < MAX_FILES) {
    const next: string[] = []
    for (const folder of level) {
      let entries: Dirent[]
      try {
        entries = await readdir(join(root, folder), { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : 1))) {
        if (entry.isDirectory() && !RUN_SKIP_DIRS.has(entry.name)) {
          found.push(`${folder}${entry.name}/`)
          next.push(`${folder}${entry.name}/`)
        } else if (entry.isFile()) {
          found.push(`${folder}${entry.name}`)
        }
      }
      if (found.length >= MAX_FILES) {
        break
      }
    }
    level = next
  }
  return found.slice(0, MAX_FILES)
}

function skillsIn(root: string, dirs: string[], absolute: boolean): ChatSkill[] {
  return dirs.flatMap((dir) => {
    let names: string[]
    try {
      names = readdirSync(join(root, dir)).sort()
    } catch {
      return []
    }
    return names.flatMap((folder) => {
      const path = `${dir}/${folder}/SKILL.md`
      const header = skillHeader(readBoundedFile(root, join(root, path))?.text ?? '')
      return header ? [{ ...header, path: absolute ? join(root, path) : path }] : []
    })
  })
}

/** A skill of the project comes before a skill of the user with the same name. */
export async function readChatCatalog(root: string, home: string = homedir()): Promise<ChatCatalog> {
  const skills = new Map<string, ChatSkill>()
  for (const skill of [...skillsIn(root, PROJECT_SKILL_DIRS, false), ...skillsIn(home, USER_SKILL_DIRS, true)]) {
    if (!skills.has(skill.name)) {
      skills.set(skill.name, skill)
    }
  }
  return { files: await projectFiles(root), skills: [...skills.values()] }
}
