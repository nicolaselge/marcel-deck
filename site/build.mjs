// Builds the static site of Marcel Deck: one folder per language, no dependency.
//   node site/build.mjs            writes site/dist
// The texts are in site/content/<lang>.json. French (fr.json) is the source; a text missing in a
// language falls back to English, then to French.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(ROOT, 'dist');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'site.config.json'), 'utf8'));

// Same languages as the app (web/i18n.js).
const LANGS = [
  { id: 'en', name: 'English', tag: 'en' }, { id: 'fr', name: 'Français', tag: 'fr' },
  { id: 'es', name: 'Español', tag: 'es' }, { id: 'de', name: 'Deutsch', tag: 'de' },
  { id: 'it', name: 'Italiano', tag: 'it' }, { id: 'pt', name: 'Português', tag: 'pt-BR' },
  { id: 'nl', name: 'Nederlands', tag: 'nl' }, { id: 'ja', name: '日本語', tag: 'ja' },
  { id: 'zh', name: '中文', tag: 'zh-CN' }, { id: 'ko', name: '한국어', tag: 'ko' },
];
const PAGES = [
  { id: 'home', file: 'index.html' }, { id: 'install', file: 'install.html' },
  { id: 'config', file: 'configuration.html' }, { id: 'usage', file: 'usage.html' },
  { id: 'privacy', file: 'privacy.html', foot: true },   // linked from the footer, not from the menu
];
const SHOT = { w: 2880, h: 1800 };

// The twelve themes of the app (web/app.js, THEMES) and its twelve sound styles (SOUND_PACKS).
// The colours of the texts are a little stronger than in the app (a page of text needs AA everywhere), and a theme
// whose background the site does not draw takes the closest one (stars, grid, dots, none). The home
// page lets the visitor try them. `name` is the French label: the key of the app's own translations.
const THEMES = {
  nebula: { name: 'Nébuleuse', dark: true, amb: 'stars', v: { bg: '#0d0f24', deck: '#151936', deck2: '#1b2045', sunken: '#0a0c1f', line: '#272c56', line2: '#363c70', text: '#e7e9ff', muted: '#a3a8d1', accent: '#a68bff', accent2: '#67e4ff', 'on-accent': '#140e33', run: '#67e4ff', wait: '#ffc56b', done: '#5ff0b4', err: '#ff6f92' } },
  aurora: { name: 'Aurore', dark: true, amb: 'stars', v: { bg: '#061619', deck: '#0c2226', deck2: '#112c31', sunken: '#071a1d', line: '#1b3d41', line2: '#285257', text: '#e3fbf6', muted: '#93c0b8', accent: '#3ee6c1', accent2: '#7aa7ff', 'on-accent': '#042019', run: '#7aa7ff', wait: '#ffd166', done: '#9cf27a', err: '#ff6b81' } },
  synthwave: { name: 'Synthwave', dark: true, amb: 'grid', v: { bg: '#12081f', deck: '#1b0f2e', deck2: '#24143b', sunken: '#0f0719', line: '#36204f', line2: '#4a2d69', text: '#fbeaff', muted: '#c09bd4', accent: '#ff4fd8', accent2: '#4fd1ff', 'on-accent': '#2a0322', run: '#4fd1ff', wait: '#ffd24f', done: '#5cf2b0', err: '#ff5e7e' } },
  magma: { name: 'Magma', dark: true, amb: 'dots', v: { bg: '#170b0c', deck: '#22100f', deck2: '#2c1513', sunken: '#140808', line: '#43211d', line2: '#5a2d27', text: '#ffece6', muted: '#c9a096', accent: '#ff7a45', accent2: '#ffcc66', 'on-accent': '#2a0c02', run: '#ffb04a', wait: '#f5e663', done: '#7ee8a2', err: '#ff5c7a' } },
  graphite: { name: 'Graphite', dark: true, amb: 'none', v: { bg: '#0f1113', deck: '#171a1d', deck2: '#1e2226', sunken: '#0c0e10', line: '#2a2f34', line2: '#3a4046', text: '#eceef0', muted: '#a3acb4', accent: '#c8d3dd', accent2: '#8fd3ff', 'on-accent': '#111417', run: '#8fd3ff', wait: '#ffcc66', done: '#6fe3a8', err: '#ff6b7a' } },
  porcelain: { name: 'Porcelaine', dark: false, amb: 'dots', v: { bg: '#eceef6', deck: '#ffffff', deck2: '#f6f7fc', sunken: '#f0f1f8', line: '#dcdff0', line2: '#c5c9e0', text: '#191b33', muted: '#555a7a', accent: '#5b4bff', accent2: '#087f99', 'on-accent': '#ffffff', run: '#087f99', wait: '#a86a00', done: '#0b7d51', err: '#c9254c' } },
  abyss: { name: 'Abysse', dark: true, amb: 'stars', v: { bg: '#04101c', deck: '#0a1b2b', deck2: '#0f2436', sunken: '#051320', line: '#17344a', line2: '#224863', text: '#e2f4ff', muted: '#9bbdd2', accent: '#2fd6d0', accent2: '#7dffa8', 'on-accent': '#02201f', run: '#4fb8ff', wait: '#ffcf6b', done: '#7dffa8', err: '#ff6b88' } },
  forest: { name: 'Forêt', dark: true, amb: 'dots', v: { bg: '#0b130e', deck: '#121d16', deck2: '#17251c', sunken: '#09100b', line: '#24382a', line2: '#324c3a', text: '#ecf5e8', muted: '#a9bdab', accent: '#8fd16a', accent2: '#f0b24a', 'on-accent': '#11210a', run: '#7fd0c0', wait: '#f0b24a', done: '#8fe38a', err: '#ff7566' } },
  midnight: { name: 'Minuit', dark: true, amb: 'stars', v: { bg: '#000000', deck: '#0a0a0c', deck2: '#111114', sunken: '#000000', line: '#222228', line2: '#33333c', text: '#f4f6fa', muted: '#a9afbb', accent: '#4d8dff', accent2: '#e8eefc', 'on-accent': '#00112e', run: '#4d8dff', wait: '#ffc857', done: '#5fe3a1', err: '#ff5d73' } },
  sand: { name: 'Sable', dark: false, amb: 'dots', v: { bg: '#f3ece0', deck: '#fffdf8', deck2: '#faf5ea', sunken: '#f1e9da', line: '#e4d8c2', line2: '#d1c2a6', text: '#2b2118', muted: '#5f503d', accent: '#a23d19', accent2: '#775200', 'on-accent': '#ffffff', run: '#15627a', wait: '#855700', done: '#1f6e45', err: '#b02637' } },
  mint: { name: 'Menthe', dark: false, amb: 'dots', v: { bg: '#e9f4f0', deck: '#ffffff', deck2: '#f4faf8', sunken: '#ecf5f2', line: '#d5e6e0', line2: '#bcd4cc', text: '#10302a', muted: '#415e57', accent: '#066652', accent2: '#096382', 'on-accent': '#ffffff', run: '#096382', wait: '#855900', done: '#0f7340', err: '#b82647' } },
  lavender: { name: 'Lavande', dark: false, amb: 'none', v: { bg: '#f0edf7', deck: '#ffffff', deck2: '#f8f6fc', sunken: '#f1eef8', line: '#e0daee', line2: '#cbc2df', text: '#241b3a', muted: '#564c70', accent: '#6732cc', accent2: '#a82a6c', 'on-accent': '#ffffff', run: '#2b62b0', wait: '#875600', done: '#0c7551', err: '#ba2245' } },
};
const PACKS = { cristal: ['Cristal', [3, 6, 9, 6, 4, 7, 3]], orbite: ['Orbite', [8, 5, 7, 3, 6, 2, 4]], bulle: ['Bulle', [2, 7, 3, 8, 2, 6, 2]], neon: ['Néon', [5, 9, 6, 9, 5, 8, 4]], pulse: ['Pulse', [6, 6, 2, 6, 6, 2, 6]], sourd: ['Sourd', [9, 7, 5, 4, 3, 2, 2]],
  bois: ['Bois', [8, 3, 7, 2, 6, 3, 5]], verre: ['Verre', [2, 4, 3, 6, 4, 8, 5]], retro: ['Rétro', [7, 2, 7, 2, 9, 2, 9]], piano: ['Piano', [9, 6, 5, 7, 4, 3, 2]], cloche: ['Cloche', [9, 8, 7, 6, 5, 4, 3]], clavier: ['Clavier', [5, 2, 6, 2, 5, 2, 7]] };
const EVENTS = { waiting: 'Session en attente', done: 'Session terminée', error: 'Une session a échoué', switch: "Arrivée dans l'organisation" };

// A label of the app, in a language: read from web/lang/<lang>.js, so the site uses the same words.
const glossFiles = {};
function gloss(lang, fr) {
  if (lang === 'fr') return fr;
  glossFiles[lang] ??= fs.readFileSync(path.join(ROOT, '..', 'web', 'lang', `${lang}.js`), 'utf8');
  const m = glossFiles[lang].match(new RegExp('^\\s*' + JSON.stringify(fr).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':\\s*("(?:[^"\\\\]|\\\\.)*")', 'm'));
  return m ? JSON.parse(m[1]) : lang === 'en' ? fr : gloss('en', fr);
}

const readContent = id => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'content', `${id}.json`), 'utf8')); } catch { return null; } };
// Deep merge: `over` wins, `base` fills what is missing. Lists are taken whole.
const merge = (base, over) => {
  if (over === undefined || over === null) return base;
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over;
  const out = { ...base };
  for (const k of Object.keys(over)) out[k] = merge(base[k], over[k]);
  return out;
};
const FR = readContent('fr');
const EN = merge(FR, readContent('en'));

// ---------- Desktop app installers ----------
// The download buttons point at the files of the latest published release. The build asks GitHub once (no token, public
// data). Without an answer (no network, no release yet, SITE_OFFLINE=1) every button opens the release page instead.
const RELEASES = `${cfg.repo}/releases/latest`;
const INSTALLERS = [
  // From 0.14.2 one universal .dmg serves every Mac; older releases have one per processor.
  { id: 'macUniversal', os: 'mac', match: /universal\.dmg$/i },
  { id: 'macArm', os: 'mac', match: /aarch64\.dmg$/i }, { id: 'macIntel', os: 'mac', match: /(x64|x86_64)\.dmg$/i },
  { id: 'winExe', os: 'win', match: /setup\.exe$/i },
  { id: 'deb', os: 'linux', match: /\.deb$/i }, { id: 'rpm', os: 'linux', match: /\.rpm$/i },
];
async function latestRelease() {
  if (process.env.SITE_OFFLINE && !process.env.SITE_RELEASE_JSON) return null;
  try {
    // SITE_RELEASE_JSON: a file with the answer of the API, to build and test the page without a published release.
    let j;
    if (process.env.SITE_RELEASE_JSON) j = JSON.parse(fs.readFileSync(process.env.SITE_RELEASE_JSON, 'utf8'));
    else {
      const r = await fetch(`https://api.github.com/repos/${new URL(cfg.repo).pathname.slice(1)}/releases/latest`, { headers: { accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return null;
      j = await r.json();
    }
    const files = {};
    for (const i of INSTALLERS) { const a = (j.assets || []).find(a => i.match.test(a.name)); if (a) files[i.id] = { url: a.browser_download_url, size: a.size }; }
    return Object.keys(files).length ? { version: String(j.tag_name || '').replace(/^v/, ''), files } : null;
  } catch { return null; }
}
const release = await latestRelease();

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- Keys ----------
// A shortcut is written [[mod+K]] in the texts. Both keyboards are in the page; the style sheet
// shows the one of the visitor's system (see the script in <head>).
const MAC = { mod: ['⌘', 'Command'], ctrl: ['⌃', 'Control'], alt: ['⌥', 'Option'], shift: ['⇧', 'Shift'], enter: ['↩', 'Return'], esc: ['esc', 'Escape'] };
function keys(combo, names) {
  // "mod+shift+1|alt+mod+1": the first combination for Windows and Linux, the second for the Mac.
  if (combo.includes('|')) {
    const [pc, mac] = combo.split('|');
    return keys(pc, names).replace(/<span class="keys k-mac"[\s\S]*$/, '') + keys(mac, names).replace(/^<span class="keys k-pc"[\s\S]*?<\/span>(?=<span class="keys k-mac")/, '');
  }
  const parts = combo.split('+');
  const pc = parts.map(k => { const id = k.toLowerCase(); const cap = id === 'mod' ? names.ctrl : names[id] || (k.length === 1 ? k.toUpperCase() : k); return [cap, cap]; });
  const mac = parts.map(k => MAC[k.toLowerCase()] || [k.length === 1 ? k.toUpperCase() : k, k]);
  const caps = (list, cls) => `<span class="keys ${cls}" role="img" aria-label="${esc(list.map(k => k[1]).join(' + '))}">${list.map(k => `<kbd aria-hidden="true">${esc(k[0])}</kbd>`).join('')}</span>`;
  return caps(pc, 'k-pc') + caps(mac, 'k-mac');
}

// Inline text: `code`, **bold**, [links](https://…), [[keys]] and {repo}-style values from site.config.json.
function inline(text, c) {
  return esc(String(text).replace(/\{repo\}/g, cfg.repo))
    .replace(/`([^`]+)`/g, (m, x) => `<code>${x}</code>`)
    .replace(/\*\*([^*]+)\*\*/g, (m, x) => `<strong>${x}</strong>`)
    .replace(/\[([^[\]]+)\]\((https:\/\/[^)\s"]+)\)/g, (m, x, url) => `<a href="${url}">${x}</a>`)
    .replace(/\[\[([^\]]+)\]\]/g, (m, x) => keys(x, c.site.keys));
}

// ---------- Blocks of a documentation page ----------
function codeBlock(code, c) {
  const text = String(code).replace(/\{repo\}/g, cfg.repo);
  return `<div class="code"><pre tabindex="0"><code>${esc(text)}</code></pre><button type="button" class="copy" data-copy="${esc(text)}" data-done="${esc(c.site.copied)}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6.5A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 6.5 16H8"/></svg><span>${esc(c.site.copy)}</span></button></div>`;
}
const shot = (name, alt, lang, eager = false) =>
  `<figure class="shot"><div class="shot-bar" aria-hidden="true"><i></i><i></i><i></i></div><img src="../assets/img/${lang}/${name}.webp" width="${SHOT.w}" height="${SHOT.h}" alt="${esc(alt)}"${eager ? ' fetchpriority="high"' : ' loading="lazy" decoding="async"'}></figure>`;

function block(b, c, lang) {
  if (b.p) return `<p>${inline(b.p, c)}</p>`;
  if (b.h) return `<h3>${inline(b.h, c)}</h3>`;
  if (b.ul) return `<ul>${b.ul.map(x => `<li>${inline(x, c)}</li>`).join('')}</ul>`;
  if (b.ol) return `<ol>${b.ol.map(x => `<li>${inline(x, c)}</li>`).join('')}</ol>`;
  if (b.code) return codeBlock(b.code, c);
  if (b.note) return `<p class="note"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.6v.2"/></svg><span>${inline(b.note, c)}</span></p>`;
  if (b.shot) return shot(b.shot, b.alt, lang);
  if (b.oskeys) return osToggle(c);
  if (b.downloads) return downloads(c);
  if (b.table) return `<div class="table"><table><thead><tr>${b.table.head.map(x => `<th scope="col">${inline(x, c)}</th>`).join('')}</tr></thead><tbody>${b.table.rows.map(r => `<tr>${r.map((x, i) => i ? `<td>${inline(x, c)}</td>` : `<th scope="row">${inline(x, c)}</th>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  return '';
}
const osToggle = c => `<div class="os" role="group" aria-label="${esc(c.site.keyboard.label)}"><span class="os-l">${esc(c.site.keyboard.label)}</span><div class="seg"><button type="button" data-os="mac" aria-pressed="false">${esc(c.site.keyboard.mac)}</button><button type="button" data-os="pc" aria-pressed="false">${esc(c.site.keyboard.pc)}</button></div></div>`;

// The installers of the desktop app, one card per system. The card of the visitor's system comes first (data-dl on <html>).
const OS_ICON = {
  mac: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.500" width="18" height="12" rx="2"/><path d="M9 20h6M12 16.500V20"/></svg>',
  win: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.200 11 5v6.500H4zM13 4.700 20 3.500v8h-7zM4 13.500h7V20l-7-1.200zM13 13.500h7v8L13 20.300z"/></svg>',
  linux: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.500"/><path d="m7.500 9.500 3 2.500-3 2.500M12.500 15h4"/></svg>',
};
const DOWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7.500 11 12 15.500 16.500 11M5 19.500h14"/></svg>';
function downloads(c) {
  const d = c.site.download;
  const mb = n => `${Math.round(n / 1048576)} ${d.mb}`;
  const card = os => {
    // The universal .dmg when the release has it, else the two of an older release.
    const universal = !!release?.files.macUniversal;
    const links = INSTALLERS.filter(i => i.os === os && (i.id === 'macUniversal' ? universal : !(universal && i.os === 'mac'))).map((i, n) => {
      const f = release?.files[i.id];
      return `<a class="btn ${n ? 'ghost' : 'accent'}" href="${esc(f ? f.url : RELEASES)}"${f ? ' download' : ''}>${DOWN}<span>${esc(d[i.id])}</span>${f ? `<small>${esc(mb(f.size))}</small>` : ''}</a>`;
    }).join('');
    return `<li class="dl-card" data-dl="${os}"><div class="dl-h">${OS_ICON[os]}<h3>${esc(d[os])}</h3><span class="dl-yours">${esc(d.yours)}</span></div><p>${inline(d[os + 'Need'], c)}</p><div class="dl-links">${links}</div></li>`;
  };
  return `<div class="dl"><ul class="dl-list">${['mac', 'win', 'linux'].map(card).join('')}</ul><p class="dl-meta">${release ? `<span>${esc(d.version.replace('{v}', release.version))}</span>` : ''}<a href="${RELEASES}">${esc(d.all)}</a></p></div>`;
}

// ---------- Page parts ----------
const LOGO = `<svg class="logo" viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#a68bff"/><stop offset="1" stop-color="#67e4ff"/></linearGradient></defs><ellipse cx="16" cy="16" rx="14" ry="5.6" fill="none" stroke="url(#lg)" stroke-width="1.6" transform="rotate(-28 16 16)"/><circle cx="16" cy="16" r="4.6" fill="url(#lg)"/></svg>`;
const ICON = {
  globe: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.6 3.8 5.6 3.8 9S14.600 18.400 12 21c-2.600-2.600-3.800-5.600-3.800-9S9.400 5.600 12 3z"/></svg>',
  caret: '<svg class="caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>',
  menu: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.500 4.500 4.500L19 7.500"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  code: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 7-5 5 5 5M16 7l5 5-5 5"/></svg>',
};

function head(c, lang, page, title, description) {
  const L = LANGS.find(l => l.id === lang);
  const url = (l, p) => `${cfg.url}/${l}/${p.file === 'index.html' ? '' : p.file}`;
  return `<!DOCTYPE html>
<html lang="${L.tag}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0d0f24">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${url(lang, page)}">
${LANGS.map(l => `<link rel="alternate" hreflang="${l.tag}" href="${url(l.id, page)}">`).join('\n')}
<link rel="alternate" hreflang="x-default" href="${url('en', page)}">
<meta property="og:type" content="website">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:image" content="${cfg.url}/assets/img/${lang}/main.webp">
<link rel="icon" href="../assets/favicon.svg" type="image/svg+xml">
<link rel="preload" href="../assets/fonts/instrument-sans-latin-400-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="../assets/site.css">
<script>(function(){var d=document.documentElement,o=null;try{o=localStorage.getItem('marcel.os')}catch(e){}if(o!=='mac'&&o!=='pc'){var p=String((navigator.userAgentData&&navigator.userAgentData.platform)||navigator.platform||navigator.userAgent||'').toLowerCase();o=/mac|iphone|ipad|ipod/.test(p)?'mac':'pc'}d.setAttribute('data-os',o);var u=String(navigator.userAgent||'').toLowerCase();d.setAttribute('data-dl',/android|iphone|ipad|ipod/.test(u)?'none':/mac/.test(u)?'mac':/win/.test(u)?'win':/linux|x11|cros/.test(u)?'linux':'none');d.className='js';var T=window.MARCEL_THEMES=${JSON.stringify(Object.fromEntries(Object.entries(THEMES).map(([k, t]) => [k, { dark: t.dark, amb: t.amb, v: t.v }])))},h=null;try{h=localStorage.getItem('marcel.theme')}catch(e){}if(!T[h])h='nebula';d.setAttribute('data-theme',h);d.setAttribute('data-amb',T[h].amb);if(h!=='nebula'){for(var k in T[h].v)d.style.setProperty('--'+k,T[h].v[k]);d.style.colorScheme=T[h].dark?'dark':'light'}})()</script>
</head>`;
}

function header(c, lang, page) {
  const nav = PAGES.filter(p => !p.foot).map(p => `<a href="${p.file === 'index.html' ? './' : p.file}"${p.id === page.id ? ' aria-current="page"' : ''}>${esc(c.site.nav[p.id])}</a>`).join('');
  const langs = LANGS.map(l => `<a href="../${l.id}/${page.file === 'index.html' ? '' : page.file}" lang="${l.tag}" hreflang="${l.tag}" data-lang="${l.id}"${l.id === lang ? ' aria-current="true"' : ''}><span>${l.name}</span>${l.id === lang ? ICON.check : ''}</a>`).join('');
  return `<body class="page-${page.id}">
<canvas id="sky" aria-hidden="true"></canvas>
<a class="skip" href="#main">${esc(c.site.skip)}</a>
<header class="top">
  <div class="top-in">
    <a class="brand" href="./">${LOGO}<span>Marcel Deck</span></a>
    <nav class="nav" aria-label="${esc(c.site.menu)}">${nav}</nav>
    <div class="top-end">
      <details class="menu lang">
        <summary aria-label="${esc(c.site.language)}">${ICON.globe}<span>${LANGS.find(l => l.id === lang).name}</span>${ICON.caret}</summary>
        <div class="menu-list">${langs}</div>
      </details>
      <a class="btn ghost src" href="${cfg.repo}">${ICON.code}<span>${esc(c.site.nav.github)}</span></a>
      <details class="menu burger">
        <summary aria-label="${esc(c.site.menu)}">${ICON.menu}</summary>
        <div class="menu-list">${nav}<a href="${cfg.repo}">${esc(c.site.nav.github)}</a></div>
      </details>
    </div>
  </div>
</header>`;
}

const footer = c => `<footer class="foot">
  <div class="foot-in">
    <div class="foot-brand">${LOGO}<span>Marcel Deck</span></div>
    <p>${esc(c.site.footer.license)} ${esc(c.site.footer.local)} <a href="privacy.html">${esc(c.site.nav.privacy)}</a></p>
    <p class="small">${esc(c.site.footer.independent)}</p>
  </div>
</footer>
<script src="../assets/site.js" defer></script>
</body>
</html>
`;

// ---------- Home ----------
function home(c, lang) {
  const h = c.home;
  const shots = { orgs: 'theme', git: 'git', stats: 'stats', cerebro: 'cerebro' };
  const states = h.states.items.map(s => `<li class="state" data-s="${s.state}"><div class="pane" aria-hidden="true"><span class="orb"></span><i></i><i></i><i></i></div><h3>${inline(s.name, c)}</h3><p>${inline(s.text, c)}</p></li>`).join('');
  let withShot = 0;
  const feats = h.features.map(f => `<section class="feat${shots[f.id] ? ' has-shot' + (withShot++ % 2 ? ' flip' : '') : ''}" id="${f.id}">
    <div class="feat-text"><h2>${inline(f.title, c)}</h2><p>${inline(f.text, c)}</p><ul class="ticks">${f.points.map(p => `<li>${ICON.check}<span>${inline(p, c)}</span></li>`).join('')}</ul></div>
    ${shots[f.id] ? shot(shots[f.id], f.shotAlt, lang) : ''}
  </section>`).join('\n');
  return `<main id="main">
<section class="hero">
  <div class="hero-text">
    <h1>${inline(h.hero.headline, c)}</h1>
    <p class="lead">${inline(h.hero.lead, c)}</p>
    <div class="cta"><a class="btn accent" href="#download">${DOWN}<span>${esc(h.hero.install)}</span></a><a class="btn ghost" href="${cfg.repo}">${ICON.code}<span>${esc(h.hero.source)}</span></a></div>
  </div>
  ${shot('main', h.hero.shotAlt, lang, true)}
</section>
<section class="quick" id="download">
  <h2>${inline(h.download.title, c)}</h2>
  <p>${inline(h.download.text, c)}</p>
  ${downloads(c)}
  <a class="more" href="install.html#desktop"><span>${esc(h.download.guide)}</span>${ICON.arrow}</a>
</section>
<section class="states">
  <h2>${inline(h.states.title, c)}</h2>
  <ul class="state-list">${states}</ul>
  <p class="jump">${inline(h.states.jump, c)}</p>
</section>
${play(c, lang)}
${feats}
<section class="open">
  <h2>${inline(h.open.title, c)}</h2>
  <ul class="open-list">${h.open.items.map(i => `<li><h3>${inline(i.name, c)}</h3><p>${inline(i.text, c)}</p></li>`).join('')}</ul>
</section>
</main>`;
}

// The visitor tries the themes and the sounds of the app.
function play(c, lang) {
  const g = fr => esc(gloss(lang, fr)), st = c.home.states.items, listen = name => esc(gloss(lang, 'Écouter : {name}').replace('{name}', name));
  const speaker = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.500v5h3.500L12 18.500v-13L7.500 9.500H4zM15.500 9a4 4 0 0 1 0 6M18 6.500a7.500 7.500 0 0 1 0 11"/></svg>';
  const themes = Object.entries(THEMES).map(([k, t]) => `<button type="button" class="chip" data-theme-pick="${k}" aria-pressed="false" style="--sw-bg:${t.v.bg};--sw-a:${t.v.accent};--sw-b:${t.v.accent2}"><i class="sw"></i><span>${g(t.name)}</span></button>`).join('');
  const packs = Object.entries(PACKS).map(([k, [name, bars]]) => `<button type="button" class="chip" data-pack="${k}" aria-pressed="false" aria-label="${listen(gloss(lang, name))}"><span class="bars" aria-hidden="true">${bars.map(b => `<i style="--h:${b}"></i>`).join('')}</span><span>${g(name)}</span></button>`).join('');
  const events = Object.entries(EVENTS).map(([k, fr]) => `<button type="button" class="ev" data-ev="${k}">${speaker}<span>${g(fr)}</span></button>`).join('');
  return `<section class="play" id="play">
  <div class="play-text">
    <h2>${inline(c.home.play.title, c)}</h2>
    <p>${inline(c.home.play.text, c)}</p>
    <div class="pick" role="group" aria-labelledby="pick-theme"><h3 id="pick-theme">${g('Thème')}</h3><div class="chips">${themes}</div></div>
    <div class="pick" role="group" aria-labelledby="pick-sound"><h3 id="pick-sound">${g('Style de son')}</h3><div class="chips">${packs}</div></div>
    <p class="play-note">${inline(c.home.play.note, c)}</p>
  </div>
  <div class="demo" data-s="run" data-run="${esc(st[0].name)}" data-wait="${esc(st[1].name)}" data-done="${esc(st[2].name)}" data-err="${g('Une session a échoué')}">
    <div class="demo-pane">
      <div class="demo-h"><span class="orb"></span><b>api-service</b><span class="demo-st" role="status">${esc(st[0].name)}</span></div>
      <div class="demo-b" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
    </div>
    <div class="events">${events}</div>
  </div>
</section>`;
}

// ---------- Documentation page ----------
function doc(c, lang, page) {
  const d = c[page.id];
  const i = PAGES.findIndex(p => p.id === page.id);
  const next = page.foot || PAGES[i + 1]?.foot ? null : PAGES[i + 1];
  return `<div class="doc">
<nav class="toc" aria-label="${esc(c.site.onThisPage)}"><h2>${esc(c.site.onThisPage)}</h2><ul>${d.sections.map(s => `<li><a href="#${s.id}">${inline(s.title, c)}</a></li>`).join('')}</ul></nav>
<main id="main" class="doc-body">
  <h1>${inline(d.title, c)}</h1>
  <p class="lead">${inline(d.lead, c)}</p>
  ${d.sections.map(s => `<section id="${s.id}"><h2><a href="#${s.id}">${inline(s.title, c)}</a></h2>${s.blocks.map(b => block(b, c, lang)).join('\n')}</section>`).join('\n')}
  ${next ? `<a class="next" href="${next.file}"><small>${esc(c.site.next)}</small><span>${esc(c.site.nav[next.id])}${ICON.arrow}</span></a>` : ''}
</main>
</div>`;
}

// ---------- Write ----------
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
fs.cpSync(path.join(ROOT, 'assets'), path.join(OUT, 'assets'), { recursive: true });
fs.writeFileSync(path.join(OUT, '.nojekyll'), '');

let count = 0;
for (const L of LANGS) {
  const c = L.id === 'fr' ? FR : merge(EN, readContent(L.id));
  fs.mkdirSync(path.join(OUT, L.id), { recursive: true });
  for (const page of PAGES) {
    const title = page.id === 'home' ? c.home.title : `${c[page.id].title} | Marcel Deck`;
    const description = page.id === 'home' ? c.site.description : c[page.id].lead;
    const body = page.id === 'home' ? home(c, L.id) : doc(c, L.id, page);
    fs.writeFileSync(path.join(OUT, L.id, page.file), head(c, L.id, page, title, description) + '\n' + header(c, L.id, page) + '\n' + body + '\n' + footer(c));
    count++;
  }
}

// The root page sends the visitor to their language: the one they chose before, else the browser's.
fs.writeFileSync(path.join(OUT, 'index.html'), `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Marcel Deck</title>
<meta name="description" content="${esc(EN.site.description)}">
<link rel="canonical" href="${cfg.url}/en/">
<link rel="icon" href="assets/favicon.svg" type="image/svg+xml">
<script>(function(){var ok=${JSON.stringify(LANGS.map(l => l.id))},l=null;try{l=localStorage.getItem('marcel.lang')}catch(e){}if(ok.indexOf(l)<0){l=null;var n=navigator.languages||[navigator.language||''];for(var i=0;i<n.length&&!l;i++){var s=String(n[i]).toLowerCase().slice(0,2);if(ok.indexOf(s)>=0)l=s}}location.replace((l||'en')+'/')})()</script>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0f24;color:#e7e9ff;font:16px/1.6 system-ui,sans-serif}a{color:#a68bff}ul{list-style:none;padding:0;display:flex;flex-wrap:wrap;gap:8px 16px;justify-content:center;max-width:420px}</style>
</head>
<body>
<noscript><ul>${LANGS.map(l => `<li><a href="${l.id}/" lang="${l.tag}">${l.name}</a></li>`).join('')}</ul></noscript>
</body>
</html>
`);
console.log(`${count} pages in ${LANGS.length} languages -> ${path.relative(process.cwd(), OUT) || OUT}`);
