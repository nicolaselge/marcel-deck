// Interface language. French is the source language and the key: t('texte français').
// Each other language is one file in lang/, loaded on demand. A language change reloads the page.

// Same list as the languages of Claude (CLAUDE_LANGS in app.js).
export const LANGS = [
  { id: 'fr', name: 'Français', locale: 'fr-FR', english: 'French' },
  { id: 'en', name: 'English', locale: 'en-US', english: 'English' },
  { id: 'es', name: 'Español', locale: 'es-ES', english: 'Spanish' },
  { id: 'de', name: 'Deutsch', locale: 'de-DE', english: 'German' },
  { id: 'it', name: 'Italiano', locale: 'it-IT', english: 'Italian' },
  { id: 'pt', name: 'Português', locale: 'pt-BR', english: 'Portuguese' },
  { id: 'nl', name: 'Nederlands', locale: 'nl-NL', english: 'Dutch' },
  { id: 'ja', name: '日本語', locale: 'ja-JP', english: 'Japanese' },
  { id: 'zh', name: '中文', locale: 'zh-CN', english: 'Chinese' },
  { id: 'ko', name: '한국어', locale: 'ko-KR', english: 'Korean' },
];

const KEY = 'deck.lang';
// The desktop app keeps the choice itself: the page storage is lost at each launch (desktop.js).
const desktop = window.__MARCEL_DESKTOP__;
async function detect() {
  let v = null;
  try { v = localStorage.getItem(KEY); } catch { /* storage blocked */ }
  if (desktop) {
    await desktop.ready;
    if (LANGS.some(l => l.id === desktop.lang)) {
      if (v !== desktop.lang) try { localStorage.setItem(KEY, desktop.lang); } catch { /* storage blocked */ }
      return desktop.lang;
    }
    // A choice saved before the app kept it: the app keeps it from now on.
    if (LANGS.some(l => l.id === v)) desktop.setLang(v);
  }
  if (LANGS.some(l => l.id === v)) return v;
  const nav = String(navigator.language || '').toLowerCase().slice(0, 2);
  return LANGS.some(l => l.id === nav) ? nav : 'en';
}

const current = await detect();
document.documentElement.lang = LANGS.find(l => l.id === current).locale.replace(/-(FR|US|ES|DE|IT|NL|JP|KR)$/, '');

// The texts of the current language. English fills a text that a language does not have yet.
const load = id => import(`./lang/${id}.js`).then(m => m.default).catch(() => ({}));
const DICT = current === 'fr' ? {} : await load(current);
const EN = current === 'fr' || current === 'en' ? DICT : await load('en');

/** Current language id, for example 'fr'. */
export const lang = () => current;
/** BCP 47 locale for Intl and toLocale*String. */
export const locale = () => LANGS.find(l => l.id === current).locale;
/** English name of the current language, as Claude is told it (see CLAUDE_LANGS in app.js). */
export const langName = () => LANGS.find(l => l.id === current).english;
/** Plural rule. French and Portuguese use the singular for 0 and 1, the others only for 1. */
export const many = n => current === 'fr' || current === 'pt' ? n > 1 : n !== 1;
/** True when the language writes decimals with a comma. */
export const comma = () => ['fr', 'es', 'de', 'it', 'pt', 'nl'].includes(current);
/** A percentage, with the space that French and German put before the sign. */
export const pct = n => current === 'fr' || current === 'de' ? `${n}\u00A0%` : `${n}%`;

/** The separator between two short fragments of one line: a comma in the script of the language. */
export const sep = () => current === 'zh' ? '，' : current === 'ja' ? '、' : ', ';

/** Stores the language, then reloads to apply it. */
export async function setLang(id) {
  if (!LANGS.some(l => l.id === id)) return;
  try { localStorage.setItem(KEY, id); } catch { /* storage blocked */ }
  if (desktop) {
    await desktop.setLang(id);
    // The built-in browser takes it at the next launch: app.js says so after the reload.
    if (desktop.browser) try { sessionStorage.setItem('deck.lang-changed', '1'); } catch { /* storage blocked */ }
  }
  location.reload();
}

/** Translates a French source text, then fills the {name} placeholders from vars. */
export function t(source, vars) {
  let s = current === 'fr' ? source : (DICT[source] ?? EN[source] ?? source);
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => k in vars ? String(vars[k] ?? '') : m);
  return s;
}
