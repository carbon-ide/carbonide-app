import { randomUUID } from 'node:crypto'
import { mkdir, writeFile, rename, unlink, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const families = [
  {
    name: 'Switzer',
    query: 'switzer@400,500,600',
    outDir: join(root, 'src/renderer/src/fonts/switzer'),
    files: [
      { weight: 400, file: 'Switzer-Regular.woff2' },
      { weight: 500, file: 'Switzer-Medium.woff2' },
      { weight: 600, file: 'Switzer-Semibold.woff2' }
    ]
  },
  {
    name: 'Supreme',
    query: 'supreme@400',
    outDir: join(root, 'src/renderer/src/fonts/supreme'),
    files: [{ weight: 400, file: 'Supreme-Regular.woff2' }]
  }
]

async function isWoff2(path) {
  try {
    const bytes = await readFile(path)
    return bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'wOF2'
  } catch {
    return false
  }
}

async function download(url, dest) {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Failed to download ${url}: ${response.status}`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length < 4 || bytes.subarray(0, 4).toString('ascii') !== 'wOF2') {
    throw new Error(`Fontshare did not return a WOFF2 file for ${url}`)
  }

  const temp = `${dest}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, bytes)
    await rename(temp, dest)
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    throw error
  }
}

function faceUrl(css, family, weight) {
  const blocks = css.split('@font-face')
  const block = blocks.find(
    (part) => part.includes(`font-family: '${family}'`) && part.includes(`font-weight: ${weight}`)
  )
  const match = block?.match(/url\('(\/\/cdn\.fontshare\.com\/[^']+\.woff2)'\)/)
  if (!match) {
    throw new Error(`Fontshare CSS did not include ${family} weight ${weight}`)
  }
  return `https:${match[1]}`
}

for (const family of families) {
  const missing = []
  for (const item of family.files) {
    if (!(await isWoff2(join(family.outDir, item.file)))) {
      missing.push(item)
    }
  }
  if (missing.length === 0) {
    continue
  }

  const cssResponse = await fetch(`https://api.fontshare.com/v2/css?f[]=${family.query}&display=swap`)
  if (!cssResponse.ok) {
    throw new Error(`Failed to fetch ${family.name} CSS from Fontshare: ${cssResponse.status}`)
  }
  const css = await cssResponse.text()
  await mkdir(family.outDir, { recursive: true })

  for (const item of missing) {
    await download(faceUrl(css, family.name, item.weight), join(family.outDir, item.file))
  }
}
