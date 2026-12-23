// Marcel Deck — the lock screen, and the security settings of the application (server/lock.mjs does the checking).
// While the deck is locked the server answers only the lock screen: no session, no socket. When it opens again the
// page loads again, so nothing it showed before stays in memory.
// app.js passes its helpers in `x` (no globals shared between modules).
import { t } from './i18n.js';

let x, st = null, screen = null, away = 0, lastSent = 0;
const IDLE = [0, 5, 15, 30, 60, 240], AWAY = [0, 1, 5, 15, 60];
const raw = async (method, url, body, proof) => {
  const r = await fetch(url, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...proof }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  // Turning the lock off is a critical action: the server may ask for the system dialog first (see presence.mjs).
  if (r.status === 428 && data.key === 'presence' && x?.presenceProof) {
    const next = await x.presenceProof(data);
    if (next) return raw(method, url, body, next);
  }
  if (!r.ok) throw Object.assign(new Error(data.error || String(r.status)), { status: r.status, code: data.code });
  return data;
};
const bridge = () => window.__MARCEL_UNLOCK__;   // the desktop app: Touch ID, or the password of the session (web/desktop.js)
const minutes = m => !m ? t('Jamais') : m < 60 ? t('{n} min', { n: m }) : t('{n} h', { n: m / 60 });

export function initLock(helpers) {
  x = helpers;
  // A person at the window: the server's idle clock starts again (at most once every 20 s).
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) addEventListener(ev, () => {
    if (!st?.on || Date.now() - lastSent < 20e3) return;
    lastSent = Date.now();
    try { x.state.ws?.readyState === 1 && x.state.ws.send('{"type":"active"}'); } catch { /* reconnecting */ }
  }, { passive: true, capture: true });
  // Back from the background after the delay: the lock asks again.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { away = Date.now(); return; }
    if (st?.on && st.awayMin && away && Date.now() - away >= st.awayMin * 60e3) lockNow();
    away = 0;
  });
}

/** The state the server sent (message "lock"): the shortcut and the menu entry exist only while the lock is on. */
export function noteLock(next) {
  st = next;
  window.__deckLock = st?.on ? lockNow : undefined;
}
export const lockState = () => st;
export async function lockNow() {
  try { await raw('POST', '/api/lock/lock'); } catch { /* the socket closes anyway */ }
  showLock();
}

/** At start: the state of the lock; when locked, the lock screen, and the start waits until it opens. */
export async function lockGate() {
  try { noteLock(await raw('GET', '/api/lock')); } catch { return; }
  if (!st.locked) return;
  await window.__MARCEL_UNLOCK_READY__;   // the desktop app says first whether the system can unlock
  await new Promise(done => showLock(done));
}
/**
 * The server may be locked: the lock screen, then a fresh page. sure: the server said so (a 423, the message "locked");
 * else (a socket refused) the lock screen shows only when the server answers that it is locked.
 */
export async function lockedNow(sure = false) {
  if (screen) return;
  try { noteLock(await raw('GET', '/api/lock')); } catch { if (!sure) return; }
  if (st?.locked === false) return;   // open (or opened meanwhile from another window)
  showLock();
}

function showLock(done) {
  if (screen) return;
  const os = !!(st?.os && bridge());
  const kind = os ? (window.__MARCEL_UNLOCK_KIND__ || 'system') : '';
  const osLabel = kind === 'touchid' ? t('Touch ID') : t('Mot de passe de la session');
  const osIcon = kind === 'touchid' ? 'fingerprint' : 'user-circle';
  screen = x.h(`<div class="lock-screen" role="dialog" aria-modal="true" aria-labelledby="lockTitle">
    <form class="lock-card" autocomplete="off">
      <span class="lock-mark" aria-hidden="true"><svg viewBox="0 0 32 32"><circle class="am-ring" cx="16" cy="16" r="10.5"/><circle class="am-sat" cx="24.5" cy="8.5" r="3.6"/></svg><i class="ph-fill ph-lock-simple"></i></span>
      <h1 id="lockTitle">${t('Verrouillé')}</h1>
      <label class="lock-field"><span class="sr">${t("Code de l'application")}</span><input type="password" name="code" placeholder="${t('Code')}" autocomplete="current-password" maxlength="64"></label>
      <label class="lock-field" data-otp hidden><span class="sr">${t('Code de vérification')}</span><input name="otp" placeholder="${t('Code de vérification')}" inputmode="numeric" autocomplete="one-time-code" maxlength="11"></label>
      <p class="lock-err" role="alert"></p>
      <button type="submit" class="btn accent lock-go">${x.ico('lock-simple-open')} <span>${t('Déverrouiller')}</span></button>
      ${os ? `<button type="button" class="btn lock-os">${x.ico(osIcon)} <span>${osLabel}</span></button>` : ''}
    </form></div>`);
  const form = screen.querySelector('form'), code = form.code, otp = form.otp, err = screen.querySelector('.lock-err');
  const needOtp = () => { screen.querySelector('[data-otp]').hidden = !st?.needOtp; };
  needOtp();
  for (const el of document.body.children) if (el !== screen) el.inert = true;
  document.body.append(screen);
  document.documentElement.classList.add('locked');
  requestAnimationFrame(() => screen.classList.add('in'));
  const say = (text) => { err.textContent = text; form.classList.remove('shake'); void form.offsetWidth; if (text) form.classList.add('shake'); };
  const reason = e => e.code === 'wait' ? t("Trop d'essais. Patientez un instant.") : e.code === 'otp' ? t('Code de vérification incorrect.') : e.code === 'code' ? t('Code incorrect.') : t('Le serveur ne répond pas.');
  const opened = () => {
    if (done) { screen.classList.remove('in'); setTimeout(() => { screen.remove(); screen = null; }, 250); for (const el of document.body.children) el.inert = false; document.documentElement.classList.remove('locked'); done(); }
    else location.reload();   // a fresh page: what the deck showed before the lock is gone from memory
  };
  form.onsubmit = async e => {
    e.preventDefault();
    if (!code.value) return code.focus();
    if (st?.needOtp && !otp.value.trim()) { say(t("Entrez d'abord le code de vérification.")); return otp.focus(); }
    const go = form.querySelector('.lock-go'); go.disabled = true;
    try { noteLock(await raw('POST', '/api/lock/unlock', { code: code.value, otp: otp.value || undefined })); opened(); }
    catch (e2) { say(reason(e2)); code.select(); try { noteLock(await raw('GET', '/api/lock')); needOtp(); } catch { /* keep */ } }
    finally { go.disabled = false; }
  };
  const viaOs = async () => {
    if (st?.needOtp && !otp.value.trim()) { say(t("Entrez d'abord le code de vérification.")); otp.focus(); return; }
    try {
      if (!await bridge()(otp.value.trim() || null)) return;   // cancelled
      await new Promise(r => setTimeout(r, 250));
      noteLock(await raw('GET', '/api/lock'));
      if (!st.locked) return opened();
      say(st.needOtp ? t('Code de vérification incorrect.') : t('Code incorrect.'));
    } catch (e2) { say(reason(e2)); }
  };
  screen.querySelector('.lock-os')?.addEventListener('click', viaOs);
  setTimeout(() => (st?.needOtp ? otp : code).focus(), 60);
  if (os && !st?.needOtp) setTimeout(viaOs, 400);   // the system asks at once; Escape there leaves the code field
}

// ---------- Settings: Application settings, Security ----------

/** The Security tab of the application settings. Each change applies at once: a lock is not a draft. */
export function securityPane() {
  const el = x.h('<div class="sec-pane"></div>');
  const paint = async () => {
    try { noteLock(await raw('GET', '/api/lock')); } catch { /* shown with what we have */ }
    el.innerHTML = '';
    if (!st?.on) return el.append(offView());
    el.append(onView());
  };
  const act = async (fn, okText) => {
    try { const r = await fn(); if (r && !r.backupCodes) noteLock(r); if (okText) x.toast(okText, 'info', 'check-circle'); await paint(); return r; }
    catch (e) { x.toast(e.code === 'otp' ? t('Code de vérification incorrect.') : e.code === 'code' ? t('Code incorrect.') : e.code === 'wait' ? t("Trop d'essais. Patientez un instant.") : e.code === 'short' ? t('Le code doit avoir 4 à 64 caractères.') : t(e.message), 'error'); return null; }
  };
  const row = (icon, title, ctl) => { const r = x.h(`<div class="sec-row">${x.ico(icon)}<span class="sec-t">${title}</span><span class="sec-c"></span></div>`); r.querySelector('.sec-c').append(ctl); return r; };

  // Off: one card, the code to choose, and on.
  function offView() {
    const card = x.h(`<form class="sec-hero" autocomplete="off">
      <span class="sec-ico" aria-hidden="true">${x.ico('lock-simple')}</span>
      <h3>${t('Verrouiller Marcel Deck')}</h3>
      <div class="sec-pair"><input class="field-input" type="password" name="a" placeholder="${t("Code de l'application")}" autocomplete="new-password" maxlength="64" aria-label="${t("Code de l'application")}">
      <input class="field-input" type="password" name="b" placeholder="${t('Confirmer le code')}" autocomplete="new-password" maxlength="64" aria-label="${t('Confirmer le code')}"></div>
      <button class="btn accent" type="submit">${x.ico('lock-simple')} <span>${t('Activer le verrouillage')}</span></button></form>`);
    card.onsubmit = async e => {
      e.preventDefault();
      if (card.a.value.length < 4) { x.toast(t('Le code doit avoir 4 à 64 caractères.'), 'error'); return card.a.focus(); }
      if (card.a.value !== card.b.value) { x.toast(t('Les deux codes diffèrent.'), 'error'); return card.b.focus(); }
      await act(async () => { if (!st?.code) await raw('PUT', '/api/lock/code', { code: card.a.value }); return raw('PUT', '/api/lock', { on: true }); }, t('Verrouillage activé'));
    };
    return card;
  }

  function onView() {
    const box = x.h('<div class="sec-list"></div>');
    const head = x.h(`<div class="sec-head"><span class="sec-ico on" aria-hidden="true">${x.ico('lock-simple')}</span><b>${t('Verrouillage actif')}</b><span class="grow"></span></div>`);
    const now = x.h(`<button type="button" class="btn">${x.ico('lock-simple')} <span>${t('Verrouiller')}</span></button>`);
    now.onclick = lockNow;
    head.append(now);
    box.append(head);
    const pick = (value, list, key) => x.dropdown({ value: String(value || 0), options: list.map(m => ({ value: String(m), label: minutes(m) })), label: '', onChange: v => act(() => raw('PUT', '/api/lock', { [key]: +v })) });
    box.append(
      row('power', t("À l'ouverture"), x.toggle({ checked: st.onOpen, label: '', onChange: v => act(() => raw('PUT', '/api/lock', { onOpen: v })) })),
      row('hourglass-medium', t('Après inactivité'), pick(st.idleMin, IDLE, 'idleMin')),
      row('app-window', t('Après une absence'), pick(st.awayMin, AWAY, 'awayMin')),
    );
    for (const r of box.querySelectorAll('.toggle .tl')) r.remove();
    for (const tg of box.querySelectorAll('.toggle')) tg.setAttribute('aria-label', t("À l'ouverture"));
    // The code
    const change = x.h(`<button type="button" class="btn">${x.ico('password')} <span>${t('Changer')}</span></button>`);
    change.onclick = () => askCodes({ title: t("Changer le code de l'application"), fields: [['old', t('Code actuel')], ['code', t('Nouveau code')], ['again', t('Confirmer le code')]] },
      v => v.code !== v.again ? (x.toast(t('Les deux codes diffèrent.'), 'error'), null) : act(() => raw('PUT', '/api/lock/code', { old: v.old, code: v.code }), t('Code changé')));
    box.append(row('password', t("Code de l'application"), change));
    // The second factor
    const twofa = st.totp
      ? x.h(`<span class="sec-twofa"><span class="sec-on">${x.ico('shield-check')} ${t('Active')}</span><button type="button" class="btn ghost sm">${t('Désactiver')}</button></span>`)
      : x.h(`<button type="button" class="btn">${x.ico('shield-plus')} <span>${t('Activer')}</span></button>`);
    if (st.totp) twofa.querySelector('button').onclick = () => askCodes({ title: t('Désactiver la double authentification'), fields: [['otp', t('Code de vérification')]] }, v => act(() => raw('POST', '/api/lock/totp/off', { otp: v.otp }), t('Double authentification désactivée')));
    else twofa.onclick = setupTotp;
    const tr = row('shield-check', t('Double authentification'), twofa);
    // html-safe: a count
    if (st.totp) tr.querySelector('.sec-t').insertAdjacentHTML('beforeend', `<small>${t('{n} codes de secours', { n: st.backups })}</small>`);
    box.append(tr);
    // Off
    const off = x.h(`<button type="button" class="btn danger">${x.ico('lock-simple-open')} <span>${t('Désactiver le verrouillage')}</span></button>`);
    off.onclick = () => askCodes({ title: t('Désactiver le verrouillage'), fields: [['code', t("Code de l'application")]], danger: true }, v => act(() => raw('POST', '/api/lock/off', { code: v.code }), t('Verrouillage désactivé')));
    const foot = x.h('<div class="sec-foot"></div>'); foot.append(off);
    box.append(foot);
    return box;
  }

  /** A small dialog with a few code fields. run(values) returns null to keep it open. */
  function askCodes({ title, fields, danger = false }, run) {
    const d = x.dialog(`<header><h2>${x.ico(danger ? 'lock-simple-open' : 'password')} ${title}</h2></header>
      <form class="body sec-ask" autocomplete="off">${fields.map(([k, l]) => `<input class="field-input" type="${k === 'otp' ? 'text' : 'password'}" name="${k}" placeholder="${l}" aria-label="${l}" ${k === 'otp' ? 'inputmode="numeric" autocomplete="one-time-code" maxlength="11"' : 'autocomplete="off" maxlength="64"'}>`).join('')}</form>
      <footer><button type="button" class="btn ghost" data-a="no">${t('Annuler')}</button><button type="button" class="btn ${danger ? 'danger' : 'accent'}" data-a="ok">${t('Confirmer')}</button></footer>`, { html: true, className: 'small' });
    const form = d.el.querySelector('form');
    const ok = async () => {
      const empty = [...form.elements].find(i => i.name && !i.value.trim());
      if (empty) return empty.focus();
      const r = await run(Object.fromEntries(new FormData(form)));
      if (r) d.close();
    };
    form.onsubmit = e => { e.preventDefault(); ok(); };
    form.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); ok(); } });
    d.el.querySelector('[data-a=ok]').onclick = ok;
    d.el.querySelector('[data-a=no]').onclick = () => d.close();
    setTimeout(() => form.querySelector('input')?.focus(), 60);
  }

  /** The QR code for the authenticator app, the first code to prove it, then the backup codes, shown once. */
  async function setupTotp() {
    let p;
    try { p = await raw('POST', '/api/lock/totp'); } catch (e) { return x.toast(t(e.message), 'error'); }
    const d = x.dialog(`<header><h2>${x.ico('shield-check')} ${t('Double authentification')}</h2></header>
      <div class="body totp-setup">
        <svg class="totp-qr" viewBox="-2 -2 ${p.qr.size + 4} ${p.qr.size + 4}" role="img" aria-label="${t('QR code à scanner avec votre application d’authentification')}"><rect x="-2" y="-2" width="${p.qr.size + 4}" height="${p.qr.size + 4}" fill="#fff"/><path d="${p.qr.path}" fill="#000"/></svg>
        <button type="button" class="totp-key" data-tip="${t('Copier la clé')}">${p.secret.replace(/(.{4})/g, '$1 ').trim()}</button>
        <input name="otp" class="field-input totp-otp" placeholder="000000" inputmode="numeric" autocomplete="one-time-code" maxlength="6" aria-label="${t('Code de vérification')}">
      </div>
      <footer><button type="button" class="btn ghost" data-a="no">${t('Annuler')}</button><button type="button" class="btn accent" data-a="ok">${t('Vérifier')}</button></footer>`, { html: true, className: 'small' });
    const otp = d.el.querySelector('.totp-otp');
    d.el.querySelector('.totp-key').onclick = () => x.copyText(p.secret);
    d.el.querySelector('[data-a=no]').onclick = () => d.close();
    const ok = async () => {
      const r = await act(() => raw('POST', '/api/lock/totp/confirm', { otp: otp.value }));
      if (!r) return otp.select();
      d.close();
      showBackups(r.backupCodes);
    };
    d.el.querySelector('[data-a=ok]').onclick = ok;
    otp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); ok(); } });
    otp.addEventListener('input', () => { otp.value = otp.value.replace(/\D/g, ''); if (otp.value.length === 6) ok(); });
    setTimeout(() => otp.focus(), 60);
  }
  function showBackups(codes) {
    const d = x.dialog(`<header><h2>${x.ico('key')} ${t('Codes de secours')}</h2><p>${t('Gardez-les en lieu sûr. Chacun sert une seule fois.')}</p></header>
      <div class="body"><ol class="backup-codes">${codes.map(c => `<li><code>${c}</code></li>`).join('')}</ol></div>
      <footer><button type="button" class="btn" data-a="copy">${x.ico('copy')} <span>${t('Copier')}</span></button><button type="button" class="btn accent" data-a="ok">${t("C'est noté")}</button></footer>`, { html: true, className: 'small' });
    d.el.querySelector('[data-a=copy]').onclick = () => x.copyText(codes.join('\n'));
    d.el.querySelector('[data-a=ok]').onclick = () => d.close();
  }

  paint();
  return el;
}
