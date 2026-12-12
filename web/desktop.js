// Marcel Deck — bridge to the desktop app. Does nothing in a browser (development mode).
// The window of the desktop app has no usable Notification API, drops links that ask for a new window, and has
// no system folder chooser: the native side does these. It also holds the pages of the built-in browser.
// Loaded before app.js (classic script), so the hooks exist when the interface starts.
(() => {
  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke !== 'function') return;

  // What the app answers: { version, os, schemes, browser }. `schemes` lists the link types the app accepts to open;
  // `browser` says that the app holds the built-in browser (macOS). `ready` resolves when the answer is here.
  const desktop = window.__MARCEL_DESKTOP__ = { version: '', os: '', schemes: [] };
  desktop.ready = invoke('desktop_hello').then(info => { Object.assign(desktop, info); }).catch(() => {});

  // ---------- Links: the system browser, or the code editor ----------

  /** Opens a web or editor link outside the app. The native side refuses every other kind of link. */
  const open = url => invoke('desktop_open', { url: String(url) }).catch(e => { console.warn('Marcel Deck:', e); throw e; });
  // A refused link (a scheme outside the app's list) is said to the user: app.js shows the message.
  window.__MARCEL_OPEN__ = url => open(url).catch(() => {
    window.dispatchEvent(new CustomEvent('marcel:open-refused', { detail: { scheme: String(url).split(':')[0] } }));
  });   // used by external.js

  function onLinkClick(e) {
    if (e.defaultPrevented || e.button > 1) return;
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (!a || a.hasAttribute('download')) return;
    let url; try { url = new URL(a.getAttribute('href'), location.href); } catch { return; }
    // Links of the interface itself stay in the window, unless they ask for a new one.
    const leaves = a.target === '_blank' || e.button === 1 || url.origin !== location.origin;
    if (!leaves || url.protocol === 'blob:' || url.protocol === 'javascript:') return;
    e.preventDefault();
    window.__MARCEL_OPEN__(url.href);
  }
  document.addEventListener('click', onLinkClick);
  document.addEventListener('auxclick', onLinkClick);
  window.open = url => { if (url) window.__MARCEL_OPEN__(new URL(url, location.href).href); return null; };

  // ---------- Notifications ----------

  // Same shape as the browser API, for the parts app.js uses.
  function DesktopNotification(title, options = {}) {
    this.onclick = null;   // the system gives no click back: the tray icon or the Dock opens the window
    invoke('desktop_notify', { title: String(title), body: options.body ? String(options.body) : null }).catch(e => console.warn('Marcel Deck:', e));
  }
  DesktopNotification.prototype.close = () => {};
  DesktopNotification.permission = 'granted';
  DesktopNotification.requestPermission = () => Promise.resolve('granted');
  window.Notification = DesktopNotification;
  // app.js asks "is the deck in the background?" before it notifies. Here the native side decides: it shows
  // the notification only when the window is closed (the app is behind its tray icon), minimized or not in front.
  // The web engines do not report this in the same way (`document.hidden`, `document.hasFocus()`).
  window.__MARCEL_BACKGROUND__ = () => true;

  // ---------- Updates ----------

  // Used by update.js. The app checks the signature of what it downloads; the interface only asks and shows.
  window.__MARCEL_UPDATE__ = {
    check: () => invoke('desktop_update_check'),
    install: () => invoke('desktop_update_install'),
    status: () => invoke('desktop_update_status'),
  };

  // ---------- Built-in browser ----------

  // Used by browser.js. The pages are native Chromium tabs of the app; the interface names them and gives them a room.
  // The app tells their life with 'marcel:browser' events (see desktop/src-tauri/src/browser.rs).
  const quiet = (cmd, args) => { invoke(cmd, args).catch(e => console.warn('Marcel Deck:', e)); };
  window.__MARCEL_BROWSER__ = {
    /** Shows the tab `tab` over `room` ([x, y, width, height], CSS pixels) and its developer tools over `tools`; `url` opens it when it has no page.
     *  `org`: the organization of the tab, whose Chromium profile it uses. No tab: no page on show. */
    place: (tab, room, url, tools, org) => quiet('desktop_browser_place', { tab: tab || null, org: org || null, room: room || null, url: url || null, tools: tools || null }),
    close: tab => quiet('desktop_browser_close', { tab }),
    /** Developer tools of a tab: 'open' or 'close'. Their room comes with `place` (`tools`). */
    devtools: (action, tab) => quiet('desktop_browser_devtools', { action, tab: tab || null }),
    tabs: () => quiet('desktop_browser_tabs'),
    /** The theme of the browser: `dark` mode and the colors of the organization `org` ({ deck: "#rrggbb", … }); its profile takes them. */
    theme: (dark, colors, org) => quiet('desktop_browser_theme', { org: org || null, dark: !!dark, colors: colors || {} }),
  };

  // ---------- Projects folder: the system's folder chooser ----------

  /** Resolves with the chosen folder, or null when the user cancels. */
  window.__MARCEL_PICK_FOLDER__ = start => invoke('desktop_pick_folder', { start: start || null });

  // ---------- Attached files: real paths ----------

  // The system's file chooser gives the paths of the files; the message names them with @ (app.js).
  window.__MARCEL_PICK_FILES__ = () => invoke('desktop_pick_files');
  // Files dropped on the window come from the native side with their paths ('marcel:drop-paths' events, see lib.rs):
  // app.js then ignores the browser's own drop of files, so a file is never added twice.
  window.__MARCEL_NATIVE_DROP__ = true;
})();
