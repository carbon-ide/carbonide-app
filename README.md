# carbonide-app

TypeScript + Electron v1 shell for Carbonide.

This is a starter window, not the full IDE. Later work can add the editor, terminal, and graph canvas.

## Requirements

- Node.js `^22.12.0`, `^24.0.0`, or `>=26.0.0` (odd-numbered releases such as 23 and 25 are unsupported)
- npm

## Install

```bash
npm install
```

## Run

```bash
npm run dev
```

The app opens a graphite window (`#101114`) with the word Carbonide.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the Electron app with hot reload |
| `npm run build` | Compile main, preload, and renderer to `out/` |
| `npm run typecheck` | Typecheck main/preload and renderer |
| `npm test` | Run unit tests |
| `npm run preview` | Launch the production build |

## Project layout

- `src/main` — Electron main process
- `src/preload` — isolated preload bridge
- `src/renderer` — Vite + React UI

The renderer runs with context isolation on and Node integration off.
