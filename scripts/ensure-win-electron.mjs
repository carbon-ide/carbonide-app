import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, readlinkSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const dest = process.argv[2]
const platform = process.argv[3] || 'win32'
const arch = process.argv[4] || 'x64'
const readyName = '.carbonide-complete'
const missingMetadataGraceMs = 5000
const foreignHeartbeatStaleMs = 20000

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
const ownerPath = join(lock, 'owner.json')
const legacyPidPath = join(lock, 'pid')

let heldToken = ''
let heldIno = 0
let heartbeat = null

function currentNamespace() {
  return {
    bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    pidNs: readlinkSync('/proc/self/ns/pid'),
    distro: process.env.WSL_DISTRO_NAME || ''
  }
}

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

function sameNamespace(owner) {
  const current = currentNamespace()
  return Boolean(owner?.bootId) && Boolean(owner?.pidNs) && owner.bootId === current.bootId && owner.pidNs === current.pidNs
}

async function readOwner() {
  try {
    const owner = JSON.parse(await readFile(ownerPath, 'utf8'))
    if (!owner || typeof owner.token !== 'string' || owner.token.length === 0) {
      return { status: 'unreadable' }
    }
    return { status: 'ok', owner }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return { status: 'unreadable' }
    }
  }

  try {
    const pid = Number((await readFile(legacyPidPath, 'utf8')).trim())
    if (!Number.isInteger(pid) || pid <= 0) {
      return { status: 'unreadable' }
    }
    return { status: 'legacy', owner: { pid } }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { status: 'missing' }
    }
    return { status: 'unreadable' }
  }
}

async function lockAgeMs() {
  try {
    const info = await stat(lock)
    return { status: 'ok', ageMs: Date.now() - info.mtimeMs, ino: info.ino }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { status: 'missing' }
    }
    return { status: 'unreadable' }
  }
}

async function staleLock() {
  const owner = await readOwner()
  if (owner.status === 'unreadable') {
    return null
  }

  const age = await lockAgeMs()
  if (age.status !== 'ok') {
    return null
  }

  if (owner.status === 'missing') {
    return age.ageMs > missingMetadataGraceMs ? { token: '', ino: age.ino } : null
  }

  if (owner.status === 'ok' && sameNamespace(owner.owner)) {
    return ownerAlive(owner.owner.pid) ? null : { token: owner.owner.token, ino: age.ino }
  }

  if (owner.status === 'legacy' && ownerAlive(owner.owner.pid)) {
    return null
  }

  return age.ageMs > foreignHeartbeatStaleMs ? { token: owner.owner?.token || '', ino: age.ino } : null
}

async function removeCheckedLock(checked) {
  const age = await lockAgeMs()
  if (age.status !== 'ok' || age.ino !== checked.ino) {
    return false
  }

  if (checked.token) {
    const owner = await readOwner()
    if (owner.status !== 'ok' || owner.owner.token !== checked.token) {
      return false
    }
  }

  const parked = `${lock}.reclaim-${checked.token || checked.ino}-${process.pid}`
  try {
    await rename(lock, parked)
  } catch {
    return false
  }

  try {
    const parkedInfo = await stat(parked)
    if (parkedInfo.ino !== checked.ino) {
      await rename(parked, lock).catch(() => {})
      return false
    }
    if (checked.token) {
      const parkedOwner = JSON.parse(await readFile(join(parked, 'owner.json'), 'utf8'))
      if (parkedOwner.token !== checked.token) {
        await rename(parked, lock).catch(() => {})
        return false
      }
    }
  } catch {
    await rename(parked, lock).catch(() => {})
    return false
  }

  await rm(parked, { recursive: true, force: true })
  return true
}

async function writeOwner(token) {
  const namespace = currentNamespace()
  const payload = `${JSON.stringify({
    token,
    pid: process.pid,
    bootId: namespace.bootId,
    pidNs: namespace.pidNs,
    distro: namespace.distro
  })}\n`
  const tempPath = join(lock, `owner.${process.pid}.tmp`)
  await writeFile(tempPath, payload)
  await rename(tempPath, ownerPath)
}

function startHeartbeat() {
  heartbeat = setInterval(() => {
    const now = new Date()
    void utimes(lock, now, now).catch(() => {})
  }, 2000)
  heartbeat.unref?.()
}

function stopHeartbeat() {
  if (heartbeat) {
    clearInterval(heartbeat)
    heartbeat = null
  }
}

async function releaseHeldLock() {
  stopHeartbeat()
  if (!heldToken) {
    return
  }
  const token = heldToken
  const ino = heldIno
  heldToken = ''
  heldIno = 0
  await removeCheckedLock({ token, ino })
}

async function acquireLock() {
  await mkdir(dirname(dest), { recursive: true })
  for (let attempt = 0; attempt < 180; attempt += 1) {
    if (isComplete(dest)) {
      return false
    }
    try {
      await mkdir(lock)
      const token = randomBytes(16).toString('hex')
      try {
        await writeOwner(token)
      } catch (error) {
        await rm(lock, { recursive: true, force: true })
        throw error
      }
      heldToken = token
      heldIno = (await stat(lock)).ino
      startHeartbeat()
      return true
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw error
      }
      const stale = await staleLock()
      if (stale) {
        await removeCheckedLock(stale)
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
    await releaseHeldLock()
  }
}

try {
  await publishElectron()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}
