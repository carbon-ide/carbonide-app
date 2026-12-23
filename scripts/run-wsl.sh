#!/usr/bin/env bash
# Start carbonide-app from WSL with native Windows Electron.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

if [[ ! -r /proc/version ]] || ! grep -qiE 'microsoft|wsl' /proc/version; then
  echo "Run this script from the WSL checkout so it can start native Windows Electron." >&2
  exit 1
fi

if [[ ! -d "$root/node_modules/electron" ]]; then
  echo "Install dependencies first: npm install" >&2
  exit 1
fi

if ! command -v powershell.exe >/dev/null 2>&1; then
  echo "Windows PowerShell is required to locate the native Electron cache." >&2
  exit 1
fi

if ! command -v wslpath >/dev/null 2>&1; then
  echo "wslpath is required to translate the Windows Electron cache path." >&2
  exit 1
fi

win_local_appdata="$(powershell.exe -NoProfile -Command "[Environment]::GetFolderPath('LocalApplicationData')" | tr -d '\r')"
if [[ -z "$win_local_appdata" ]]; then
  echo "Could not read the Windows Local AppData folder." >&2
  exit 1
fi

linux_local_appdata="$(wslpath -u "$win_local_appdata")"
electron_version="$(node -p "require('./node_modules/electron/package.json').version")"

case "$(uname -m)" in
  x86_64) electron_arch=x64 ;;
  aarch64 | arm64) electron_arch=arm64 ;;
  *)
    echo "Unsupported CPU architecture for native Windows Electron: $(uname -m)" >&2
    exit 1
    ;;
esac

win_electron_dir="$linux_local_appdata/carbonide-app/electron-win32-${electron_arch}-${electron_version}"
win_electron_exe="$win_electron_dir/electron.exe"

if [[ ! -f "$win_electron_exe" ]]; then
  echo "Downloading native Windows Electron ${electron_version}..."
  node "$root/scripts/ensure-win-electron.mjs" "$win_electron_dir" win32 "$electron_arch"
fi

export ELECTRON_EXEC_PATH="$win_electron_exe"

# electron-vite sets ELECTRON_RENDERER_URL in Linux; WSL only forwards it to
# Windows Electron when the name is listed in WSLENV.
case ":${WSLENV:-}:" in
  *:ELECTRON_RENDERER_URL:*) ;;
  *) export WSLENV="${WSLENV:+$WSLENV:}ELECTRON_RENDERER_URL" ;;
esac

exec npm run dev
