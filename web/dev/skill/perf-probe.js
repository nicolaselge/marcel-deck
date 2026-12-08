// Performance probe: long tasks, layout shifts (CLS), long animation frames, FPS estimate,
// costly animations and a few static checks (external fonts, eager images, canvases).
// Pure ES module, no dependency, no DOM access at load time.
//
//   const { perfProbe } = await import('/path/to/perf-probe.js');
//   const report = await perfProbe(async () => { /* drive a scenario */ }, { duration: 3000 });
//
// Or by hand: const p = startPerfProbe(); …interact… ; p.stop();
// Measure with the tab visible: a hidden tab throttles requestAnimationFrame.

const COMPOSITOR = new Set(['transform', 'opacity', 'translate', 'scale', 'rotate', 'filter', 'offset', 'offsetDistance', 'offset-distance']);
const KEYFRAME_META = new Set(['offset', 'computedOffset', 'easing', 'composite']);

function label(node) {
  if (!node || !node.tagName) return '';
  const id = node.id ? '#' + node.id : '';
  const cls = typeof node.className === 'string' ? node.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).map(c => '.' + c).join('') : '';
  return node.tagName.toLowerCase() + id + cls;
}

export function startPerfProbe({ fps = true, longTaskMs = 50 } = {}) {
  const t0 = performance.now();
  const longTasks = [], shifts = [], frames = [], loafs = [];
  const observers = [];
  const observe = (type, onEntry) => {
    try {
      const o = new PerformanceObserver(list => list.getEntries().forEach(onEntry));
      o.observe({ type, buffered: false });
      observers.push(o);
      return true;
    } catch { return false; }
  };
  const supported = {
    longtask: observe('longtask', e => longTasks.push(Math.round(e.duration))),
    layoutShift: observe('layout-shift', e => {
      if (e.hadRecentInput) return;
      shifts.push({ value: e.value, sources: (e.sources || []).map(s => label(s.node)).filter(Boolean).slice(0, 3) });
    }),
    longAnimationFrame: observe('long-animation-frame', e => loafs.push({
      duration: Math.round(e.duration),
      blocking: Math.round(e.blockingDuration || 0),
      scripts: (e.scripts || []).slice(0, 2).map(s => `${s.invoker || ''} ${(s.sourceURL || '').split('/').pop()}:${s.sourceCharPosition ?? ''}`.trim()),
    })),
  };
  let raf = 0, last = 0, running = true;
  const tick = t => {
    if (!running) return;
    if (last) frames.push(t - last);
    last = t;
    raf = requestAnimationFrame(tick);
  };
  if (fps) raf = requestAnimationFrame(tick);

  return {
    stop() {
      running = false;
      cancelAnimationFrame(raf);
      observers.forEach(o => o.disconnect());
      const duration = performance.now() - t0;
      return buildReport({ duration, longTasks, shifts, frames, loafs, supported, longTaskMs, hidden: document.hidden });
    },
  };
}

export async function perfProbe(scenario, { duration = 0, ...opts } = {}) {
  const p = startPerfProbe(opts);
  if (typeof scenario === 'function') await scenario();
  if (duration) await new Promise(r => setTimeout(r, duration));
  return p.stop();
}

// Running animations on properties the compositor cannot handle alone, and infinite ones under reduced motion.
export function animationAudit() {
  const out = [];
  if (typeof document.getAnimations !== 'function') return out;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  for (const a of document.getAnimations()) {
    if (a.playState !== 'running') continue;
    const target = a.effect?.target;
    const props = new Set();
    try { for (const k of a.effect.getKeyframes()) for (const p of Object.keys(k)) if (!KEYFRAME_META.has(p)) props.add(p); } catch { /* ignore */ }
    if (a.transitionProperty) props.add(a.transitionProperty);
    const costly = [...props].filter(p => !COMPOSITOR.has(p));
    const name = a.animationName || a.transitionProperty || a.id || 'animation';
    if (costly.length) out.push({ severity: 'warning', kind: 'costly animation', el: label(target), detail: `${name} animates ${costly.join(', ')} (prefer transform/opacity)` });
    const infinite = a.effect?.getComputedTiming?.().iterations === Infinity;
    if (infinite && reduce) out.push({ severity: 'error', kind: 'reduced motion ignored', el: label(target), detail: `${name} loops forever despite prefers-reduced-motion` });
  }
  return out;
}

// Static checks that do not need a measurement window.
export function staticPerfChecks() {
  const out = [];
  const resources = performance.getEntriesByType ? performance.getEntriesByType('resource') : [];
  const external = resources.filter(r => /fonts\.googleapis|fonts\.gstatic|use\.typekit|cdnjs|unpkg|jsdelivr|fontawesome|kit\.fontawesome/.test(r.name));
  for (const r of external) out.push({ severity: 'warning', kind: 'external resource', el: '', detail: `${r.name.slice(0, 90)}: self-host fonts and icons` });
  if (document.fonts) {
    const byFamily = {};
    document.fonts.forEach(f => { if (f.status === 'loaded') (byFamily[f.family] ||= new Set()).add(`${f.weight} ${f.style}`); });
    for (const [family, set] of Object.entries(byFamily)) if (set.size > 4) out.push({ severity: 'warning', kind: 'too many font weights', el: '', detail: `${family}: ${set.size} variants loaded (${[...set].join(', ')})` });
  }
  const below = [...document.images].filter(img => img.getBoundingClientRect().top > innerHeight * 1.5 && img.loading !== 'lazy');
  if (below.length) out.push({ severity: 'warning', kind: 'image not lazy-loaded', el: label(below[0]), detail: `${below.length} image(s) far below the fold without loading="lazy"` });
  const canvases = [...document.querySelectorAll('canvas')].filter(c => c.getClientRects().length);
  if (canvases.length) out.push({ severity: 'info', kind: 'canvas', el: label(canvases[0]), detail: `${canvases.length} visible canvas(es): check the ~30 fps cap, pausing in a hidden tab and pausing under reduced motion` });
  const heavy = resources.filter(r => (r.transferSize || 0) > 500 * 1024);
  for (const r of heavy) out.push({ severity: 'warning', kind: 'heavy resource', el: '', detail: `${r.name.split('/').pop().slice(0, 60)}: ${Math.round(r.transferSize / 1024)} KB` });
  return out;
}

function buildReport({ duration, longTasks, shifts, frames, loafs, supported, longTaskMs, hidden }) {
  const cls = shifts.reduce((s, x) => s + x.value, 0);
  const n = frames.length;
  const avgFps = n ? 1000 / (frames.reduce((s, f) => s + f, 0) / n) : null;
  // Worst one-second window.
  let worstFps = null;
  if (n) {
    let start = 0, sum = 0;
    for (let i = 0; i < n; i++) {
      sum += frames[i];
      while (sum > 1000 && start < i) { sum -= frames[start++]; }
      if (sum >= 900) { const f = (i - start + 1) / (sum / 1000); worstFps = worstFps === null ? f : Math.min(worstFps, f); }
    }
    if (worstFps === null) worstFps = avgFps;
  }
  const jank = frames.filter(f => f > 50).length;
  const report = {
    durationMs: Math.round(duration),
    hidden,
    supported,
    longTasks: { count: longTasks.length, totalMs: longTasks.reduce((s, x) => s + x, 0), maxMs: longTasks.length ? Math.max(...longTasks) : 0 },
    longAnimationFrames: { count: loafs.length, worst: [...loafs].sort((a, b) => b.duration - a.duration).slice(0, 3) },
    cls: +cls.toFixed(3),
    shiftSources: [...new Set(shifts.flatMap(s => s.sources))].slice(0, 6),
    fps: n ? { avg: Math.round(avgFps), worst: Math.round(worstFps), frames: n, jankFrames: jank } : null,
    findings: [],
  };
  const f = report.findings;
  if (hidden) f.push({ severity: 'warning', kind: 'invalid measurement', el: '', detail: 'tab hidden during the measurement: FPS and tasks are skewed' });
  if (report.longTasks.maxMs >= 200) f.push({ severity: 'error', kind: 'long task', el: '', detail: `${report.longTasks.maxMs} ms in one block (> 200 ms blocks clicks)` });
  else if (report.longTasks.count) f.push({ severity: 'warning', kind: 'long tasks', el: '', detail: `${report.longTasks.count} task(s) > ${longTaskMs} ms, total ${report.longTasks.totalMs} ms` });
  if (cls > 0.1) f.push({ severity: 'error', kind: 'layout shift', el: report.shiftSources.join(', '), detail: `CLS ${report.cls} > 0.1` });
  else if (cls > 0.02) f.push({ severity: 'warning', kind: 'layout shift', el: report.shiftSources.join(', '), detail: `CLS ${report.cls}` });
  if (report.fps && !hidden) {
    if (report.fps.worst < 30) f.push({ severity: 'error', kind: 'jank', el: '', detail: `worst second at ${report.fps.worst} fps, ${jank} frame(s) > 50 ms` });
    else if (report.fps.avg < 50 || jank > 2) f.push({ severity: 'warning', kind: 'jank', el: '', detail: `${report.fps.avg} fps on average, ${jank} frame(s) > 50 ms` });
  }
  f.push(...animationAudit(), ...staticPerfChecks());
  return report;
}
