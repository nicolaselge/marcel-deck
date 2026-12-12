// Start-up page of the desktop app: asks the native side where the start is, and shows it.
// When the server is ready the native side loads the deck in this window, and this page goes away.
(() => {
  const invoke = window.__TAURI__?.core?.invoke;
  const $ = id => document.getElementById(id);
  const page = $('page');
  let shown = '';

  function paint(st) {
    const s = st.strings || {};
    document.documentElement.lang = s.lang || 'en';
    // Repaint only on a change: the buttons keep the focus between two polls.
    const key = JSON.stringify([st.phase, st.detail, st.port, st.mode]);
    if (key === shown) return;
    shown = key;
    page.dataset.phase = st.phase;
    const failed = st.phase === 'failed', locked = st.phase === 'locked';
    $('title').textContent = failed ? (st.after_start ? s.stopped_title : s.failed_title) : locked ? s.locked_title : 'Marcel Deck';
    const mode = { native: s.mode_native, desktop: s.mode_desktop }[st.mode] || st.mode || '';
    $('text').textContent = locked ? `${s.locked_text.replace('{mode}', mode)} ${s.locked_hint}` : failed ? '' : s.starting;
    $('details').hidden = !failed;
    if (failed) {
      $('hint').textContent = s.failed_hint;
      $('log').textContent = st.detail || '—';
      $('log').scrollTop = $('log').scrollHeight;
      $('logfile').textContent = `${s.log_file} ${st.log}`;
    }
    $('actions').hidden = !(failed || locked);
    const primary = $('primary'), retry = $('retry'), quit = $('quit');
    const again = () => invoke('startup_retry').then(poll);
    // Failed: "Try again" is the main action. Already runs: "Open the one that runs" is, and "Try again"
    // serves after the user stopped the other one. Port 0: the other one is still starting, nothing to open yet.
    primary.textContent = failed ? s.retry : s.open_existing;
    primary.onclick = failed ? again : () => invoke('startup_open_existing').catch(() => {});
    primary.hidden = locked && !st.port;
    retry.textContent = s.retry; retry.onclick = again; retry.hidden = !locked;
    quit.textContent = s.quit; quit.onclick = () => invoke('app_quit');
    if (failed || locked) (primary.hidden ? retry : primary).focus();
  }

  // Ready, yet still here a second later: the load of the deck came while this page was loading. Ask again.
  let readySince = 0;
  async function poll() {
    let st;
    try { st = await invoke('startup_state'); } catch { return; /* the native side is not ready yet */ }
    paint(st);
    if (st.phase !== 'ready') { readySince = 0; return; }
    if (!readySince) readySince = Date.now();
    else if (Date.now() - readySince > 1000) { readySince = Date.now(); invoke('startup_open_ready').catch(() => {}); }
  }
  if (!invoke) { $('text').textContent = 'This page belongs to the Marcel Deck app.'; return; }
  poll();
  setInterval(poll, 300);
})();
