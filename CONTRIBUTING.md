# Contributing to Marcel Deck

Thank you for your help. This page tells you how to run the project, what the rules of the code are and how to check your change.

## Run the deck for development

You need Node.js 22 or newer, git and Claude Code. The server runs alone, without the desktop app, and you open the interface in a browser. This is for development only: to use the deck, install the desktop app.

```bash
cd server
npm ci
cd ..
WORKSPACE=~/code DATA_DIR=./test-data PORT=3739 node server/server.mjs
```

The server prints a link like `http://127.0.0.1:3739/api/auth/local?once=…`. Open it: it works once, for 10 minutes, and sets the cookie that tells the server the browser is yours. The bare address `http://localhost:3739` shows a page that asks to open the deck from the app (see "The local key" below).

- `WORKSPACE` is the folder that holds your projects.
- `DATA_DIR` keeps the test data apart from your real deck (`~/.marcel-deck`).
- `ALLOWED_HOSTS` lists more host names the server answers to, separated by commas. Without it the server answers to `localhost`, `127.0.0.1` and `[::1]` only.
- A request from another machine, or one relayed by a proxy (it carries `X-Forwarded-For`, `Forwarded` or `X-Real-IP`), needs a paired device: see `server/auth.mjs` and [SECURITY.md](SECURITY.md). `REMOTE_AUTH=off` turns that off.
- `npm test` in `server/` runs the tests of this access rule.
- **The local key.** A request from the computer itself needs the launch key of the server, because any program can reach `127.0.0.1`. Scripts and headless browsers choose the key themselves: start the server with `MARCEL_DECK_LOCAL_KEY=<secret>`, then call the API with `Authorization: Bearer <secret>`, or open `http://127.0.0.1:<port>/api/auth/local?k=<secret>` in the browser once (it sets the cookie and redirects to `/`). Without the variable, the server makes a random key and writes it to `local.key` in the data folder (mode 600); only `/api/health`, `/api/auth/hello` and `/api/auth/local` answer without it. The server removes the variable from its environment, so Claude and the terminals do not see it.
- The interface in `web/` has no build step. Reload the page to see a change.

To build the desktop app you also need Rust 1.95 or newer, CMake, Ninja and the Tauri system dependencies; the first build downloads about 1 GB for Chromium. See [desktop/README.md](desktop/README.md).

## Rules of the code

- **No framework and no build step** in `web/`. Plain JavaScript modules and CSS.
- **No native widget.** Menus, lists, dialogs and tooltips are made by the deck, so they follow the theme. Icons come from Phosphor.
- **Comments, logs and technical errors are in English.**
- **Interface texts are in French in the code.** French is the source language and the key: `t('Nouvelle session')`. A message from the server to the user goes through `userError(key, vars)`, so the page can translate it.
- **Shortcuts** are written in a neutral form (`'mod+K'`, `'alt+N'`) and drawn by `web/keys.js` with the keys of the user's system.
- The deck **reads** git. It does not commit, push or delete.

## Add or change a text

1. Write the French text in the code, inside `t('…')`.
2. Add the same key to every file of `web/lang/`, with its translation.
3. A text that is missing in a language falls back to English.

## Add an interface language

1. Copy `web/lang/en.js` to `web/lang/<id>.js` and translate the values. Do not change the keys.
2. Add the language to `LANGS` in `web/i18n.js`.
3. For the website: copy `site/content/en.json` to `site/content/<id>.json`, translate it, add the language to `LANGS` in `site/build.mjs`, `site/shots.mjs`, `site/audit.mjs` and `site/check-content.mjs`.

## Check the interface

Every change of the interface must pass the automatic audit, at several screen sizes.

1. Open the deck in the browser.
2. In the browser console, run:

```js
(await import('/dev/ui-scenarios.js')).run()
```

The script opens each screen, menu and dialog, and tests each grid. It reports cut text, boxes out of their frame, overlaps, sideways scroll and menus out of the screen. The expected result is `issues: {}`.

Run it on a phone size, at 1024, at 1440, on 21:9 and on 32:9. Then look at the screen yourself: the audit does not see everything.

## The website

The site is static. `site/build.mjs` writes `site/dist` from `site/content/<lang>.json`.

```bash
node site/check-content.mjs      # every language has the same structure as fr.json
node site/build.mjs              # writes site/dist
node site/audit.mjs              # checks every page, language and screen size (needs Chrome)
node site/shots.mjs              # takes the screenshots again, with demo data (needs Chrome)
```

French (`site/content/fr.json`) is the source. In the texts, `` `code` `` is code, `**bold**` is bold, `[[mod+K]]` is a shortcut and `{repo}` comes from `site/site.config.json`.

A push to `main` publishes the site with GitHub Pages (`.github/workflows/pages.yml`).

## Pull requests

- One subject per pull request.
- Say what you changed and how you checked it.
- For a change of the interface, add a screenshot.
- Do not add a dependency without a good reason.

## Report a bug

Open an issue with your system, the version of the app, the steps and what you expected. Remove tokens, keys and private paths from logs before you paste them.

## Licence

By sending a contribution, you agree that it is published under the licence of the project, the [GNU Affero General Public License, version 3](LICENSE) (AGPL-3.0-only).
