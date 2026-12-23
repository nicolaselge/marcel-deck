# Security

## What the deck can do

Marcel Deck starts Claude Code sessions. These sessions read and change files and run commands in your projects. Treat the deck like a terminal that is open on your machine.

- The server listens on `127.0.0.1` only, unless you set `HOST`. A request from another machine, or one that a proxy relays, must come from a paired device.
- **Local launch key.** A program on the computer can reach `127.0.0.1` just as you can: a script, or a command that Claude runs. So a request from the computer itself must also carry the launch key of the server. The desktop app makes a random key at each start and passes it to the server in the environment variable `MARCEL_DECK_LOCAL_KEY`; the server removes it from its environment at once, so Claude Code and the terminals never inherit it. The window of the app opens `/api/auth/local?k=<key>`, which trades the key for an `HttpOnly`, `SameSite=Strict` cookie (`deck_local`, a random token kept in memory) and redirects to the interface. Without the cookie, or a `Authorization: Bearer <key>` header, `/api/*` answers 401 and a page says to open the deck from the app. Only `/api/health`, `/api/auth/hello`, `/api/auth/local` and the pairing doors stay open. Started by hand (development), the server prints a link with a one-time code, valid 10 minutes, instead of the bare address.
- The key is also written to `local.key` in the data folder (mode 600), so that the app can open a server that already runs. Any program that runs as your user can read that file: the key stops a program that only knows the port, not a program that reads your files. A rule of the deck refuses a tool call of Claude (Read, Grep, Glob, Bash) that names `local.key`. This is a guard, not a wall: the sandbox of the sessions is the planned fix.
- `REMOTE_AUTH=off` also turns the launch key off (the server then trusts what stands before it).
- Pairing: the computer gives a one-time code, valid for 5 minutes. The device answers with a P-256 public key; its private key never leaves it. To sign in, the device signs a challenge and gets a session that lasts one day. The server stores the public keys in `devices.json` in the data folder, and no password or token.
- A new paired device only follows: it reads the sessions, writes to Claude and answers its questions (`AskUserQuestion`). It cannot approve a tool, answer "always", or approve a plan: these stay with the computer or with a device that has full access, and the server refuses them (the interface shows "À approuver sur l'ordinateur"). It cannot open a terminal, change the settings, read or change files by itself, or start a session. The server refuses everything that is not on a short list. Note that writing to Claude is already a lot: Claude runs commands, within the permission mode of the session.
- On the computer you can give a device full access: it then has the same reach as the computer, but it cannot manage the devices. Pair only your own devices, give full access only when you need it, and remove the devices you no longer use.
- This server speaks plain HTTP. Someone who listens on the same network can read what passes and take over a session for up to a day. Use remote access on a network you trust, or through a private encrypted network (a VPN such as Tailscale or WireGuard).
- A program that relays connections on the computer itself without adding a proxy header (a plain TCP forward, an SSH tunnel) makes remote requests look local: they pass without pairing. Do not forward the port of the deck that way.
- A request that changes something and comes from a page of another site is refused (the `Origin` of the browser must be this server).
- `REMOTE_AUTH=off` turns this rule off. Use it only behind a proxy that signs users in itself.
- Tokens and API keys are stored unencrypted in the data folder (`~/.marcel-deck`), in a file with mode 600.
- File modes: the data folder and its sub-folders are mode 700 (checked at each start); the files the deck writes there (settings, sessions, logs, interface layouts, usage figures, the counters of councils, the notes of Cerebro, uploads) are mode 600. Files of an older version are put right at the next start.
- Limits: an upload is refused above 100 MB (the announced length, then the bytes counted while they arrive; a partial file is deleted). A message of the live connection is limited to 4 MB.
- Headers: every answer carries `Content-Security-Policy` (`default-src 'self'`, scripts from the deck's own files only, no `object`, no frame, `base-uri 'none'`), `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. A script injected in a message or a file cannot load code from another site nor send data out. Styles keep `'unsafe-inline'` because the interface sets inline `style` attributes. `connect-src` allows `ws:`/`wss:` for the live connection and `ipc:` for the desktop app bridge. `worker-src` allows `blob:` for the code editor (Monaco).
- The interface builds HTML from text with `esc(...)`. `server/test/html-safety.test.mjs` scans `web/` for text that goes into `innerHTML` without it. A dialog shows a plain string as text; HTML needs the explicit option `html: true`.
- Git commands run with `core.fsmonitor=false`: a repository can name a program to run as its file monitor.
- Mobile: on Android the key of the phone is made in the keystore with the unlock prompt only (no key without a screen lock). On an iPhone without a Secure Enclave, the fallback key is stored with `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`.
- The desktop app opens an editor link only when it names a file or folder that exists on the computer, and a web link only with `http`, `https` or `mailto`.
- When Claude uses a browser of the Chromium family, it starts it with a profile of its own for each organisation, in the data folder (`browser-profiles/<org>-<browser>`), apart from your everyday profile. Deleting an organisation deletes its profiles. Usage statistics and CrUX requests of the browser tool are turned off. Claude asks before it navigates, clicks or types; it can read a page without asking.
- The "Allow everything" permission mode lets Claude act without asking. Use it only on a project with no risk. One exception: Claude still asks before a command that changes the files of a folder where a program runs in a terminal of the deck.

## Report a vulnerability

Do not open a public issue for a security problem.

Use the private report form of GitHub: on the repository page, open **Security**, then **Report a vulnerability**.

Give the version or the commit, your system, the steps to reproduce and the effect. You get a first answer within 7 days.

## Supported versions

Only the latest release of the desktop app and the `main` branch get security fixes.
