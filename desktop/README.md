# Marcel Deck — desktop app

A [Tauri 3](https://tauri.app) app (alpha) with the Chromium runtime (CEF), for macOS 13 or later, Windows and Linux. Chromium is bundled: the machine needs no Chrome, Edge or WebView2. The Linux packages are built on Ubuntu 24.04 and need a system of that generation (GTK 4.14, glibc 2.39): Ubuntu 24.04 or later, Debian 13 or later, Fedora 40 or later. It starts the Node.js server (`../server/server.mjs`) and shows the interface (`../web/`) in its own window.

The Rust side launches, shows and stops. On macOS it also holds the pages of the built-in browser (`src/browser.rs`).

- **Browser profiles** (macOS). Each organisation has its own Chromium profile, `chromium/Org-<id>` in the data folder (`chromium-dev` for a debug build), made the first time one of its pages opens. The tabs of a session use the profile of its organisation. The app window itself uses `Default`. A command handler opens the pages of the Chrome menu (history, settings, extensions…) as tabs and hides Chromium profiles, sign-in to Chromium and sync. The server sends the list of organisations at start and after a deletion: the profiles of the others are deleted, or listed in `chromium/marcel-trash` and deleted at the next start when they are open. A debug build encrypts cookies with Chromium's fixed key instead of the keychain, so macOS asks no keychain password at each new build.
- **Extensions** (macOS). The helper extension (`browser-bridge/` in the data folder) turns each page that Chromium opens in a window of its own into a tab of the app. A tab that another extension creates with `chrome.tabs.create` is closed and opened again as a tab of the app, under another tab id: an extension that follows its own tab (`chrome.tabs.onUpdated` on that id, to read a sign-in redirect) does not see it. The helper extension also sends the list of the extensions that are on, so the side panel follows an addition, a removal or a change at once.
- **Relaunch** (macOS). The "Relaunch" buttons of `chrome://flags` and `chrome://settings` ask the app to restart (after the user agrees): Chromium never restarts by itself, so the server always stops first.
- **Lists of suggestions** (macOS). Chromium takes a choice in its lists (saved passwords, addresses, `<datalist>`) only after its UI thread was idle once, and the external message pump of tauri-runtime-cef almost never reports idle. While such a list is on screen, `src/browser.rs` lets CEF report idle every 300 ms and on each click or key ("Chromium's lists of suggestions"). Remove it when CEF reports idle with delayed work waiting (`MessagePumpExternal::DirectRunWork`).

- **Start.** It reads the environment of your login shell (macOS and Linux), starts the bundled Node.js with `server.mjs` on a free local port, waits for `GET /api/health`, then loads `http://127.0.0.1:<port>` in the window.
- **One app at a time** (`src/instance.rs`, all platforms). Before Chromium starts, the app locks `instance.lock` in the data folder and listens on a local port, written in `instance.port`. A second launch finds the file locked, asks the first one through that port to show its window, and leaves.
- **Window closed.** The app stays behind its tray icon (menu bar on macOS). The sessions keep running. The tray icon, the Dock icon or a second launch show the window again.
- **Quit.** The server stops its turns and removes its lock. Then the app kills what is left: the process group on macOS and Linux, a job object on Windows.

Data folder: `~/.marcel-deck`. Only one server can use it at a time; the app tells you when another one runs. Log of the app and of its server: `~/.marcel-deck/logs/desktop.log`.

## Develop and build

You need Node.js 22 or newer, Rust 1.95 or newer, CMake, Ninja, and the [Tauri system dependencies](https://tauri.app/start/prerequisites/) of your system. The first build downloads Chromium (the CEF binaries, about 1 GB) into the cache of the system; set `CEF_PATH` to use a copy that is already there.

```bash
cd desktop
npm install
npm run dev      # prepares the bundle content once, then starts the app in development mode
npm run build    # prepares the bundle content, then builds the installers for this machine
```

`npm run prepare` runs `scripts/prepare.mjs` alone. It makes what the bundle embeds, for one target (`--target <rust triple>`, default: this machine):

| Output (ignored by git) | Content |
|---|---|
| `src-tauri/binaries/marcel-deck-node-<triple>` | The official Node.js 22 binary from nodejs.org, checked against the published `SHASUMS256.txt` |
| `src-tauri/resources/server/` | `server/` and its production dependencies, installed for the target with `npm ci --os --cpu` (Claude Code binary of the Claude Agent SDK, terminal module) |
| `src-tauri/resources/web/` | `web/` without `web/dev/` |

It skips what did not change. Downloads are kept in `desktop/.cache/`. The Node.js version is one constant at the top of the script.

The installers are in `src-tauri/target/release/bundle/` (with `--target`: `src-tauri/target/<triple>/release/bundle/`).

Environment variables the app reads:

| Variable | Effect |
|---|---|
| `MARCEL_DECK_DATA_DIR` | Another data folder (tests, a second profile) |
| `MARCEL_DECK_LANG` | Language of the tray menu, the start-up page and the built-in browser (`fr`, `en`, `de`…) until a language is picked in the deck; default: the system language |
| `MARCEL_DECK_OPEN_SCHEMES` | More link types the app accepts to open, for an editor that is not in the built-in list (for example `myeditor,other`). Set it in your shell profile |
| `WORKSPACE` | Default projects folder of a first start (default: your Documents folder) |

## What the interface may ask the app

The interface is a remote page for Tauri (`http://127.0.0.1:<port>`). It gets no plugin permission. `capabilities/deck-ui.json` gives it a few commands, each checked in Rust (`src/lib.rs`):

- `desktop_notify`: show a system notification.
- `desktop_open`: open a link outside the app. Only `http`, `https`, `mailto` and code editor links (`vscode://`, `cursor://`, `zed://`, JetBrains…). Never `file:`.
- `desktop_pick_folder`: the system's folder chooser. Folders only.
- `desktop_pick_files`: the system's file chooser. It returns the paths of the files the user picked.
- `desktop_hello`: version and system.
- `desktop_browser_*` (macOS): show a tab of the built-in browser over a room of the window, close it, open its developer tools, paint its toolbar with a Chrome theme made from the colors of the organization on show. A tab opens `http` and `https` addresses only, and never the deck itself.

The server reaches the pages of the built-in browser through a socket in the data folder (`browser.sock`, mode 600) for Claude's browser tools. No debugging port is open.

The window itself loads only the app's own page and the local server. `../web/desktop.js` is the bridge on the interface side; it does nothing in a browser.

## Icons

`src-tauri/icons/app-icon.svg` is the source of the app icon; `tray.svg` is the menu bar icon for macOS (a black "template" image).

```bash
npm run icons    # then delete the android/, ios/ and Square*/StoreLogo files it also writes
```

## Signing

The macOS builds of the CI are signed with a Developer ID certificate and notarized by Apple. The Windows and Linux builds are not signed.

- **macOS, in the CI.** The workflow reads six repository secrets: `APPLE_CERTIFICATE` (the `.p12` export of the "Developer ID Application" identity, in base64), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY` (the full name of the identity), `APPLE_ID`, `APPLE_PASSWORD` (an app-specific password) and `APPLE_TEAM_ID`. Tauri signs the app and its two programs, then sends the app to the notary service. Notarization checks every program of the bundle, and Tauri does not sign the files in `Resources`: the step "Sign the native modules" signs the Mach-O files of `resources/server` (node-pty) before the build. Without the secrets, the build falls back to the ad-hoc signature.
- **macOS, by hand.** `tauri.conf.json` asks for an ad-hoc signature (`"signingIdentity": "-"`). The app starts on the machine that built it. A downloaded copy is blocked on the first start: right-click the app and choose Open, or allow it in System Settings > Privacy & Security.
- **Entitlements** (`src-tauri/entitlements.plist`). `allow-jit` and `allow-unsigned-executable-memory`: Node.js compiles JavaScript at run time. `disable-library-validation`: Node.js loads native modules that their authors signed, or that are not signed. The official Node.js binary has the same three.
- **Windows.** No certificate: SmartScreen warns on the first start.
- **Windows install.** The NSIS installer is per machine (`installMode: perMachine`): it asks for administrator rights and installs in `C:\Program Files\Marcel Deck`. Updates ask for them too.

## Updates

The app updates itself on macOS and Windows: it asks the latest GitHub release for `latest.json`, checks the signature of the download, installs it and restarts. On Linux the app ships as `.deb` and `.rpm`, which the system installs: the interface says so and sends to the website.

- Native side (`src/lib.rs`, module `updater`): `desktop_update_check`, `desktop_update_install` and `desktop_update_status`. A build without the `updater` feature answers "not supported".
- Interface (`../web/update.js`): a button in the top bar when a version waits, the update window, and "Check for updates" in the command palette and in the tray menu. No server pushes a release to the app, so it asks GitHub: 4 seconds after the start, when the user comes back to the window, when the network returns, and every 30 minutes, with at least 10 minutes between two checks. A version seen for the first time opens the update window once (a notice instead when the user is typing).

The updater needs a signing key pair. The key pair of this repository exists: its public key is in `src-tauri/tauri.updater.conf.json`, and the private key and its password are the repository secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. No private key belongs in this repository. The workflow builds macOS and Windows with `--features updater --config src-tauri/tauri.updater.conf.json`. By hand: the same arguments to `npx tauri build`, with `TAURI_SIGNING_PRIVATE_KEY` set to the content of the key.

For a fork, make your own key pair: run `npx tauri signer generate -w ~/.tauri/marcel-deck.key`, add the two secrets, and put your public key (the `.pub` file) in `src-tauri/tauri.updater.conf.json`. Keep the private key and its password: a lost key means the installed apps cannot update any more. Without the secrets, the workflow builds without the updater.

Tested on macOS with a throwaway key and a local `latest.json`: 0.2.0 found 0.2.1, installed it and restarted. Not tested on Windows.

### What is new, in every language

`release-notes.json` holds the notes of the next version: a list of items, each with a kind (`new`, `better`, `fixed`) and one text for each of the 10 languages. Write it before the tag, with `"version"` equal to the version of `server/package.json`.

`scripts/release-body.mjs` turns it into the text of the release: the English notes, then all the languages in an HTML comment that GitHub does not show. The updater copies that text to `latest.json`, and the update window shows the notes in the language of the interface (`parseNotes` in `../web/update.js`). When the version does not match, the release has the plain text and the window shows no notes.

## Release

`.github/workflows/desktop.yml` builds macOS (Apple Silicon and Intel), Windows (x64) and Linux (x64, Ubuntu 24.04) on a `v*` tag or by hand, and attaches the installers to a draft release.

After you publish the draft release, the website picks up the new installers at its next build: once a day, or at once when you run the `Website` workflow by hand. The download buttons of the site read the latest published release (`site/build.mjs`); until a release exists, they open the release page.
