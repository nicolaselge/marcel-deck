// Marcel Deck — links that open in another application (the user's code editor).
// Nothing runs on the server: the browser, or the desktop app, hands the link to the system.

/** Link templates of the known editors. {path} is the absolute path, {line} the line number. */
export const EDITOR_TEMPLATES = {
  vscode: 'vscode://file/{path}:{line}',
  cursor: 'cursor://file/{path}:{line}',
};

/** Opens a link in its application. The desktop app replaces the default through window.__MARCEL_OPEN__. */
export function openExternal(url) {
  if (typeof window.__MARCEL_OPEN__ === 'function') return window.__MARCEL_OPEN__(url);
  // A temporary link: the page itself does not navigate, whatever the application answers.
  const a = document.createElement('a');
  a.href = url; a.rel = 'noopener'; a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
}

/** Only links of an application: never a web page, a script or a local file. Same rule as the server. */
export function safeTemplate(template) {
  const scheme = String(template || '').match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1].toLowerCase();
  return !!scheme && !['http', 'https', 'javascript', 'data', 'vbscript', 'file', 'blob', 'about'].includes(scheme) && template.includes('{path}') && template.length <= 200;
}

/**
 * The link that opens `path` (absolute, of this machine) in the editor of an organization, or '' when the setting is not valid.
 * editor: { kind: 'vscode' | 'cursor' | 'custom', template? }. Without `line` (a folder), the line part is left out.
 */
export function editorUrl(editor, path, line) {
  const template = editor?.kind === 'custom' ? String(editor.template || '') : EDITOR_TEMPLATES[editor?.kind] || EDITOR_TEMPLATES.vscode;
  if (!safeTemplate(template)) return '';
  // Windows: C:\dir\file gives C:/dir/file.
  let p = String(path).replace(/\\/g, '/');
  const q = template.indexOf('?');
  if (q >= 0 && q < template.indexOf('{path}')) p = encodeURIComponent(p);   // the path is a query value ("?file={path}")
  else {
    // Each segment is encoded; ':' and '/' stay. "scheme://file/{path}" with "/Users/me": one slash, not two.
    p = encodeURI(p).replace(/[#?]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    if (/\/\{path\}/.test(template)) p = p.replace(/^\/+/, '');
  }
  const n = Number.isInteger(line) && line > 0 ? line : null;
  return (n ? template : template.replace(/[:#]L?\{line\}|[?&][\w-]+=\{line\}/g, ''))
    .replace('{path}', () => p).replace(/\{line\}/g, n ?? 1);
}

/** Opens a file or a folder in the organization's editor. False when the setting gives no valid link. */
export function openInEditor(editor, path, line) {
  const url = editorUrl(editor, path, line);
  if (!url) return false;
  openExternal(url);
  return true;
}
