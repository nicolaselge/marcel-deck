// Marcel Deck site: copy buttons, keyboard choice, menus, current section. No dependency, no tracking.
(() => {
  const root = document.documentElement;
  const store = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

  // Keyboard shown in the shortcuts: the visitor's system by default, their choice afterwards.
  const syncOs = () => document.querySelectorAll('[data-os-pick]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.osPick === root.dataset.os)));
  document.querySelectorAll('.os button[data-os]').forEach(b => {
    b.dataset.osPick = b.dataset.os; b.removeAttribute('data-os');
    b.addEventListener('click', () => { root.dataset.os = b.dataset.osPick; store('marcel.os', b.dataset.osPick); syncOs(); });
  });
  syncOs();

  // The language the visitor chose is kept for the next visit of the root page.
  document.querySelectorAll('a[data-lang]').forEach(a => a.addEventListener('click', () => store('marcel.lang', a.dataset.lang)));

  // Menus: one open at a time; a click outside or Escape closes them.
  const menus = [...document.querySelectorAll('details.menu')];
  const closeAll = except => menus.forEach(m => { if (m !== except) m.open = false; });
  menus.forEach(m => m.addEventListener('toggle', () => { if (m.open) closeAll(m); }));
  document.addEventListener('click', e => { if (!e.target.closest('details.menu')) closeAll(); });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    const open = menus.find(m => m.open);
    if (open) { open.open = false; open.querySelector('summary').focus(); }
  });

  // Copy buttons.
  const copy = async text => {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
    const t = document.createElement('textarea');
    t.value = text; t.setAttribute('readonly', ''); t.style.cssText = 'position:fixed;opacity:0';
    document.body.append(t); t.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch { /* no clipboard */ }
    t.remove(); return ok;
  };
  document.querySelectorAll('.copy').forEach(b => {
    const label = b.querySelector('span'), idle = label.textContent;
    let timer;
    b.addEventListener('click', async () => {
      if (!await copy(b.dataset.copy)) return;
      b.classList.add('ok'); label.textContent = b.dataset.done; label.setAttribute('role', 'status');
      clearTimeout(timer);
      timer = setTimeout(() => { b.classList.remove('ok'); label.textContent = idle; label.removeAttribute('role'); }, 1600);
    });
  });

  // ---------- Motion ----------
  const calm = matchMedia('(prefers-reduced-motion: reduce)');

  // Sections materialize when they come on screen. Without IntersectionObserver, show everything.
  const reveal = document.querySelectorAll('.states, .play, .feat, .quick, .open, .doc-body section, .next');
  if ('IntersectionObserver' in window) {
    const seen = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { e.target.classList.add('in'); seen.unobserve(e.target); } }), { rootMargin: '0px 0px -10% 0px', threshold: 0.05 });
    reveal.forEach(el => seen.observe(el));
  } else reveal.forEach(el => el.classList.add('in'));

  // The hero picture leans a little to the pointer, once its entrance is over.
  const hero = document.querySelector('.hero > .shot');
  if (hero) {
    hero.addEventListener('animationend', e => { if (e.animationName === 'launch') hero.classList.add('live'); });
    if (matchMedia('(hover: hover) and (pointer: fine)').matches) {
      let frame = 0;
      addEventListener('pointermove', e => {
        if (calm.matches || frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          const r = hero.getBoundingClientRect();
          if (r.bottom < 0 || r.top > innerHeight) return;
          const x = (e.clientX - (r.left + r.width / 2)) / innerWidth, y = (e.clientY - (r.top + r.height / 2)) / innerHeight;
          hero.style.setProperty('--ry', (x * 5).toFixed(2) + 'deg');
          hero.style.setProperty('--rx', (-y * 4).toFixed(2) + 'deg');
        });
      }, { passive: true });
      document.documentElement.addEventListener('pointerleave', () => { hero.style.setProperty('--rx', '0deg'); hero.style.setProperty('--ry', '0deg'); });
    }
  }

  // The sky of the deck: stars that drift and twinkle, and a shooting star now and then.
  const sky = document.getElementById('sky');
  if (sky && sky.getContext) {
    const ctx = sky.getContext('2d');
    let w = 0, h = 0, stars = [], raf = 0, last = 0, t = 0, shoot = null, nextShoot = 3;
    let mode = 'stars', col = { star: '#e7e9ff', accent: '#a68bff', accent2: '#67e4ff', bg: '#0d0f24' };
    const grid = () => {
      const hz = h * 0.6, cx = w / 2;
      const glow = ctx.createRadialGradient(cx, hz, 0, cx, hz, Math.max(w, h) * 0.5);
      glow.addColorStop(0, col.accent); glow.addColorStop(1, 'transparent');
      ctx.globalAlpha = 0.13; ctx.fillStyle = glow; ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = col.accent; ctx.lineWidth = 1;
      const N = 20, off = (t * 0.22) % 1;
      for (let i = 0; i < N; i++) { const z = (i + off) / N, y = hz + (h - hz) * z * z; ctx.globalAlpha = 0.03 + 0.22 * z; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
      const M = 18;
      for (let k = -M; k <= M; k++) { ctx.globalAlpha = 0.1; ctx.beginPath(); ctx.moveTo(cx + k * 10, hz); ctx.lineTo(cx + k * (w / M) * 1.2, h); ctx.stroke(); }
      const fade = ctx.createLinearGradient(0, hz - 1, 0, hz + (h - hz) * 0.4);
      fade.addColorStop(0, col.bg); fade.addColorStop(1, 'transparent');
      ctx.globalAlpha = 1; ctx.fillStyle = fade; ctx.fillRect(0, hz - 1, w, (h - hz) * 0.4 + 1);
    };
    const draw = dt => {
      ctx.clearRect(0, 0, w, h);
      if (mode !== 'stars' && mode !== 'grid') return;
      const maxY = mode === 'grid' ? h * 0.58 : h;
      for (const s of stars) {
        if (s.y > maxY) continue;
        s.x -= s.z * dt * 7;
        if (s.x < -2) { s.x = w + 2; s.y = Math.random() * maxY; }
        ctx.globalAlpha = (0.2 + 0.6 * s.z) * (0.55 + 0.45 * Math.sin(t * 1.3 + s.p));
        ctx.fillStyle = s.z > 0.82 ? col.accent2 : col.star;
        const r = s.z * 1.6; ctx.fillRect(s.x, s.y, r, r);
      }
      if (mode === 'grid') { grid(); ctx.globalAlpha = 1; return; }
      if (dt) {
        nextShoot -= dt;
        if (nextShoot <= 0 && !shoot) { shoot = { x: w * (0.35 + Math.random() * 0.6), y: Math.random() * h * 0.35, vx: -(520 + Math.random() * 300), vy: 170 + Math.random() * 120, life: 1 }; nextShoot = 7 + Math.random() * 10; }
        if (shoot) {
          shoot.x += shoot.vx * dt; shoot.y += shoot.vy * dt; shoot.life -= dt * 1.2;
          const tx = shoot.x - shoot.vx * 0.14, ty = shoot.y - shoot.vy * 0.14;
          const g = ctx.createLinearGradient(shoot.x, shoot.y, tx, ty); g.addColorStop(0, col.accent); g.addColorStop(1, 'transparent');
          ctx.globalAlpha = Math.max(shoot.life, 0); ctx.strokeStyle = g; ctx.lineWidth = 1.6;
          ctx.beginPath(); ctx.moveTo(shoot.x, shoot.y); ctx.lineTo(tx, ty); ctx.stroke();
          if (shoot.life <= 0) shoot = null;
        }
      }
      ctx.globalAlpha = 1;
    };
    const resize = () => {
      const dpr = Math.min(devicePixelRatio || 1, 2);
      w = innerWidth; h = innerHeight; sky.width = w * dpr; sky.height = h * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      stars = Array.from({ length: Math.min(900, Math.round(w * h / 6500)) }, () => ({ x: Math.random() * w, y: Math.random() * h, z: Math.random() * 0.85 + 0.15, p: Math.random() * 6.28 }));
      draw(0);
    };
    const loop = now => {
      raf = requestAnimationFrame(loop);
      if (now - last < 33) return;
      const dt = Math.min((now - last) / 1000, 0.1); last = now; t += dt; draw(dt);
    };
    const start = () => {
      cancelAnimationFrame(raf); raf = 0;
      if (calm.matches || document.hidden || (mode !== 'stars' && mode !== 'grid')) { draw(0); return; }
      last = performance.now(); raf = requestAnimationFrame(loop);
    };
    let timer;
    addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(() => { resize(); start(); }, 150); });
    document.addEventListener('visibilitychange', start);
    calm.addEventListener('change', start);
    // The sky follows the theme: its colours, and stars, a grid, or nothing.
    const paint = () => {
      const css = getComputedStyle(root), v = k => css.getPropertyValue('--' + k).trim();
      mode = root.dataset.amb || 'stars';
      col = { star: v('text'), accent: v('accent'), accent2: v('accent2'), bg: v('bg') };
      start();
    };
    addEventListener('marcel:theme', paint);
    resize(); paint();
  }

  // ---------- Try it: themes and sounds of the app ----------
  const THEMES = window.MARCEL_THEMES || {};
  const themeButtons = [...document.querySelectorAll('[data-theme-pick]')];
  const applyTheme = name => {
    const th = THEMES[name]; if (!th) return;
    root.dataset.theme = name; root.dataset.amb = th.amb;
    for (const k of Object.keys(th.v)) name === 'nebula' ? root.style.removeProperty('--' + k) : root.style.setProperty('--' + k, th.v[k]);
    root.style.colorScheme = th.dark ? 'dark' : 'light';
    themeButtons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.themePick === name)));
    dispatchEvent(new Event('marcel:theme'));
  };
  themeButtons.forEach(b => {
    b.setAttribute('aria-pressed', String(b.dataset.themePick === (root.dataset.theme || 'nebula')));
    b.addEventListener('click', () => {
      const name = b.dataset.themePick;
      if (name === root.dataset.theme) return;
      store('marcel.theme', name);
      const r = b.getBoundingClientRect();
      root.style.setProperty('--vt-x', (r.left + r.width / 2) + 'px'); root.style.setProperty('--vt-y', (r.top + r.height / 2) + 'px');
      if (document.startViewTransition && !calm.matches) {
        root.classList.add('theming');
        document.startViewTransition(() => applyTheme(name)).finished.finally(() => root.classList.remove('theming'));
      } else applyTheme(name);
      chime('switch');
    });
  });

  // Sounds: the same synthesis as the app (WebAudio, no file). A pack schedules short voices.
  const PACKS = {
    cristal(kind, p) {
      const notes = kind === 'waiting' ? [660, 880] : kind === 'error' ? [330, 247] : kind === 'switch' ? [392, 587, 784] : [523, 659, 784];
      notes.forEach((f, i) => p.tone({ f, at: i * 0.1, d: 0.5, g: kind === 'switch' ? 0.5 : 0.8 }));
    },
    orbite(kind, p) {
      const bell = (f, at, g = 0.8, d = 0.62) => p.tone({ f, at, d, g, fm: { ratio: 1.4, depth: 2.2 } });
      if (kind === 'waiting') { bell(659, 0); bell(880, 0.14); }
      else if (kind === 'done') { bell(523, 0); bell(784, 0.08, 0.7); bell(1047, 0.16, 0.55, 0.55); }
      else if (kind === 'error') { p.tone({ f: 220, at: 0, d: 0.55, g: 0.9, fm: { ratio: 2, depth: 1.4 } }); p.tone({ f: 165, at: 0.14, d: 0.55, g: 0.8, fm: { ratio: 2, depth: 1.2 } }); }
      else [1175, 1568, 2093].forEach((f, i) => bell(f, i * 0.06, 0.35, 0.45));
    },
    bulle(kind, p) {
      const pop = (f, at, up = 1.6, g = 0.9) => p.tone({ f, to: f * up, glide: 0.06, at, a: 0.004, d: 0.14, g });
      if (kind === 'waiting') { pop(520, 0); pop(700, 0.13); }
      else if (kind === 'done') { pop(440, 0); pop(587, 0.09); pop(880, 0.18); }
      else if (kind === 'error') { p.tone({ f: 320, to: 160, glide: 0.22, at: 0, a: 0.005, d: 0.26, g: 0.9 }); p.tone({ f: 240, to: 120, glide: 0.22, at: 0.16, a: 0.005, d: 0.28, g: 0.8 }); }
      else { p.noise({ at: 0, d: 0.36, from: 600, to: 2600, g: 0.5 }); [523, 698, 932].forEach((f, i) => pop(f, 0.08 + i * 0.06, 1.5, 0.45)); }
    },
    neon(kind, p) {
      const syn = (f, at, d = 0.4, g = 0.42) => { p.tone({ f, at, d, g, type: 'sawtooth', lp: [3200, 500] }); p.tone({ f: f * 1.006, at, d, g: g * 0.6, type: 'sawtooth', lp: [3200, 500] }); };
      if (kind === 'waiting') { syn(440, 0); syn(659, 0.14); }
      else if (kind === 'done') [523, 659, 784, 1047].forEach((f, i) => syn(f, i * 0.07, 0.36, 0.36));
      else if (kind === 'error') { p.tone({ f: 165, at: 0, d: 0.5, g: 0.55, type: 'sawtooth', lp: [1200, 200] }); p.tone({ f: 131, at: 0.16, d: 0.5, g: 0.5, type: 'sawtooth', lp: [1000, 180] }); }
      else { p.noise({ at: 0, d: 0.42, from: 400, to: 3200, g: 0.55 }); p.tone({ f: 330, to: 990, glide: 0.25, at: 0.04, d: 0.36, g: 0.28, type: 'sawtooth', lp: [2400, 600] }); }
    },
    pulse(kind, p) {
      const blip = (f, at, d = 0.14, g = 0.38) => p.tone({ f, at, a: 0.003, d, g, type: 'square', lp: [2600, 1800] });
      if (kind === 'waiting') { blip(784, 0); blip(1175, 0.12); }
      else if (kind === 'done') [523, 659, 784, 1047].forEach((f, i) => blip(f, i * 0.06, i === 3 ? 0.3 : 0.12));
      else if (kind === 'error') { blip(392, 0, 0.16, 0.42); p.tone({ f: 294, to: 147, glide: 0.25, at: 0.13, a: 0.003, d: 0.3, g: 0.4, type: 'square', lp: [1600, 900] }); }
      else p.tone({ f: 400, to: 1200, glide: 0.14, at: 0, a: 0.004, d: 0.2, g: 0.32, type: 'square', lp: [2600, 1800] });
    },
    sourd(kind, p) {
      const mallet = (f, at, g = 1, d = 0.55) => { p.tone({ f, at, a: 0.006, d, g: g * 0.8, lp: [1800, 900] }); p.tone({ f: f * 4, at, a: 0.003, d: 0.08, g: g * 0.2, lp: [1800, 900] }); };
      if (kind === 'waiting') { mallet(392, 0); mallet(523, 0.15); }
      else if (kind === 'done') { mallet(262, 0); mallet(392, 0.1); mallet(523, 0.2, 0.9); }
      else if (kind === 'error') { mallet(147, 0, 1, 0.6); mallet(110, 0.16, 1, 0.6); }
      else [330, 392, 494].forEach((f, i) => mallet(f, i * 0.07, 0.6, 0.4));
    },
    bois(kind, p) {
      // Wood block: a short triangle, a dry upper partial and a tick of noise for the stick.
      const knock = (f, at, g = 1) => { p.tone({ f, at, a: 0.002, d: 0.2, g: g * 0.9, type: 'triangle', lp: [2600, 700] }); p.tone({ f: f * 2.76, at, a: 0.002, d: 0.05, g: g * 0.3 }); p.noise({ at, d: 0.03, from: 3200, to: 1400, g: g * 0.35 }); };
      if (kind === 'waiting') { knock(587, 0); knock(784, 0.13); }
      else if (kind === 'done') { knock(392, 0); knock(523, 0.09); knock(659, 0.18); knock(784, 0.27, 0.8); }
      else if (kind === 'error') { knock(196, 0); knock(185, 0.12); knock(147, 0.24); }
      else [523, 659, 587].forEach((f, i) => knock(f, i * 0.06, 0.6));
    },
    verre(kind, p) {
      // A wet finger on a glass: high, thin, long.
      const ring = (f, at, g = 0.5, d = 0.7) => { p.tone({ f, at, a: 0.02, d, g, fm: { ratio: 3.5, depth: 0.25 } }); p.tone({ f: f * 2.01, at, a: 0.03, d: d * 0.6, g: g * 0.18 }); };
      if (kind === 'waiting') { ring(1319, 0); ring(1760, 0.16, 0.42); }
      else if (kind === 'done') { ring(1047, 0); ring(1568, 0.1, 0.42); ring(2093, 0.2, 0.34); }
      else if (kind === 'error') { ring(831, 0, 0.5, 0.6); ring(784, 0.05, 0.5, 0.6); }
      else [1568, 2093, 2637].forEach((f, i) => ring(f, i * 0.05, 0.26, 0.45));
    },
    retro(kind, p) {
      // Old console: bare square waves, very fast arpeggios, a triangle for the bass.
      const bit = (f, at, d = 0.06, g = 0.3) => p.tone({ f, at, a: 0.001, d, g, type: 'square' });
      const arp = (notes, at, gap = 0.035, g = 0.3) => notes.forEach((f, i) => bit(f, at + i * gap, i === notes.length - 1 ? 0.16 : 0.05, g));
      if (kind === 'waiting') { arp([659, 988], 0, 0.07); arp([659, 988], 0.22, 0.07, 0.22); }
      else if (kind === 'done') { arp([523, 659, 784, 1047, 1319], 0); p.tone({ f: 131, at: 0, a: 0.002, d: 0.3, g: 0.5, type: 'triangle' }); }
      else if (kind === 'error') { p.tone({ f: 220, to: 55, glide: 0.3, at: 0, a: 0.001, d: 0.34, g: 0.34, type: 'square' }); p.noise({ at: 0.02, d: 0.2, from: 900, to: 200, g: 0.4 }); }
      else arp([392, 523, 784], 0, 0.03, 0.24);
    },
    piano(kind, p) {
      // Felt piano: a triangle body, its octave, and a detuned twin for the width of a string pair.
      const key = (f, at, g = 0.8, d = 0.72) => { p.tone({ f, at, a: 0.005, d, g: g * 0.75, type: 'triangle', lp: [3200, 600] }); p.tone({ f: f * 1.004, at, a: 0.005, d: d * 0.9, g: g * 0.35, lp: [2400, 500] }); p.tone({ f: f * 2, at, a: 0.004, d: d * 0.35, g: g * 0.14 }); };
      if (kind === 'waiting') { key(440, 0); key(659, 0.16, 0.7); }
      else if (kind === 'done') { key(262, 0, 0.7); key(330, 0.02, 0.6); key(392, 0.04, 0.6); key(523, 0.2, 0.75); }
      else if (kind === 'error') { key(208, 0, 0.8); key(196, 0.02, 0.8); key(147, 0.2, 0.8); }
      else { key(392, 0, 0.5, 0.45); key(587, 0.08, 0.5, 0.45); }
    },
    cloche(kind, p) {
      // Singing bowl: three partials that are not harmonics, slow attack, long tail.
      const bowl = (f, at, g = 0.7, d = 0.78) => { p.tone({ f, at, a: 0.02, d, g }); p.tone({ f: f * 2.4, at, a: 0.015, d: d * 0.7, g: g * 0.3 }); p.tone({ f: f * 5.4, at, a: 0.008, d: d * 0.3, g: g * 0.1 }); };
      if (kind === 'waiting') { bowl(440, 0); bowl(554, 0.2, 0.5, 0.58); }
      else if (kind === 'done') { bowl(294, 0); bowl(440, 0.12, 0.55, 0.66); }
      else if (kind === 'error') { bowl(196, 0, 0.8); bowl(207, 0.03, 0.6); }
      else bowl(587, 0, 0.4, 0.5);
    },
    clavier(kind, p) {
      // Mechanical keys: a click of noise and the low thud of the key that lands. Almost no melody.
      const tap = (at, g = 1, low = 170) => { p.noise({ at, d: 0.035, from: 4200, to: 1600, g: g * 0.9 }); p.tone({ f: low, to: low * 0.55, glide: 0.04, at: at + 0.004, a: 0.002, d: 0.07, g: g * 0.7, lp: [900, 300] }); };
      if (kind === 'waiting') { tap(0); tap(0.11, 0.8, 190); }
      else if (kind === 'done') { tap(0, 0.7); tap(0.07, 0.7, 185); tap(0.14, 0.8, 200); tap(0.3, 1, 120); }
      else if (kind === 'error') { tap(0, 1, 110); tap(0.06, 1, 100); tap(0.12, 1, 90); }
      else { tap(0, 0.6, 200); tap(0.05, 0.5, 230); }
    },
  };
  const LEN = 0.8, PEAK = 0.12 * 0.6;   // every node stops within LEN seconds; peak gain of one voice
  let audio, noiseBuf, pack = 'cristal';
  try { pack = localStorage.getItem('marcel.pack') || pack; } catch { /* private mode */ }
  if (!PACKS[pack]) pack = 'cristal';
  function chime(kind, name = pack) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx || !PACKS[name]) return;
    try {
      audio ||= new Ctx();
      if (audio.state === 'suspended') audio.resume();
      const t0 = audio.currentTime + 0.02, end = t0 + LEN, out = audio.createGain();
      out.connect(audio.destination);
      const env = (g, at, a, d, level) => { g.gain.setValueAtTime(0, at); g.gain.linearRampToValueAtTime(level, at + a); g.gain.exponentialRampToValueAtTime(0.0001, Math.min(at + d, end - 0.01)); };
      PACKS[name](kind, {
        tone({ f, to, glide = 0.1, at = 0, a = 0.012, d = 0.5, g = 1, type = 'sine', fm, lp }) {
          const t = t0 + at, stop = Math.min(t + d + 0.03, end), osc = audio.createOscillator(), amp = audio.createGain();
          osc.type = type; osc.frequency.setValueAtTime(f, t);
          if (to) osc.frequency.exponentialRampToValueAtTime(to, Math.min(t + glide, stop));
          env(amp, t, a, d, PEAK * Math.min(1, g));
          if (fm) {
            const mod = audio.createOscillator(), depth = audio.createGain();
            mod.frequency.value = f * fm.ratio;
            depth.gain.setValueAtTime(f * fm.depth, t); depth.gain.exponentialRampToValueAtTime(f * 0.05, Math.min(t + d * 0.7, stop));
            mod.connect(depth).connect(osc.frequency); mod.start(t); mod.stop(stop);
          }
          let node = osc;
          if (lp) { const flt = audio.createBiquadFilter(); flt.type = 'lowpass'; flt.Q.value = 0.7; flt.frequency.setValueAtTime(lp[0], t); flt.frequency.exponentialRampToValueAtTime(lp[1], Math.min(t + d, end)); osc.connect(flt); node = flt; }
          node.connect(amp).connect(out); osc.start(t); osc.stop(stop);
        },
        noise({ at = 0, d = 0.4, from = 500, to = 2500, g = 0.5 }) {
          if (!noiseBuf) { noiseBuf = audio.createBuffer(1, audio.sampleRate * LEN, audio.sampleRate); const ch = noiseBuf.getChannelData(0); for (let i = 0; i < ch.length; i++) ch[i] = Math.random() * 2 - 1; }
          const t = t0 + at, stop = Math.min(t + d + 0.03, end), src = audio.createBufferSource(), bp = audio.createBiquadFilter(), amp = audio.createGain();
          src.buffer = noiseBuf; bp.type = 'bandpass'; bp.Q.value = 1.2;
          bp.frequency.setValueAtTime(from, t); bp.frequency.exponentialRampToValueAtTime(to, stop);
          amp.gain.setValueAtTime(0, t); amp.gain.linearRampToValueAtTime(PEAK * Math.min(1, g), t + d * 0.45); amp.gain.exponentialRampToValueAtTime(0.0001, Math.min(t + d, end - 0.01));
          src.connect(bp).connect(amp).connect(out); src.start(t); src.stop(stop);
        },
      });
    } catch { /* no sound on this browser */ }
  }
  const packButtons = [...document.querySelectorAll('[data-pack]')];
  const markPack = () => packButtons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.pack === pack)));
  packButtons.forEach(b => b.addEventListener('click', () => {
    pack = b.dataset.pack; store('marcel.pack', pack); markPack(); chime('done');
    b.classList.remove('playing'); void b.offsetWidth; b.classList.add('playing');
  }));
  markPack();

  // The demo pane takes the state of the event, then goes back to work.
  const demo = document.querySelector('.demo');
  if (demo) {
    const status = demo.querySelector('.demo-st');
    let back;
    const set = s => { demo.dataset.s = s; status.textContent = demo.dataset[s]; };
    demo.querySelectorAll('[data-ev]').forEach(b => b.addEventListener('click', () => {
      const ev = b.dataset.ev;
      chime(ev); clearTimeout(back);
      demo.classList.remove('warp');
      if (ev === 'switch') { set('run'); void demo.offsetWidth; demo.classList.add('warp'); return; }
      set('run'); void demo.offsetWidth;   // restarts the animation when the same event comes twice
      set(ev === 'waiting' ? 'wait' : ev === 'error' ? 'err' : 'done');
      back = setTimeout(() => set('run'), ev === 'waiting' ? 5000 : 3200);
    }));
  }

  // Table of contents: mark the section on screen.
  const links = [...document.querySelectorAll('.toc a')];
  if (links.length && 'IntersectionObserver' in window) {
    const byId = new Map(links.map(a => [a.getAttribute('href').slice(1), a]));
    const seen = new Set();
    const mark = () => {
      const first = [...byId.keys()].find(id => seen.has(id));
      links.forEach(a => a.classList.toggle('on', a === byId.get(first)));
    };
    const io = new IntersectionObserver(es => { es.forEach(e => e.isIntersecting ? seen.add(e.target.id) : seen.delete(e.target.id)); mark(); }, { rootMargin: '-15% 0px -55% 0px' });
    byId.forEach((a, id) => { const s = document.getElementById(id); if (s) io.observe(s); });
  }
})();
