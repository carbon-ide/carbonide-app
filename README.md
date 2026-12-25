# carbonide-app

TypeScript + Electron shell for Carbonide.

This is the Stage 2 product window: a branded Carbonide app that talks to a local Node host, opens a Next.js folder, and draws the project graph on the center canvas. Agents, the editor, and the terminal come later.

## Requirements

- Node.js `^22.12.0`, `^24.0.0`, or `>=26.0.0` (odd-numbered releases such as 23 and 25 are unsupported)
- npm

## Install

```bash
npm install
```

`npm install` also downloads Switzer and Supreme Regular from Fontshare into `src/renderer/src/fonts/`. Those font files stay local and are not committed. Run `npm run fonts` to fetch them again. The window icon is the chosen atom-orbit mark.

## Run

```bash
npm run dev
```

Or use the launcher. It detects the current OS, prepares Electron for that OS, and starts the app:

```bash
npm run launch
```

On WSL the launcher asks whether to start WSL Linux or native Windows. Pass `--linux` or `--windows` to skip the prompt. `./scripts/run-wsl.sh` runs the same launcher.

The app opens a graphite Carbonide window. The host heartbeat appears in the status bar. Use **Open project** and choose a Next.js folder such as `fixtures/mini-next`. The center canvas shows Pages, API, and Shared. Click a capability, then a feature, then a file, then a function. Breadcrumbs on the canvas jump back up. Saving a file in that folder writes `project.changed` to the console and rebuilds the map. Default card positions come from the graph. Cards you drag are stored in Carbonide's app data, one file per project.

An agent run edits a git worktree, or a copied folder when the project is not a git repository or the opened folder is ignored by the enclosing repository. The open project, map, and briefs stay unchanged until you accept or discard. Accept copies the isolated files onto the open project. Ignored files created by the run stay out of that copy. Discard removes the isolated copy. Carbonide does not commit.

### Claude

The host drives Claude through `@anthropic-ai/claude-agent-sdk`. There is no chat screen for it yet.

- **Binary.** The SDK runs the binary from its own platform package. If that package is missing, Carbonide passes the `claude` on your `PATH` to the SDK as `pathToClaudeCodeExecutable`. On Windows that must be `claude.exe`, because the SDK cannot start an npm `.cmd` shim.
- **Login.** Carbonide has no Claude sign-in. Set `ANTHROPIC_API_KEY`, or sign in with the vendor tool. Carbonide asks `claude auth status` and never reads a credential file.
- **Project settings.** A session loads the project and local settings only when the request sets `trustProject`, because a project's hooks and `.mcp.json` servers run commands without asking. The caller must ask the user first. In a trusted project, `CLAUDE.md`, skills, hooks, and permission rules apply. Otherwise only the user settings load, and `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, and `.claude/rules` are added to the system prompt as text. Files above the worktree are not read. The project's `deny` and `ask` rules still apply then, because they can only restrict. As in Claude Code, that includes `.claude/settings.local.json` at the root of the main checkout, except on Windows. If one of those settings files exists but cannot be used, the session sends a `warning` event that names it. Other instruction files, such as `AGENTS.md`, are always added there.
- **Rewind.** Rewinding restores files that Claude edited with its file tools and drops the later turns from the conversation. It does not undo shell commands or most subagent edits, and it cannot go back past a compaction.

The Stage 0 component galleries stay available in development at `?gallery=1`.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the Electron app with hot reload |
| `npm run launch` | Detect the OS, prepare Electron, and launch the app. On WSL, choose Linux or Windows |
| `./scripts/run-wsl.sh` | Same launcher as `npm run launch` |
| `npm run build` | Compile main, host, preload, and renderer to `out/` |
| `npm run typecheck` | Typecheck main/host/preload and renderer |
| `npm test` | Run unit tests |
| `npm run preview` | Launch the production build |

## Project layout

- `src/main` — Electron main process: window, dialogs, persistence, personal layouts, IPC broker
- `src/host` — utility process: heartbeat, Next.js detection, file watch, graph load, and the shared adapter session host
- `src/preload` — isolated preload bridge (`window.carbonide`)
- `src/shared` — channel names, payloads, graph types, adapter types, and `CarbonideApi`
- `src/renderer` — Vite + React UI, scene focus, and XYFlow canvas
- `fixtures/mini-next` — Next.js sample with Pages, API, Shared, and a function call
- `fixtures/not-next` — folder used to check the non-Next reject path

The renderer runs with context isolation on and Node integration off. The host runs in an Electron utility process. Main brokers the window, native dialogs, and IPC.

Shared design tokens live in `src/renderer/src/tokens.css`. `src/renderer/src/styles.css` imports that file. Dark graphite is the default (`:root` / `[data-theme="graphite"]`). Light docs mode is `[data-theme="docs"]`. Product chrome uses Switzer; the wordmark uses Supreme Regular; the console uses JetBrains Mono.
