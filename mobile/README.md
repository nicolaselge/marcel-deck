# Marcel Deck mobile app

A small Tauri 2 app that shows the deck of your computer on your phone.

The app holds no session and no project file. It does three things:

1. **Pairs** the phone with a computer. The computer shows a QR code (Settings, Devices, "Pair a device").
   The phone reads it, makes a key (ECDSA P-256) and gives the public half to the computer.
   The private half stays in the secure chip of the phone (Secure Enclave on iOS, Android Keystore
   on Android), behind Face ID, a fingerprint or the screen lock.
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
| `src-tauri/plugins/device-key/` | Android: the key in the Android Keystore, unlocked with BiometricPrompt. |
| `scripts/ios-patch.mjs`, `scripts/android-patch.mjs` | Changes to the generated projects: icons, dark system bars, HTTP on the local network. |

`src-tauri/gen/` (the Xcode and Android Studio projects) and `src-tauri/icons/` are generated and not committed.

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

## Build for Android

You need a JDK 17, the Android SDK (platform 36, build tools, NDK) and Rust. Set `JAVA_HOME`,
`ANDROID_HOME` and `NDK_HOME`.

```bash
cd mobile
npm install
npm run android:init  # Android project, then android:patch
npx tauri android build --apk
```

The APK is in `src-tauri/gen/android/app/build/outputs/apk/universal/release/`, not signed. Align it
with `zipalign -p 4`, then sign it with `apksigner sign --ks <your key>`. Keep the key and its
password safe: an app signed with another key cannot update the installed one.

On an emulator, give the pairing link with:

```bash
adb shell "am start -a android.intent.action.VIEW -d 'marceldeck://pair#…'"
```

## Each release

The mobile apps follow the version of the desktop app (`server/package.json`), at every release,
even when the mobile code did not change. The desktop workflow does not build them.

1. **Android**: build (above), `zipalign -p -f 4`, sign with the release key, check that the
   certificate is the same as before (`apksigner verify --print-certs`), then attach
   `Marcel.Deck_X.Y.Z_android.apk` to the GitHub release. The site links to `releases/latest`.
2. **iOS**: `npx tauri ios build --export-method app-store-connect --ci`, upload the IPA (Transporter),
   then in App Store Connect set the version to the same number, update the texts in French and
   English from `store/listing.md` (update that file first), pick the build and submit it.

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
- No notifications yet.
- The Android app was tried on an emulator only, with a PIN. The QR scanner and the fingerprint
  were never tried on Android.
