// Generic UI audit: layout faults, touch targets, native widgets, contrast, focus.
// Pure ES module, no dependency, no DOM access at load time.
//
//   const { audit, settle } = await import('/path/to/ui-audit.js');
//   await settle(); audit();                 // logs a table, returns the issues
//   audit({ touch: true, customUI: true });  // stricter run
//
// Each issue: { check, kind, el, detail, severity } plus a non-enumerable `node`
// (the DOM element), so the array stays JSON-serialisable for browser tools.
// severity: 'error' (fault, must be fixed), 'warning' (likely fault, look at it), 'info'.
// A non-module build of this file is ui-audit.iife.js (window.uiAudit), made by build-iife.mjs.

export const DEFAULTS = {
  root: null, // null = document.body
  log: true, // console.table of the issues
  checks: null, // null = all, or an array of check numbers, e.g. [1, 2, 3]
  // An element is a "container" (a box its children must stay inside) when it matches this
  // selector, or (boxHeuristic) when it draws a visible box: background, border or shadow.
  containers: [
    'button', 'input', 'select', 'textarea', 'dialog', 'nav', 'header', 'footer', 'aside', 'li', 'td', 'th',
    'fieldset', 'figure', 'summary', '[role=button]', '[role=dialog]', '[role=alertdialog]', '[role=menu]',
    '[role=menubar]', '[role=listbox]', '[role=tab]', '[role=tablist]', '[role=tooltip]', '[role=toolbar]',
    '[role=option]', '[role=menuitem]', '[role=row]', '[role=gridcell]',
  ].join(', '),
  boxHeuristic: true,
  allowOutside: '', // elements meant to sit outside their box (badges, slider thumbs, avatar stacks)
  clipOk: '', // elements a clipping container may cut on purpose
  floating: [ // floating layers that must stay inside the viewport
    'dialog[open]', '[popover]:popover-open', '[role=dialog]', '[role=alertdialog]', '[role=menu]',
    '[role=listbox]', '[role=tooltip]', '[role=status]', '[role=alert]', '.toast', '.tooltip', '.tip',
    '.popover', '.dropdown-menu', '.menu', '.modal', '.sheet', '.drawer',
  ],
  xScrollers: 'pre, code, table, textarea, canvas, [data-scroll-x]', // areas meant to scroll sideways
  hiddenScrollOk: '', // hidden-scrollbar scrollers that are fine (carousel with arrows)
  ignore: '[data-audit-ignore], [data-audit-ignore] *, script, style, template, noscript',
  touch: null, // null = auto: matchMedia('(pointer: coarse)')
  minTarget: 44, // touch target size, CSS px
  minTargetMouse: 24, // WCAG 2.5.8 AA minimum for pointer devices
  minGap: 8, // spacing between touch targets, CSS px
  customUI: false, // the project forbids native widgets, native tooltips and alert/confirm/prompt
  contrast: true,
  focus: true,
  maxFocus: 400, // focus test is the slowest check
};

const CHECKS = {
  1: 'text cut off', 2: 'overflows its container', 3: 'overlap', 4: 'hidden scroll', 5: 'sideways scroll',
  6: 'off screen', 7: 'page too wide', 8: 'touch target', 9: 'targets too close', 10: 'native widget',
  11: 'contrast', 12: 'focus', 13: 'typography',
};

const INTERACTIVE = [
  'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary', '[role=button]', '[role=link]',
  '[role=checkbox]', '[role=radio]', '[role=switch]', '[role=tab]', '[role=menuitem]', '[role=menuitemcheckbox]',
  '[role=menuitemradio]', '[role=option]', '[role=slider]', '[contenteditable=""]', '[contenteditable=true]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');
const FOCUSABLE = 'a[href], area[href], button, input:not([type=hidden]), select, textarea, summary, iframe, [contenteditable=""], [contenteditable=true], [tabindex]';
const TEXT_INPUT = 'input:not([type]), input[type=text], input[type=search], input[type=email], input[type=url], input[type=tel], input[type=password], input[type=number], textarea, [contenteditable=""], [contenteditable=true]';
const NATIVE_INPUTS = ['checkbox', 'radio', 'range', 'date', 'datetime-local', 'month', 'week', 'time', 'color', 'file'];
const PICKER_INPUTS = ['date', 'datetime-local', 'month', 'week', 'time', 'color', 'file'];

// ---------- small helpers (all lazy: nothing touches the DOM until audit() runs) ----------

const css = (el, pseudo) => getComputedStyle(el, pseudo);
const matches = (el, sel) => { if (!sel) return false; try { return el.matches(sel); } catch { return false; } };
const closest = (el, sel) => { if (!sel) return null; try { return el.closest(sel); } catch { return null; } };
const queryAll = (root, sels) => {
  const list = Array.isArray(sels) ? sels : [sels];
  const out = new Set();
  for (const s of list) { if (!s) continue; try { root.querySelectorAll(s).forEach(e => out.add(e)); } catch { /* selector unsupported here */ } }
  return [...out];
};
const scrolls = cs => /(auto|scroll)/.test(cs.overflowX + ' ' + cs.overflowY);
const clips = cs => /(hidden|clip|auto|scroll)/.test(cs.overflowX + ' ' + cs.overflowY) || /(paint|strict|content)/.test(cs.contain || '');
const floats = cs => cs.position === 'absolute' || cs.position === 'fixed';
const px = v => parseFloat(v) || 0;
// A one-line strip meant to scroll sideways (tab bar, chip row). overflow-x: auto forces
// overflow-y to auto in computed style, so the layout tells the intent.
const isStrip = cs => (/flex/.test(cs.display) && /^row/.test(cs.flexDirection) && cs.flexWrap === 'nowrap')
  || (/grid/.test(cs.display) && /column/.test(cs.gridAutoFlow)) || cs.whiteSpace === 'nowrap';
const transparent = c => !c || c === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(c) || /\/\s*0\)$/.test(c);

function hasBox(cs) {
  if (!transparent(cs.backgroundColor) || (cs.backgroundImage && cs.backgroundImage !== 'none')) return true;
  if (cs.boxShadow && cs.boxShadow !== 'none') return true;
  for (const s of ['Top', 'Right', 'Bottom', 'Left']) {
    if (px(cs[`border${s}Width`]) > 0 && cs[`border${s}Style`] !== 'none' && !transparent(cs[`border${s}Color`])) return true;
  }
  return false;
}

export function describe(el) {
  if (!el || !el.tagName) return String(el);
  const id = el.id ? '#' + el.id : '';
  const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3).map(c => '.' + c).join('') : '';
  const role = el.getAttribute('role') ? `[role=${el.getAttribute('role')}]` : '';
  const raw = el.innerText ?? el.textContent ?? '';
  const txt = (raw || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.value || '').toString().trim().replace(/\s+/g, ' ').slice(0, 40);
  return `${el.tagName.toLowerCase()}${id}${cls}${role}${txt ? ` "${txt}"` : ''}`;
}
const hasOwnText = el => [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());
const visuallyHidden = (el, r, cs) => (r.width <= 1 && r.height <= 1) || /rect\(0(px)?,?\s*0(px)?,?\s*0(px)?,?\s*0(px)?\)/.test(cs.clip) || /inset\(50%\)/.test(cs.clipPath);
const rectGap = (a, b) => {
  const dx = Math.max(0, Math.max(a.left, b.left) - Math.min(a.right, b.right));
  const dy = Math.max(0, Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom));
  return Math.hypot(dx, dy);
};
const overlap = (a, b) => [Math.min(a.right, b.right) - Math.max(a.left, b.left), Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)];

// ---------- colour and contrast ----------

let colourCtx = null;
function rgba(color) {
  if (!color || color === 'transparent') return [0, 0, 0, 0];
  const m = color.match(/^rgba?\(([^)]+)\)$/);
  if (m) {
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(v => (v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v)));
    return [p[0], p[1], p[2], p[3] ?? 1];
  }
  // oklch(), color(), color-mix()…: let the canvas convert it to sRGB.
  if (!colourCtx) {
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    colourCtx = c.getContext('2d', { willReadFrequently: true });
  }
  colourCtx.clearRect(0, 0, 1, 1);
  colourCtx.fillStyle = 'rgba(0,0,0,0)';
  colourCtx.fillStyle = color;
  colourCtx.fillRect(0, 0, 1, 1);
  const d = colourCtx.getImageData(0, 0, 1, 1).data;
  return [d[0], d[1], d[2], d[3] / 255];
}
const blend = (top, under) => {
  const a = top[3];
  return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1];
};
const luminance = ([r, g, b]) => {
  const f = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
export const contrastRatio = (a, b) => { const la = luminance(a), lb = luminance(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); };

// First opaque background up the tree (semi-transparent layers are blended on the way).
function backgroundOf(el) {
  const layers = [];
  for (let p = el; p && p.nodeType === 1; p = p.parentElement) {
    const cs = css(p);
    if (cs.backgroundImage && cs.backgroundImage !== 'none') return { unknown: `background image or gradient on ${describe(p)}` };
    const c = rgba(cs.backgroundColor);
    if (c[3] > 0) { layers.push(c); if (c[3] >= 0.999) break; }
  }
  let bg = [255, 255, 255, 1]; // browser canvas default
  for (let i = layers.length - 1; i >= 0; i--) bg = blend(layers[i], bg);
  return { bg };
}

// ---------- native dialogs (alert / confirm / prompt) ----------

// Records calls to window.alert/confirm/prompt. By default the call does not block the page:
// alert returns undefined, confirm returns false, prompt returns null. Returns a restore function.
export function watchNativeDialogs({ passthrough = false } = {}) {
  const w = globalThis;
  if (!w.__uiAuditNativeDialogs) w.__uiAuditNativeDialogs = [];
  const original = {};
  for (const fn of ['alert', 'confirm', 'prompt']) {
    original[fn] = w[fn];
    w[fn] = function (...args) {
      w.__uiAuditNativeDialogs.push({ fn, message: String(args[0] ?? '').slice(0, 120), stack: (new Error().stack || '').split('\n').slice(2, 4).join(' | ') });
      if (passthrough && original[fn]) return original[fn].apply(this, args);
      return fn === 'confirm' ? false : fn === 'prompt' ? null : undefined;
    };
  }
  return () => { for (const fn in original) w[fn] = original[fn]; };
}

// ---------- the audit ----------

export function audit(options = {}) {
  const o = { ...DEFAULTS, ...options };
  const root = o.root || document.body;
  const run = n => !o.checks || o.checks.includes(n);
  const touch = o.touch ?? (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches);
  const issues = [];
  const add = (check, el, detail, severity = 'error', kind = CHECKS[check]) => {
    const issue = { check, kind, el: el ? describe(el) : '', detail, severity };
    Object.defineProperty(issue, 'node', { value: el, enumerable: false });
    issues.push(issue);
  };

  // Effective opacity, memoised (a layer fading out counts as invisible).
  const opacityMemo = new Map();
  const opacity = el => {
    if (!el || el.nodeType !== 1) return 1;
    if (opacityMemo.has(el)) return opacityMemo.get(el);
    const v = px(css(el).opacity || 1) * opacity(el.parentElement);
    opacityMemo.set(el, v);
    return v;
  };
  const isVisible = (el, cs = css(el)) => {
    // A parent at opacity 0 or visibility hidden (folded panel, closed drawer) hides the element too.
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    return el.getClientRects().length > 0 && cs.visibility !== 'hidden' && opacity(el) > 0.05;
  };
  const skipped = el =>
    matches(el, o.ignore) ||
    (el.closest('svg') && el.tagName.toLowerCase() !== 'svg') ||
    (el.closest('details:not([open])') && !el.closest('summary') && el.tagName !== 'DETAILS') ||
    !!el.closest('[inert]');
  const isContainer = (el, cs) => matches(el, o.containers) || (o.boxHeuristic && hasBox(cs));

  const all = [...root.querySelectorAll('*')].filter(el => !skipped(el) && isVisible(el));
  const style = new Map(all.map(el => [el, css(el)]));
  const cs$ = el => style.get(el) || css(el);
  const rect = new Map(all.map(el => [el, el.getBoundingClientRect()]));
  const r$ = el => rect.get(el) || el.getBoundingClientRect();

  for (const el of all) {
    const cs = cs$(el);
    const r = r$(el);
    // Text kept for screen readers only (1 px, clipped) is hidden on purpose: never "cut".
    if (r.width < 1 || r.height < 1 || visuallyHidden(el, r, cs)) continue;

    // 1. Text cut without an ellipsis (width or height), or text spilling out of its box.
    if (run(1) && hasOwnText(el) && !scrolls(cs) && !['TEXTAREA', 'INPUT', 'SELECT'].includes(el.tagName) && cs.display !== 'inline') {
      const clamp = cs.getPropertyValue('-webkit-line-clamp');
      if (clips(cs)) {
        if (el.scrollWidth > el.clientWidth + 1 && cs.textOverflow !== 'ellipsis') add(1, el, `${el.scrollWidth} > ${el.clientWidth}px wide, without "…"`);
        if (el.scrollHeight > el.clientHeight + 2 && (!clamp || clamp === 'none')) add(1, el, `${el.scrollHeight} > ${el.clientHeight}px high`, 'error', 'text cut off (height)');
      } else if (isContainer(el, cs) && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) {
        add(1, el, `text spills out of its box: ${el.scrollWidth} > ${el.clientWidth}px`, 'error', 'text overflows its box');
      }
    }

    // 2. Element escaping its container while nothing scrolls or clips in between.
    if (run(2) && !floats(cs) && !matches(el, o.allowOutside)) {
      let p = el.parentElement, pass = false;
      while (p && p !== root) {
        const pcs = cs$(p);
        if (!p.getClientRects().length) { p = p.parentElement; continue; } // display: contents
        if (scrolls(pcs)) { pass = true; break; }
        if (isContainer(p, pcs)) break;
        if (clips(pcs)) { pass = true; break; } // cut on purpose by this ancestor; it is checked itself
        p = p.parentElement;
      }
      if (p && p !== root && !pass) {
        const pr = r$(p);
        const out = Math.max(pr.left - r.left, r.right - pr.right, pr.top - r.top, r.bottom - pr.bottom);
        if (out > 1.5) {
          const pcs = cs$(p);
          if (!clips(pcs)) add(2, el, `leaves ${describe(p)} by ${Math.round(out)}px`);
          else {
            // The container clips: media cropping or an ellipsis chain is intended, anything else is hidden content.
            let ellipsis = false;
            for (let q = el; q && q !== p.parentElement; q = q.parentElement) if (cs$(q).textOverflow === 'ellipsis') { ellipsis = true; break; }
            const media = /^(IMG|VIDEO|CANVAS|PICTURE|SVG|svg)$/.test(el.tagName);
            if (!ellipsis && !media && !matches(el, o.clipOk)) add(2, el, `cut by ${describe(p)} (${Math.round(out)}px hidden)`, 'error', 'hidden by its container');
          }
        }
      }
    }

    // 3. Siblings in normal flow that overlap.
    if (run(3) && el.children.length > 1 && /^(block|flex|grid|inline-flex|inline-grid|inline-block|flow-root|list-item)$/.test(cs.display)) {
      const kids = [...el.children].filter(k => {
        if (!style.has(k)) return false;
        const kc = cs$(k);
        const kr = r$(k);
        return !floats(kc) && kc.display !== 'inline' && kc.float === 'none' && kr.width >= 1 && kr.height >= 1 && !matches(k, o.allowOutside);
      });
      const window_ = kids.length > 300 ? 6 : kids.length;
      for (let i = 0; i < kids.length; i++) {
        for (let j = i + 1; j < Math.min(kids.length, i + 1 + window_); j++) {
          const [w, h] = overlap(r$(kids[i]), r$(kids[j]));
          if (w > 2 && h > 2) add(3, kids[i], `with ${describe(kids[j])} (${Math.round(w)}×${Math.round(h)}px)`);
        }
      }
    }

    // 4. Content hidden in a scroller whose scrollbar is hidden (a tab cut in half).
    if (run(4) && /(auto|scroll)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1 && !matches(el, o.hiddenScrollOk) && el !== document.documentElement && el !== document.body) {
      const bar = el.offsetHeight - el.clientHeight - px(cs.borderTopWidth) - px(cs.borderBottomWidth);
      const hidden = cs.scrollbarWidth === 'none';
      if (hidden || (bar <= 0 && isStrip(cs) && !matches(el, o.xScrollers))) {
        // The item cut by the right edge (a tab, a chip), else the first item fully hidden.
        const items = [...el.querySelectorAll('*')].filter(k => style.has(k) && (matches(k, INTERACTIVE) || hasOwnText(k)));
        const cut = items.find(k => { const kr = r$(k); return kr.left < r.right - 1 && kr.right > r.right + 1; })
          || items.find(k => r$(k).left >= r.right - 1);
        const faded = !!(cs.maskImage && cs.maskImage !== 'none');
        const mask = faded ? ' (fade present)' : '';
        // A fade plus an item cut by the edge tells the user there is more: the scroll is signalled.
        const peeks = cut && r$(cut).left < r.right - 1;
        const severity = faded && peeks ? 'info' : faded ? 'warning' : hidden ? 'error' : 'warning';
        add(4, el, `${el.scrollWidth} > ${el.clientWidth}px, ${hidden ? 'scrollbar hidden' : 'scrollbar invisible (overlaid)'}${cut ? `, cut: ${describe(cut)}` : ''}${mask}`, severity, faded && peeks ? 'scroll signalled by a fade' : 'content hidden (scroll without bar)');
      }
    }
    if (run(4) && cs.scrollbarWidth === 'none' && /(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1 && !matches(el, o.hiddenScrollOk) && el !== document.documentElement && el !== document.body) {
      const mask = cs.maskImage && cs.maskImage !== 'none';
      if (!mask) add(4, el, `${el.scrollHeight} > ${el.clientHeight}px, scrollbar hidden and no fade at the bottom`, 'warning', 'content hidden (scroll without bar)');
    }

    // 5. Sideways overflow inside an area meant to scroll vertically.
    if (run(5) && /(auto|scroll)/.test(cs.overflowY) && !isStrip(cs) && el.scrollWidth > el.clientWidth + 1 && !matches(el, o.xScrollers) && el !== document.documentElement && el !== document.body) {
      let wide = null, max = r.right + 1;
      for (const k of el.querySelectorAll('*')) {
        const inner = closest(k, o.xScrollers);
        if (inner && inner !== el && el.contains(inner)) continue;
        if (!style.has(k)) continue;
        const kr = r$(k);
        if (kr.right >= max) { max = kr.right; wide = k; }
      }
      add(5, el, `${el.scrollWidth} > ${el.clientWidth}px${wide ? `, because of ${describe(wide)}` : ''}`, 'error', 'unwanted sideways scroll');
    }
  }

  // 6. Floating layers inside the viewport; no tooltip above an open modal.
  if (run(6)) {
    const vw = innerWidth, vh = innerHeight;
    const layers = queryAll(root, o.floating).filter(el => !skipped(el) && isVisible(el));
    const topLayer = el => matches(el, ':modal') || matches(el, ':popover-open');
    for (const el of layers) {
      if (!floats(css(el)) && !topLayer(el)) continue; // static regions (inline alerts, menubars) are not floating
      const r = el.getBoundingClientRect();
      if (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1) {
        add(6, el, `${Math.round(r.left)},${Math.round(r.top)} → ${Math.round(r.right)},${Math.round(r.bottom)} (screen ${vw}×${vh})`);
      }
    }
    const modal = queryAll(root, ['dialog:modal', '[aria-modal=true]', '[popover]:popover-open[role=menu]']).find(el => isVisible(el));
    if (modal) {
      for (const tip of queryAll(root, ['[role=tooltip]', '.tooltip', '.tip'])) {
        if (isVisible(tip) && !modal.contains(tip) && !tip.contains(modal)) add(6, tip, `tooltip visible while ${describe(modal)} is open`, 'error', 'tooltip above a dialog');
      }
    }
  }

  // 7. The page never scrolls sideways.
  if (run(7)) {
    const de = document.documentElement;
    if (de.scrollWidth > innerWidth + 1) {
      let wide = null, max = innerWidth + 1;
      for (const el of all) { const r = r$(el); if (r.right >= max && !closest(el, o.xScrollers)) { max = r.right; wide = el; } }
      let hidden = false;
      if (!wide) { // an invisible element (opacity 0, visibility hidden) still takes room
        for (const el of root.querySelectorAll('*')) {
          if (el.closest('svg') && el.tagName.toLowerCase() !== 'svg') continue;
          const r = el.getBoundingClientRect();
          if (r.width && r.right >= max && !closest(el, o.xScrollers)) { max = r.right; wide = el; hidden = true; }
        }
      }
      add(7, de, `${de.scrollWidth}px for ${innerWidth}px${wide ? `, because of ${describe(wide)}${hidden ? ' (invisible element that takes up space)' : ''}` : ''}`, 'error', 'page wider than the screen');
    }
  }

  // 8–9. Touch targets: size and spacing.
  const targets = [];
  // Layer of an element: its nearest floating ancestor (fixed, absolute, sticky, top layer).
  // Targets in different layers may overlap on purpose (a menu above the page).
  const layerOf = el => {
    for (let p = el; p && p !== document.documentElement; p = p.parentElement) {
      const pcs = cs$(p);
      if (floats(pcs) || pcs.position === 'sticky' || matches(p, 'dialog[open]') || matches(p, ':popover-open')) return p;
    }
    return null;
  };
  // An open modal makes the rest of the page inert.
  const modalOpen = queryAll(root, ['dialog:modal', '[aria-modal=true]']).find(el => isVisible(el));
  if (run(8) || run(9)) {
    for (const el of all) {
      if (modalOpen && !modalOpen.contains(el)) continue;
      if (!matches(el, INTERACTIVE) || el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('[aria-hidden=true]')) continue;
      const cs = cs$(el);
      let r = r$(el);
      if (visuallyHidden(el, r, cs)) continue;
      // A link inside a sentence is exempt (WCAG 2.5.8 "inline").
      if (el.tagName === 'A' && cs.display === 'inline' && el.parentElement && hasOwnText(el.parentElement)) continue;
      // A checkbox or radio counts with its label.
      if (/^(checkbox|radio)$/.test(el.type) && el.labels?.[0]) {
        const l = el.labels[0].getBoundingClientRect();
        r = { left: Math.min(r.left, l.left), top: Math.min(r.top, l.top), right: Math.max(r.right, l.right), bottom: Math.max(r.bottom, l.bottom) };
        r.width = r.right - r.left; r.height = r.bottom - r.top;
      }
      // Visible part only: a parent that clips (overflow) or the viewport hides the rest.
      // Without this, a row scrolled out of its list "overlaps" the toolbar above the list.
      const v = { left: Math.max(r.left, 0), top: Math.max(r.top, 0), right: Math.min(r.right, innerWidth), bottom: Math.min(r.bottom, innerHeight) };
      for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
        if (!/(hidden|clip|auto|scroll)/.test(cs$(p).overflowX + cs$(p).overflowY)) continue;
        const pr = r$(p);
        v.left = Math.max(v.left, pr.left); v.top = Math.max(v.top, pr.top); v.right = Math.min(v.right, pr.right); v.bottom = Math.min(v.bottom, pr.bottom);
      }
      if (v.right - v.left < 1 || v.bottom - v.top < 1) continue;
      v.width = v.right - v.left; v.height = v.bottom - v.top;
      targets.push({ el, r, v, layer: layerOf(el) });
    }
  }
  if (run(8)) {
    for (const { el, r } of targets) {
      if (r.width >= o.minTarget && r.height >= o.minTarget) continue;
      const size = `${Math.round(r.width)}×${Math.round(r.height)}px`;
      if (touch) add(8, el, `${size} < ${o.minTarget}×${o.minTarget}px (touch screen)`, 'error', 'touch target too small');
      else if (r.width < o.minTargetMouse || r.height < o.minTargetMouse) add(8, el, `${size} < ${o.minTargetMouse}px (mouse minimum, WCAG AA)`, 'warning', 'target too small');
      else add(8, el, `${size} < ${o.minTarget}px: too small for a finger`, 'info', 'touch target too small');
    }
  }
  if (run(9)) {
    // Overlap and spacing use the visible part of each target.
    const sorted = targets.map(t => ({ ...t, r: t.v })).sort((a, b) => a.r.top - b.r.top);
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i];
      for (let j = i + 1; j < sorted.length && sorted[j].r.top < a.r.bottom + o.minGap; j++) {
        const b = sorted[j];
        if (a.el.contains(b.el) || b.el.contains(a.el) || a.layer !== b.layer) continue;
        const [w, h] = overlap(a.r, b.r);
        if (w > 1 && h > 1) { add(9, a.el, `covers ${describe(b.el)} (${Math.round(w)}×${Math.round(h)}px)`, 'error', 'overlapping targets'); continue; }
        if (!touch) continue;
        const gap = rectGap(a.r, b.r);
        const small = t => t.r.width < o.minTarget || t.r.height < o.minTarget;
        if (gap < o.minGap && (small(a) || small(b))) add(9, a.el, `${gap.toFixed(1)}px from ${describe(b.el)} (< ${o.minGap}px, target < ${o.minTarget}px)`, 'error');
      }
    }
  }

  // 10. Native widgets left visible when the project requires custom UI.
  if (run(10) && o.customUI) {
    for (const el of all) {
      const cs = cs$(el);
      const r = r$(el);
      if (visuallyHidden(el, r, cs)) continue;
      const appearance = cs.appearance || cs.webkitAppearance || 'auto';
      if (el.tagName === 'SELECT') {
        if (appearance !== 'none') add(10, el, 'native dropdown list', 'error', 'native widget');
        else add(10, el, 'styled select, but the open list stays native', 'warning', 'native widget');
      } else if (el.tagName === 'INPUT' && NATIVE_INPUTS.includes(el.type)) {
        if (appearance !== 'none') add(10, el, `native input type=${el.type}`, 'error', 'native widget');
        else if (PICKER_INPUTS.includes(el.type)) add(10, el, `input type=${el.type}: the open picker stays native`, 'warning', 'native widget');
      }
    }
    for (const el of root.querySelectorAll('[title]')) {
      if (skipped(el) || el.tagName === 'IFRAME' || !el.getAttribute('title').trim() || !isVisible(el)) continue;
      add(10, el, `title="${el.getAttribute('title').slice(0, 40)}" shows a native tooltip`, 'error', 'native tooltip (title)');
    }
    for (const t of root.querySelectorAll('svg > title')) {
      if (t.parentElement && isVisible(t.parentElement)) add(10, t.parentElement, `<title> in the SVG shows a native tooltip`, 'warning', 'native tooltip (title)');
    }
    for (const f of root.querySelectorAll('form:not([novalidate])')) {
      const v = f.querySelector('[required], [pattern], [min], [max], [minlength], input[type=email], input[type=url]');
      if (v) add(10, f, `control ${describe(v)} without novalidate: native validation bubble`, 'warning', 'native validation');
    }
    for (const el of root.querySelectorAll('[onclick], [onsubmit], [onchange], a[href^="javascript:"]')) {
      const code = [...el.attributes].filter(a => /^on|^href$/.test(a.name)).map(a => a.value).join(' ');
      if (/\b(alert|confirm|prompt)\s*\(/.test(code)) add(10, el, `native call in an attribute: ${code.slice(0, 60)}`, 'error', 'native alert/confirm/prompt');
    }
    for (const c of globalThis.__uiAuditNativeDialogs || []) {
      add(10, null, `${c.fn}("${c.message}") called${c.stack ? ` — ${c.stack}` : ''}`, 'error', 'native alert/confirm/prompt');
    }
  }

  // 11. Text contrast, WCAG AA.
  if (run(11) && o.contrast) {
    for (const el of all) {
      const isField = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
      if (!(isField ? (el.value || '').trim() : hasOwnText(el))) continue;
      if (el.closest('[aria-hidden=true]') || el.closest(':disabled') || el.closest('[aria-disabled=true]')) continue;
      const cs = cs$(el);
      const size = px(cs.fontSize);
      if (size === 0) continue;
      let fg = rgba(cs.webkitTextFillColor || cs.color);
      if (fg[3] === 0) { add(11, el, 'transparent text (gradient or image?)', 'info', 'contrast not verifiable'); continue; }
      const back = backgroundOf(el);
      if (back.unknown) { add(11, el, back.unknown, 'info', 'contrast not verifiable'); continue; }
      if (fg[3] < 1) fg = blend(fg, back.bg);
      const ratio = contrastRatio(fg, back.bg);
      const large = size >= 24 || (size >= 18.66 && (parseInt(cs.fontWeight, 10) || 400) >= 700);
      const need = large ? 3 : 4.5;
      if (ratio < need) add(11, el, `${ratio.toFixed(2)}:1 < ${need}:1 (${Math.round(size)}px${large ? ', large text' : ''}) — ${cs.color} on rgb(${back.bg.slice(0, 3).map(Math.round).join(', ')})`, 'error', 'insufficient contrast');
    }
  }

  // 13. Typography. A punctuation mark or a lone word left alone on the last line looks broken
  //     (« Tout autoriser » then « ? » on the next line). In French, a plain space before ? ! : ; »
  //     lets the mark wrap: it needs a no-break space (U+00A0).
  if (run(13)) {
    const fr = /^fr/i.test(document.documentElement.lang || '');
    const NO_TYPO = 'code, pre, kbd, samp, textarea, input, select, [contenteditable=""], [contenteditable=true]';
    const HEADING = 'h1, h2, h3, h4, h5, h6, [role=heading], legend, dt, th, button, [role=button], label';
    for (const el of all) {
      if (!hasOwnText(el) || el.closest(NO_TYPO)) continue;
      const nodes = [...el.childNodes].filter(n => n.nodeType === 3 && n.nodeValue.trim());
      if (fr && nodes.some(n => / [?!:;»]|« /.test(n.nodeValue))) {
        add(13, el, 'regular space before ? ! : ; » or after «: the punctuation can wrap onto a line of its own. Use U+00A0', 'warning', 'breaking space before punctuation');
      }
      const last = nodes.at(-1);
      const cs = cs$(el);
      const lh = px(cs.lineHeight) || px(cs.fontSize) * 1.25;
      if (!last || r$(el).height < lh * 1.6) continue; // one line: nothing can be alone
      const text = last.nodeValue.replace(/\s+$/, '');
      const m = text.match(/\S+$/);
      if (!m || m.index === 0) continue;
      let p = m.index - 1;
      while (p > 0 && /\s/.test(text[p])) p--;
      const range = document.createRange();
      range.setStart(last, m.index); range.setEnd(last, text.length);
      const tail = range.getClientRects()[0];
      range.setStart(last, p); range.setEnd(last, p + 1);
      const prev = range.getClientRects()[0];
      if (!tail || !prev || tail.top < prev.top + lh * 0.5) continue;
      if (/^[?!:;»…)\]]+$/.test(m[0])) add(13, el, `"${m[0]}" alone on the last line. Use a no-break space before it, or a smaller title on a phone`, 'error', 'lone punctuation on a line');
      else if (el.matches(HEADING) && m[0].length <= 12) add(13, el, `"${m[0]}" alone on the last line of a title or button. Use text-wrap: balance, a shorter label or a smaller size`, 'warning', 'lone word on a line');
    }
  }

  // 12. Focus visibility (run last: focusing can change the page).
  if (run(12) && o.focus) focusCheck(all, o, add, isVisible);

  const seen = new Set();
  const unique = issues.filter(i => { const k = i.kind + '|' + i.el + '|' + i.detail; if (seen.has(k)) return false; seen.add(k); return true; });
  const rank = { error: 0, warning: 1, info: 2 };
  unique.sort((a, b) => rank[a.severity] - rank[b.severity] || a.check - b.check);
  if (o.log && typeof console !== 'undefined') {
    const s = summarize(unique);
    console.log(`ui-audit: ${s.error} error(s), ${s.warning} warning(s), ${s.info} info(s) — ${innerWidth}×${innerHeight}, ${touch ? 'touch' : 'mouse'}`);
    if (unique.length) console.table(unique.map(({ check, kind, severity, el, detail }) => ({ check, kind, severity, el, detail })));
  }
  return unique;
}

function finishTransitions() {
  if (typeof document.getAnimations !== 'function') return;
  for (const a of document.getAnimations()) {
    if (typeof CSSTransition !== 'undefined' && a instanceof CSSTransition) { try { a.finish(); } catch { /* ignore */ } }
  }
}

function focusSignature(el, withPseudo) {
  const cs = css(el);
  const sig = {
    outline: cs.outlineStyle === 'none' || px(cs.outlineWidth) === 0 || transparent(cs.outlineColor) ? 'none' : `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor} ${cs.outlineOffset}`,
    shadow: cs.boxShadow,
    border: ['Top', 'Right', 'Bottom', 'Left'].map(s => (px(cs[`border${s}Width`]) > 0 && cs[`border${s}Style`] !== 'none' ? `${cs[`border${s}Width`]} ${cs[`border${s}Color`]}` : '-')).join('|'),
    background: cs.backgroundColor + ' ' + cs.backgroundImage,
  };
  if (withPseudo) {
    sig.color = cs.color;
    sig.decoration = cs.textDecorationLine;
    for (const p of ['::before', '::after']) {
      const ps = css(el, p);
      sig[p] = ps.content === 'none' || ps.content === 'normal' ? '' : [ps.backgroundColor, ps.boxShadow, ps.borderColor, ps.opacity, ps.transform, ps.outlineStyle].join(' ');
    }
  }
  return sig;
}
const changedKeys = (a, b) => Object.keys(a).filter(k => a[k] !== b[k]);

function focusCheck(all, o, add, isVisible) {
  const previous = document.activeElement;
  const list = all.filter(el => matches(el, FOCUSABLE) && el.tabIndex >= 0 && !el.disabled && !el.closest('[aria-hidden=true]') && isVisible(el)).slice(0, o.maxFocus);
  let unverifiable = 0;
  try {
    for (const el of list) {
      const ancestors = [];
      for (let p = el.parentElement, i = 0; p && i < 3; p = p.parentElement, i++) ancestors.push(p);
      if (document.activeElement === el) el.blur();
      finishTransitions();
      const before = focusSignature(el, true);
      const beforeAnc = ancestors.map(a => focusSignature(a, false));
      try { el.focus({ preventScroll: true, focusVisible: true }); } catch { el.focus(); }
      if (document.activeElement !== el) continue; // focus moved elsewhere on purpose (roving tabindex, redirect)
      finishTransitions();
      const after = focusSignature(el, true);
      const own = changedKeys(before, after);
      const anc = ancestors.map((a, i) => ({ a, keys: changedKeys(beforeAnc[i], focusSignature(a, false)) })).filter(x => x.keys.length);
      let fv = true;
      try { fv = el.matches(':focus-visible'); } catch { /* old engine */ }
      if (!own.length && !anc.length) {
        if (fv) add(12, el, 'nothing changes on focus (no outline, shadow, border or background)', 'error', 'invisible focus');
        else unverifiable++;
      } else if (matches(el, TEXT_INPUT) && own.some(k => k === 'outline' || k === 'shadow')) {
        const ring = anc.find(x => x.keys.some(k => k === 'outline' || k === 'shadow' || k === 'border'));
        if (ring) add(12, el, `the field draws its own ring AND ${describe(ring.a)} does too (${ring.keys.join(', ')})`, 'warning', 'double focus ring');
      }
      el.blur();
    }
  } finally {
    finishTransitions();
    if (previous && previous !== document.body && typeof previous.focus === 'function') { try { previous.focus({ preventScroll: true }); } catch { /* ignore */ } }
  }
  if (unverifiable) add(12, null, `${unverifiable} element(s): :focus-visible inactive after a scripted focus. Press Tab once with the browser tool, then run again.`, 'warning', 'focus not verified');
}

// Counts per severity and per kind.
export function summarize(issues) {
  const s = { error: 0, warning: 0, info: 0, byKind: {} };
  for (const i of issues) { s[i.severity]++; s.byKind[i.kind] = (s.byKind[i.kind] || 0) + 1; }
  return s;
}

// Outlines the faulty elements, for a screenshot review. clearHighlight() removes the marks.
export function highlight(issues, { severities = ['error', 'warning'] } = {}) {
  const colors = { error: '#ff2d55', warning: '#ff9f0a', info: '#0a84ff' };
  let n = 0;
  for (const i of issues) {
    if (!i.node || !severities.includes(i.severity) || !i.node.style) continue;
    if (!i.node.hasAttribute('data-ui-audit')) i.node.setAttribute('data-ui-audit-prev', i.node.style.outline || '');
    i.node.setAttribute('data-ui-audit', i.kind);
    i.node.style.outline = `2px dashed ${colors[i.severity]}`;
    n++;
  }
  return n;
}
export function clearHighlight() {
  for (const el of document.querySelectorAll('[data-ui-audit]')) {
    el.style.outline = el.getAttribute('data-ui-audit-prev') || '';
    el.removeAttribute('data-ui-audit');
    el.removeAttribute('data-ui-audit-prev');
  }
}

// Waits for finite animations and transitions to end before measuring.
export async function settle(ms = 600) {
  await new Promise(r => setTimeout(r, ms));
  if (typeof document === 'undefined' || typeof document.getAnimations !== 'function') return;
  const finite = document.getAnimations().filter(a => {
    const t = a.effect?.getComputedTiming?.();
    return t && t.iterations !== Infinity && a.playState === 'running';
  });
  await Promise.race([
    Promise.all(finite.map(a => a.finished.catch(() => {}))),
    new Promise(r => setTimeout(r, 4000)), // never hang on a stuck animation
  ]);
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
}
