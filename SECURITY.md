# Security

## What the deck can do

Marcel Deck starts Claude Code sessions. These sessions read and change files and run commands in your projects. Treat the deck like a terminal that is open on your machine.

- The server listens on `127.0.0.1` only, unless you set `HOST`. A request made on the computer itself passes. A request from another machine, or one that a proxy relays, must come from a paired device.
- Pairing: the computer gives a one-time code, valid for 5 minutes. The device answers with a P-256 public key; its private key never leaves it. To sign in, the device signs a challenge and gets a session that lasts one day. The server stores the public keys in `devices.json` in the data folder, and no password or token.
- A new paired device only follows: it reads the sessions, writes to Claude and answers its requests. It cannot open a terminal, change the settings, read or change files by itself, or start a session. The server refuses everything that is not on a short list. Note that writing to Claude is already a lot: Claude runs commands, within the permission mode of the session.
- On the computer you can give a device full access: it then has the same reach as the computer, but it cannot manage the devices. Pair only your own devices, give full access only when you need it, and remove the devices you no longer use.
- This server speaks plain HTTP. Someone who listens on the same network can read what passes and take over a session for up to a day. Use remote access on a network you trust, or through a private encrypted network (a VPN such as Tailscale or WireGuard).
- A program that relays connections on the computer itself without adding a proxy header (a plain TCP forward, an SSH tunnel) makes remote requests look local: they pass without pairing. Do not forward the port of the deck that way.
- A request that changes something and comes from a page of another site is refused (the `Origin` of the browser must be this server).
- `REMOTE_AUTH=off` turns this rule off. Use it only behind a proxy that signs users in itself.
- Tokens and API keys are stored unencrypted in the data folder (`~/.marcel-deck`), in a file with mode 600.
- When Claude uses a browser of the Chromium family, it starts it with a profile of its own for each organisation, in the data folder (`browser-profiles/<org>-<browser>`), apart from your everyday profile. Deleting an organisation deletes its profiles. Usage statistics and CrUX requests of the browser tool are turned off. Claude asks before it navigates, clicks or types; it can read a page without asking.
- The "Allow everything" permission mode lets Claude act without asking. Use it only on a project with no risk. One exception: Claude still asks before a command that changes the files of a folder where a program runs in a terminal of the deck.

## Report a vulnerability

Do not open a public issue for a security problem.

Use the private report form of GitHub: on the repository page, open **Security**, then **Report a vulnerability**.

Give the version or the commit, your system, the steps to reproduce and the effect. You get a first answer within 7 days.

## Supported versions

Only the latest release of the desktop app and the `main` branch get security fixes.
