# Security

## What the deck can do

Marcel Deck starts Claude Code sessions. These sessions read and change files and run commands in your projects. Treat the deck like a terminal that is open on your machine.

- The server listens on `127.0.0.1` only. Do not put it behind a public address or a reverse proxy without authentication. The deck has no login of its own.
- Tokens and API keys are stored unencrypted in the data folder (`~/.marcel-deck`), in a file with mode 600.
- When Claude uses a browser of the Chromium family, it starts it with a profile of its own for each organisation, in the data folder (`browser-profiles/<org>-<browser>`), apart from your everyday profile. Deleting an organisation deletes its profiles. Usage statistics and CrUX requests of the browser tool are turned off. Claude asks before it navigates, clicks or types; it can read a page without asking.
- The "Allow everything" permission mode lets Claude act without asking. Use it only on a project with no risk. One exception: Claude still asks before a command that changes the files of a folder where a program runs in a terminal of the deck.

## Report a vulnerability

Do not open a public issue for a security problem.

Use the private report form of GitHub: on the repository page, open **Security**, then **Report a vulnerability**.

Give the version or the commit, your system, the steps to reproduce and the effect. You get a first answer within 7 days.

## Supported versions

Only the latest release of the desktop app and the `main` branch get security fixes.
