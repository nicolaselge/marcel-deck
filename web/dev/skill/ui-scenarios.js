// Generic scenario runner: puts the interface in each state, then audits it.
// Pure ES module, no dependency, no DOM access at load time.
//
//   const S = await import('/path/to/ui-scenarios.js');
//   const steps = [
//     { name: 'main view', run: async () => {} },
//     { name: 'menu compte', run: () => S.click('#account'), cleanup: () => S.closeAll() },
//   ];
//   const { ran, skipped, issues } = await S.runScenarios(steps, { audit: { customUI: true } });
//
// A step is { name, run, cleanup?, when? }. run() puts the page in the state to audit.
// A missing element (need/click/hover on a selector that matches nothing) marks the step as skipped.
// Synthetic events cannot trigger CSS :hover, real key defaults (Tab) or :focus-visible:
// use the browser tool's own hover / key actions for those.
import { audit, settle } from './ui-audit.js';
import { startPerfProbe } from './perf-probe.js';

export class SkipStep extends Error {
  constructor(message) { super(message); this.name = 'SkipStep'; }
}
export const skip = reason => { throw new SkipStep(reason || 'not applicable'); };

export const $ = (s, root = document) => (typeof s === 'string' ? root.querySelector(s) : s || null);
export const $$ = (s, root = document) => [...root.querySelectorAll(s)];

// Returns the element or marks the step as skipped.
export function need(target) {
  const el = $(target);
  if (!el) throw new SkipStep(`not found: ${typeof target === 'string' ? target : 'element'}`);
  return el;
}

const center = el => { const r = el.getBoundingClientRect(); return { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }; };
const pointer = (el, type, extra = {}) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerType: 'mouse', isPrimary: true, ...center(el), ...extra }));
const mouse = (el, type, extra = {}) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, ...center(el), ...extra }));

// Full pointer sequence then click(), so handlers on pointerdown or mousedown also run.
// { native: true } calls el.click() only.
export async function click(target, { wait = 400, native = false } = {}) {
  const el = need(target);
  el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  if (!native) {
    pointer(el, 'pointerover'); pointer(el, 'pointerenter', { bubbles: false });
    pointer(el, 'pointerdown', { buttons: 1 }); mouse(el, 'mousedown', { buttons: 1 });
    if (typeof el.focus === 'function') el.focus({ preventScroll: true });
    pointer(el, 'pointerup'); mouse(el, 'mouseup');
  }
  el.click();
  await settle(wait);
  return el;
}

export async function press(key, { target = null, wait = 250, shift = false, ctrl = false, alt = false, meta = false } = {}) {
  const el = (target && $(target)) || document.activeElement || document.body;
  const init = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true, composed: true, shiftKey: shift, ctrlKey: ctrl, altKey: alt, metaKey: meta };
  el.dispatchEvent(new KeyboardEvent('keydown', init));
  el.dispatchEvent(new KeyboardEvent('keyup', init));
  await settle(wait);
}

// Fires the JS hover events (tooltips driven by script). CSS :hover needs the browser tool's hover.
export async function hover(target, { wait = 700 } = {}) {
  const el = need(target);
  pointer(el, 'pointerover'); pointer(el, 'pointerenter', { bubbles: false });
  mouse(el, 'mouseover'); mouse(el, 'mouseenter', { bubbles: false });
  pointer(el, 'pointermove'); mouse(el, 'mousemove');
  await settle(wait);
  return el;
}
export async function unhover(target, { wait = 300 } = {}) {
  const el = $(target);
  if (!el) return;
  pointer(el, 'pointerout'); pointer(el, 'pointerleave', { bubbles: false });
  mouse(el, 'mouseout'); mouse(el, 'mouseleave', { bubbles: false });
  await settle(wait);
}

// Types into a field and fires input/change.
export async function type(target, text, { wait = 250 } = {}) {
  const el = need(target);
  el.focus?.({ preventScroll: true });
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (el.isContentEditable) el.textContent = text; else if (setter) setter.call(el, text); else el.value = text;
  el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle(wait);
}

export async function scrollToEnd(target, { wait = 300 } = {}) {
  const el = need(target);
  el.scrollTo({ left: el.scrollWidth, top: el.scrollHeight, behavior: 'instant' });
  await settle(wait);
  return el;
}

export async function waitFor(selector, { timeout = 3000 } = {}) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeout) {
    const el = $(selector);
    if (el && el.getClientRects().length) return el;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new SkipStep(`never appeared: ${selector}`);
}

export const LAYERS = ['dialog[open]', '[popover]:popover-open', '[aria-modal=true]', '[role=dialog]', '[role=alertdialog]', '[role=menu]', '[role=listbox]', '.popover', '.dropdown-menu', '.modal', '.drawer.open', '.sheet.open'];

export function openLayers(layers = LAYERS) {
  const out = new Set();
  for (const s of layers) {
    try {
      for (const el of document.querySelectorAll(s)) {
        const cs = getComputedStyle(el);
        if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        if (el.getClientRects().length && cs.visibility !== 'hidden' && +cs.opacity > 0.05 && (cs.position === 'fixed' || cs.position === 'absolute' || el.matches('dialog[open]') || el.matches(':popover-open'))) out.add(el);
      }
    } catch { /* selector unsupported */ }
  }
  return [...out];
}

// Closes menus, popovers and dialogs: Escape first (the app's own path), then native close.
// Never clicks a confirm button. { scrim } is an optional backdrop selector to click as a last resort.
export async function closeAll({ max = 6, layers = LAYERS, scrim = '' } = {}) {
  for (let i = 0; i < max && openLayers(layers).length; i++) {
    const target = document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body;
    const init = { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true, composed: true };
    target.dispatchEvent(new KeyboardEvent('keydown', init));
    document.dispatchEvent(new KeyboardEvent('keydown', init));
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    await settle(300);
  }
  for (const el of openLayers(layers)) {
    try { if (el.matches('dialog[open]')) el.close(); else if (el.matches(':popover-open')) el.hidePopover(); } catch { /* ignore */ }
  }
  if (scrim && openLayers(layers).length) { const s = $(scrim); if (s) { s.click(); await settle(300); } }
  await settle(150);
  return openLayers(layers).length === 0;
}

// Runs each step, audits the resulting state, cleans up. Returns { ran, skipped, issues, perf? }.
// options: { audit: {...audit options}, only: 'text', wait: ms, reset: true, perf: false, log: true, closeAllOptions: {} }
export async function runScenarios(steps, options = {}) {
  const { audit: auditOptions = {}, only = '', wait = 400, reset = true, perf = false, log = true, closeAllOptions = {} } = options;
  const ran = [], skipped = [], issues = {}, perfReports = {};
  await settle(wait);
  for (const step of steps.filter(Boolean)) {
    const name = step.name || 'unnamed';
    if (only && !name.includes(only)) continue;
    if (step.when && !step.when()) { skipped.push({ name, reason: 'not applicable here' }); continue; }
    ran.push(name);
    const probe = perf ? startPerfProbe() : null;
    try {
      const result = await step.run();
      if (result === false) throw new SkipStep('element not found');
      await settle(wait);
      const found = audit({ ...auditOptions, log: false });
      if (found.length) issues[name] = found;
    } catch (e) {
      if (e instanceof SkipStep || e?.name === 'SkipStep') {
        skipped.push({ name, reason: e.message });
        issues[name] = [{ check: 0, kind: 'skipped scenario', el: '', detail: e.message, severity: 'warning' }];
      } else {
        issues[name] = [{ check: 0, kind: 'scenario error', el: '', detail: String(e?.message || e), severity: 'error' }];
      }
    } finally {
      if (probe) perfReports[name] = probe.stop();
      try {
        if (step.cleanup) await step.cleanup();
        else if (reset) await closeAll(closeAllOptions);
      } catch (e) {
        (issues[name] ||= []).push({ check: 0, kind: 'cleanup error', el: '', detail: String(e?.message || e), severity: 'error' });
      }
    }
  }
  const out = { ran, skipped, issues };
  if (perf) out.perf = perfReports;
  if (log && typeof console !== 'undefined') {
    const rows = ran.map(name => {
      const list = issues[name] || [];
      return { scenario: name, errors: list.filter(i => i.severity === 'error').length, warnings: list.filter(i => i.severity === 'warning').length, info: list.filter(i => i.severity === 'info').length };
    });
    console.log(`ui-scenarios: ${ran.length} scenario(s), ${skipped.length} skipped — ${innerWidth}×${innerHeight}`);
    console.table(rows);
  }
  return out;
}
