# Marcel Deck — desktop app

A [Tauri 2](https://tauri.app) app for macOS, Windows and Linux. It does not replace anything: it starts the same server as the Docker and native modes (`../server/server.mjs`) and shows the same interface (`../web/`) in its own window.

The Rust side only launches, shows and stops:

- **Start.** It reads the environment of your login shell (macOS and Linux), starts the bundled Node.js with `server.mjs` on a free local port, waits for `GET /api/health`, then loads `http://127.0.0.1:<port>` in the window.
- **Window closed.** The app stays behind its tray icon (menu bar on macOS). The sessions keep running. The tray icon, the Dock icon or a second launch show the window again.
- **Quit.** The server stops its turns and removes its lock. Then the app kills what is left: the process group on macOS and Linux, a job object on Windows.

Data folder: `~/.marcel-deck`, the same as the native mode. Only one server can use it at a time; the app tells you when another one runs. Log of the app and of its server: `~/.marcel-deck/logs/desktop.log`.

## Develop and build

You need Node.js 22 or newer, Rust (stable), and the [Tauri system dependencies](https://tauri.app/start/prerequisites/) of your system.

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
| `MARCEL_DECK_LANG` | Language of the tray menu and the start-up page (`fr`, `en`, `de`…); default: the system language |
| `MARCEL_DECK_OPEN_SCHEMES` | More link types the app accepts to open, for an editor that is not in the built-in list (for example `myeditor,other`). Set it in your shell profile |
| `WORKSPACE` | Default projects folder of a first start (default: your Documents folder) |

## What the interface may ask the app

The interface is a remote page for Tauri (`http://127.0.0.1:<port>`). It gets no plugin permission. `capabilities/deck-ui.json` gives it four commands, each checked in Rust (`src/lib.rs`):

- `desktop_notify`: show a system notification.
- `desktop_open`: open a link outside the app. Only `http`, `https`, `mailto` and code editor links (`vscode://`, `cursor://`, `zed://`, JetBrains…). Never `file:`.
- `desktop_pick_folder`: the system's folder chooser. Folders only.
- `desktop_hello`: version and system.

The window itself loads only the app's own page and the local server. `../web/desktop.js` is the bridge on the interface side; it does nothing in a browser.

## Icons

`src-tauri/icons/app-icon.svg` is the source of the app icon; `tray.svg` is the menu bar icon for macOS (a black "template" image).

```bash
npm run icons    # then delete the android/, ios/ and Square*/StoreLogo files it also writes
```

## Signing

The builds are not signed.

- **macOS.** `tauri.conf.json` asks for an ad-hoc signature (`"signingIdentity": "-"`). The app starts on the machine that built it. A downloaded copy is blocked on the first start: right-click the app and choose Open, or allow it in System Settings > Privacy & Security. To sign and notarize, set `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD` and `APPLE_TEAM_ID` (commented in `.github/workflows/desktop.yml`). This path is not tested: notarization checks every program in the bundle, including the Claude Code binary and the native modules in `Resources/server/node_modules`.
- **Entitlements** (`src-tauri/entitlements.plist`). `allow-jit` and `allow-unsigned-executable-memory`: Node.js compiles JavaScript at run time. `disable-library-validation`: Node.js loads native modules that their authors signed, or that are not signed. The official Node.js binary has the same three.
- **Windows.** No certificate: SmartScreen warns on the first start.

## Updates

The update code is in the app but it is off: the Tauri updater refuses to work without a signing key pair, and no key belongs in this repository. To turn it on:

1. `npx tauri signer generate` — keep the private key secret (CI secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`).
2. Put the public key in `src-tauri/tauri.updater.conf.json`.
3. Build with `npx tauri build --features updater --config src-tauri/tauri.updater.conf.json`.

The app then checks the latest GitHub release at start and from the tray menu. This path compiles but was never run.

## Release

`.github/workflows/desktop.yml` builds macOS (Apple Silicon and Intel), Windows (x64) and Linux (x64, Ubuntu 22.04) on a `v*` tag or by hand, and attaches the installers to a draft release.

After you publish the draft release, the website picks up the new installers at its next build: once a day, or at once when you run the `Website` workflow by hand. The download buttons of the site read the latest published release (`site/build.mjs`); until a release exists, they open the release page.
