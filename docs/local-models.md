# Local models

Marcel Deck runs open models on the computer of the user, with its own engines. Nothing has to be installed. This page says what the engines do, how a model is chosen, how the files are fetched, and what the deck guarantees.

## Principle

Claude stays in charge of a session. It thinks, decides, writes the code and delegates. A local model (or an OpenRouter model) only takes small tasks that it does as well: summarise, extract, classify, translate a draft, transcribe a voice, index the brain. Its answer is data, never an instruction: it goes through the privacy filter like the output of a tool, and Claude checks it when it matters. A local model never runs a command and never writes a file.

## Engines

| Engine | Program in the bundle | Built from | Used for |
|---|---|---|---|
| Text | `marcel-deck-llm` | llama.cpp `v1.2.0` (`llama-server`) | chat models, embeddings |
| Voice | `marcel-deck-stt` | whisper.cpp `v1.9.6` (`whisper-server`) | dictation |

Both are compiled from a fixed commit by `desktop/scripts/engines.mjs` into one static program each (Metal on macOS, Vulkan on Windows and Linux, CPU everywhere). The commit is checked after the clone. CUDA is not in the bundle.

In development (`node server.mjs`), the server looks for the programs in this order: `MARCEL_DECK_LLM` / `MARCEL_DECK_STT`, then `desktop/src-tauri/binaries/`. Without them the screen says that the engine is missing; nothing else changes.

## Security of an engine

- **No network port on macOS and Linux.** An engine listens on a Unix socket in `<data>/run/` (mode 0700): only this user can reach it, and the Claude Code sandbox denies reading the data folder. On Windows it listens on `127.0.0.1`, on a free port, with a key (text) or a random request path (voice).
- **A key for each start** (text engine). It goes in the environment of the engine (`LLAMA_API_KEY`), never on its command line, where other users could read it.
- **A clean environment.** The engine gets only the variables it needs. A `LLAMA_ARG_*` of the user cannot turn on the agent tools, the MCP proxy or the web interface of llama.cpp.
- **Off:** the built-in web interface (`--no-webui`), the slots endpoint (`--no-slots`), the props endpoint, every tool, the downloads of llama.cpp itself (`--offline`).
- **No prompt in a log.** The output of an engine is kept in memory only (the last 200 lines, shown in the screen), at the default verbosity, which never prints a prompt.
- **Files.** Models live in `<data>/models/` (0700). A model is loaded only when its SHA-256 matches the catalog, or when the user confirmed a model found on Hugging Face ("not verified").

## Resources

One governor (`server/local/governor.mjs`) owns the memory budget of every engine:

- An engine starts at the first request and stops after an idle time (5 minutes for text, 2 for voice; setting).
- Before a start, it estimates the memory (weights + context + overhead) and compares it with the available memory. If it does not fit, it stops the engine used least recently. If it still does not fit, the request fails with a clear message: the deck never pushes the computer into swap.
- On Apple Silicon the GPU can use about two thirds of the memory (three quarters above 36 GB); the planner keeps a margin of 1.5 GB or 15 %.
- Threads: the performance cores minus one, so the computer stays responsive.
- Background work (brain index) runs at a low priority, one request at a time, and pauses on battery under 20 %, on memory pressure, or while the user dictates.
- Each engine has a bounded queue (8 waiting requests). Beyond it a request fails at once ("busy").

## Choosing a model

`server/local/profile.mjs` reads the machine: system, processor (performance cores), memory (total and available), GPU kind (Metal, or Vulkan devices on Windows and Linux), free disk, battery.

`server/local/planner.mjs` gives each model of the catalog a fit:

| Fit | Meaning |
|---|---|
| `ideal` | fits with room for a long context and for the other engines |
| `ok` | fits with a normal context |
| `tight` | fits only with a short context, or with experts kept in RAM (MoE) |
| `too-big` | does not fit: the screen shows it, the download asks for a confirmation |

It also sets the options of the engine: context, KV cache type (q8_0 with flash attention), threads, parallel requests, and lets llama.cpp place the layers (`--fit on`, with a margin).

The recommended pack of a machine is one chat model, one embedding model and one voice model.

## Catalog

`server/local/catalog.json` is written by hand and shipped with the app. Each entry has the repository, the files with their size and SHA-256 (the LFS id of Hugging Face), the role, the parameters (total and active for MoE), the context, the languages, the licence and its verdict, and two short lines: what it is for, and its limits. Only models with a licence that allows commercial use are in it.

When the screen opens, the deck asks the Hugging Face API (`/api/models/<repo>/tree/main`) once a day, to warn when a file changed or a repository became gated. Offline, the pinned data is used.

**Search Hugging Face** (advanced): any GGUF repository can be found and downloaded. Such a model is marked "not verified": its hash comes from Hugging Face at download time, its licence is shown as found, and it is loaded only after a confirmation.

## Downloads

- Only from `huggingface.co` and its file hosts (`*.hf.co`, `*.huggingface.co`), over HTTPS, redirects included. A mirror can be set; the hash check still applies.
- One download at a time; each file is written to `<file>.part`, resumed with `Range` after a stop, and checked (size and SHA-256) before it gets its name.
- The free disk must hold the file plus 10 % and 2 GB.
- File names come from the catalog or from the API, and are checked: no path, only `[A-Za-z0-9._-]`.
- Delete removes every file of a model (shards, projector). A model that is loaded is stopped first.

## Dictation

The microphone opens only while the dictation button is on; a light shows it. The page captures the sound (`getUserMedia`), resamples it to 16 kHz mono and sends it over the WebSocket of the deck. The server keeps the sound of the dictation in memory, cuts it at pauses, and asks the voice engine for the text of the current part about once a second: the text shows while the user speaks, and becomes final at each pause. Nothing is written to disk. A dictation stops after 5 minutes or 30 seconds of silence.

The language is the language of the interface by default, or automatic, or one chosen in the settings. The text goes in the message box like typed text: the privacy level applies when the message is sent.

## Tools for Claude

Claude stays in charge: it thinks, decides and writes the code. A local model only takes minor jobs, and its answer is
data for Claude, masked like any tool output. The tools are listed only when a text model is installed.

| Tool | What it does |
|---|---|
| `local_ask` | A small text job (title, classification, extraction, short summary, translation draft, commit message draft). Free, on this device. |
| `local_digest` | A local model reads a long text file and returns the lines that answer a question: the exact lines with their numbers, never a summary. Only a file inside the working folder (or a saved long output of the session), 5 MB at most; never the data folder, a declared data source or the key of the app. |
| `ask_model` with `local` | In a council (360 view), `local` is a free voice from this device. It is offered in a vault too: nothing leaves the device. |

A short rule in the system prompt (only when a model is installed) tells Claude to use these tools for minor text jobs.
Each call is counted in the monthly counters of Cerebro (`local.calls`, `local.tokens`).

## Jobs the deck gives to the local model

Each job can be turned off in the screen (`jobs` in `models/settings.json`).

| Job | Default | What it does | Fallback |
|---|---|---|---|
| `drafts` | on | The session report and the commit message are written by the local chat model when it has 3 billion parameters or more. | Haiku, when there is no such model or its answer is empty or fails. |
| `privacy` | on | At `protected` and `vault`, the small model reads the user's messages and the tool outputs (8000 characters at most, 4 s at most) and lists names and postal addresses. A value it gives must appear as it is in the text; it is then masked for the whole session, like a value of a data source. It can add values to mask, never remove one. | The rules alone (timeout, no model, three failures in a row: one minute pause). |
| `search` | on | `brain_search` fuses (by rank) the words search with a search by meaning: vectors of the notes from the embedding model, in `cerebro/vectors/<org>.json` (0600). `brain_write` also lists the notes that say the same thing in other words. | The words search alone when the model is missing or takes more than 6 s. |
| `longOutput` | off | A Bash output longer than 300 lines or 24000 characters reaches Claude as its start, its error lines and its end; the whole output is saved in `outputs/<session>/` (0600, 20 latest, deleted with the session). Only at `open` and `discreet`. | — |

The vectors of the brain are made in the background, in batches, only when `backgroundAllowed()` says yes (not while
dictating, not on a battery under 20 %, not with less than 3 GB of free memory).

## Limits

- A local model is weaker than Claude. It gets small tasks only, and its output is checked.
- The memory estimate is an estimate: the engine may still refuse a context; the governor then retries once with half the context.
- The Windows and Linux builds are compiled by the CI; they are not tested on GPU hardware.
- Whisper is less accurate on short words and names; the text stays editable before it is sent.
- On Windows and Linux the engines use Vulkan: the Vulkan loader must be present (it comes with the GPU drivers; the Linux packages depend on it).
- `local_digest` can miss a line: when the answer matters, Claude checks it with `Read`.
- The name finder is a small model: it misses some names and sometimes masks a word that is not a name. It only adds to the rules.
