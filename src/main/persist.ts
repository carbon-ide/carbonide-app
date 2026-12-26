import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { canonicalPath, folderIdentity, isSameFolder } from '../host/run-files'
import {
  DEFAULT_SETTINGS,
  parseSettings,
  rememberRecentProject,
  type CarbonideSettings,
  type SettingsPatch,
  type ThemeName,
  type WindowBounds
} from '../shared/ipc'

export function settingsPath(userDataDir: string): string {
  return join(userDataDir, 'carbonide-state.json')
}

export function readSettings(userDataDir: string): CarbonideSettings {
  try {
    const text = readFileSync(settingsPath(userDataDir), 'utf8')
    return parseSettings(JSON.parse(text) as unknown)
  } catch {
    return { ...DEFAULT_SETTINGS, recentProjects: [] }
  }
}

/** The settings for the window. A mode that was saved for a folder that is no longer at its path is left out. */
export function settingsForWindow(settings: CarbonideSettings): CarbonideSettings {
  const saved = Object.entries(settings.permissionModes)
  return {
    ...settings,
    permissionModes: Object.fromEntries(saved.filter(([root, { folder }]) => isSameFolder(canonicalPath(root), folder)))
  }
}

export function writeSettings(userDataDir: string, settings: CarbonideSettings): void {
  const filePath = settingsPath(userDataDir)
  mkdirSync(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.tmp`
  writeFileSync(tempPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  renameSync(tempPath, filePath)
}

export function updateSettings(
  userDataDir: string,
  patch: SettingsPatch & {
    lastProjectPath?: string | null
    recentProjects?: string[]
    windowBounds?: WindowBounds | null
    theme?: ThemeName
  }
): CarbonideSettings {
  const current = readSettings(userDataDir)
  const { permissionMode } = patch
  const folder = permissionMode ? folderIdentity(canonicalPath(permissionMode.root)) : null
  const next: CarbonideSettings = {
    theme: patch.theme ?? current.theme,
    lastProjectPath:
      patch.lastProjectPath === undefined ? current.lastProjectPath : patch.lastProjectPath,
    recentProjects: patch.recentProjects ?? current.recentProjects,
    windowBounds: patch.windowBounds === undefined ? current.windowBounds : patch.windowBounds,
    chat: { ...current.chat, ...patch.chat },
    permissionModes:
      permissionMode && folder
        ? { ...current.permissionModes, [permissionMode.root]: { mode: permissionMode.mode, folder } }
        : current.permissionModes
  }
  writeSettings(userDataDir, next)
  return next
}

export function rememberOpenedProject(userDataDir: string, path: string): CarbonideSettings {
  const current = readSettings(userDataDir)
  return updateSettings(userDataDir, {
    lastProjectPath: path,
    recentProjects: rememberRecentProject(current.recentProjects, path)
  })
}

/** Clears the saved project only if it is still `path`. Nothing can be saved between the check and the write. */
export function forgetLastProject(userDataDir: string, path: string): void {
  if (readSettings(userDataDir).lastProjectPath === path) {
    updateSettings(userDataDir, { lastProjectPath: null })
  }
}
