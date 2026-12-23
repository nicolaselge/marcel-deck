// A scan of the interface for HTML built from text that was not escaped.
// What reaches innerHTML or insertAdjacentHTML is parsed as HTML. A template literal given to one of them must not
// interpolate a raw variable (a field of a message, a name, a path): it goes through esc(...). t('text', { v }) does not
// escape its variables either. Numbers, calls of helpers (ico, kbd, ...) and other templates (checked in their turn) are fine.
// A line that is reported is a text that may hold markup. A line that was read and is fine (a value that the
// code makes itself) carries `// html-safe: reason`, on the line above it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web');
// ---------- A small reader of JavaScript templates ----------

/** Index after the template literal that starts at i (a backtick). */
function endTemplate(s, i) {
  i++;
  for (;;) {
    const c = s[i];
    if (c === undefined) throw new Error('unterminated template');
    if (c === '\\') { i += 2; continue; }
    if (c === '`') return i + 1;
    if (c === '$' && s[i + 1] === '{') { i = endExpr(s, i + 2); continue; }
    i++;
  }
}
/** Index after the `}` that closes an expression that starts at i. */
function endExpr(s, i) {
  let depth = 1;
  while (depth) {
    const c = s[i];
    if (c === undefined) throw new Error('unterminated expression');
    if (c === '`') { i = endTemplate(s, i); continue; }
    if (c === '"' || c === "'") { i = endString(s, i); continue; }
    if (c === '/' && s[i + 1] === '/') { while (s[i] !== '\n' && s[i] !== undefined) i++; continue; }
    if (c === '{') depth++; else if (c === '}') depth--;
    i++;
  }
  return i;
}
const endString = (s, i) => { const q = s[i]; i++; while (s[i] !== q) { if (s[i] === undefined) throw new Error('unterminated string'); if (s[i] === '\\') i++; i++; } return i + 1; };

/** The `${...}` expressions of a template (text from the backtick to the closing backtick), top level only. */
function holes(tpl) {
  const out = [];
  for (let i = 1; i < tpl.length - 1;) {
    if (tpl[i] === '\\') { i += 2; continue; }
    if (tpl[i] === '$' && tpl[i + 1] === '{') { const e = endExpr(tpl, i + 2); out.push(tpl.slice(i + 2, e - 1)); i = e; continue; }
    i++;
  }
  return out;
}
/** Nested templates at the top level of an expression, and the expression with them (and its strings) blanked. */
function split(expr) {
  const tpls = []; let rest = '';
  for (let i = 0; i < expr.length;) {
    const c = expr[i];
    if (c === '`') { const e = endTemplate(expr, i); tpls.push(expr.slice(i, e)); rest += '``'; i = e; }
    else if (c === '"' || c === "'") { const e = endString(expr, i); rest += "''"; i = e; }
    else { rest += c; i++; }
  }
  return { tpls, rest };
}
/** The index of the `)` that closes the call that opens at `open` (a `(`), or -1. */
function closeParen(s, open) {
  let d = 0;
  for (let i = open; i < s.length;) {
    const c = s[i];
    if (c === '`') { i = endTemplate(s, i); continue; }
    if (c === '"' || c === "'") { i = endString(s, i); continue; }
    if (c === '(') d++; else if (c === ')') { d--; if (!d) return i; }
    i++;
  }
  return -1;
}

// ---------- The rule ----------

// Names that hold a number in this code base: a count is not markup.
const NUMBERS = new Set(['n', 'i', 'j', 'k', 'idx', 'count', 'total', 'pct', 'w', 'h', 'x', 'y']);
const isNumberish = v => NUMBERS.has(v) || /\.(length|size|count|total|pct|n)$/.test(v) || /^\d[\d.]*$/.test(v);
const RAW = /^[A-Za-z_$][\w$]*(?:(?:\?\.|\.)[A-Za-z_$][\w$]*|\[[^\]]*\])*$/;   // a variable, or a path to a field: no call
const isRaw = v => RAW.test(v.trim()) && !isNumberish(v.trim()) && !['true', 'false', 'null', 'undefined'].includes(v.trim());

/** The expression with the inside of every esc(...) taken out: what it holds is escaped. */
function blankEsc(expr) {
  for (let m; (m = /(?<![\w$])(?:x\.)?esc\(/.exec(expr));) {
    const open = m.index + m[0].length - 1;
    let close; try { close = closeParen(expr, open); } catch { close = -1; }
    if (close < 0) break;
    expr = expr.slice(0, m.index) + "''" + expr.slice(close + 1);
  }
  return expr;
}

/** Problems in a template: interpolated raw variables, and t('text', { v }) with a raw variable (t() does not escape them). */
function problems(tpl) {
  const bad = [];
  for (const raw of holes(tpl)) {
    const expr = blankEsc(raw.trim());
    const { tpls, rest } = split(expr);
    for (const t of tpls) bad.push(...problems(t));
    // The values of the expression: not what stands before `?`, `&&` or `||` (a condition), and not the inside of a call.
    const parts = rest.split(/(\?\?|\?|&&|\|\||:)/);
    for (let i = 0; i < parts.length; i += 2) {
      const piece = parts[i].trim();
      if (parts[i + 1] && parts[i + 1] !== ':') continue;
      if (isRaw(piece)) bad.push(expr);
    }
    // t(...) with variables, wherever it stands in the expression.
    for (const m of expr.matchAll(/(?<![\w$.])t\(/g)) {
      const open = m.index + 1;
      let close; try { close = closeParen(expr, open); } catch { continue; }
      if (close > 0 && !tVarsSafe(expr.slice(m.index, close + 1))) bad.push(expr);
    }
  }
  return bad;
}

/** t('text', { a: esc(x), n: 3 }): a variable is a value that does not come out of esc(), ico(), a number or a template. */
function tVarsSafe(expr) {
  const open = expr.indexOf('('), close = closeParen(expr, open);
  const args = expr.slice(open + 1, close);
  // The variables are the second argument: skip the text, a string or a template.
  let k = 0;
  while (k < args.length && args[k] !== ',') { if ('"\'`'.includes(args[k])) k = args[k] === '`' ? endTemplate(args, k) : endString(args, k); else k++; }
  const obj = args.slice(k + 1).trim();
  if (!obj.startsWith('{')) return true;
  // Split the entries of the object at the top level.
  const entries = [];
  let depth = 0, cur = '';
  for (let i = 1; i < obj.length - 1; i++) {
    const c = obj[i];
    if (c === '`') { const e = endTemplate(obj, i); cur += obj.slice(i, e); i = e - 1; continue; }
    if (c === '"' || c === "'") { const e = endString(obj, i); cur += obj.slice(i, e); i = e - 1; continue; }
    if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) depth--;
    if (depth === 0 && c === ',') { entries.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) entries.push(cur);
  return entries.every(e => {
    e = e.trim();
    if (!e) return true;
    const colon = e.search(/:(?!:)/);
    const key = colon < 0 ? e : e.slice(0, colon).trim(), value = colon < 0 ? key : e.slice(colon + 1).trim();
    const { tpls, rest } = split(value);
    if (tpls.some(t => problems(t).length)) return false;
    return !rest.split(/(\?\?|\?|&&|\|\||:)/).some((p, i, all) => i % 2 === 0 && !(all[i + 1] && all[i + 1] !== ':') && isRaw(p));
  });
}

// ---------- The scan ----------

/** Every template literal that goes into a sink: [{ line, tpl }]. */
function sinks(src) {
  const out = [];
  const re = /\.innerHTML\s*\+?=\s*|insertAdjacentHTML\(\s*[^,]+,\s*/g;
  for (let m; (m = re.exec(src));) {
    const i = m.index + m[0].length;
    if (src[i] !== '`') continue;
    let e; try { e = endTemplate(src, i); } catch { continue; }
    out.push({ line: src.slice(0, i).split('\n').length, tpl: src.slice(i, e) });
  }
  return out;
}

test('the interface does not put an unescaped text in HTML', () => {
  const found = [];
  for (const f of fs.readdirSync(WEB).filter(f => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(WEB, f), 'utf8'), lines = src.split('\n');
    for (const { line, tpl } of sinks(src)) {
      const bad = problems(tpl);
      if (!bad.length) continue;
      // A reviewed line says so (the mark sits on the line above the statement, or at the end of a one-line statement).
      const span = lines.slice(Math.max(0, line - 2), line - 1 + tpl.split('\n').length);
      if (span.some(l => /\/\/\s*html-safe\b/.test(l))) continue;
      found.push(`web/${f}:${line}  ${[...new Set(bad)].map(b => '${' + b.replace(/\s+/g, ' ').slice(0, 70) + '}').join('  ')}`);
    }
  }
  assert.deepEqual(found, [], `Text that may hold markup goes into HTML. Wrap it with esc(...), or mark the line "// html-safe: reason" when the code makes the value itself:\n${found.join('\n')}`);
});

test('the scan itself sees an unescaped text', () => {
  const bad = src => sinks(src).flatMap(s => problems(s.tpl));
  assert.deepEqual(bad('el.innerHTML = `<b>${name}</b>`;'), ['name']);
  assert.deepEqual(bad('el.innerHTML = `<b>${esc(name)}</b>`;'), []);
  assert.deepEqual(bad("e.innerHTML = `<p>${t('Bonjour {n}', { n: user.name })}</p>`)"), ['t(\'Bonjour {n}\', { n: user.name })']);
  assert.deepEqual(bad("e.innerHTML = `<p>${t('Bonjour {n}', { n: esc(user.name) })}</p>`)"), []);
  assert.deepEqual(bad("e.innerHTML = `<p>${t('Bonjour')}</p>`)"), []);
  assert.deepEqual(bad('el.insertAdjacentHTML("beforeend", `<li>${a ? `<i>${raw}</i>` : \'\'}</li>`);'), ['raw']);
  assert.deepEqual(bad("e.innerHTML = `<ul>${list.map(p => `<li>${esc(p)}</li>`).join('')}</ul>`)"), []);
  assert.deepEqual(bad("e.innerHTML = `<ul>${list.map(p => `<li>${p}</li>`).join('')}</ul>`)"), ['p']);
  assert.deepEqual(bad("e.innerHTML = `<p>${items.length}</p>`)"), []);
  assert.deepEqual(bad("e.innerHTML = `<p>${a ? b : ''}</p>`)"), ["a ? b : ''"]);
});
