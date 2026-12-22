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

`npm install` also downloads Switzer from Fontshare into `src/renderer/src/fonts/switzer/`. Those font files stay local and are not committed. Run `npm run fonts` to fetch them again.

## Run

```bash
npm run dev
```

The app opens a graphite window (`#101114`) with the A4.F1 forms gallery, the A4.F2 feedback and status gallery, the A4.F3 navigation and layout gallery, the A4.F4 overlays gallery, the A4.F5 data display gallery, and the A4.F6 graph and IDE gallery.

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
- `src/renderer` — Vite + React UI, including A4.C1 form controls, A4.C2 feedback components, A4.C3 navigation and layout chrome, A4.C4 overlays, A4.C5 Tree, and A4.C6 graph / IDE components under `src/renderer/src/ui`

The renderer runs with context isolation on and Node integration off.

Shared design tokens live in `src/renderer/src/tokens.css`. `src/renderer/src/styles.css` imports that file. Dark graphite is the default (`:root` / `[data-theme="graphite"]`). Light docs mode is `[data-theme="docs"]`. Component-only values such as labels, hover colors, and NodeCard flow colors stay in `styles.css`.
