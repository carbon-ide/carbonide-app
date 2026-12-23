#!/usr/bin/env bash
# Detect the host OS, prepare Electron for that OS, and start carbonide-app.
# On WSL, prompt for WSL Linux or native Windows unless --linux or --windows is passed.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

exec node "$root/scripts/launch.mjs" "$@"
