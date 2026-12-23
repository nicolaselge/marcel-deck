# Data privacy levels

Marcel Deck can keep personal data away from Claude. A session works at one of four levels. This page says what each level does, what it guarantees, and what it does not.

## The levels

| Level | Name in the app | What happens |
|---|---|---|
| `open` | Ouvert | Nothing. Claude sees everything, as before. |
| `discreet` | Discret | The deck finds personal data in what Claude reads and counts it. Nothing is changed. Telemetry, error reports and the feedback command of Claude Code are turned off. |
| `protected` | Protégé | Discreet, plus: personal data is replaced by tokens before Claude sees it. The real values come back only where a command runs. Commands run in the sandbox of Claude Code. Images are blurred where they show personal data. |
| `vault` | Coffre | Protected, plus: every image is blurred, no reveal tool, no temporary opening, columns of data sources are masked by default, and the level cannot go down for this session. |

The level is the setting `privacy` of the levels chain: application, organisation, space, session. The most specific level that sets it wins. Unset means `open`.

- **Raising** a level is free.
- **Lowering** it, at any level of the chain, asks for a presence check (Touch ID, the Mac password or the app code; reason `privacy`).
- **Floor.** A session that has run at `vault` keeps `privacyFloor = 'vault'`. Its level never goes below, whatever the settings say.
- **Temporary opening.** A `protected` session can work as `discreet` for 15 minutes (1 to 120). It needs a presence check, it is journaled, and it ends by itself. Not in a vault.

When the effective level of a session changes, the Claude Code process restarts before the next message (same Claude session id, `resume`). The environment, the sandbox and the tools are options of a process: they cannot change in a running one. The hooks read the level on every call, so they follow at once.

## Tokens

At `protected` and above, a vault (one per session) maps real values to tokens. The same value always gets the same token in a session. A token keeps the shape of what it replaces: `personne17@masque.invalid`, `Personne17`, `06 39 98 00 17`, `FR00 MASQ UE00 0000 0000 0017`. Claude can still reason about them and write commands with them.

- **Tool output.** A `PostToolUse` hook on every tool replaces personal data in the output with tokens (`updatedToolOutput`, same shape as the original). Images found in it (MCP image blocks, a `Read` of an image, a screenshot) go through the local vision helper (macOS): lines with personal data and faces are blurred; at `vault` everything is blurred. Without the helper the image is replaced by the text `[image masquée]`.
- **User message.** Personal data in a message is replaced before it goes to Claude. The deck log keeps what Claude received (tokens). The interface shows the real value next to a token, on this computer only.
- **Commands.** A `PreToolUse` hook puts the real values back in the input of `Bash`, `PowerShell`, `terminal_run` and the data tools `data_query` and `data_write`. Never for `Edit`, `Write`, `NotebookEdit` or any other tool: tokens stay tokens in files. The output of the command is masked again.
- **Reveal.** Claude can ask for the real value of tokens with the tool `reveal`. The user answers once, for the session (needs presence), or no. The user can also show a value on his own: it is added to the allow-list and the next message tells Claude (`Revealed by the user: …`). Allowed tokens are no longer masked. A follow-only device cannot answer a reveal card.

## Data sources

An organisation or a space can declare data sources: SQLite, CSV, PostgreSQL, MySQL, SQL Server. The password lives in the keychain (`source:<id>:password`), never in the settings.

At `protected` and above, Claude reaches a source only through deck tools: `data_sources`, `data_schema`, `data_query` (read-only SQL, locked twice: by the SQL guard and by the engine), `data_write` (one statement; a card shows the SQL to the user, never to Claude, who must approve). Results go through the classification of the source: each column is masked, kept or dropped. The classification is proposed from the column names and sample values, and the user can change it. At `vault`, the proposal for every text column is `mask` unless the column is technical, and a user choice never goes below it. The real values of masked columns feed the detector, so the same values are also masked anywhere else (a log, a file).

A `Read`, `Grep`, `Glob` or `Bash` call that names a declared file (by path or by file name, or a search over its folder) is refused by a `PreToolUse` hook.

## Sandbox

At `protected` and above the session starts with the Claude Code sandbox for `Bash`: `denyRead` on the data folder of the deck and on declared files, the credentials `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` and the variables named in the option `envVars` of a source are denied, the hosts of the sources and the port of the deck are in `deniedDomains`. `failIfUnavailable` is false. The network keeps the default of Claude Code: a new host is asked about, so ordinary commands work. If the sandbox cannot start, the journal and the shield say so.

## Journal

One file per session in `journal/<session>.jsonl`. An entry has a type (`seen`, `masked`, `reveal`, `open`, `close`, `level`, `image`, `write`), a time, kinds and counts, and tokens. It never holds a value: the writer keeps only a fixed list of fields. Counters (`count`, `byKind`) are also kept in the session.

## Deleting a session

The vault is destroyed with its key (crypto-shredding: the file is AES-256-GCM, its key is in the keychain), the journal is deleted, and the Claude Code transcript of the session (`<config dir>/projects/<folder>/<id>.jsonl`) is deleted.

## What the Claude Code transcript holds

Checked on 23 December 2026 with the Agent SDK 0.3.337: the transcript stores the output **as updated by the hook**, not the original. The real values do not reach the transcript. The input of a tool call is Claude's own text, so it holds tokens too (the real value is put back after, for the run only). `server/test/e2e-privacy.mjs` repeats this check.

## Guarantees

- Within a session, one value gives one token, and a token gives the value back only on this computer and in commands.
- The vault is encrypted on disk and unreadable once its key is deleted.
- A value recognised in a tool output, in an event of the log, or in a message of the user does not reach Claude.
- A declared file is not read by Claude's own tools.
- The journal never holds a value.

## Limits

- **Only what is recognised is masked.** The detector knows e-mails, phone numbers, IBAN, card numbers, NIR, SIREN, SIRET, birth dates, names made of a known first name and a surname, and the values of masked source columns. A name, an address or a secret in free text can pass.
- Pseudonymised data is still personal data under the GDPR. It is not anonymised.
- **Failed tools.** An error message cannot be rewritten by the hook (`PostToolUseFailure` has no output replacement). A command that exits with an error code still goes through `PostToolUse` in practice (checked with `cat file; exit 3`), but an error raised by Claude Code itself is not masked.
- **The sandbox is for `Bash`.** `Read`, `Grep` and `Glob` are not in the sandbox; for them the deny hook on declared files is the guard. A command that reads a declared file under another name (a link, a copy) is stopped only by the sandbox (macOS and Linux).
- A command with the real value in its input runs outside the control of the deck: it can write the value to a file or send it out. The sandbox network rules help; they are not a proof.
- Claude can only be asked not to ignore a token: it can reason about its shape.
- A forked session has its own vault: tokens of the parent do not match.
- The vision helper needs macOS. Elsewhere images are replaced by text.
- If the keychain key of a vault is lost, the vault starts again empty: older tokens cannot be put back.
- A query that is running a turn takes a new sandbox or environment at the next message, not at once. A level raised during a turn is applied at once by the hooks.
