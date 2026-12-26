import { createHash, type Hash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { readOpenedFile } from './contained-file'

export const PROJECT_SKILL_DIRS = ['.carbon/skills', '.claude/skills', '.agents/skills', '.cursor/skills', '.codex/skills']
export const USER_SKILL_DIRS = ['.claude/skills', '.agents/skills', '.cursor/skills', '.codex/skills']
const PROJECT_FILES = ['.mcp.json', '.cursor/mcp.json', '.codex/config.toml', '.claude/settings.json']
const USER_FILES = ['.cursor/mcp.json', '.claude/plugins/installed_plugins.json']
/** A skill folder can hold scripts and examples. More than this many files are not worth the wait. */
const MAX_ENTRIES = 2000
const MAX_DEPTH = 4
/** Vendors keep their history in some of these files, so they can grow to many megabytes. */
const MAX_FILE_BYTES = 32 * 1024 * 1024

function hashFolder(hash: Hash, dir: string, budget: { left: number }, depth = 0): void {
  let entries: string[]
  try {
    entries = readdirSync(dir).sort()
  } catch {
    return
  }
  for (const name of entries) {
    if (budget.left <= 0) {
      return
    }
    budget.left -= 1
    const path = join(dir, name)
    try {
      // This follows a link, because a skill is often a link to a shared folder.
      const stat = statSync(path)
      if (!stat.isDirectory()) {
        hash.update(`${path}\0${stat.size}\0${stat.mtimeMs}\n`)
      } else if (depth < MAX_DEPTH) {
        hash.update(`${path}\n`)
        hashFolder(hash, path, budget, depth + 1)
      }
    } catch {
      // A file that is gone by now shows up as a change the next time.
    }
  }
}

/**
 * Follows links, because many users keep their settings in a linked folder. A project can link one of these names to a
 * pipe or a device, which would never end.
 */
function readText(path: string): string {
  let fd: number | undefined
  try {
    // Without O_NONBLOCK, opening a named pipe would wait for a writer.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    const stat = fstatSync(fd)
    return stat.isFile() && stat.size <= MAX_FILE_BYTES ? readOpenedFile(fd, stat.size) : ''
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      closeSync(fd)
    }
  }
}

/** Named fields only. Vendors also keep counters in these files, which change with every turn. */
function jsonFields(path: string, fields: string[]): string {
  try {
    const parsed = JSON.parse(readText(path)) as Record<string, unknown> | null
    return JSON.stringify(fields.map((field) => parsed?.[field] ?? null))
  } catch {
    return ''
  }
}

/** The parts of a Codex config that set up MCP servers, plugins, and skills, in any form that TOML allows. */
function codexSetup(toml: string): string {
  try {
    const parsed = parse(toml, { integersAsBigInt: 'asNeeded' })
    return JSON.stringify(
      ['mcp_servers', 'plugins', 'skills', 'marketplaces'].map((field) => parsed[field] ?? null),
      // JSON has no form for a large integer.
      (_key, value: unknown) => (typeof value === 'bigint' ? String(value) : value)
    )
  } catch {
    // Codex cannot read this file either.
    return ''
  }
}

/** Changes when the skills, plugins, or MCP servers in a folder change. */
export function folderSetup(root: string): string {
  const hash = createHash('sha256')
  const budget = { left: MAX_ENTRIES }
  for (const dir of PROJECT_SKILL_DIRS) {
    hashFolder(hash, join(root, dir), budget)
  }
  for (const file of PROJECT_FILES) {
    hash.update(`${file}\0${readText(join(root, file))}\n`)
  }
  return hash.digest('hex')
}

/** Changes when the user's own skills, plugins, or MCP servers change. It reads no login. */
export function userSetup(home: string = homedir()): string {
  const hash = createHash('sha256')
  const budget = { left: MAX_ENTRIES }
  for (const dir of USER_SKILL_DIRS) {
    hashFolder(hash, join(home, dir), budget)
  }
  for (const file of USER_FILES) {
    hash.update(`${file}\0${readText(join(home, file))}\n`)
  }
  hash.update(jsonFields(join(home, '.claude.json'), ['mcpServers']))
  hash.update(jsonFields(join(home, '.claude/settings.json'), ['enabledPlugins']))
  hash.update(codexSetup(readText(join(home, '.codex/config.toml'))))
  return hash.digest('hex')
}
