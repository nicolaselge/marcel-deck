// Keyboard shortcuts, shown as key caps that match the keyboard of the machine.
// A shortcut is written once, in a neutral form: 'mod+K', 'alt+N', 'shift+enter', 'esc'.
// 'mod' is the main modifier of the system: Command on a Mac, Control on Windows and Linux.
import { t } from './i18n.js';

const platform = String(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '').toLowerCase();
/** 'mac', 'windows' or 'linux'. An unknown system gets the PC keyboard, the most common one. */
const detected = /mac|iphone|ipad|ipod/.test(platform) ? 'mac' : /linux|x11|android|cros|bsd/.test(platform) ? 'linux' : 'windows';
// For tests: localStorage['deck.os'] = 'mac' | 'windows' | 'linux' shows the keyboard of another system.
let forced = null;
try { forced = localStorage.getItem('deck.os'); } catch { /* storage blocked */ }
export const OS = ['mac', 'windows', 'linux'].includes(forced) ? forced : detected;
export const isMac = OS === 'mac';

// A Mac keyboard prints symbols on its modifier keys. `say` is the name a screen reader speaks.
const MAC = {
  mod: { cap: '⌘', say: 'Command' }, ctrl: { cap: '⌃', say: 'Control' }, alt: { cap: '⌥', say: 'Option' },
  shift: { cap: '⇧', say: 'Shift' }, enter: { cap: '↩', say: 'Return' }, esc: { cap: 'esc', say: 'Escape' },
};
// A PC keyboard prints words, in the language of the keyboard: Ctrl or Strg, Shift or Maj.
const PC = {
  mod: () => t('Ctrl'), ctrl: () => t('Ctrl'), alt: () => 'Alt', shift: () => t('Maj'), enter: () => t('Entrée'), esc: () => t('Échap'),
};

/** The keys of a shortcut, in order: [{ cap, say }]. */
export function keysOf(combo) {
  return String(combo || '').split('+').filter(Boolean).map(k => {
    const id = k.toLowerCase();
    if (isMac && MAC[id]) return MAC[id];
    if (!isMac && PC[id]) { const cap = PC[id](); return { cap, say: cap }; }
    const cap = k.length === 1 ? k.toUpperCase() : k;
    return { cap, say: cap };
  });
}

const escape = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** The shortcut as key caps (HTML). A screen reader speaks the full names. */
export function kbd(combo) {
  const keys = keysOf(combo);
  if (!keys.length) return '';
  return `<span class="keys" role="img" aria-label="${escape(keys.map(k => k.say).join(' + '))}">${keys.map(k => `<kbd aria-hidden="true">${escape(k.cap)}</kbd>`).join('')}</span>`;
}

/** The shortcut as plain text, for a sentence or a search: '⌘K' on a Mac, 'Ctrl+K' elsewhere. */
export function keyText(combo) {
  return keysOf(combo).map(k => k.cap).join(isMac ? '' : '+');
}
