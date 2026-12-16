# Marcel Deck

A control room for Claude Code. Marcel Deck runs several Claude Code sessions side by side, sorted by project and by organisation. You see at once which session works, which one waits for you and which one is done.

The deck uses the real Claude Code engine (Claude Agent SDK). Your skills, plugins, hooks, MCP servers and `CLAUDE.md` files stay active.

**Website and documentation, in 10 languages:** https://nicolaselge.github.io/marcel-deck/

English · Français · Español · Deutsch · Italiano · Português · Nederlands · 日本語 · 中文 · 한국어

Marcel Deck is an independent project. It is not affiliated with Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic.

## What it does

- **Many sessions on one screen.** Grids from 1 to 16 panes, from a phone to a 32:9 screen. Drag a session in the list to put it where you want.
- **State at a glance.** The outline of each pane shows the state: cyan when Claude works, amber when it waits for your answer, green when it is done.
- **Organisations.** One per field of work (job, personal, a client). Each one has its projects folder, its sign-in, its theme, its alert sound and its sessions.
- **Git, read only.** Branch and changed files on each pane, every commit and branch change in the conversation, and a full diff view.
- **Files and terminals.** A light editor and terminals with tabs, in each session and on the folder of an organisation or a workspace. Buttons in the top bar open the terminal and the file editor of the active space, and the browser of the organisation. A button opens the file in VS Code, Cursor or another editor.
- **Your own browser.** Links open in the browser you choose for each organisation, or for each workspace: Chrome, Edge, Brave, Vivaldi, Opera, Chromium, Arc, Firefox, Zen or Safari, found on macOS, Windows and Linux. Without a choice, the browser of the system opens them. In a browser of the Chromium family (Arc aside), Claude can also open pages, read them and click in them, in a profile of its own for each organisation (`browser-profiles/` in the data folder), where your sign-ins stay from one session to the next.
- **Claude and your terminals.** Claude can read the terminals of its session and type a command in them, with your approval. You see the command and can answer in the same shell.
- **Messages that wait.** Send a message while Claude works: it waits in a queue. Copy a message or a code block with one click.
- **Context.** A text for an organisation, a workspace or a session, that Claude receives in its sessions.
- **Spend under control.** Cost per session, per turn and per model, as the equivalent of the API price, in the currency of the organisation, and a budget. The limits of the Claude plan (5-hour session, week, per model) show as rings in the top bar, kept up to date.
- **Running programs.** The deck lists the programs that run in its terminals, with their folder, branch and ports. It warns before a branch switch under a running program, and Claude must ask before a command that changes the files under one, in every permission mode.
- **10 interface languages.** The language Claude answers in is a separate setting.
- **Local.** The deck runs on your machine and listens on `localhost` only. No telemetry.

## Install

[Download the desktop app](https://github.com/nicolaselge/marcel-deck/releases/latest) for macOS, Windows or Linux and open it. It contains the deck, Chromium, Node.js and Claude Code: there is nothing else to install, not even Chrome, Edge or WebView2.

Systems: macOS 13 or later (Apple Silicon or Intel), Windows 10 or 11 (x64), and on Linux a distribution of the Ubuntu 24.04 generation or later (GTK 4.14, glibc 2.39), for example Ubuntu 24.04, Debian 13 or Fedora 40.

1. Download the installer for your system from the [latest release](https://github.com/nicolaselge/marcel-deck/releases/latest): `.dmg` (macOS, Apple Silicon or Intel), `-setup.exe` (Windows), `.deb` or `.rpm` (Linux).
2. Install it and open it. The macOS app is signed and notarized by Apple. The Windows installer is not signed yet: on the SmartScreen screen, click "More info", then "Run anyway". Then allow the installer to make changes: it installs Marcel Deck for all users, with administrator rights.
3. Connect Claude. If Claude Code is already logged in on this machine, there is nothing to do. If not, create a session, open its terminal (Alt+T), type `claude`, then `/login`. With an API key, paste it in the settings of the organisation.

When you close the window, the app stays behind its tray icon and the sessions keep running. The app keeps its data in `~/.marcel-deck`. On macOS and Windows it updates itself; on Linux, install the new package over the old one. To build it from the code, see [desktop/README.md](desktop/README.md).

The [installation guide](https://nicolaselge.github.io/marcel-deck/en/install.html) has the details: first session, update and removal.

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
| <kbd>⌥</kbd> <kbd>B</kbd> | <kbd>Alt</kbd> <kbd>B</kbd> | Open the browser of the active session |
| <kbd>⌥</kbd> <kbd>↑</kbd> <kbd>↓</kbd> | <kbd>Alt</kbd> <kbd>↑</kbd> <kbd>↓</kbd> | Move the session up or down in the list (focus on the session) |
| <kbd>⌘</kbd> <kbd>S</kbd> | <kbd>Ctrl</kbd> <kbd>S</kbd> | Save the file that is open in the editor |
| <kbd>↩</kbd> | <kbd>Enter</kbd> | Send the message |
| <kbd>⇧</kbd> <kbd>↩</kbd> | <kbd>Shift</kbd> <kbd>Enter</kbd> | New line in the message |
| <kbd>esc</kbd> | <kbd>Esc</kbd> | Stop Claude in the active pane |

## Security

- Do not expose the deck to a network. It runs commands on your files. The port listens on `127.0.0.1` only.
- The deck answers only to requests addressed to `localhost`, `127.0.0.1` or `[::1]` (the `Host` header). Other names get a 403 error: this stops a web page from reaching the deck through a DNS trick (DNS rebinding).
- One server per data folder. A second server on the same folder stops with a message that says where the first one runs.
- The deck stores tokens and keys unencrypted, in a file that only you can read (mode 600), in its data folder, `~/.marcel-deck`.
- The file editor opens only files of its folder (a session, a workspace or an organisation); a link that leaves the folder is refused. A terminal is a real shell with your rights.
- The deck opens only `http` and `https` addresses in a browser. Claude asks before it opens a link, navigates, clicks or types in a page; it can read a page without asking. Its browser profiles stay in the data folder of the deck, one for each organisation; deleting an organisation deletes them. Type passwords yourself.
- Claude asks you before a command that changes the files of a folder where a program runs in a terminal of the deck (`git checkout`, `reset --hard`, `stash`…), even in the "Allow everything" mode. It is a net, not a proof: a program started outside the deck, a daemon, a program under tmux or over ssh, or an alias that calls git are not seen.
- Do not use the "Allow everything" mode, except on a project with no risk.

To report a vulnerability, read [SECURITY.md](SECURITY.md).

## Current limits

- No images or files in messages yet.
- Claude in Chrome works in a session when the extension is installed and the organisation signs in with the Claude login of the machine. With a token, Claude Code turns off the Chrome extension and the claude.ai connectors: Claude then uses the browser of the organisation, when it is of the Chromium family. The other tools of the Claude desktop app (computer control, artifacts) are not available.
- Claude drives only browsers of the Chromium family, Arc aside. Firefox, Zen, Safari and Arc open links, nothing more.
- The Windows installer is not signed yet. Only the macOS build (Apple Silicon) has been run by hand; the Intel, Windows and Linux installers come from the CI and have had less testing. Reports are welcome.

## Repository layout

| Folder | Content |
|---|---|
| `server/` | The Node.js server: REST API, WebSocket, Claude Agent SDK, git and usage |
| `web/` | The interface: plain JavaScript and CSS, no build step |
| `web/lang/` | One file per interface language. French is the source language and the key |
| `web/dev/` | Automatic audit of the interface (development only) |
| `site/` | The website: content per language, build script, screenshots and audit |
| `desktop/` | The desktop app (Tauri): starts the server and shows the interface in a window. See [desktop/README.md](desktop/README.md) |

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md). It explains how to run the deck for development, how to add a language and how to check the interface.

## Licence

Copyright © 2026 The Marcel Deck authors.

Marcel Deck is free software under the [GNU Affero General Public License, version 3](LICENSE) (AGPL-3.0-only). You may use, study, change and share it. If you share a changed version, or let people use it over a network, you must give them its full source code under the same licence.
