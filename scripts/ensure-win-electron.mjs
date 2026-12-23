import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const dest = process.argv[2]
const platform = process.argv[3] || 'win32'
const arch = process.argv[4] || 'x64'

if (!dest) {
  console.error('Usage: node scripts/ensure-win-electron.mjs <dest-dir> [platform] [arch]')
  process.exit(1)
}

const exe = join(dest, 'electron.exe')
if (existsSync(exe)) {
  process.exit(0)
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

await rm(dest, { recursive: true, force: true })
await mkdir(dest, { recursive: true })
await extract(zipPath, { dir: dest })

if (!existsSync(exe)) {
  console.error(`Windows Electron did not extract to ${exe}`)
  process.exit(1)
}
