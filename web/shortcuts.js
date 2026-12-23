// Marcel Deck — the keyboard shortcuts of the application, in one list the user can change (Application settings, Shortcuts).
// A shortcut is written as in keys.js: 'mod+K', 'alt+shift+←'. 'mod' is Command on a Mac, Control elsewhere.
// The user's choices are kept with the application settings (state.app.keys): { id: combo }, '' turns a shortcut off.
import { t } from './i18n.js';
import { isMac } from './keys.js';

/** Every shortcut the user may change. group: where it acts. */
export const SHORTCUTS = [
  { id: 'palette', keys: 'mod+K', group: 'app', label: () => t('Rechercher') },
  { id: 'appSettings', keys: 'mod+shift+,', group: 'app', label: () => t("Réglages de l'application") },
  { id: 'lock', keys: 'mod+shift+L', group: 'app', label: () => t('Verrouiller') },
  { id: 'rail', keys: 'mod+B', group: 'app', label: () => t('Afficher ou masquer la liste') },
  { id: 'inbox', keys: 'mod+I', group: 'org', label: () => t('À vous de jouer') },
  { id: 'jump', keys: 'mod+J', group: 'org', label: () => t('Aller à la prochaine session qui attend') },
  { id: 'newSession', keys: 'alt+N', group: 'org', label: () => t('Nouvelle session') },
  { id: 'prompts', keys: 'alt+P', group: 'org', label: () => t('Bibliothèque de prompts') },
  { id: 'cerebro', keys: 'alt+C', group: 'org', label: () => t('Cerebro') },
  { id: 'stats', keys: 'alt+S', group: 'org', label: () => t("Statistiques de l'organisation") },
  { id: 'terminal', keys: 'alt+T', group: 'session', label: () => t('Terminal') },
  { id: 'editor', keys: 'alt+E', group: 'session', label: () => t("Éditeur de fichiers") },
  { id: 'git', keys: 'alt+G', group: 'session', label: () => t('Voir les modifications') },
  { id: 'browser', keys: 'alt+B', group: 'session', label: () => t('Ouvrir le navigateur') },
  { id: 'paneLeft', keys: 'alt+shift+←', group: 'session', label: () => t('Échanger avec le panneau précédent') },
  { id: 'paneRight', keys: 'alt+shift+→', group: 'session', label: () => t('Échanger avec le panneau suivant') },
  { id: 'listUp', keys: 'alt+↑', group: 'session', label: () => t('Monter dans la liste') },
  { id: 'listDown', keys: 'alt+↓', group: 'session', label: () => t('Descendre dans la liste') },
];
/** Shortcuts made of a series (1 to 9): shown, not changed. */
export const FIXED = () => [
  { keys: isMac ? 'alt+mod+1…9' : 'mod+shift+1…9', group: 'app', label: t("Changer d'organisation") },
  { keys: 'mod+1…9', group: 'org', label: t('Aller au panneau') },
];

let custom = {};
/** The choices of the user, from the application settings. */
export function setCustom(map) { custom = map && typeof map === 'object' ? { ...map } : {}; }
const byId = Object.fromEntries(SHORTCUTS.map(s => [s.id, s]));
/** The keys of a shortcut now: the user's, else the default. '' when the user turned it off. */
export const sc = id => (id in custom ? custom[id] : byId[id]?.keys) ?? '';
export const isCustom = id => id in custom && custom[id] !== byId[id]?.keys;
export const defaultOf = id => byId[id]?.keys || '';

// The key of a combo, as KeyboardEvent.code gives it: the place of the key, whatever the layout (Option+N is "˜" on a Mac).
const NAMED = { '←': 'ArrowLeft', '→': 'ArrowRight', '↑': 'ArrowUp', '↓': 'ArrowDown', ',': 'Comma', '.': 'Period', '/': 'Slash', ';': 'Semicolon', "'": 'Quote', '[': 'BracketLeft', ']': 'BracketRight', '-': 'Minus', '=': 'Equal', '`': 'Backquote', '\\': 'Backslash', enter: 'Enter', esc: 'Escape', space: 'Space', tab: 'Tab', backspace: 'Backspace' };
const codeOf = k => NAMED[k] || NAMED[k.toLowerCase()] || (/^[a-z]$/i.test(k) ? 'Key' + k.toUpperCase() : /^\d$/.test(k) ? 'Digit' + k : /^f\d{1,2}$/i.test(k) ? k.toUpperCase() : k);
const keyOfCode = c => Object.entries(NAMED).find(([, v]) => v === c)?.[0] || (/^Key[A-Z]$/.test(c) ? c.slice(3) : /^Digit\d$/.test(c) ? c.slice(5) : /^F\d{1,2}$/.test(c) ? c : '');

function parse(combo) {
  const parts = String(combo || '').split('+'), key = parts.pop();
  const mods = new Set(parts.map(p => p.toLowerCase()));
  return { key, mods };
}
/** True when the event is exactly this combo: the same modifiers, no more. */
export function matches(e, combo) {
  if (!combo) return false;
  const { key, mods } = parse(combo);
  const want = { meta: isMac ? mods.has('mod') : false, ctrl: isMac ? mods.has('ctrl') : mods.has('mod') || mods.has('ctrl'), alt: mods.has('alt'), shift: mods.has('shift') };
  if (e.metaKey !== want.meta || e.ctrlKey !== want.ctrl || e.altKey !== want.alt || e.shiftKey !== want.shift) return false;
  return e.code === codeOf(key);
}
export const hit = (e, id) => matches(e, sc(id));

/** The combo a key press makes, for the recorder: null while only modifiers are down, or for a key without a name. */
export function comboOf(e) {
  if (['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) return null;
  const key = keyOfCode(e.code);
  if (!key) return null;
  const mods = [];
  if (isMac ? e.metaKey : e.ctrlKey) mods.push('mod');
  if (isMac && e.ctrlKey) mods.push('ctrl');
  if (e.altKey) mods.push('alt');
  if (e.shiftKey) mods.push('shift');
  return [...mods, key].join('+');
}
/** A shortcut needs a modifier, except the function keys: a letter alone would be typed in every text field. */
export const usable = combo => !!combo && (/^F\d{1,2}$/.test(parse(combo).key) || parse(combo).mods.size > 0) && !(parse(combo).mods.size === 1 && parse(combo).mods.has('shift'));

/** The shortcut already on these keys, other than `id`: { id, label } or null. */
export function takenBy(combo, id) {
  const same = (a, b) => { const x = parse(a), y = parse(b); return codeOf(x.key) === codeOf(y.key) && [...x.mods].sort().join() === [...y.mods].sort().join(); };
  const other = SHORTCUTS.find(s => s.id !== id && sc(s.id) && same(sc(s.id), combo));
  if (other) return { id: other.id, label: other.label() };
  // The series keep their keys: a digit with their modifiers belongs to them.
  const { key, mods } = parse(combo), m = [...mods].sort().join();
  if (/^\d$/.test(key)) for (const f of FIXED()) if ([...parse(f.keys.replace('1…9', '1')).mods].sort().join() === m) return { id: '', label: f.label };
  return null;
}

/** The key caps of the static buttons follow the user's choices: elements with data-sc="<id>". */
export function paintShortcuts(root = document) {
  for (const el of root.querySelectorAll('[data-sc]')) {
    const k = sc(el.dataset.sc);
    if (k) el.dataset.kbd = k; else delete el.dataset.kbd;
  }
}
