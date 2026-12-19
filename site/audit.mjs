// Audits the built site in a headless Chrome: every page, every language, from phone to 32:9.
//   node site/build.mjs && node site/audit.mjs [lang ...]
//   SHOTS=/some/folder node site/audit.mjs fr     also saves a full-page picture of each case
// It reports: sideways scroll, boxes out of the page, cut text, broken pictures, small touch
// targets, low contrast, page errors. Exit code 1 when something is found.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');
const ALL = ['en', 'fr', 'es', 'de', 'it', 'pt', 'nl', 'ja', 'zh', 'ko'];
const langs = process.argv.slice(2).length ? process.argv.slice(2) : ALL;
const PAGES = ['index.html', 'install.html', 'configuration.html', 'usage.html', 'privacy.html'];
const SIZES = (process.env.SIZES || '320x640,375x812,768x1024,1024x768,1440x900,2560x1080,3440x1440,5120x1440').split(',').map(s => s.split('x').map(Number));
const SHOTS = process.env.SHOTS;
const THEME = process.env.THEME;   // audits the site with another theme of the playground (aurora, porcelain…)
const PORT = 4174, DEBUG_PORT = 9342;
const CHROME = process.env.CHROME || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(p => fs.existsSync(p));
if (!CHROME) { console.error('Chrome not found. Set CHROME=/path/to/chrome.'); process.exit(1); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(DIST, p);
  if (!file.startsWith(DIST) || !fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'marcel-audit-'));
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--hide-scrollbars', '--mute-audio', 'about:blank'], { stdio: 'ignore' });
process.on('exit', () => { try { chrome.kill('SIGKILL'); } catch { /* gone */ } server.close(); try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Chrome still writes: the system clears its temp folder */ } });
for (let i = 0; i < 80; i++) { try { if ((await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).ok) break; } catch { /* not up */ } await sleep(250); }

async function tab() {
  const t = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let n = 0; const wait = new Map(), errors = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && wait.has(m.id)) { const [res, rej] = wait.get(m.id); wait.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text + ' ' + (m.params.entry.url || ''));
  };
  const send = (method, params = {}) => new Promise((res, rej) => { wait.set(++n, [res, rej]); ws.send(JSON.stringify({ id: n, method, params })); });
  const run = async code => { const r = await send('Runtime.evaluate', { expression: `(async () => { ${code} })()`, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'page error'); return r.result.value; };
  return { send, run, errors, close: () => { ws.close(); return fetch(`http://127.0.0.1:${DEBUG_PORT}/json/close/${t.id}`).catch(() => {}); } };
}

// Runs in the page. Returns a list of { kind, el, detail }.
const CHECK = `
const out = [], vw = document.documentElement.clientWidth, touch = vw <= 1024;
const name = el => (el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\\s+/).join('.') : '') + ' "' + (el.textContent || '').trim().slice(0, 40) + '"');
const shown = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
const scrolls = el => { for (let p = el; p && p !== document.body; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o === 'auto' || o === 'scroll') return true; } return false; };
if (document.documentElement.scrollWidth > vw + 1) out.push({ kind: 'sideways scroll', el: 'html', detail: document.documentElement.scrollWidth + ' > ' + vw });
for (const el of document.querySelectorAll('body *')) {
  if (!shown(el) || el.closest('svg') && el.tagName !== 'svg') continue;
  const r = el.getBoundingClientRect(), s = getComputedStyle(el);
  if ((r.right > vw + 1 || r.left < -1) && !scrolls(el) && s.position !== 'fixed' && !el.closest('.skip')) out.push({ kind: 'out of the page', el: name(el), detail: Math.round(r.left) + '..' + Math.round(r.right) + ' / ' + vw });
  const ownText = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());
  if (ownText && !scrolls(el) && (el.scrollWidth > el.clientWidth + 1) && s.display !== 'inline' && !el.closest('.copy')) out.push({ kind: 'cut text', el: name(el), detail: el.scrollWidth + ' > ' + el.clientWidth });
  if (ownText && s.overflow === 'hidden' && el.scrollHeight > el.clientHeight + 2 && !el.closest('.copy')) out.push({ kind: 'cut text (height)', el: name(el), detail: el.scrollHeight + ' > ' + el.clientHeight });
  if (touch && el.matches('a, button, summary') && !el.closest('p, li, td, th, h2') && (r.height < 40 || r.width < 40)) out.push({ kind: 'small touch target', el: name(el), detail: Math.round(r.width) + 'x' + Math.round(r.height) });
  if (ownText && parseFloat(s.fontSize) < 12) out.push({ kind: 'tiny text', el: name(el), detail: s.fontSize });
}
// A word alone on the last line of a heading.
for (const h of document.querySelectorAll('h1, h2')) {
  const range = document.createRange(); range.selectNodeContents(h);
  const rects = [...range.getClientRects()].filter(r => r.width > 1);
  const lines = [...new Set(rects.map(r => Math.round(r.top)))];
  if (lines.length > 1) { const last = rects.filter(r => Math.round(r.top) === lines.at(-1)).reduce((a, r) => a + r.width, 0); if (last < h.clientWidth * 0.12 && !/^(ja|zh|ko)/.test(document.documentElement.lang)) out.push({ kind: 'word alone on a line', el: name(h), detail: Math.round(last) + 'px' }); }
}
for (const img of document.images) { img.loading = 'eager'; }
await Promise.all([...document.images].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; setTimeout(r, 4000); })));
for (const img of document.images) if (!img.naturalWidth) out.push({ kind: 'broken picture', el: img.getAttribute('src'), detail: '' });
for (const a of document.querySelectorAll('a[href^="#"]')) if (a.getAttribute('href').length > 1 && !document.getElementById(a.getAttribute('href').slice(1))) out.push({ kind: 'dead anchor', el: a.getAttribute('href'), detail: '' });
// Contrast of text against the page colours (flat backgrounds only).
const lum = c => { const v = c.map(x => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
const cv = document.createElement('canvas').getContext('2d', { willReadFrequently: true }); const rgb = s => { cv.clearRect(0, 0, 1, 1); cv.fillStyle = '#000'; cv.fillStyle = s; cv.fillRect(0, 0, 1, 1); const d = cv.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
const bgOf = el => { for (let p = el; p; p = p.parentElement) { const c = rgb(getComputedStyle(p).backgroundColor); if (c.length >= 3 && (c[3] === undefined || c[3] > 0.9)) return c; if (getComputedStyle(p).backgroundImage !== 'none') return null; } return rgb(getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#0d0f24'); };
for (const el of document.querySelectorAll('p, li, a, span, h1, h2, h3, td, th, button, summary, small, code')) {
  if (!shown(el) || ![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
  const bg = bgOf(el), fg = rgb(getComputedStyle(el).color); if (!bg || fg.length < 3) continue;
  const a = lum(fg), b = lum(bg), ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  if (ratio < 4.5) out.push({ kind: 'low contrast', el: name(el), detail: ratio.toFixed(2) });
}
return out;`;

const found = {};
let cases = 0;
const note = (key, list) => { if (list.length) found[key] = list; };
for (const lang of langs) {
  for (const page of PAGES) {
    for (const [w, h] of SIZES) {
      const t = await tab(); cases++;
      await t.send('Runtime.enable'); await t.send('Log.enable'); await t.send('Page.enable');
      await t.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 768 });
      if (THEME) await t.send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('marcel.theme', ${JSON.stringify(THEME)}); } catch (e) {}` });
      await t.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/${lang}/${page}` });
      await t.run(`await new Promise(r => document.readyState === 'complete' ? r() : addEventListener('load', r)); await document.fonts.ready; document.querySelectorAll('.states, .play, .feat, .quick, .open, .doc-body section, .next').forEach(el => el.classList.add('in')); await new Promise(r => setTimeout(r, 1500));`);
      const key = `${lang}/${page} @${w}`;
      note(key, [...await t.run(CHECK), ...t.errors.map(e => ({ kind: 'page error', el: '', detail: e }))]);
      // Each menu, open.
      for (const m of ['lang', 'burger']) {
        const open = await t.run(`const d = document.querySelector('details.${m}'); if (!d || !d.querySelector('summary').getClientRects().length) return false; d.open = true; await new Promise(r => setTimeout(r, 200)); return true;`);
        if (open) { note(`${key} (menu ${m})`, (await t.run(CHECK)).filter(i => i.el.includes('menu') || i.kind === 'sideways scroll' || /data-lang|menu-list/.test(i.el) || i.kind === 'out of the page')); await t.run(`document.querySelector('details.${m}').open = false;`); }
      }
      if (SHOTS) {
        fs.mkdirSync(SHOTS, { recursive: true });
        const full = await t.run(`return document.documentElement.scrollHeight;`);
        await t.send('Emulation.setDeviceMetricsOverride', { width: w, height: Math.min(full, 12000), deviceScaleFactor: w > 2000 ? 0.5 : 1, mobile: w < 768 });
        await sleep(300);
        const { data } = await t.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 });
        fs.writeFileSync(path.join(SHOTS, `${lang}-${page.replace('.html', '')}-${w}.jpg`), Buffer.from(data, 'base64'));
      }
      await t.close();
    }
  }
}
const keys = Object.keys(found);
for (const k of keys) { console.log(k); for (const i of found[k].slice(0, 12)) console.log(`   ${i.kind}: ${i.el} ${i.detail}`); if (found[k].length > 12) console.log(`   … ${found[k].length - 12} more`); }
console.log(`${cases} cases, ${keys.length} with issues`);
process.exit(keys.length ? 1 : 0);
