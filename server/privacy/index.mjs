// Data privacy for Marcel Deck: pseudonymisation of personal data before Claude sees it.
//
// The four levels of a session:
//   Ouvert     nothing is done.
//   Discret    personal data is found and counted (scanText), the text is not changed.
//   Protégé    personal data is replaced by consistent tokens (redactText, redactToolOutput) before Claude sees it.
//              The real values come back only when a command runs (rehydrateDeep on the input of Bash and of the data
//              gateway, never of Edit, Write or NotebookEdit) and in the local interface (vault.reveal, vault.tokens).
//   Coffre     Claude sees only the structure and fake data (same engine, plus the caller blocks the real reads).
//
// What is guaranteed: the same value always has the same token in a session, the vault is encrypted on disk, and
// destroying it with its key makes the mapping unrecoverable.
// What is not: only what is recognised is replaced (formats, a list of first names, the dictionary of the caller),
// so free text can hold a name or an address that nobody detected. Images are not read here: redactDeep and
// redactToolOutput return them in `images` and the caller blurs them. Pseudonymised data is still personal data
// under the GDPR: it is not anonymised.
export { detect, fold, buildDictionary, DictionaryIndex, DEFAULT_KINDS, ALL_KINDS } from './detect.mjs';
export { createVault, labelOf } from './vault.mjs';
export { redactText, scanText, rehydrate, rehydrateDeep, redactDeep, redactToolOutput, SKIP_KEYS, isImageBlock, isDocumentBlock, DOCUMENT_TEXT } from './redact.mjs';
