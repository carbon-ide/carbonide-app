#!/usr/bin/env node
// Detect the host OS, prepare Electron for the launch target, and start the app.
import { randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stdin, stdout } from 'node:process'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const electronRoot = join(root, 'node_modules', 'electron')

function fail(message) {
  console.error(message)
  process.exit(1)
}

function isWsl() {
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) {
    return true
  }
  try {
    return /microsoft|wsl/i.test(readFileSync('/proc/version', 'utf8'))
  } catch {
    return false
  }
}

function hostOs() {
  if (process.platform === 'win32') {
    return 'windows'
  }
  if (process.platform === 'darwin') {
    return 'macos'
  }
  if (process.platform === 'linux') {
    return isWsl() ? 'wsl' : 'linux'
  }
  fail(`Unsupported operating system: ${process.platform}`)
}

function parseTargetFlag(argv) {
  const flags = argv.filter((arg) => arg === '--linux' || arg === '--windows')
  if (flags.length > 1) {
    fail('Choose only one of --linux or --windows.')
  }
  if (argv.some((arg) => arg.startsWith('-') && arg !== '--linux' && arg !== '--windows')) {
    fail('Usage: node scripts/launch.mjs [--linux|--windows]')
  }
  if (flags[0] === '--linux') {
    return 'linux'
  }
  if (flags[0] === '--windows') {
    return 'windows'
  }
  return null
}

function isSocket(path) {
  try {
    return statSync(path).isSocket()
  } catch {
    return false
  }
}

function windowsElectronReady(dir) {
  return existsSync(join(dir, 'electron.exe')) && existsSync(join(dir, '.carbonide-complete'))
}

function sameFile(left, right) {
  try {
    const a = statSync(left)
    const b = statSync(right)
    return a.ino === b.ino && a.dev === b.dev
  } catch {
    return false
  }
}

function prepareWslgDisplay(env) {
  const wslgXSocket = '/mnt/wslg/.X11-unix/X0'
  const clientXSocket = '/tmp/.X11-unix/X0'
  const wslgWaylandSocket = '/mnt/wslg/runtime-dir/wayland-0'
  const wslgRuntimeDir = '/mnt/wslg/runtime-dir'

  if (!env.XDG_RUNTIME_DIR && existsSync(wslgRuntimeDir)) {
    env.XDG_RUNTIME_DIR = wslgRuntimeDir
  }

  if (!env.DISPLAY) {
    if (isSocket(wslgXSocket) && isSocket(clientXSocket) && sameFile(clientXSocket, wslgXSocket)) {
      env.DISPLAY = ':0'
    } else if (isSocket(wslgXSocket) && !isSocket(clientXSocket)) {
      console.error(
        [
          'WSLg X11 is not usable because /tmp/.X11-unix/X0 is missing.',
          'Continuing with Wayland if it is available.',
          'To restore the X11 socket:',
          '  sudo rm -r /tmp/.X11-unix',
          '  ln -s /mnt/wslg/.X11-unix /tmp/.X11-unix'
        ].join('\n')
      )
    } else if (isSocket(clientXSocket)) {
      console.error(
        'DISPLAY is unset, and /tmp/.X11-unix/X0 is not the WSLg socket. Continuing with Wayland if it is available.'
      )
    }
  }

  if (!env.WAYLAND_DISPLAY) {
    if (env.XDG_RUNTIME_DIR && isSocket(join(env.XDG_RUNTIME_DIR, 'wayland-0'))) {
      env.WAYLAND_DISPLAY = 'wayland-0'
    } else if (isSocket(wslgWaylandSocket)) {
      env.WAYLAND_DISPLAY = wslgWaylandSocket
    }
  }

  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    fail('No WSLg display found. Enable WSLg GUI apps, then run this script again.')
  }

  if (!env.DISPLAY) {
    env.ELECTRON_CLI_ARGS = JSON.stringify(['--ozone-platform=wayland'])
  }
}

function readCommand(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.status !== 0) {
    return ''
  }
  return (result.stdout || '').replace(/\r/g, '').trim()
}

function electronArch() {
  if (process.arch === 'x64') {
    return 'x64'
  }
  if (process.arch === 'arm64') {
    return 'arm64'
  }
  fail(`Unsupported CPU architecture for Electron: ${process.arch}`)
}

function hostElectronBinary() {
  const pathFile = join(electronRoot, 'path.txt')
  if (!existsSync(pathFile)) {
    return null
  }
  return join(electronRoot, 'dist', readFileSync(pathFile, 'utf8').trim())
}

function ensureHostElectron() {
  const binary = hostElectronBinary()
  if (binary && existsSync(binary)) {
    return
  }
  console.log('Downloading Electron for this OS...')
  const result = spawnSync(process.execPath, [join(electronRoot, 'install.js')], {
    cwd: root,
    stdio: 'inherit'
  })
  if (result.status !== 0) {
    fail('Electron failed to install for this OS. Run npm install, then try again.')
  }
  const installed = hostElectronBinary()
  if (!installed || !existsSync(installed)) {
    fail('Electron is still missing after install. Run npm install, then try again.')
  }
}

function ensureWindowsElectronFromWsl() {
  if (!readCommand('powershell.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'])) {
    fail('Windows PowerShell is required to locate the native Electron cache.')
  }
  const winLocalAppData = readCommand('powershell.exe', [
    '-NoProfile',
    '-Command',
    "[Environment]::GetFolderPath('LocalApplicationData')"
  ])
  if (!winLocalAppData) {
    fail('Could not read the Windows Local AppData folder.')
  }
  const linuxLocalAppData = readCommand('wslpath', ['-u', winLocalAppData])
  if (!linuxLocalAppData) {
    fail('wslpath is required to translate the Windows Electron cache path.')
  }

  const version = JSON.parse(readFileSync(join(electronRoot, 'package.json'), 'utf8')).version
  const dest = join(linuxLocalAppData, 'carbonide-app', `electron-win32-${electronArch()}-${version}`)
  const exe = join(dest, 'electron.exe')
  if (!windowsElectronReady(dest)) {
    console.log(`Downloading native Windows Electron ${version}...`)
    const result = spawnSync(process.execPath, [join(root, 'scripts', 'ensure-win-electron.mjs'), dest, 'win32', electronArch()], {
      cwd: root,
      stdio: 'inherit'
    })
    if (result.status !== 0 || !windowsElectronReady(dest)) {
      fail(`Windows Electron did not extract to ${exe}`)
    }
  }
  return exe
}

async function chooseWslTarget(flagTarget) {
  if (flagTarget) {
    return flagTarget
  }

  stdout.write('WSL detected. Choose a launch target:\n')
  stdout.write('  1) WSL Linux\n')
  stdout.write('  2) Native Windows\n')

  const rl = createInterface({ input: stdin, output: stdout })
  try {
    while (true) {
      let answer
      try {
        answer = (await rl.question('Enter 1 or 2: ')).trim()
      } catch {
        fail('No launch target selected.')
      }
      if (answer === '1' || answer.toLowerCase() === 'linux') {
        return 'linux'
      }
      if (answer === '2' || answer.toLowerCase() === 'windows') {
        return 'windows'
      }
      if (answer === '') {
        fail('No launch target selected.')
      }
      stdout.write('Enter 1 for WSL Linux or 2 for Native Windows.\n')
    }
  } finally {
    rl.close()
  }
}

function launchDev(env) {
  const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'dev'], {
    cwd: root,
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  })

  const stop = (signal) => {
    if (!child.killed) {
      child.kill(signal)
    }
  }
  process.on('SIGINT', () => stop('SIGINT'))
  process.on('SIGTERM', () => stop('SIGTERM'))

  child.on('exit', (code, signal) => {
    if (signal) {
      process.exit(1)
    }
    process.exit(code ?? 1)
  })
}

async function main() {
  process.chdir(root)

  if (!existsSync(join(root, 'node_modules')) || !existsSync(electronRoot)) {
    fail('Install dependencies first: npm install')
  }

  const os = hostOs()
  const flagTarget = parseTargetFlag(process.argv.slice(2))
  const env = { ...process.env }

  if (os !== 'wsl' && flagTarget) {
    fail('--linux and --windows apply only when launching from WSL.')
  }

  let target = os
  if (os === 'wsl') {
    target = await chooseWslTarget(flagTarget)
  } else if (os === 'macos') {
    target = 'macos'
  } else if (os === 'windows') {
    target = 'windows'
  } else {
    target = 'linux'
  }

  if (target === 'windows' && os === 'wsl') {
    console.log('Preparing native Windows Electron...')
    env.ELECTRON_EXEC_PATH = ensureWindowsElectronFromWsl()
    env.CARBONIDE_DEV_LAUNCH_TOKEN = randomBytes(16).toString('hex')
    const names = new Set((env.WSLENV || '').split(':').filter(Boolean))
    names.add('ELECTRON_RENDERER_URL')
    names.add('CARBONIDE_DEV_LAUNCH_TOKEN')
    env.WSLENV = [...names].join(':')
  } else {
    if (target === 'linux' && os === 'wsl') {
      prepareWslgDisplay(env)
    }
    delete env.ELECTRON_EXEC_PATH
    console.log(`Preparing ${target} Electron...`)
    ensureHostElectron()
  }

  console.log(`Launching Carbonide for ${target === 'linux' && os === 'wsl' ? 'WSL Linux' : target}...`)
  launchDev(env)
}

await main()
