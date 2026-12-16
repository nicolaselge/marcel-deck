// Marcel Deck — bridge to the desktop app. Does nothing in a browser (development mode).
// The window of the desktop app has no usable Notification API, drops links that ask for a new window, and has
// no system folder chooser: the native side does these. It also holds the pages of the built-in browser.
// Loaded before app.js (classic script), so the hooks exist when the interface starts.
(() => {
  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke !== 'function') return;

  // What the app answers: { version, os, schemes, browser, lang }. `schemes` lists the link types the app accepts to open;
  // `browser` says that the app holds the built-in browser (macOS); `lang` is the language the user picked, or null.
  // `ready` resolves when the answer is here.
  const desktop = window.__MARCEL_DESKTOP__ = { version: '', os: '', schemes: [], lang: null };
  desktop.ready = invoke('desktop_hello').then(info => { Object.assign(desktop, info); }).catch(() => {});
  // Saves the language the user picked (web/i18n.js): the page storage is lost at each launch, and the built-in
  // browser shows Chromium's own texts (menus, dialogs, its pages) in this language from the next launch.
  desktop.setLang = lang => invoke('desktop_lang', { lang: String(lang) }).catch(() => {});
  // Linux: GTK keeps the keyboard on its own window, so a click in a field would show the caret but typing would
  // go nowhere. Each click asks the app to hand the keyboard to the page (nothing happens if it has it already).
  if (/Linux/.test(navigator.userAgent)) {
    addEventListener('pointerdown', () => { invoke('desktop_focus_page').catch(() => {}); }, true);
  }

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
     *  `org`: the organization of the tab, whose Chromium profile it uses. No tab: no page on show.
     *  `focus`: true, the user chose the tab, its page takes the keyboard; false, the keyboard stays in the deck (the user moves along
     *  the tabs); null, no change. `side`: the room of the side panel, when it shows. `current`: the tab of the view, even an empty one. */
    place: (tab, room, url, tools, org, focus, side, current) => quiet('desktop_browser_place', { tab: tab || null, org: org || null, room: room || null, url: url || null, tools: tools || null, focus: typeof focus === 'boolean' ? focus : null, side: side || null, current: current || null }),
    /** The side panel of the view of `base` (organization `org`): it shows `url`, or closes when `url` is null.
     *  `focus`: the user opened it, it takes the keyboard. */
    side: (base, org, url, focus) => quiet('desktop_browser_side', { base, org: org || null, url: url || null, focus: !!focus }),
    /** Resolves with the extensions of the profile of `org` that have a side panel: [{ id, name, path, icon }]. */
    sidePanels: (org, lang) => invoke('desktop_browser_side_panels', { org, lang: lang || null }).catch(() => []),
    close: tab => quiet('desktop_browser_close', { tab }),
    /** The tab closed last in the view of the tab `tab` opens again (Cmd+Shift+T out of a page). */
    reopen: (tab, urls, at) => quiet('desktop_browser_reopen', { tab, urls: urls ?? null, at: at ?? null }),
    /** A tab closed before its page was back: `url` is kept for Cmd+Shift+T. */
    remember: (tab, url) => quiet('desktop_browser_remember', { tab, url }),
    /** The tabs of `base` (numbers) that wait for their page: a new page never takes their place. */
    held: (base, tabs) => quiet('desktop_browser_held', { base, tabs }),
    bar: (base, org) => quiet('desktop_browser_bar', { base, org: org || null }),
    answer: (id, ok, text) => quiet('desktop_browser_answer', { id, ok: !!ok, text: text ?? null }),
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
