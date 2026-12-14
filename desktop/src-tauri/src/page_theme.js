(css) => {
  // The colors of the deck for Chrome's bookmarks and history pages (see side_theme.css). Run as each page
  // of them starts, at the end of its load, and again when the colors change: the one sheet changes in place.
  const sheet = (window.__deckThemeSheet ??= new CSSStyleSheet());
  sheet.replaceSync(css);
  if (window.__deckThemed) return;
  window.__deckThemed = true;
  // The sheet goes last in the page and in each part of it (shadow roots), so that it wins over their own
  // styles. A part that sets its sheets later (Lit) keeps it: the setter adds it back at the end.
  const own = Object.getOwnPropertyDescriptor(ShadowRoot.prototype, 'adoptedStyleSheets');
  if (own?.set) {
    Object.defineProperty(ShadowRoot.prototype, 'adoptedStyleSheets', {
      configurable: true,
      enumerable: own.enumerable,
      get() { return own.get.call(this); },
      set(list) { own.set.call(this, [...[...list].filter(s => s !== sheet), sheet]); },
    });
  }
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = attach.call(this, init);
    try { root.adoptedStyleSheets = [...root.adoptedStyleSheets]; } catch {}
    return root;
  };
  const add = root => { if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets = [...root.adoptedStyleSheets.filter(s => s !== sheet), sheet]; };
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  const walk = root => { for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { add(el.shadowRoot); walk(el.shadowRoot); } };
  walk(document);
}
