# Marcel Deck

A control room for Claude Code. Marcel Deck runs several Claude Code sessions side by side, sorted by project and by organisation. You see at once which session works, which one waits for you and which one is done.

The deck uses the real Claude Code engine (Claude Agent SDK). Your skills, plugins, hooks, MCP servers and `CLAUDE.md` files stay active.

**Website and documentation, in 10 languages:** https://nicolaselge.github.io/marcel-deck/

English · Français · Español · Deutsch · Italiano · Português · Nederlands · 日本語 · 中文 · 한국어

Marcel Deck is an independent project. It is not affiliated with Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic.

## What it does

- **Many sessions on one screen.** Grids of up to 8 columns and 2 rows, from a phone to a 32:9 screen. Drag a session from the list to a pane. Drag a pane onto the middle of another one to swap them, or near its edge to insert it there. The actions of a session sit together under its message field.
- **State at a glance.** The outline of each pane shows the state: cyan when Claude works, amber when it waits for your answer, green when it is done.
- **Organisations.** One per field of work (job, personal, a client). Each one has its projects folder, its sign-in, its theme, its alert sound and its sessions.
- **Git, with a graph.** The commit graph of the repository, kept up to date, with its branches, tags, stashes and worktrees. Commit file by file (Claude can write the message), push, pull, merge, rebase, cherry-pick, revert, reset, stash, and open a pull request on GitHub with the `gh` tool or on GitLab with `glab`. Drag a branch onto another one to fast-forward, merge or rebase. The side panels and the columns can be resized, hidden and sorted; branches, remotes, worktrees, pull requests, issues and tags are in a tree with a filter; a color can be kept for a branch. A badge shows your account and your rights on the repository, and sets the name, the e-mail and the GitHub account for it, with no stored token. Each commit and branch change also shows in the conversation, and a diff view compares the work, the branch or the session.
- **One worktree per session, if you want.** A new session can get its own folder and its own branch. The folder and the name follow a format that you set for the organisation, the workspace or the session (`{repo}`, `{session}`, `{org}`, `{space}`, `{branch}`, `{date}`, `{time}`). Files that git ignores, such as `.env`, are copied when a `.worktreeinclude` file names them.
- **Your turn.** One list of everything that waits for an answer, in every session. Answer there, without changing panes.
- **Go back.** Put back the files that Claude changed since a message, or duplicate a session up to an answer to try something else.
- **Background tasks.** What Claude runs in the background shows on its pane, with a button to stop it.
- **Prompt library and MCP servers.** Keep prompts for a workspace, an organisation or all your organisations, and insert them with "/" (anywhere in the message) or from the library beside the message field. `{{fields}}` mark what changes each time: Tab goes from one to the next. While you type, the end of the word shows in grey and the right arrow takes it. Turn off the MCP servers that an organisation does not need.
- **Files and terminals.** A light editor and terminals with tabs, in each session and on the folder of an organisation or a workspace. Buttons in the top bar open the terminal and the file editor of the active space, and the browser of the organisation. A button opens the file in VS Code, Cursor or another editor.
- **Your own browser.** Links open in the browser you choose for each organisation, or for each workspace: Chrome, Edge, Brave, Vivaldi, Opera, Chromium, Arc, Firefox, Zen or Safari, found on macOS, Windows and Linux. Without a choice, the browser of the system opens them. In a browser of the Chromium family (Arc aside), Claude can also open pages, read them and click in them, in a profile of its own for each organisation (`browser-profiles/` in the data folder), where your sign-ins stay from one session to the next.
- **Claude and your terminals.** Claude runs servers, watchers and long commands in the terminals of its session, with your approval: you can follow its work and answer in the same shell.
- **Messages at any time.** Send a message while Claude works: it reads it at its next step. Copy a message or a code block with one click.
- **Messages only.** Hide the steps of Claude and keep your requests, its answers and its questions, for the organisation or for one session. Long conversations load their older messages as you scroll up.
- **Slow machines.** The deck measures how fast the screen draws and switches to a light rendering when needed. You can also choose it in the theme settings.
- **Context.** Claude reads the title of its session. You can also give a text for an organisation, a workspace or a session, that Claude receives in its sessions.
- **Spend under control.** Cost per session, per turn and per model, as the equivalent of the API price, in the currency of the organisation, and a budget. The limits of the Claude plan (5-hour session, week, per model) show as rings in the top bar, kept up to date.
- **Running programs.** The deck lists the programs that run in its terminals, with their folder, branch and ports, and a button opens a port in your browser. It warns before a branch switch under a running program, and Claude must ask before a command that changes the files under one, in every permission mode.
- **Cerebro, a brain for Claude.** Turn it on for an organisation (Settings, Cerebro tab). Claude writes down on its own what it learns: your preferences (shared by all your organisations) and the decisions, lessons and resources of each organisation, kept apart. It reads them before it searches elsewhere or asks you again. The notes show as a living constellation: each note is a star, and it lights up when Claude reads it. Pull a star, it springs back; click it to read or correct the note. Claude also gives each task to the cheapest model that does it well, and asks an expert of the field (development, design, business, 3D, scientific truth).
- **360 council, with your approval.** For a real decision, Claude can bring several experts together and, with an OpenRouter key, models of other families. A card shows the goal, the people, the text that leaves and the estimated cost: nothing is spent without your approval, unless you accept automatically under a monthly cap. A free button checks the key; with a free OpenRouter account, the council uses free models.
- **Local models and dictation.** Application settings, Local models tab. The deck reads your machine (memory, chip, graphics) and recommends a pack that fits: a text model, a small model, a search model and a voice. The engines (llama.cpp and whisper.cpp) come with the app, so there is nothing to install. Each model shows its role, size, languages, licence, strengths and limits; downloads come from Hugging Face and are checked. Claude stays in charge: it hands small jobs to the local model (a title, a short summary, the lines that matter in a long log) without spending tokens, and checks the result. A local model also searches Cerebro by meaning and joins the 360 council as a free voice. Idle engines stop by themselves to free the memory.
- **Voice dictation in 10 languages.** Tap the microphone next to the paper clip, or hold it while you talk. <kbd>Esc</kbd> cancels. The sound stays on your computer.
- **10 interface languages.** The language Claude answers in is a separate setting.
- **From your phone.** Follow your sessions from an iPhone, an iPad or an Android phone on the same network or the same private network (VPN). Pair the phone with a QR code; its key stays in the secure chip of the phone, behind Face ID, a fingerprint or the screen lock. A new phone only follows: it reads the sessions, writes to Claude and answers its requests. You give full access on the computer, device by device. See [mobile/README.md](mobile/README.md).
- **Local.** The deck runs on your machine and listens on `localhost` only, until you turn remote access on. No telemetry.

## Install

[Download the desktop app](https://github.com/nicolaselge/marcel-deck/releases/latest) for macOS, Windows or Linux and open it. It contains the deck, Node.js and Claude Code. It shows its interface in the web view of the system: WKWebView on macOS, WebView2 on Windows, WebKitGTK 4.1 on Linux.

Systems: macOS 13 or later (Apple Silicon or Intel), Windows 10 or 11 (x64), and on Linux a distribution of the Ubuntu 22.04 generation or later, with WebKitGTK 4.1.

1. Download the installer for your system from the [latest release](https://github.com/nicolaselge/marcel-deck/releases/latest): `.dmg` (macOS: one app for Apple Silicon and Intel), `-setup.exe` (Windows), `.deb` or `.rpm` (Linux).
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
| <kbd>⌘</kbd> <kbd>I</kbd> | <kbd>Ctrl</kbd> <kbd>I</kbd> | Answer what is waiting, in every session |
| <kbd>⌘</kbd> <kbd>1</kbd> to <kbd>9</kbd> | <kbd>Ctrl</kbd> <kbd>1</kbd> to <kbd>9</kbd> | Go to pane 1 to 9 |
| <kbd>⌥</kbd> <kbd>1</kbd> to <kbd>9</kbd> | <kbd>Alt</kbd> <kbd>1</kbd> to <kbd>9</kbd> | Switch to organisation 1 to 9 |
| <kbd>⌘</kbd> <kbd>B</kbd> | <kbd>Ctrl</kbd> <kbd>B</kbd> | Show or hide the list of sessions |
| <kbd>⌥</kbd> <kbd>N</kbd> | <kbd>Alt</kbd> <kbd>N</kbd> | New session |
| <kbd>⌥</kbd> <kbd>S</kbd> | <kbd>Alt</kbd> <kbd>S</kbd> | Statistics and spend |
| <kbd>⌥</kbd> <kbd>C</kbd> | <kbd>Alt</kbd> <kbd>C</kbd> | Open Cerebro, the brain of the organisation (when Cerebro is on) |
| <kbd>⌥</kbd> <kbd>G</kbd> | <kbd>Alt</kbd> <kbd>G</kbd> | See the git view of the active session |
| <kbd>⌥</kbd> <kbd>E</kbd> | <kbd>Alt</kbd> <kbd>E</kbd> | Open or close the file editor of the active session |
| <kbd>⌥</kbd> <kbd>T</kbd> | <kbd>Alt</kbd> <kbd>T</kbd> | Open or hide the terminal of the active session |
| <kbd>⌥</kbd> <kbd>B</kbd> | <kbd>Alt</kbd> <kbd>B</kbd> | Open the browser of the active session |
| <kbd>⌥</kbd> <kbd>↑</kbd> <kbd>↓</kbd> | <kbd>Alt</kbd> <kbd>↑</kbd> <kbd>↓</kbd> | Move the session up or down in the list (focus on the session) |
| <kbd>⌥</kbd> <kbd>⇧</kbd> <kbd>←</kbd> <kbd>→</kbd> | <kbd>Alt</kbd> <kbd>Shift</kbd> <kbd>←</kbd> <kbd>→</kbd> | Swap the active pane with the previous or the next one |
| <kbd>⌘</kbd> <kbd>S</kbd> | <kbd>Ctrl</kbd> <kbd>S</kbd> | Save the file that is open in the editor |
| <kbd>↩</kbd> | <kbd>Enter</kbd> | Send the message |
| <kbd>⇧</kbd> <kbd>↩</kbd> | <kbd>Shift</kbd> <kbd>Enter</kbd> | New line in the message |
| <kbd>esc</kbd> | <kbd>Esc</kbd> | Stop Claude in the active pane |

## Security

- The deck runs commands on your files. Its port listens on `127.0.0.1` only. Remote access is off until you turn it on (Settings, Devices): it opens a second port to the network, where only a paired device is answered. That connection is plain HTTP: use it on a network you trust or through a private encrypted network (a VPN).
- On the computer, the deck answers only to requests addressed to `localhost`, `127.0.0.1` or `[::1]` (the `Host` header). Other names get a 403 error: this stops a web page from reaching the deck through a DNS trick (DNS rebinding).
- A program on the computer cannot use the deck just because it reaches the port: a request needs the launch key of the server (the app holds it; see [SECURITY.md](SECURITY.md)).
- One server per data folder. A second server on the same folder stops with a message that says where the first one runs.
- The deck stores tokens and keys in the keychain of your system (macOS, Windows, Linux with `secret-tool`). Without one, they stay in a file that only you can read (mode 600), in its data folder, `~/.marcel-deck`. Critical actions ("Allow everything", full access for a device, a new pairing, a change of key) ask for Touch ID, the Mac password or the app code.
- The file editor opens only files of its folder (a session, a workspace or an organisation); a link that leaves the folder is refused. A terminal is a real shell with your rights.
- Cerebro keeps its notes as Markdown files in the data folder (`cerebro/`). It refuses a note that looks like a secret (a key, a token, a password). The OpenRouter key is a secret of the organisation, like the API key: the server never sends it back to the page. The text of a 360 council goes to OpenRouter only after your approval, or under the monthly cap you set.
- The deck opens only `http` and `https` addresses in a browser. Claude asks before it opens a link, navigates, clicks or types in a page; it can read a page without asking. Its browser profiles stay in the data folder of the deck, one for each organisation; deleting an organisation deletes them. Type passwords yourself.
- Claude asks you before a command that changes the files of a folder where a program runs in a terminal of the deck (`git checkout`, `reset --hard`, `stash`…), even in the "Allow everything" mode. It is a net, not a proof: a program started outside the deck, a daemon, a program under tmux or over ssh, or an alias that calls git are not seen.
- Do not use the "Allow everything" mode, except on a project with no risk.
- **Data privacy.** Each session has a level: Open, Discreet, Protected or Vault. At Protected and Vault, names, e-mails, phone numbers, IBAN and other personal data are replaced by tokens before Claude sees them, and images are blurred on your computer. Real values come back only when a command runs, or when you decide to show them. Databases and CSV files can be declared as data sources: Claude reads them only through the deck, which masks the columns you choose. With a local model installed, the deck also catches names and addresses in free text. This is pseudonymisation of what the deck recognises, not a guarantee for free text. See [docs/privacy.md](docs/privacy.md).

To report a vulnerability, read [SECURITY.md](SECURITY.md).

## Current limits

- No images or files in messages yet.
- The phone app is not yet on the App Store. On Android, install the APK by hand. No notifications yet.
- Claude in Chrome works in a session when the extension is installed and the organisation signs in with the Claude login of the machine. With a token, Claude Code turns off the Chrome extension and the claude.ai connectors: Claude then uses the browser of the organisation, when it is of the Chromium family. The other tools of the Claude desktop app (computer control, artifacts) are not available.
- Claude drives only browsers of the Chromium family, Arc aside. Firefox, Zen, Safari and Arc open links, nothing more.
- The Windows installer is not signed yet. Only the macOS app has been run by hand, on Apple Silicon. Its Intel part, and the Windows and Linux installers, come from the CI and have had less testing. Reports are welcome.

## Repository layout

| Folder | Content |
|---|---|
| `server/` | The Node.js server: REST API, WebSocket, Claude Agent SDK, git and usage |
| `web/` | The interface: plain JavaScript and CSS, no build step |
| `web/lang/` | One file per interface language. French is the source language and the key |
| `web/dev/` | Automatic audit of the interface (development only) |
| `site/` | The website: content per language, build script, screenshots and audit |
| `mobile/` | The phone app (Tauri, iOS and Android): pairs with a computer and shows its deck. See [mobile/README.md](mobile/README.md) |
| `desktop/` | The desktop app (Tauri): starts the server and shows the interface in a window. See [desktop/README.md](desktop/README.md) |

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md). It explains how to run the deck for development, how to add a language and how to check the interface.

## Licence

Copyright © 2026 The Marcel Deck authors.

Marcel Deck is free software under the [GNU Affero General Public License, version 3](LICENSE) (AGPL-3.0-only). You may use, study, change and share it. If you share a changed version, or let people use it over a network, you must give them its full source code under the same licence.
