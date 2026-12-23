#!/usr/bin/env bash
# Start carbonide-app from WSL so the Electron window appears on Windows via WSLg.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

if [[ ! -r /proc/version ]] || ! grep -qiE 'microsoft|wsl' /proc/version; then
  echo "Run this script from the WSL checkout so the window can open on Windows." >&2
  exit 1
fi

if [[ -z "${XDG_RUNTIME_DIR:-}" && -d /mnt/wslg/runtime-dir ]]; then
  export XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir
fi

if [[ -z "${DISPLAY:-}" ]]; then
  if [[ -S /mnt/wslg/.X11-unix/X0 || -S /tmp/.X11-unix/X0 ]]; then
    export DISPLAY=:0
  fi
fi

if [[ -z "${WAYLAND_DISPLAY:-}" ]]; then
  runtime_dir="${XDG_RUNTIME_DIR:-/mnt/wslg/runtime-dir}"
  if [[ -S "$runtime_dir/wayland-0" || -S /mnt/wslg/runtime-dir/wayland-0 ]]; then
    export WAYLAND_DISPLAY=wayland-0
  fi
fi

if [[ -z "${DISPLAY:-}" && -z "${WAYLAND_DISPLAY:-}" ]]; then
  echo "No WSLg display found. Enable WSLg GUI apps, then run this script again." >&2
  exit 1
fi

if [[ ! -d "$root/node_modules" ]]; then
  echo "Install dependencies first: npm install" >&2
  exit 1
fi

exec npm run dev
