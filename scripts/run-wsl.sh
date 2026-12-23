#!/usr/bin/env bash
# Start carbonide-app from WSL so the Electron window appears on Windows via WSLg.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

if [[ ! -r /proc/version ]] || ! grep -qiE 'microsoft|wsl' /proc/version; then
  echo "Run this script from the WSL checkout so the window can open on Windows." >&2
  exit 1
fi

wslg_x_socket=/mnt/wslg/.X11-unix/X0
client_x_socket=/tmp/.X11-unix/X0
wslg_wayland_socket=/mnt/wslg/runtime-dir/wayland-0

if [[ -z "${XDG_RUNTIME_DIR:-}" && -d /mnt/wslg/runtime-dir ]]; then
  export XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir
fi

# Leave an explicit DISPLAY alone. Default DISPLAY=:0 only for the WSLg X server,
# and only when clients can reach it at /tmp/.X11-unix/X0.
if [[ -z "${DISPLAY:-}" ]]; then
  if [[ -S "$wslg_x_socket" && -S "$client_x_socket" && "$client_x_socket" -ef "$wslg_x_socket" ]]; then
    export DISPLAY=:0
  elif [[ -S "$wslg_x_socket" && ! -S "$client_x_socket" ]]; then
    echo "WSLg is running, but /tmp/.X11-unix/X0 is missing, so DISPLAY=:0 cannot connect." >&2
    echo "Restore the WSLg X11 socket with:" >&2
    echo "  sudo rm -r /tmp/.X11-unix" >&2
    echo "  ln -s /mnt/wslg/.X11-unix /tmp/.X11-unix" >&2
    echo "Or restart WSL, then run this script again." >&2
    exit 1
  elif [[ -S "$client_x_socket" ]]; then
    echo "DISPLAY is unset, and /tmp/.X11-unix/X0 is not the WSLg socket." >&2
    echo "Set DISPLAY yourself if you intend to use that X server." >&2
    exit 1
  fi
fi

if [[ -z "${WAYLAND_DISPLAY:-}" ]]; then
  if [[ -n "${XDG_RUNTIME_DIR:-}" && -S "$XDG_RUNTIME_DIR/wayland-0" ]]; then
    export WAYLAND_DISPLAY=wayland-0
  elif [[ -S "$wslg_wayland_socket" ]]; then
    export WAYLAND_DISPLAY="$wslg_wayland_socket"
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
