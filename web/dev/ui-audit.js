// UI audit for Marcel Deck (development only, not shipped in the app).
// In the browser console:  (await import('/dev/ui-audit.js')).audit()
// It reports: text cut off, elements that leave their container, siblings that overlap,
// and floating layers (dialogs, menus, tooltips, toasts) that leave the viewport.

const CONTAINERS = [
  '.pane', '.pane-head', '.composer-box', '.dialog', '.popover', '.srow', '.btn', '.chip', '.dd', '.field-input',
  '.topbar', '.rail', '.theme-card', '.toast', '.tip', '.mi', '.opt', '.seg', '.org-switch', '.board-tab', '.ask',
  '.fold-block', '.welcome', '.dock', '.dock-list', '.browser', '.folder-field', '.settings-nav', '.palette-input', '.item', '.layout-pick',
  '.toggle', '.icon-grid', '.result-line', '.org-flash',
].join(',');
// Elements that are meant to sit outside their box.
const ALLOWED_OUT = ['.badge', '.board-tab.active', '.hue-thumb', '.spark', '.org-tile'];
const FLOATING = '.dialog, .popover, .tip.on, .toast, .slash-menu, .dock';

const visible = el => {
  if (!el.getClientRects().length) return false;
  // Visually hidden (text for screen readers): clipped to 1 px, which is not cut-off text.
  { const r = el.getBoundingClientRect(); if (r.width <= 1 && r.height <= 1) return false; }
  // A transparent or hidden parent makes all of its content invisible.
  if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
  const cs = getComputedStyle(el);
  return cs.visibility !== 'hidden' && +cs.opacity > 0.05;
};
const scrolls = el => { const cs = getComputedStyle(el); return /(auto|scroll)/.test(cs.overflowX + cs.overflowY); };
const clips = el => { const cs = getComputedStyle(el); return /(hidden|clip|auto|scroll)/.test(cs.overflowX + cs.overflowY); };
const name = el => {
  const id = el.id ? '#' + el.id : '';
  const cls = [...el.classList].slice(0, 3).map(c => '.' + c).join('');
  const txt = (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  return `${el.tagName.toLowerCase()}${id}${cls}${txt ? ` "${txt}"` : ''}`;
};
const hasOwnText = el => [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());

export function audit({ root = document.body, log = true } = {}) {
  const issues = [];
  const add = (kind, el, detail) => issues.push({ kind, el: name(el), detail });
  const all = [...root.querySelectorAll('*')].filter(el => !el.closest('svg, #bg, .boot, [aria-hidden=true]') && !(el.closest('details:not([open])') && !el.closest('summary')) && visible(el));

  for (const el of all) {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;

    // 1. Text cut off without an ellipsis, or clipped vertically.
    if (hasOwnText(el) && !scrolls(el) && el.tagName !== 'TEXTAREA' && el.tagName !== 'INPUT') {
      if (el.scrollWidth > el.clientWidth + 1 && cs.textOverflow !== 'ellipsis' && clips(el)) add('text cut off', el, `${el.scrollWidth} > ${el.clientWidth}px`);
      if (el.scrollHeight > el.clientHeight + 2 && clips(el) && cs.display !== 'inline') add('text cut off (height)', el, `${el.scrollHeight} > ${el.clientHeight}px`);
    }
    // An input whose value is wider than the box is fine. A placeholder is a label: it must fit,
    // in every language of the interface.
    if (el.tagName === 'INPUT' && el.placeholder && !el.value) {
      const c = audit.cx || (audit.cx = document.createElement('canvas').getContext('2d'));
      c.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const need = c.measureText(el.placeholder).width + (parseFloat(cs.letterSpacing) || 0) * el.placeholder.length;
      // offsetWidth, not clientWidth: for a text field Chrome gives clientWidth without the padding.
      const room = el.offsetWidth - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      if (need > room + 1) add('placeholder cut off', el, `"${el.placeholder}": ${Math.round(need)} > ${Math.round(room)}px`);
    }

    // 2. Element that leaves its container (and nothing scrolls or clips in between).
    if (!el.matches(ALLOWED_OUT.join(',')) && !['absolute', 'fixed'].includes(cs.position)) {
      let p = el.parentElement, scrolled = false;
      while (p && p !== root) {
        if (scrolls(p)) { scrolled = true; break; }
        // Cut on purpose by a parent that clips (an ellipsis): that parent is checked on its own.
        if (clips(p) && !p.matches(CONTAINERS)) { scrolled = true; break; }
        if (p.matches(CONTAINERS)) break;
        p = p.parentElement;
      }
      if (p && p !== root && !scrolled) {
        const pr = p.getBoundingClientRect();
        const out = Math.max(pr.left - r.left, r.right - pr.right, pr.top - r.top, r.bottom - pr.bottom);
        if (out > 1.5 && !(clips(p) && el.closest('.dd, .mi, .item, .srow, .chip, .board-tab'))) add('overflows its container', el, `leaves ${name(p)} by ${Math.round(out)}px`);
      }
    }

    // 3. Siblings in normal flow that overlap.
    if (['flex', 'grid', 'inline-flex', 'inline-grid', 'block'].includes(cs.display) && el.children.length > 1 && !scrolls(el)) {
      const kids = [...el.children].filter(k => visible(k) && !['absolute', 'fixed'].includes(getComputedStyle(k).position) && !k.matches(ALLOWED_OUT.join(',')));
      for (let i = 0; i < kids.length; i++) for (let j = i + 1; j < kids.length; j++) {
        const a = kids[i].getBoundingClientRect(), b = kids[j].getBoundingClientRect();
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (w > 2 && h > 2) add('overlap', kids[i], `with ${name(kids[j])} (${Math.round(w)}×${Math.round(h)}px)`);
      }
    }
  }

  // 4. Content hidden in an area that scrolls without a visible scrollbar (a tab cut in half).
  for (const el of all) {
    const cs = getComputedStyle(el);
    if (cs.scrollbarWidth === 'none' && el.scrollWidth > el.clientWidth + 1 && !el.matches('.dock, .dock-list')) add('content cut off (hidden scroll)', el, `${el.scrollWidth} > ${el.clientWidth}px`);
  }

  // 5. Sideways overflow in an area meant to scroll only downwards (a field wider than its dialog).
  const X_SCROLLERS = '.stage, .boards, .dock, .dock-list, pre, table, .msg table, .composer textarea';
  for (const el of all) {
    if (!scrolls(el) || el.matches(X_SCROLLERS) || el.scrollWidth <= el.clientWidth + 1) continue;
    const wide = [...el.querySelectorAll('*')].filter(k => !k.closest(X_SCROLLERS) || k.closest(X_SCROLLERS) === el)
      .filter(k => visible(k) && k.getBoundingClientRect().right > el.getBoundingClientRect().right + 1).at(-1);
    if (wide || !el.matches('.stage')) add('unwanted sideways scroll', el, `${el.scrollWidth} > ${el.clientWidth}px${wide ? `, because of ${name(wide)}` : ''}`);
  }

  // 6. Floating layers inside the viewport.
  for (const el of root.querySelectorAll(FLOATING)) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1) add('off screen', el, `${Math.round(r.left)},${Math.round(r.top)} → ${Math.round(r.right)},${Math.round(r.bottom)} (screen ${innerWidth}×${innerHeight})`);
  }

  // 7. The page itself must never scroll sideways.
  if (document.documentElement.scrollWidth > innerWidth + 1) add('page wider than the screen', document.documentElement, `${document.documentElement.scrollWidth}px`);

  const seen = new Set();
  const unique = issues.filter(i => { const k = i.kind + i.el + i.detail; if (seen.has(k)) return false; seen.add(k); return true; });
  if (log) console.table(unique);
  return unique;
}

// Wait for running animations to finish before measuring.
export async function settle(ms = 900) {
  await new Promise(r => setTimeout(r, ms));
  // Ended here rather than waited for: a hidden window draws no frame, so its animations never end.
  for (const a of document.getAnimations()) if (a.effect?.getComputedTiming().iterations !== Infinity) { try { a.finish(); } catch {} }
  // One frame, so that the resize observers have run.
  await Promise.race([new Promise(r => requestAnimationFrame(() => setTimeout(r, 30))), new Promise(r => setTimeout(r, 2500))]);
}
