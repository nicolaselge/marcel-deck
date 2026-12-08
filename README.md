# Marcel Deck

A control room for Claude Code. Marcel Deck runs several Claude Code sessions side by side, sorted by project and by organisation. You see at once which session works, which one waits for you and which one is done.

The deck uses the real Claude Code engine (Claude Agent SDK). Your skills, plugins, hooks, MCP servers and `CLAUDE.md` files stay active.

**Website and documentation, in 10 languages:** https://nicolaselge.github.io/marcel-deck/

English · Français · Español · Deutsch · Italiano · Português · Nederlands · 日本語 · 中文 · 한국어

Marcel Deck is an independent project. It is not affiliated with Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic.

## What it does

- **Many sessions on one screen.** Grids from 1 to 16 panes, from a phone to a 32:9 screen.
- **State at a glance.** The outline of each pane shows the state: cyan when Claude works, amber when it waits for your answer, green when it is done.
- **Organisations.** One per field of work (job, personal, a client). Each one has its projects folder, its sign-in, its theme, its alert sound and its sessions.
- **Git, read only.** Branch and changed files on each pane, every commit and branch change in the conversation, and a full diff view.
- **Files and terminal in each session.** A light editor on the session folder, a terminal in the pane, and a button that opens the file in VS Code, Cursor or another editor.
- **Spend under control.** Cost per session, per turn and per model, plan limits, a budget per organisation.
- **10 interface languages.** The language Claude answers in is a separate setting.
- **Local.** The deck runs on your machine and listens on `localhost` only. No telemetry.

## Install

You need Docker, or Node.js 22 with Claude Code. The desktop app (preview) contains both Node.js and Claude Code. The code is the same in the three modes.

| | Without Docker (native) | With Docker | Desktop app |
|---|---|---|---|
| Claude Code tools | All the tools of your machine | The tools of the Linux image | All the tools of your machine |
| Sign-in with a Claude account | Automatic (the login of `claude`) | A `claude setup-token` token | Automatic (the login of `claude`) |
| MCP servers of `~/.claude.json` | Yes | No (use `.mcp.json` in the project) | Yes |
| Isolation from your machine | No | Yes | No |
| To install first | Node.js 22, git and Claude Code | Docker | Git |

### With Docker

```bash
git clone https://github.com/nicolaselge/marcel-deck.git
cd marcel-deck
cp .env.example .env
```

In `.env`, put your projects folder in `PROJECTS_DIR`. To use the ready-made image (Intel/AMD and ARM), remove the `#` in front of `DECK_IMAGE`. Then:

```bash
docker compose pull
docker compose up -d
```

### Without Docker

macOS and Linux:

```bash
git clone https://github.com/nicolaselge/marcel-deck.git
cd marcel-deck
./start-native.sh
```

Windows (PowerShell):

```powershell
git clone https://github.com/nicolaselge/marcel-deck.git
cd marcel-deck
.\start-native.ps1
```

The deck looks for your projects in `~/Documents`. Set `WORKSPACE` to use another folder.

Then open http://localhost:3737.

### Desktop app (preview)

The desktop app runs the same server in its own window, on macOS, Windows and Linux. It contains Node.js, the server and Claude Code (about 700 MB). It is not signed yet and it does not update itself: for now, you build it from the code. You need Node.js 22 or newer, Rust and the [Tauri system dependencies](https://tauri.app/start/prerequisites/).

```bash
git clone https://github.com/nicolaselge/marcel-deck.git
cd marcel-deck/desktop
npm install
npm run build
```

The installers are in `desktop/src-tauri/target/release/bundle/`. When you close the window, the app stays behind its tray icon and the sessions keep running. The app uses the same data folder as the native mode (`~/.marcel-deck`): run only one of the two at a time. See [desktop/README.md](desktop/README.md).

The [installation guide](https://nicolaselge.github.io/marcel-deck/en/install.html) has the details: update, removal, Linux user id, several organisations with Docker.

## Keyboard shortcuts

The deck shows each shortcut with the keys of your keyboard: symbols on a Mac, words on Windows and Linux, in the language of the interface.

| Mac | Windows and Linux | Action |
|---|---|---|
| <kbd>⌘</kbd> <kbd>K</kbd> | <kbd>Ctrl</kbd> <kbd>K</kbd> | Go to a session, an organisation, a workspace or an action |
| <kbd>⌘</kbd> <kbd>J</kbd> | <kbd>Ctrl</kbd> <kbd>J</kbd> | Go to the next session that is waiting |
| <kbd>⌘</kbd> <kbd>1</kbd> to <kbd>9</kbd> | <kbd>Ctrl</kbd> <kbd>1</kbd> to <kbd>9</kbd> | Go to pane 1 to 9 |
| <kbd>⌥</kbd> <kbd>1</kbd> to <kbd>9</kbd> | <kbd>Alt</kbd> <kbd>1</kbd> to <kbd>9</kbd> | Switch to organisation 1 to 9 |
| <kbd>⌘</kbd> <kbd>B</kbd> | <kbd>Ctrl</kbd> <kbd>B</kbd> | Show or hide the list of sessions |
| <kbd>⌥</kbd> <kbd>N</kbd> | <kbd>Alt</kbd> <kbd>N</kbd> | New session |
| <kbd>⌥</kbd> <kbd>S</kbd> | <kbd>Alt</kbd> <kbd>S</kbd> | Statistics and spend |
| <kbd>⌥</kbd> <kbd>G</kbd> | <kbd>Alt</kbd> <kbd>G</kbd> | See the git changes of the active session |
| <kbd>⌥</kbd> <kbd>E</kbd> | <kbd>Alt</kbd> <kbd>E</kbd> | Open or close the file editor of the active session |
| <kbd>⌥</kbd> <kbd>T</kbd> | <kbd>Alt</kbd> <kbd>T</kbd> | Open or hide the terminal of the active session |
| <kbd>⌘</kbd> <kbd>S</kbd> | <kbd>Ctrl</kbd> <kbd>S</kbd> | Save the file that is open in the editor |
| <kbd>↩</kbd> | <kbd>Enter</kbd> | Send the message |
| <kbd>⇧</kbd> <kbd>↩</kbd> | <kbd>Shift</kbd> <kbd>Enter</kbd> | New line in the message |
| <kbd>esc</kbd> | <kbd>Esc</kbd> | Stop Claude in the active pane |

## Security

- Do not expose the deck to a network. It runs commands on your files. The port listens on `127.0.0.1` only.
- The deck answers only to requests addressed to `localhost`, `127.0.0.1` or `[::1]` (the `Host` header). Other names get a 403 error: this stops a web page from reaching the deck through a DNS trick (DNS rebinding). If you put the deck behind a reverse proxy with its own name, list that name in `ALLOWED_HOSTS` (several names: separate them with commas), in `.env` with Docker or in the environment without Docker.
- One server per data folder. A second server on the same folder stops with a message that says where the first one runs.
- The deck stores tokens and keys unencrypted, in a file that only you can read (mode 600), in its data folder: `~/.marcel-deck` without Docker, the `deck-data` volume with Docker.
- The file editor opens only files of the session folder; a link that leaves the folder is refused. The terminal of a session is a real shell with your rights.
- Do not use the "Allow everything" mode without Docker, except on a project with no risk.

To report a vulnerability, read [SECURITY.md](SECURITY.md).

## Current limits

- No images or files in messages yet.
- The tools of the Claude desktop app (built-in browser, computer control, artifacts) are not available.
- With Docker, every projects folder must be under `PROJECTS_DIR`. The terminal of a session opens in the container.
- The desktop app is a preview: it is not signed, it does not update itself, and only the macOS build (Apple Silicon) has been run. The Windows and Linux builds are not tested yet.
- The native mode is tested on macOS. Linux and Windows use the same code, but they have had less testing. Reports are welcome.

## Repository layout

| Folder | Content |
|---|---|
| `server/` | The Node.js server: REST API, WebSocket, Claude Agent SDK, git and usage |
| `web/` | The interface: plain JavaScript and CSS, no build step |
| `web/lang/` | One file per interface language. French is the source language and the key |
| `web/dev/` | Automatic audit of the interface (development only) |
| `site/` | The website: content per language, build script, screenshots and audit |
| `docker/` | The entry point of the container |
| `desktop/` | The desktop app (Tauri): starts the same server and shows it in a window. See [desktop/README.md](desktop/README.md) |

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md). It explains how to run the deck for development, how to add a language and how to check the interface.

## Licence

[AGPL-3.0](LICENSE)
