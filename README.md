# carbonide-app

TypeScript + Electron shell for Carbonide.

This is the Stage 2 product window: a branded Carbonide app that talks to a local Node host, opens a Next.js folder, and draws the project graph on the center canvas. The rail on the right is a chat with a coding agent. The editor and the terminal come later.

## Requirements

- Node.js `^22.13.0`, `^24.0.0`, or `>=26.0.0` (odd-numbered releases such as 23 and 25 are unsupported)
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

An agent run edits a git worktree, or a copied folder when the project is not a git repository or the opened folder is ignored by the enclosing repository. When you open a subfolder of a repository, the worktree holds the whole repository, and the agent can read files outside the subfolder, because its working directory does not limit what it can read. The open project, map, and briefs stay unchanged until you accept or discard. Accept combines the agent's edits with whatever changed in the open project since the run started, line by line, with or without git. Where both changed the same block of neighbouring lines, the agent's version of the whole block wins. Where a file such as an image cannot be combined by line, the agent's version of the file wins. Carbonide then keeps a backup of the replaced file next to its run data, and names the file and the backup folder in the run list. An interrupted Accept is finished the next time Carbonide starts. If that is not possible, the run stays listed and you can accept again or discard it. If the saved state of the Accept cannot be read, the run list says so, and you can only discard the run. When the file itself may be fine, the message says to restart Carbonide first. When a file changed after its edits were applied and Carbonide cannot tell whether they are still there, it names the file, and the next Accept keeps that file as it is. Ignored files created by the run are not applied. Discard removes the isolated copy. Stop, Accept, and Discard first end any agent that still works in the run's folder, and change nothing when it does not end in time. Leaving the project cancels its agents too, but waits only a short time for them. Carbonide does not commit.

### Chat

Write in the rail to start a turn, for example to ask for a change or for an explanation of a node. **Stop turn** cancels it. A turn starts only when you send a message, never because of a git update or another project change.

- **Agent.** The first turn of a chat uses the first vendor with a working login, in the order Claude, Codex, Cursor. If none is signed in, the rail says how to sign in. Carbonide does not read, store or pass on credentials.
- **Edits.** The first turn starts an agent run, and the later turns go on in the same isolated copy. When a turn ends, the run is ready to accept or discard. After that, the next message starts a new run and a new session, which does not know the earlier messages.
- **Permissions.** Chat uses accept-edits, or supervised when the vendor has no accept-edits mode. It never uses auto or full access, so a vendor that allows only those is skipped. Requests and questions from the agent appear in the rail.
- **Instructions.** Besides the project's instruction files, the session is told where `.carbon/skills/initialize` and `.carbon/skills/update` are, if the project has them.
- **Leaving the project.** Opening another project stops the turn and starts an empty chat. So does closing or reloading the window. The run stays in the run list of its project. The text in the composer stays too, but its attachments and context are removed.

- **Skills, plugins, and MCP servers.** When yours change, the agent restarts with them on the next message and keeps the conversation. The project's own reach the agent only with a new run, because it works in an isolated copy. Accept or discard its edits, or start a new chat.

#### Composer

- **Send.** Enter sends and Shift+Enter adds a line. A setting changes this to Cmd or Ctrl+Enter. Markdown is styled while you type, which a setting turns off. The agent always gets the text you typed. A message can have 120,000 characters.
- **Attach.** Use the buttons, paste, or drag files into the composer. Pasting the full path of a folder attaches the folder. A paste of 32 KiB or more, or one that would pass the message limit, becomes a text file. Cmd or Ctrl+Shift+V pastes it as text anyway. A message takes 100 attachments. An image can have 10 MiB and all images together 80 MiB. Any other file can have 50 MiB. Pasted contents are saved in Carbonide's app data and removed after 30 days.
- **Queue or steer.** A message sent while the agent works waits in the queue, or joins the running turn when the agent supports that. A setting picks the default. Cmd or Ctrl+Shift+Enter does the other one, and so does Cmd or Ctrl+Enter when Enter sends. Queued messages can be edited, sent now, or removed. **Send now** stops the turn when the agent cannot be steered. After Stop or an error, the queue waits for **Resume**.
- **Context.** `@` adds files, the project path, earlier threads, or a model. **Quote** under a reply or plan takes the selected text, or all of it. **Comment** next to a changed file adds a review comment. A model of another vendor can be chosen only for the first message of a chat. Threads are kept until you leave the project or close the window.
- **Skills.** `$`, or `:` with two letters, lists the skills of the project and your own, such as `$initialize` and `$update` for briefs when the project has them.
- **Commands.** `/compact`, `/clear`, `/fork`, `/context`, `/goal`, and `/usage-limits`. The list leaves out what the agent does not support. `/goal pause`, `/goal resume`, and `/goal clear` change the current goal. A new goal takes the attachments and the model from the composer. Text after any other of these commands stays in the composer. A fork starts from the project as it is, without edits that you have not accepted. Any other command goes to the agent as text.
- **Drafts.** ArrowUp and ArrowDown recall earlier prompts. **Stash** puts a draft and its attachments aside, also across restarts. When the agent suggests a next prompt, Tab or Right takes it.
- **Find and preview.** Cmd or Ctrl+F searches the open thread. Images and videos from the agent appear in it. A click on an attachment or a file link opens a read-only preview, also for files outside the project.

`src/host/chat.ts` runs the turns, and `src/shared/chat.ts` holds the messages between it and the rail. In `src/renderer/src`, `chat.ts` holds the state of the conversation and its queue, and `Composer.tsx` the draft.

### Claude

The host drives Claude through `@anthropic-ai/claude-agent-sdk`.

- **Binary.** The SDK runs the binary from its own platform package. If that package is missing, Carbonide passes the `claude` on your `PATH` to the SDK as `pathToClaudeCodeExecutable`. On Windows that must be `claude.exe`, because the SDK cannot start an npm `.cmd` shim.
- **Login.** Carbonide has no Claude sign-in. Set `ANTHROPIC_API_KEY`, or sign in with the vendor tool. Carbonide asks `claude auth status` and never reads a credential file.
- **Project settings.** A session loads the project and local settings only when the request sets `trustProject`, because a project's hooks and `.mcp.json` servers run commands without asking. The caller must ask the user first. In a trusted project, `CLAUDE.md`, skills, hooks, and permission rules apply. Otherwise only the user settings load, and `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, and `.claude/rules` are added to the system prompt as text. Files above the worktree are not read. The project's `deny` and `ask` rules still apply then, because they can only restrict. As in Claude Code, that includes `.claude/settings.local.json` at the root of the main checkout, except on Windows, when that root is your home folder, or when the root or its `.git` or `.claude` belongs to another user. If one of those settings files exists but cannot be used in full, the session sends a `warning` event that names it. Other instruction files, such as `AGENTS.md`, are always added there.
- **Rewind.** Rewinding restores files that Claude edited with its file tools and drops the later turns from the conversation. It does not undo shell commands or most subagent edits, and it cannot go back past a compaction.

### Codex

The host can run Codex through `codex app-server` over stdio. Install Codex and run `codex login` first. Carbonide asks Codex whether you are signed in, does not read Codex's credential files, and does not change its config.

### Cursor

The host can run Cursor through `@cursor/sdk`. Set `CURSOR_API_KEY`, or sign in with the SDK's `Cursor.auth.login()`. The SDK does not use the `agent login` sign-in. Supervised asks before each command, deletion, and MCP call, with one exception: MCP tools that your Cursor team admin put on the team allowlist run without asking. The allowlist matches a server by its name in the session's MCP servers, and can cover all of its tools. The SDK does not ask about file edits, web requests, or image generation, so Supervised turns those tools off, and the agent changes files only through commands you approve. Auto uses Cursor's Auto-review. If your Cursor team admin turned Auto-review off, Auto follows the team's Auto-run setting instead, which can run everything without review or a prompt. Choose Supervised if you need to be asked, and leave out any MCP server on the team allowlist. The Cursor binaries come from the `@cursor/sdk-<platform>-<arch>` package that `npm install` adds, and must ship next to the app outside the JS bundle. On WSL, `npm install` adds only the Linux package, so choose the WSL Linux launch target to use Cursor. It does not start in the native Windows target.

### Component galleries

The Stage 0 component galleries stay available in development at `?gallery=1`.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the Electron app with hot reload |
| `npm run launch` | Detect the OS, prepare Electron, and launch the app. On WSL, choose Linux or Windows |
| `./scripts/run-wsl.sh` | Same launcher as `npm run launch` |
| `npm run build` | Compile main, host, preload, and renderer to `out/` |
| `npm run build:skills` | Rebuild the agents' brief script in `.carbon/skills` |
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

## Node briefs

Briefs are one-line descriptions of files, symbols and groups. They live in the opened project under `.carbon/briefs` and should be committed. Coding agents write them. Carbonide reads them, marks each one `missing`, `current` or `stale`, moves them when code is renamed, and removes them 30 seconds after their code is gone. A commit or checkout starts that delay again. It writes nothing during a merge, rebase or cherry-pick or while git has unresolved conflicts or cannot check for them, and never overwrites a line a person wrote.

A card shows the brief, or else the first sentence of the doc comment, or else the code snippet. It says "Brief out of date" or "No brief" once the code has been unchanged for 30 seconds. A brief that was missing all along is only marked after its file changes or git moves HEAD, for example with a commit, checkout or pull. Briefs in a brief file that cannot be read are not marked as missing, and a brief whose code cannot be read, or whose old code git failed to give, is not marked as out of date. If the brief was already marked when its code became unreadable, the mark stays. This does not hold for groups: when part of the project cannot be read, the mark of a group can be wrong for a while. Nothing is marked while git is in the middle of an update, and marks never start an agent.

`src/host/briefs/format.ts` holds the file format, the hashes and the rules. It must stay free of Electron and TypeScript parser imports, because the agents' script is built from it.

Two skills tell coding agents how to write briefs. `.carbon/skills/update` is for after an edit, and `.carbon/skills/initialize` fills missing and stale briefs. Both save through `.carbon/skills/update/scripts/briefs.mjs`, which has no dependencies. `briefs.mjs status <files>` lists the version and saved briefs of each file, and `briefs.mjs write <draft.json>` checks a draft and saves it. Carbonide never runs this script. It is built from `src/host/briefs/script.ts`, so run `npm run build:skills` and commit the result after changing the brief code. A test fails when it is out of date.
