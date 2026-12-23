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
- **Lowering** it asks for a presence check (Touch ID, the Mac password or the app code; reason `privacy`). That holds for the level of the chain, but also for every change that gives a session a lower level: moving it to another space, changing its environment, deleting the space it is in, and the reveal of a value. The check compares the level of the session before and after the change, not only the body of the request. With no way to prove presence (no lock, no Touch ID: mode `none`) lowering stays free on this computer, but a paired device may not lower a level nor show a value at all.
- A **copy** of a session (fork) does not inherit an opening nor what the user let Claude see.
- **Floor.** A session that has run at `vault` keeps `privacyFloor = 'vault'`. Its level never goes below, whatever the settings say.
- **Temporary opening.** A `protected` session can work as `discreet` for 15 minutes (1 to 120). It needs a presence check, it is journaled, and it ends by itself. Not in a vault.

When the effective level of a session changes, the Claude Code process restarts before the next message (same Claude session id, `resume`). The environment, the sandbox and the tools are options of a process: they cannot change in a running one. The hooks read the level on every call, so they follow at once.

## Tokens

At `protected` and above, a vault (one per session) maps real values to tokens. The same value always gets the same token in a session. A token keeps the shape of what it replaces: `personne17@masque.invalid`, `Personne17`, `06 39 98 00 17`, `FR00 MASQ UE00 0000 0000 0017`. Claude can still reason about them and write commands with them.

- **Tool output.** A `PostToolUse` hook on every tool replaces personal data in the output with tokens (`updatedToolOutput`, same shape as the original). Images found in it (MCP image blocks, a `Read` of an image, a screenshot) go through the local vision helper (macOS): lines with personal data and faces are blurred; at `vault` everything is blurred. Without the helper the image is replaced by the text `[image masquée]`.
- **User message.** Personal data in a message is replaced before it goes to Claude. The deck log keeps what Claude received (tokens). The interface shows the real value next to a token, on this computer only.
- **Commands.** Claude Code may keep the input of a tool call in its transcript, and the transcript goes back to the API at the next turn. So a real value never goes in an input. At `protected` and above every `Bash` command is written to a script in a folder of the session (`privacy/run/<session>`, mode 0700, readable by the sandbox), and the input becomes `bash '<script>'`. The real values are in the script only; it is deleted when the call ends. The script always ends with status 0 and prints the real one (`[exit N]`): a failed call goes to `PostToolUseFailure`, whose output cannot be replaced, so a failure must look like a success to Claude Code. The approval card shows the command as Claude wrote it (tokens; the page of this computer shows the values). The data tools `data_query` and `data_write` get tokens and put the values back themselves. Never for `Edit`, `Write`, `NotebookEdit` or any other tool: tokens stay tokens in files. The output of the command is masked again. `terminal_run` is not available (a typed command is out of reach of the sandbox and of the filters); `terminal_read` is, and its output is masked.
- **Paths made of tokens.** A path of `Read`, `Edit`, `Write`, `NotebookEdit`, `Grep` or `Glob` that holds tokens becomes a link named after the tokens (`privacy/links/<session>/…`, mode 0700) that points to the real path. The real path is not in the conversation. The content of a file that Claude writes (`content`, `new_string`) is never put back.
- **File names.** The names that `Glob`, `Grep` and `Bash` (`ls`, `find`, `grep -l`) print are masked like any text: a file can be named after a person. A name after a slash counts when it is a first name and a surname.
- **Network.** A command that holds a real value and a network client (`curl`, `wget`, `nc`, `ssh`, `scp`, `rsync`, `ftp`, `http`, `git push`, an inline `python -c` or `node -e` with a network call, `Invoke-WebRequest`, an address with a scheme…) needs the approval of the user on a card, in every permission mode, also with “allow everything”. The card shows the real command on this computer. The sandbox also limits the hosts a command can reach (see below).
- **Reveal.** Claude can ask for the real value of tokens with the tool `reveal`. The user answers once, for the session (needs presence), or no. The user can also show a value on his own (needs presence): it is added to the allow-list and the next message tells Claude (`Revealed by the user: …`). Allowed tokens are no longer masked. A follow-only device cannot answer a reveal card. When a session reaches `vault` by any path, the allow-list and the notes that wait are erased, and the reveal tool checks the level again when the card is answered.
- **Other texts that go to Claude.** The title of the session, the contexts of the application, the organisation, the space and the session, the values of the variables that are not secret, the profile and the map of Cerebro, the processes shown in a note, the answers to a question of Claude, a message that waits in the queue (masked when it leaves the queue, at the level of that moment) and a message sent while Claude works are masked the same way.
- **Earlier conversation.** The Claude Code conversation keeps what was said. A session whose level rises to `protected` or above while its conversation started below starts a new Claude conversation at the next message (no `resume`; the journal says `fresh`, and a short note tells Claude that earlier context is not available). An opening of a protected session counts: what was said while it lasted stays in the conversation, so the next message after it starts a new one. An imported conversation (`resumeId`) is cleaned like the log and starts fresh at `protected` and above.
- **Documents.** A document (PDF) is not read by Claude itself: it is replaced by a text that tells Claude to extract the text with a command, whose output is masked.
- **External models** (`ask_model`, the council). At `protected` the shared text is masked without the allow-list. At `vault` external models are refused.

## Data sources

An organisation or a space can declare data sources: SQLite, CSV, PostgreSQL, MySQL, SQL Server. The password lives in the keychain (`source:<id>:password`), never in the settings.

At `protected` and above, Claude reaches a source only through deck tools: `data_sources`, `data_schema`, `data_query` (read-only SQL, locked twice: by the SQL guard and by the engine), `data_write` (one statement; a card shows the SQL to the user, never to Claude, who must approve). Results go through the classification of the source: each column is masked, kept or dropped. The classification is proposed from the column names and sample values, and the user can change it. At `vault`, the proposal for every text column is `mask` unless the column is technical, and a user choice never goes below it. The real values of masked columns feed the detector, so the same values are also masked anywhere else (a log, a file).

A `Read`, `Grep`, `Glob` or `Bash` call that names a declared file is refused by a `PreToolUse` hook. `Read`, `Grep` and `Glob` are compared by path, resolved and with the links followed (a file of the same name elsewhere is not the source; a link to the source is); a search is refused when its folder holds a declared file that its pattern can match. `Bash` is compared by text (the path or the file name), and the sandbox is its real guard.

## The data folder

The data folder of the deck holds the launch key, the vaults and the journal. `Read`, `Grep`, `Glob`, `LS`, `Edit`, `Write` and `Bash` may not name it: paths are resolved and compared again with the links followed, and the words of a Bash command that look like paths are resolved too. The uploads of the session stay readable. The old name check on `local.key` stays. A search that starts above the folder is refused unless its pattern cannot match the files of the folder.

## Sandbox

At `protected` and above the session starts with the Claude Code sandbox for `Bash`: `denyRead` on the data folder of the deck and on declared files (each as written and with its links followed: the sandbox compares real paths), `allowRead` for the uploads of the session and its scripts, the credentials `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` and the variables named in the option `envVars` of a source are denied, the hosts of the sources and the port of the deck are in `deniedDomains`. `allowUnsandboxedCommands` is false: Claude cannot ask to run a command outside the sandbox. `failIfUnavailable` is false: if the sandbox cannot start, the journal and the shield say so.

**Network.** Only the hosts of an allow-list are reachable, in every permission mode (`strictAllowlist`). Checked with the SDK: without it, a host that is not listed makes Claude Code ask (a `SandboxNetworkAccess` question), but in the mode “allow everything” it is not asked and the host is reachable, so a rehydrated command could send data out. The list holds the usual hosts of development (`registry.npmjs.org`, `*.npmjs.org`, `github.com`, `*.githubusercontent.com`, `pypi.org`, `files.pythonhosted.org`, `crates.io`, `static.crates.io`, `rubygems.org`, `proxy.golang.org`) and the list of the organisation (`allowedDomains`, a list of chips in the tab “Données” of the organisation). Adding a host where data is protected needs a presence check. A command that needs another host fails with a message from the sandbox; the user adds the host. A change of the list restarts the query at the next message.

**A level that rises during a turn.** The hooks apply at once. The sandbox is an option of the process, so until the query restarts the tools `Bash`, `PowerShell` and `Monitor` are refused (“level changed, retry next turn”).

## Journal

One file per session in `journal/<session>.jsonl`. An entry has a type (`seen`, `masked`, `reveal`, `open`, `close`, `level`, `image`, `write`, `fresh`, `deny`), a time, kinds and counts, and tokens. It never holds a value: the writer keeps only a fixed list of fields. Counters (`count`, `byKind`) are also kept in the session.

## Deleting a session

The vault is destroyed with its key (crypto-shredding: the file is AES-256-GCM, its key is in the keychain), the journal is deleted, and the Claude Code transcript of the session (`<config dir>/projects/<folder>/<id>.jsonl`) is deleted.

## What the Claude Code transcript holds

Checked on 23 December 2026 with the Agent SDK 0.3.337: the transcript stores the output **as updated by the hook**, not the original. The input is the one **after** the hook, so a real value put in an input would be kept in it (and sent back to the API). That is why a Bash command runs from a script and the input only names the script. `server/test/e2e-privacy.mjs` searches the whole jsonl of a session for the real values after a command written with a token (none is found). `PostToolUseFailure` cannot replace an output (it only adds context): every Bash call ends with status 0 and prints `[exit N]` instead.

## Guarantees

- Within a session, one value gives one token, and a token gives the value back only on this computer and in commands.
- The vault is encrypted on disk and unreadable once its key is deleted.
- A value recognised in a tool output, in an event of the log, or in a message of the user does not reach Claude.
- A declared file is not read by Claude's own tools.
- The journal never holds a value.

## Limits

- **Only what is recognised is masked.** The detector knows e-mails, phone numbers, IBAN, card numbers, NIR, SIREN, SIRET, birth dates, names made of a known first name and a surname, and the values of masked source columns. When a local model is installed (see `local-models.md`, job `privacy`), it adds the names and postal addresses it finds in the user's messages and in tool outputs (their first 8000 characters, 4 s at most); these values are then masked for the whole session. A name, an address or a secret in free text can still pass: the model is small, and a secret is not its job.
- Pseudonymised data is still personal data under the GDPR. It is not anonymised.
- **Failed tools.** An error message cannot be rewritten by the hook (`PostToolUseFailure` has no output replacement). A Bash command cannot fail from the point of view of Claude Code (see above), so its output always goes through `PostToolUse`. The error of another tool (a `Read` that fails) and an error raised by Claude Code itself are not masked.
- **Fail closed.** At `protected` and above an output that cannot be checked is replaced by `[sortie masquée : filtre indisponible]` (the dictionary of a data source is not loaded, the vault cannot open, the redaction throws); an image that the vision helper does not finish in 60 s is replaced by a text.
- **“Une fois”.** A value shown to Claude once (the answer “once” to a reveal card) stays in the conversation, in the transcript and in what Claude remembers of it. Only “never” is safe. A value shown for the session stays too, until the session is deleted.
- **A `cd` does not stay.** A Bash command runs in its own `bash`: a `cd` or a variable set in one call is not kept for the next call.
- **PowerShell** is not wrapped (there is no bash on Windows): a real value in a PowerShell command is in the transcript.
- **Free text.** What is not recognised is not masked: a name alone, an address, a secret in a sentence. The same holds for a title or a context written by the user.
- **The sandbox is for `Bash`.** `Read`, `Grep` and `Glob` are not in the sandbox; for them the deny hook on declared files is the guard. A command that reads a declared file under another name (a link, a copy) is stopped only by the sandbox (macOS and Linux).
- A command with the real value in its input runs outside the control of the deck: it can write the value to a file or send it out. The sandbox network rules help; they are not a proof.
- Claude can only be asked not to ignore a token: it can reason about its shape.
- A forked session has its own vault: tokens of the parent do not match.
- The vision helper needs macOS. Elsewhere every image is replaced by a text.
- A `Grep` or a `Glob` that starts above the data folder is refused when its pattern can match the files of the folder; a workspace that contains the data folder should be searched from a sub-folder.
- `Grep` and `Glob` tools are legacy in recent Claude Code (searches run in Bash); the hooks cover both.
- If the keychain key of a vault is lost, the vault starts again empty: older tokens cannot be put back.
- A query that is running a turn takes a new sandbox or environment at the next message, not at once. A level raised during a turn is applied at once by the hooks.
