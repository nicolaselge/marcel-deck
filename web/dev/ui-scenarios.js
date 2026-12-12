// Drives every screen, menu and dialog of the deck and audits each one (development only).
// In the browser console:  (await import('/dev/ui-scenarios.js')).run()
// Returns { scenario: [issues] } for the scenarios that have issues.
import { audit, settle } from './ui-audit.js';
// Typography (punctuation or a word alone on a line) comes from the skill's audit, check 13.
import { audit as skillAudit } from './skill/ui-audit.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await settle(350); };
const click = async (el, ms = 500) => { if (!el) return false; el.click(); await settle(ms); return true; };
const closeDialogs = async () => { for (let i = 0; i < 4 && $('.scrim:not(.closing)'); i++) await esc(); await settle(300); };

export async function run({ layouts = true, only } = {}) {
  const out = {}, ran = [];
  const check = async (label, fn) => {
    if (only && !label.includes(only)) return;
    ran.push(label);
    try {
      const ok = await fn();
      if (ok === false) { out[label] = [{ kind: 'skipped scenario', el: '', detail: 'element not found' }]; return; }
      const issues = [...audit({ log: false }), ...skillAudit({ log: false, focus: false, checks: [13] })];
      if (issues.length) out[label] = issues;
    } catch (e) { out[label] = [{ kind: 'scenario error', el: '', detail: e.message }]; }
  };
  await settle();
  const mobile = innerWidth <= 760;

  await check('main view', async () => true);

  if (layouts && !mobile) {
    const start = $('#layoutPick button.active')?.dataset.l;
    for (const id of $$('#layoutPick button').map(b => b.dataset.l)) {
      await check(`grid ${id}`, () => click($(`#layoutPick button[data-l="${id}"]`), 900));
      const stage = $('#stage');
      if (stage.scrollHeight > stage.clientHeight || stage.scrollWidth > stage.clientWidth) {
        await check(`grid ${id} (scrolled to the end)`, async () => { stage.scrollTo(stage.scrollWidth, stage.scrollHeight); await settle(300); });
        stage.scrollTo(0, 0);
      }
    }
    if (start) await click($(`#layoutPick button[data-l="${start}"]`), 900);
  }

  await check('organizations menu', () => click($('#orgSwitch'))); await esc();
  if (innerWidth <= 1100) { await check('sessions drawer', () => click($('#toggleRail'), 600)); $('.drawer-scrim')?.click(); await settle(400); }
  const drawer = innerWidth <= 1100;
  const openRail = async () => { if (drawer && !$('#app').classList.contains('drawer-open')) await click($('#toggleRail'), 600); };
  const closeRail = async () => { if (drawer) { $('.drawer-scrim')?.click(); await settle(400); } };
  await openRail();
  await check('session menu', async () => { const m = $('.srow .more'); if (!m) return false; m.style.display = 'grid'; return click(m); }); await esc();
  await closeRail();
  await check('pane mode list', () => click($('.pane.focused .dd.compact') || $('.pane .dd.compact'))); await esc();
  await check('help tooltip', async () => {
    const t = $('#openSettings');
    t.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
    await settle(700);
  });
  await check('notification', () => click($('#radar .chip[data-k=waiting]'), 600));

  await check('palette', () => click($('#openPalette'))); await closeDialogs();

  await check('new session', () => click($('#newSession') || $('.dock .add'), 900));
  await check('new session: folder browser', async () => { if (!$('.dialog .browser')) await click($('.dialog .dir-picker [data-a=browse]'), 700); return !!$('.dialog .browser'); });
  await check('new session: new folder field', () => click($('.dialog .browser [data-a=mk]'), 400));
  await check('new session: model list', () => click($$('.dialog .dd.full')[1]));
  await esc(); await closeDialogs();

  // Space: its menu, its settings (folder browser open), its folder terminal.
  await check('space menu', async () => {
    const tab = $('.board-tab[data-id]') || $('.board-fold');
    if (!tab) return false;
    if (tab.classList.contains('board-fold')) return click(tab);
    tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: tab.getBoundingClientRect().left + 10, clientY: 30 }));
    await settle(400);
  });
  await check('space settings', async () => { const mi = $$('.popover .mi').find(b => b.querySelector('.ph-sliders-horizontal')); return click(mi, 700); });
  await check('space settings: folder browser', () => click($('.dialog .dir-picker [data-a=browse]'), 900));
  await closeDialogs();
  await check('organization terminal', async () => { await openRail(); const ok = await click($('#railFoot [data-a=term]'), 2000); return ok && !!$('#termView'); });
  await closeRail();
  // Several shells in the same folder: the tabs of the terminal, and the field that renames one.
  await check('organization terminal: tabs', async () => { const d = $('#termView'); if (!d) return false; if ($$('.term-tab', d).length < 2) await click($('[data-a=new]', d), 1500); return $$('.term-tab', d).length >= 2; });
  await check('organization terminal: rename a tab', async () => { const d = $('#termView'); if (!d) return false; await click($('.term-tab.on [data-a=rename]', d), 400); return !!$('.tt-input', d); });
  if ($('#termView .tt-input')) { $('#termView .tt-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await settle(300); }
  if ($('#termView')) await click($('#termView [data-a=close]'), 500);
  // The file editor on the folder of the organization or the space.
  await check('organization editor', async () => { await openRail(); const ok = await click($('#railFoot [data-a=files]'), 1800); return ok && !!$('#editorView'); });
  if ($('#editorView')) await click($('#editorView [data-a=close]'), 500);
  await closeRail();
  await check('session settings', async () => {
    await openRail();
    const m = $('.srow .more'); if (!m) return false;
    m.style.display = 'grid'; await click(m);
    return click($$('.popover .mi').find(b => b.querySelector('.ph-sliders-horizontal')), 700);
  });
  await closeDialogs(); await closeRail();

  await click($('#openSettings'), 700);
  for (const t of ['general', 'context', 'auth', 'theme', 'alerts']) {
    await check(`settings: ${t}`, () => click($(`.settings-nav button[data-t=${t}]`), 600));
    if (t === 'general') await check('settings: folder browser', async () => { const ok = await click($('.folder-field .btn'), 900); return ok; });
    if (t === 'auth') await check('settings: API key login', () => click($$('.seg button').find(b => b.dataset.v === 'api')));
  }
  await check('settings: delete confirmation', () => click($('.dialog [data-a=delete]'), 700));
  await closeDialogs();

  await check('session delete confirmation', async () => {
    await openRail();
    const m = $('.srow .more'); if (!m) return false;
    m.style.display = 'grid'; await click(m);
    const del = $$('.popover .mi').find(b => b.classList.contains('danger'));
    return click(del, 700);
  });
  await closeDialogs(); await closeRail();
  $$('.srow .more').forEach(m => { m.style.display = ''; });

  // Stats view: list, detail of a session, budget dialog.
  await check('statistics', () => click($('#openStats'), 1200));
  await check('statistics: 30 days', () => click($$('.st-history .seg button').find(b => b.dataset.v === '30d'), 500));
  await check('statistics: session detail', () => click($('.st-row[data-id]'), 1200));
  if ($('.st-detail [data-a=back]') && innerWidth < 1280) await click($('.st-detail [data-a=back]'), 400);
  // Only an organization with an API key has a budget.
  if ($('[data-budget]')) await check('statistics: budget', () => click($('[data-budget]'), 700));
  await closeDialogs();
  if ($('#statsView')) await click($('#statsView [data-a=close]'), 400);

  // Update of the desktop app: the bridge to the app is faked, the button and the dialog are the real ones.
  const fakeUpdate = phase => {
    const info = { supported: true, current: '0.2.0', version: '0.3.0', phase, downloaded: 42e6, total: 120e6, error: null,
      notes: '**New**\n- English line\n\n<!-- marcel-notes ' + JSON.stringify({ items: [
        { kind: 'new', en: 'The app updates itself: it finds a new version, downloads it and restarts.', fr: "L'app se met à jour seule\u00A0: elle trouve une nouvelle version, la télécharge et redémarre.", de: 'Die App aktualisiert sich selbst: Sie findet eine neue Version, lädt sie herunter und startet neu.' },
        { kind: 'new', en: 'Terminals with tabs, a pencil to rename and a cross to close.', fr: 'Terminaux à onglets, avec un crayon pour renommer et une croix pour fermer.', de: 'Terminals mit Tabs, einem Stift zum Umbenennen und einem Kreuz zum Schließen.' },
        { kind: 'better', en: 'The currency is a setting of the organization.', fr: "La devise est un réglage de l'organisation.", de: 'Die Währung ist eine Einstellung der Organisation.' },
        { kind: 'fixed', en: 'Sounds in the desktop app on macOS.', fr: "Sons dans l'app de bureau sous macOS.", de: 'Töne in der Desktop-App unter macOS.' },
      ] }) + ' -->' };
    window.__MARCEL_UPDATE__ = { check: async () => info, status: async () => info, install: async () => {} };
  };
  for (const phase of ['available', 'downloading', 'installing', 'failed']) {
    fakeUpdate(phase);
    await check(`update: ${phase}`, async () => { window.dispatchEvent(new CustomEvent('marcel:update-check', { detail: { manual: true } })); await settle(700); return !!$('.update-box'); });
    await closeDialogs();
  }
  await check('update: button of the top bar', async () => !!$('#openUpdate'));
  delete window.__MARCEL_UPDATE__; $('#openUpdate')?.remove();

  // Git: panel under the chip, branch picker, diff view in each scope, one commit.
  if ($('.pane .git-chip')) {
    await check('git: panel', () => click($('.pane .git-chip'), 900));
    await check('git: branch picker', () => click($('.git-pop [data-a=switch]'), 900));
    await esc();
    await check('git: working changes', async () => { await click($('.pane .git-chip'), 900); return click($('.git-pop [data-a=diff]'), 1500); });
    await check('git: branch', () => click($$('#gitView .gv-tools .seg button').find(b => b.dataset.v === 'branch'), 1500));
    await check('git: base branch', () => click($('#gitView .dd.base')));
    await esc();
    await check('git: one commit', () => click($('#gitView .gcm'), 1500));
    await check('git: session', async () => { await click($('#gitView .gv-back'), 900); return click($$('#gitView .gv-tools .seg button').find(b => b.dataset.v === 'session'), 1500); });
    if ($('#gitView')) await click($('#gitView [data-a=close]'), 400);
  }

  // Built-in browser. The pages belong to the desktop app: here a stand-in plays the app, so the view shows
  // its two states (an empty tab, a tab with a page and its developer tools) without the app and without network.
  const bp = $('.pane.focused[data-sid]') || $('.pane[data-sid]');
  if (bp) {
    const { openBrowser, closeBrowser } = await import('../browser.js');
    const real = [window.__MARCEL_DESKTOP__, window.__MARCEL_BROWSER__];
    const tell = detail => window.dispatchEvent(new CustomEvent('marcel:browser', { detail }));
    window.__MARCEL_DESKTOP__ = { ...real[0], browser: true };
    window.__MARCEL_BROWSER__ = { place() {}, close: tab => tell({ type: 'closed', tab }), tabs() {}, devtools: (action, tab) => tell({ type: 'devtools', tab, open: action === 'open' }) };
    await check('browser: empty view', async () => { openBrowser(bp.dataset.sid); await settle(900); return !!$('#webView .wv-empty:not([hidden])'); });
    await check('browser: a page', async () => {
      tell({ type: 'state', tab: bp.dataset.sid, url: 'https://example.com/', title: 'A page with a long title that must not break the row of tabs', loading: true });
      await settle(500);
      return $('#webView').classList.contains('live') && $('#webView .wv-empty').hidden;
    });
    await check('browser: developer tools', async () => { await click($('#webView [data-a=tools]'), 400); return !$('#webView .wv-dock').hidden && !$('#webView .wv-console').hidden && !$('#webView .wv-split').hidden; });
    await check('browser: tools on the right', async () => { await click($('#webView .wv-dock [data-v=right]'), 300); return $('#webView .wv-stage').dataset.dock === 'right'; });
    await check('browser: wider console with the keyboard', async () => {
      const split = $('#webView .wv-split'), before = +split.getAttribute('aria-valuenow');
      split.focus(); split.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); await settle(200);
      return +split.getAttribute('aria-valuenow') > before;
    });
    await check('browser: tools at the bottom', async () => { await click($('#webView .wv-dock [data-v=bottom]'), 300); return $('#webView .wv-split').getAttribute('aria-orientation') === 'horizontal'; });
    await check('browser: second tab', () => click($('#webView .tt-add'), 700));
    await check('browser: rename a tab', async () => { await click($('#webView .term-tab.on [data-a=rename]'), 300); return !!$('#webView .tt-input'); });
    await esc();
    await check('browser: close the second tab', () => click($('#webView .term-tab.on [data-a=close]'), 600));
    await check('browser: of the organization', async () => { closeBrowser(); await settle(200); return click($('#railFoot [data-a=web]') , 900) && !!$('#webView'); });
    // The top bar holds the same tools, for when the list is hidden (hidden itself on small screens).
    if (innerWidth > 900) await check('browser: from the top bar', async () => { closeBrowser(); await settle(200); await click($('#orgTools [data-a=web]'), 900); return !!$('#webView'); });
    closeBrowser(); await settle(300);
    tell({ type: 'tabs', tabs: [] });
    [window.__MARCEL_DESKTOP__, window.__MARCEL_BROWSER__] = real;
  }

  // Light editor: the tree, a folder, a file in Monaco, the list hidden (wide) or as a drawer over the code (narrow), the search, a file the deck refuses.
  const ep = $('.pane.focused[data-sid]') || $('.pane[data-sid]');
  if (ep) {
    const { openEditor } = await import('../editor.js');
    const rows = () => $$('#editorView .ed-row');
    await check('editor: tree', async () => { await openEditor(ep.dataset.sid); await settle(900); return rows().length > 0; });
    await check('editor: folder open', () => click(rows().find(r => r.classList.contains('dir') && r.getAttribute('aria-expanded') === 'false'), 700));
    await check('editor: file open', async () => {
      const files = rows().filter(r => !r.matches('.dir, .out'));
      const f = files.find(r => /\.(m?js|ts|md|json|css|py)$/.test(r.dataset.path)) || files[0];
      if (!f) return false;
      await click(f, 400);
      for (let i = 0; i < 40 && !$('#editorView .monaco-editor .view-line'); i++) await settle(250);   // the first file also loads Monaco
      await settle(600);
      return !!$('#editorView .monaco-editor .view-line');
    });
    await check('editor: list toggled', () => click($('#editorView [data-a=tree]'), 500));
    if ($('#editorView') && mobile !== $('#editorView').classList.contains('tree-show')) await click($('#editorView [data-a=tree]'), 500);
    await check('editor: search', async () => {
      const input = $('#editorView .ed-side input');
      if (!input) return false;
      input.value = 'a'; input.dispatchEvent(new Event('input', { bubbles: true }));
      await settle(900);
    });
    { const input = $('#editorView .ed-side input'); if (input) { input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); await settle(500); } }
    if (mobile && $('#editorView') && !$('#editorView').classList.contains('tree-show')) await click($('#editorView [data-a=tree]'), 500);
    // Only when the folder has such a file: a link to the outside, or a binary.
    const refused = rows().find(r => r.matches('.out')) || rows().find(r => /\.(png|jpe?g|gif|webp|ico|pdf|zip|bin|woff2?)$/.test(r.dataset.path));
    if (refused) await check('editor: file refused', () => click(refused, 900));
    if ($('#editorView')) await click($('#editorView [data-a=close]'), 500);
  }

  // Terminal: the dock under the transcript, then over the whole pane body.
  const tp = $('.pane.focused[data-sid]') || $('.pane[data-sid]');
  if (tp && $('.term-btn', tp)) {
    const tb = $('.term-btn', tp);
    if (tb.getAttribute('aria-pressed') === 'true') await click(tb, 300);
    await check('terminal: dock', async () => { await click(tb, 2000); return !!$('.term-dock:not([hidden]) .xterm, .term-dock:not([hidden]) .term-msg', tp); });
    await check('terminal: whole pane', () => click($('.term-dock [data-a=max]', tp), 600));
    await click($('.term-dock [data-a=max]', tp), 300);
    await click($('.term-dock [data-a=hide]', tp), 300);
  }
  return { ran, issues: out };
}
