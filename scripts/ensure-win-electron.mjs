import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const dest = process.argv[2]
const platform = process.argv[3] || 'win32'
const arch = process.argv[4] || 'x64'
const readyName = '.carbonide-complete'

if (!dest) {
  console.error('Usage: node scripts/ensure-win-electron.mjs <dest-dir> [platform] [arch]')
  process.exit(1)
}

function isComplete(dir) {
  return existsSync(join(dir, 'electron.exe')) && existsSync(join(dir, readyName))
}

async function wait(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

const lock = `${dest}.lock`
const lockPidPath = join(lock, 'pid')

function ownerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

async function lockOwnerStopped() {
  try {
    const raw = (await readFile(lockPidPath, 'utf8')).trim()
    const pid = Number(raw)
    if (Number.isInteger(pid) && pid > 0) {
      return !ownerAlive(pid)
    }
  } catch {
    // The owner may still be writing the pid file.
  }

  try {
    const info = await stat(lock)
    return Date.now() - info.mtimeMs > 5000
  } catch {
    return true
  }
}

async function acquireLock() {
  await mkdir(dirname(dest), { recursive: true })
  for (let attempt = 0; attempt < 180; attempt += 1) {
    if (isComplete(dest)) {
      return false
    }
    try {
      await mkdir(lock)
      await writeFile(lockPidPath, `${process.pid}\n`)
      return true
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        await rm(lock, { recursive: true, force: true })
        throw error
      }
      if (await lockOwnerStopped()) {
        await rm(lock, { recursive: true, force: true })
        continue
      }
      await wait(500)
    }
  }
  throw new Error(`Timed out waiting for the Windows Electron cache at ${dest}`)
}

async function publishElectron() {
  if (isComplete(dest)) {
    return
  }

  const locked = await acquireLock()
  if (!locked) {
    return
  }

  let staging = ''
  try {
    if (isComplete(dest)) {
      return
    }

    const { downloadArtifact } = require('@electron/get')
    const { extract } = require('@electron-internal/extract-zip')
    const { version } = require('electron/package.json')
    const checksums = require('electron/checksums.json')

    const zipPath = await downloadArtifact({
      version,
      artifactName: 'electron',
      platform,
      arch,
      checksums
    })

    staging = await mkdtemp(join(dirname(dest), 'electron-extract-'))
    await extract(zipPath, { dir: staging })

    const stagedExe = join(staging, 'electron.exe')
    if (!existsSync(stagedExe)) {
      throw new Error(`Windows Electron did not extract to ${stagedExe}`)
    }

    await writeFile(join(staging, readyName), `${version}\n`)
    await rm(dest, { recursive: true, force: true })
    await rename(staging, dest)
    staging = ''

    if (!isComplete(dest)) {
      throw new Error(`Windows Electron did not publish a complete cache at ${dest}`)
    }
  } finally {
    if (staging) {
      await rm(staging, { recursive: true, force: true })
    }
    await rm(lock, { recursive: true, force: true })
  }
}

try {
  await publishElectron()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}
