# Marcel Deck mobile app

A small Tauri 2 app that shows the deck of your computer on your phone.

The app holds no session and no project file. It does three things:

1. **Pairs** the phone with a computer. The computer shows a QR code (Settings, Devices, "Pair a device").
   The phone reads it, makes a key (ECDSA P-256) and gives the public half to the computer.
   The private half stays in the keychain of the phone.
2. **Signs in.** The computer sends a random text, the phone signs it, the computer answers with a
   one-time ticket.
3. **Shows the deck** of the computer in its web view, with that ticket. The interface is the one in
   `web/`, served by the computer.

The server side is in `server/auth.mjs` and `server/server.mjs` ("Who is asking", "Remote access").

## Layout

| Path | What |
| --- | --- |
| `ui/` | The app's own page: pair, choose a computer. Plain HTML, CSS and JavaScript, 10 languages. |
| `src-tauri/src/lib.rs` | Key, pairing, sign-in, and the rule of where the web view may go. |
| `src-tauri/capabilities/` | The commands the app's own page may call. The deck of a computer gets none. |
| `src-tauri/Info.ios.plist` | iOS texts and the permission to load a deck over HTTP. |

`src-tauri/gen/` (the Xcode project) and `src-tauri/icons/` are generated and not committed.

## Build for iOS

You need macOS, Xcode, CocoaPods and Rust.

```bash
cd mobile
npm install
npm run ios:init      # icons + Xcode project (installs the Rust iOS targets and xcodegen)
npm run ios:dev       # runs in the simulator
```

For a real iPhone, set your team: `bundle > iOS > developmentTeam` in `src-tauri/tauri.conf.json`,
or the `APPLE_DEVELOPMENT_TEAM` environment variable.

If `tauri ios dev` says that the simulator SDK is not installed while the simulator runs an older
iOS, it opens Xcode instead: keep the command running and build from Xcode (or with `xcodebuild`).

## Try it without a camera

The simulator has no camera. In the pairing dialog of the computer, use "Copy link", then give the
link to the app:

```bash
xcrun simctl openurl booted "marceldeck://pair#…"
```

The app shows the link and waits for "Pair". The camera app of an iPhone does the same when it reads
the QR code.

## Limits today

- The deck is loaded over **HTTP**. Use it on a network you trust, or through an encrypted private
  network (WireGuard, Tailscale). See `SECURITY.md`.
- The key is in the keychain, not yet in the Secure Enclave.
- No notifications yet. No Android build yet (the code is ready for it, it was never built).
- The QR scanner was never tried on a real phone.
