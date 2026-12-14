(() => {
  // Run once per page: the app runs it at the end of each load.
  if (window.__deckSideFit) return;
  window.__deckSideFit = true;
  // Chrome's history and bookmarks pages are made for a tab: in a narrow side panel, their lists keep a
  // width of their own (550 and 256 + 300 px) and run out of sight. Each part gets a style that lets it narrow.
  const NARROW = '@media (max-width: 599px)';
  const fit = {
    'history-list': `.history-cards { min-width: 0 !important; }`,
    'history-item': `${NARROW} {
      #date-accessed, #date-accessed * { white-space: normal !important; }
      #item-container { height: auto !important; min-height: 52px; padding-block: 6px; box-sizing: border-box; }
      #timeAccessed { min-width: 0 !important; width: auto !important; flex: 0 0 auto; margin-inline-end: 12px; }
      #title-and-domain { flex-direction: column; align-items: stretch; justify-content: center; min-width: 0; }
      #link { max-width: 100%; min-width: 0; }
      #domain { margin-inline-start: 32px; overflow: hidden; text-overflow: ellipsis; }
    }`,
    'bookmarks-app': `${NARROW} {
      #main-container { flex-direction: column; }
      #sidebar { align-self: stretch; width: auto !important; min-width: 0 !important; max-width: none !important; max-height: 38%; flex: 0 0 auto; border-bottom: 1px solid var(--cr-separator-color, rgba(128,128,128,.3)); }
      #sidebar-folders { padding-inline-end: 12px; }
      #splitter { display: none !important; }
      bookmarks-list { align-self: stretch; flex: 1 1 0; min-height: 0; width: auto !important; }
    }`,
    'bookmarks-list': `#list, #promoCard { min-width: 0 !important; }
      .centered-message, #message { white-space: normal !important; text-align: center; padding-inline: 16px; box-sizing: border-box; min-width: 0; }`,
  };
  const done = new WeakSet();
  const apply = () => {
    let left = 0;
    const walk = root => {
      for (const el of root.querySelectorAll('*')) {
        const css = fit[el.localName];
        if (css && el.shadowRoot && !done.has(el.shadowRoot)) {
          const sheet = new CSSStyleSheet();
          sheet.replaceSync(css);
          el.shadowRoot.adoptedStyleSheets = [...el.shadowRoot.adoptedStyleSheets, sheet];
          done.add(el.shadowRoot);
        } else if (css && !el.shadowRoot) left++;
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    return left;
  };
  apply();
  // The parts of the page come on their own time: a few more passes find the late ones.
  let tries = 0;
  const timer = setInterval(() => { apply(); if (++tries >= 20) clearInterval(timer); }, 250);
})();
