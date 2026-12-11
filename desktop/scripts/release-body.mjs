#!/usr/bin/env node
// Prints the text of a GitHub release: what is new in English, then the same notes in every language of the
// interface inside an HTML comment. GitHub does not show the comment; the updater copies the whole text to the
// `notes` of latest.json, and the app reads the comment to show the notes in the language of the user
// (parseNotes in web/update.js).
// The notes come from desktop/release-notes.json. They are used only when its "version" is the version being
// released (server/package.json): write them before the tag.
// Usage: node scripts/release-body.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => JSON.parse(fs.readFileSync(path.resolve(desktop, file), 'utf8'));

const LANGS = ['en', 'fr', 'de', 'es', 'it', 'nl', 'pt', 'ja', 'ko', 'zh'];
const KINDS = { new: 'New', better: 'Improved', fixed: 'Fixed' };
const FOOT = 'Desktop app for macOS, Windows and Linux. The macOS app is signed and notarized by Apple. The Windows installer is not signed, see the installation guide.';

const version = read('../server/package.json').version;
let notes = null;
try { notes = read('release-notes.json'); } catch { /* no notes: the plain text */ }

if (!notes || notes.version !== version || !notes.items?.length) {
  if (notes) console.error(`release-notes.json is for ${notes.version}, the release is ${version}: no notes in this release.`);
  console.log(FOOT);
} else {
  for (const it of notes.items) {
    if (!KINDS[it.kind]) throw new Error(`release-notes.json: unknown kind "${it.kind}"`);
    for (const l of LANGS) if (!String(it[l] || '').trim()) throw new Error(`release-notes.json: "${it.en}" has no text in ${l}`);
  }
  const out = [];
  for (const [kind, title] of Object.entries(KINDS)) {
    const mine = notes.items.filter(it => it.kind === kind);
    if (mine.length) out.push(`**${title}**`, ...mine.map(it => `- ${it.en}`), '');
  }
  // "<" and ">" as escapes: nothing in the notes can close the comment.
  const json = JSON.stringify({ items: notes.items }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  out.push(FOOT, '', `<!-- marcel-notes ${json} -->`);
  console.log(out.join('\n'));
}
