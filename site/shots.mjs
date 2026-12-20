// Takes the screenshots of the site: the real app, with demo data, in every language.
//   node site/shots.mjs [lang ...]        writes site/assets/img/<lang>/<name>.webp
//   ONLY=theme,git node site/shots.mjs   takes only these pictures
// It builds a throwaway workspace (git projects, sessions, spend history) in the system temp folder,
// starts the deck on it with an empty home folder, and drives a headless Chrome. Nothing of the
// machine's own Claude data is read. Needs Chrome (CHROME=/path/to/chrome to choose one) and
// `npm ci` done in server/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const OUT = path.join(HERE, 'assets', 'img');
const ALL = ['en', 'fr', 'es', 'de', 'it', 'pt', 'nl', 'ja', 'zh', 'ko'];
const langs = process.argv.slice(2).length ? process.argv.slice(2) : ALL;
const PORT = 3741, DEBUG_PORT = 9341;
const VIEW = { width: 1440, height: 900, scale: 2 };
const CHROME = process.env.CHROME || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(p => fs.existsSync(p));
if (!CHROME) { console.error('Chrome not found. Set CHROME=/path/to/chrome.'); process.exit(1); }

const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = Date.now(), MIN = 60e3, HOUR = 3600e3, DAY = 86400e3;

// ---------- Demo workspace ----------
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'marcel-demo-'));
const HOME = path.join(BASE, 'home', 'marcel');
const WS = path.join(HOME, 'projects');
const DATA = path.join(HOME, '.marcel-deck');
fs.mkdirSync(path.join(DATA, 'logs'), { recursive: true });

const gitEnv = { ...process.env, HOME, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull, GIT_AUTHOR_NAME: 'Marcel', GIT_AUTHOR_EMAIL: 'marcel@example.com', GIT_COMMITTER_NAME: 'Marcel', GIT_COMMITTER_EMAIL: 'marcel@example.com' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
const put = (dir, file, text) => { const p = path.join(dir, file); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };

function project(name, files) {
  const dir = path.join(WS, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (const [f, text] of Object.entries(files)) put(dir, f, text);
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'Initial commit');
  return dir;
}

const ORDERS_V1 = `import { db } from './db.js';

// Every order of a customer, newest first.
export async function listOrders(customerId) {
  return db.orders.find({ customerId }).sort({ createdAt: -1 });
}

export async function getOrder(id) {
  return db.orders.findOne({ id });
}
`;
const ORDERS_V2 = `import { db } from './db.js';

const MAX_PAGE = 100;

// One page of a customer's orders, newest first. The cursor is the date of the last order seen.
export async function listOrders(customerId, { limit = 20, cursor } = {}) {
  const size = Math.min(Math.max(1, limit), MAX_PAGE);
  const query = cursor ? { customerId, createdAt: { $lt: new Date(cursor) } } : { customerId };
  const rows = await db.orders.find(query).sort({ createdAt: -1 }).limit(size + 1);
  const page = rows.slice(0, size);
  return { orders: page, next: rows.length > size ? page.at(-1).createdAt.toISOString() : null };
}

export async function getOrder(id) {
  return db.orders.findOne({ id });
}
`;
const ROUTES_V1 = `import { Router } from 'express';
import { listOrders, getOrder } from './orders.js';

export const router = Router();

router.get('/customers/:id/orders', async (req, res) => {
  res.json(await listOrders(req.params.id));
});

router.get('/orders/:id', async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  res.json(order);
});
`;
const ROUTES_V2 = ROUTES_V1.replace(`  res.json(await listOrders(req.params.id));`, `  const limit = Number(req.query.limit) || undefined;
  const page = await listOrders(req.params.id, { limit, cursor: req.query.cursor });
  if (page.next) res.set('Link', \`<\${req.path}?cursor=\${encodeURIComponent(page.next)}>; rel="next"\`);
  res.json(page);`);

const api = project('api-service', {
  'README.md': '# api-service\n\nThe orders API of the shop.\n',
  'package.json': '{\n  "name": "api-service",\n  "type": "module",\n  "scripts": { "test": "node --test" }\n}\n',
  'src/db.js': 'export const db = { orders: null };\n',
  'src/orders.js': ORDERS_V1, 'src/routes.js': ROUTES_V1,
});
// Some history before the session, so that the graph has lanes and merges to show.
const step = (file, text, subject) => { put(api, file, text); git(api, 'add', '-A'); git(api, 'commit', '-q', '-m', subject); };
const merge = name => git(api, 'merge', '-q', '--no-ff', '-m', `Merge branch '${name}'`, name);
git(api, 'checkout', '-q', '-b', 'feature/search');
step('src/search.js', 'export const search = () => [];\n', 'feat: search orders by customer name');
git(api, 'checkout', '-q', 'main');
step('src/health.js', 'export const health = () => "ok";\n', 'feat: add a health route');
git(api, 'checkout', '-q', 'feature/search');
step('test/search.test.js', '// search\n', 'test: cover the search');
git(api, 'checkout', '-q', 'main');
merge('feature/search');
git(api, 'tag', 'v2.3');
git(api, 'checkout', '-q', '-b', 'fix/timeouts');
step('src/retry.js', 'export const retry = fn => fn();\n', 'fix: retry a query that times out');
git(api, 'checkout', '-q', 'main');
step('docs/api.md', '# API\n', 'docs: list the routes');
merge('fix/timeouts');
git(api, 'checkout', '-q', '-b', 'feature/webhooks');
step('src/webhooks.js', 'export const send = () => {};\n', 'feat: send a webhook when an order ships');
git(api, 'checkout', '-q', 'main');
step('src/cache.js', 'export const cache = new Map();\n', 'perf: cache the customer lookups');
const apiStart = git(api, 'rev-parse', 'HEAD');
git(api, 'checkout', '-q', '-b', 'feature/pagination');
put(api, 'src/orders.js', ORDERS_V2);
git(api, 'commit', '-q', '-am', 'feat: paginate the list of orders');
put(api, 'README.md', '# api-service\n\nThe orders API of the shop.\n\n## Pagination\n\n`GET /customers/:id/orders?limit=20&cursor=…` returns one page and the cursor of the next one.\n');
git(api, 'commit', '-q', '-am', 'docs: describe the pagination');
put(api, 'src/routes.js', ROUTES_V2);
put(api, 'test/pagination.test.js', `import test from 'node:test';
import assert from 'node:assert/strict';
import { listOrders } from '../src/orders.js';

test('a page never holds more than the limit', async () => {
  const page = await listOrders('c_42', { limit: 5 });
  assert.equal(page.orders.length, 5);
  assert.ok(page.next);
});
`);
put(api, 'CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n- The list of orders is paginated.\n');

const shop = project('web-shop', { 'README.md': '# web-shop\n', 'src/checkout/form.tsx': 'export function CheckoutForm() {\n  return null;\n}\n' });
git(shop, 'checkout', '-q', '-b', 'fix/checkout-form');
put(shop, 'src/checkout/form.tsx', 'export function CheckoutForm() {\n  // The postcode field keeps its value when the country changes.\n  return null;\n}\n');
const docs = project('docs', { 'README.md': '# docs\n', 'releases/2.3.md': '# 2.3\n' });
put(docs, 'releases/2.4.md', '# 2.4\n\n- Paginated orders.\n- Faster checkout.\n');
const mobile = project('mobile-app', { 'README.md': '# mobile-app\n', 'package.json': '{ "name": "mobile-app" }\n' });
project('design-system', { 'README.md': '# design-system\n' });

// ---------- Sessions ----------
const tk = (input, output, cacheRead, cacheWrite) => ({ input, output, cacheRead, cacheWrite });
const total = t => t.input + t.output + t.cacheRead + t.cacheWrite;
function session({ n, orgId = 'default', title, proj, cwd, mode, model, modelId, effort = '', unread = false, cost, tokens, age, ctx, turns, branch, changed = 0, add = 0, del = 0, base = 'main', aheadBase = 0, subject = 'Initial commit', events, gitStart }) {
  const id = `00000000-0000-4000-8000-00000000000${n}`;
  const at = now - age;
  let t0 = at - turns.reduce((a, t) => a + t.ms + 4 * MIN, 0);
  let cum = 0;
  const spend = [], turnList = [];
  for (const t of turns) {
    t0 += 4 * MIN; cum += t.cost; spend.push([t0 + t.ms, +cum.toFixed(4)]);
    turnList.push({ at: t0, prompt: t.prompt, cost: t.cost, ms: t.ms, tokens: Math.round(total(tokens) * t.cost / cost), models: [model], subs: t.subs || 0, ok: true, exact: true });
    t0 += t.ms;
  }
  let ts = at - events.length * 9e3;
  fs.writeFileSync(path.join(DATA, 'logs', `${id}.jsonl`), events.map(e => JSON.stringify({ ...e, ts: (ts += 9e3) })).join('\n') + '\n');
  return {
    id, orgId, title, project: proj, cwd, permissionMode: mode, model, effort, ultracode: false, sdkSessionId: null, status: 'idle', unread, cost,
    createdAt: at - 3 * HOUR, updatedAt: at, lastPrompt: turns.at(-1).prompt, activeModel: modelId, commands: [], tools: 24, mcp: [],
    stats: {
      cost, tokens, models: { [modelId]: { cost, tokens, contextWindow: ctx.max } },
      agents: { main: { key: 'main', kind: 'main', type: 'Claude', model: modelId, effort, tokens, cost, status: 'idle' } },
      context: { ...ctx, pct: +(ctx.used / ctx.max * 100).toFixed(1), model: modelId }, spend, turns: turnList, files: {}, commands: turns.length * 3, overhead: 0,
    },
    git: { name: proj, branch, detached: false, head: git(cwd, 'rev-parse', '--short', 'HEAD'), changed, add, del, ahead: 0, behind: 0, upstream: '', base, aheadBase, behindBase: 0, conflicts: 0, state: '', subject },
    ...(gitStart ? { gitStart: { head: gitStart, branch: 'main', at: at - 2 * HOUR } } : {}),
  };
}
const tool = (id, name, input, result = 'ok') => [{ kind: 'tool', id, name, input: JSON.stringify(input, null, 2), sub: false }, { kind: 'tool_result', id, error: false, text: result }];
const openTool = (id, name, input) => [{ kind: 'tool', id, name, input: JSON.stringify(input, null, 2), sub: false }];
const APPROVAL = '00000000-0000-4000-9000-0000000000a1';

const sessions = [
  session({
    n: 1, title: 'Paginate the orders API', proj: 'api-service', cwd: api, mode: 'acceptEdits', model: 'opus', modelId: 'claude-opus-5-5', effort: 'high',
    cost: 3.42, tokens: tk(1840, 41200, 3912000, 286000), age: 20e3, ctx: { used: 128400, max: 1000000 }, gitStart: apiStart,
    branch: 'feature/pagination', changed: 3, add: 21, del: 1, aheadBase: 2, subject: 'docs: describe the pagination',
    turns: [{ prompt: 'Read the orders module and tell me how the list is built.', cost: 0.61, ms: 420e3 }, { prompt: 'Add cursor pagination to the list of orders. Keep the route backward compatible, then write a test.', cost: 2.81, ms: 2400e3, subs: 1 }],
    events: [
      { kind: 'user', text: 'Add cursor pagination to the list of orders. Keep the route backward compatible, then write a test.' },
      { kind: 'assistant', text: 'I start a branch for this work, then I change `listOrders` so that it returns one page and the cursor of the next one.', sub: false },
      { kind: 'git', action: 'branch', branch: 'feature/pagination', from: 'main', head: git(api, 'rev-parse', '--short', 'HEAD~1'), prev: apiStart.slice(0, 7), subject: 'feat: paginate the list of orders', detached: false },
      ...tool('t11', 'Edit', { file_path: 'src/orders.js' }),
      { kind: 'git', action: 'commit', branch: 'feature/pagination', head: git(api, 'rev-parse', '--short', 'HEAD~1'), subject: 'feat: paginate the list of orders' },
      { kind: 'git', action: 'commit', branch: 'feature/pagination', head: git(api, 'rev-parse', '--short', 'HEAD'), subject: 'docs: describe the pagination' },
      { kind: 'assistant', text: 'The module is done and documented. Now the route: it reads `limit` and `cursor`, and it sends a `Link` header when a next page exists.', sub: false },
      ...tool('t12', 'Edit', { file_path: 'src/routes.js' }),
      ...tool('t13', 'Write', { file_path: 'test/pagination.test.js' }),
      ...openTool('t14', 'Bash', { command: 'npm test' }),
    ],
  }),
  session({
    n: 2, title: 'Fix the checkout form', proj: 'web-shop', cwd: shop, mode: 'default', model: 'sonnet', modelId: 'claude-sonnet-5-5',
    cost: 0.87, tokens: tk(920, 15800, 1204000, 96000), age: 95e3, ctx: { used: 64200, max: 200000 },
    branch: 'fix/checkout-form', changed: 1, add: 1, del: 0, subject: 'Initial commit',
    turns: [{ prompt: 'The postcode field is cleared when the customer changes the country. Find why and fix it.', cost: 0.87, ms: 1500e3 }],
    events: [
      { kind: 'user', text: 'The postcode field is cleared when the customer changes the country. Find why and fix it.' },
      ...tool('t21', 'Grep', { pattern: 'postcode', path: 'src/checkout' }, '3 files'),
      ...tool('t22', 'Read', { file_path: 'src/checkout/form.tsx' }),
      { kind: 'assistant', text: 'The form is rebuilt each time the country changes, because the country is part of its `key`. I removed it from the key. The field now keeps its value.', sub: false },
      ...tool('t23', 'Edit', { file_path: 'src/checkout/form.tsx' }),
      { kind: 'assistant', text: 'I want to run the checkout tests to confirm the fix.', sub: false },
      { kind: 'approval', id: APPROVAL, toolName: 'Bash', input: JSON.stringify({ command: 'npm run test -- checkout', description: 'Run the checkout tests' }, null, 2), canAlways: true },
    ],
  }),
  session({
    n: 3, title: 'Write the release notes', proj: 'docs', cwd: docs, mode: 'acceptEdits', model: 'haiku', modelId: 'claude-haiku-5-5', unread: true,
    cost: 0.06, tokens: tk(310, 4200, 402000, 31000), age: 4 * MIN, ctx: { used: 21800, max: 200000 },
    branch: 'main', changed: 1, add: 4, del: 0,
    turns: [{ prompt: 'Write the release notes of version 2.4 from the commits since 2.3. Keep them short.', cost: 0.06, ms: 31e3 }],
    events: [
      { kind: 'user', text: 'Write the release notes of version 2.4 from the commits since 2.3. Keep them short.' },
      ...tool('t31', 'Bash', { command: 'git log --oneline v2.3..HEAD' }, '14 commits'),
      ...tool('t32', 'Write', { file_path: 'releases/2.4.md' }),
      { kind: 'assistant', text: 'The notes are in `releases/2.4.md`.\n\n- **Paginated orders.** The list of orders now comes in pages.\n- **Faster checkout.** The form no longer reloads when the country changes.\n- 3 bug fixes in the mobile app.\n\nI did not commit the file. Read it first.', sub: false },
      { kind: 'result', ok: true, subtype: 'success', cost: 0.06, ms: 31200, turns: 4 },
    ],
  }),
  session({
    n: 4, title: 'Upgrade the dependencies', proj: 'mobile-app', cwd: mobile, mode: 'plan', model: 'sonnet', modelId: 'claude-sonnet-5-5',
    cost: 0.44, tokens: tk(540, 9100, 688000, 52000), age: 38 * MIN, ctx: { used: 38900, max: 200000 }, branch: 'main',
    turns: [{ prompt: 'Which dependencies are out of date? Give me a plan, most risky last.', cost: 0.44, ms: 64e3 }],
    events: [
      { kind: 'user', text: 'Which dependencies are out of date? Give me a plan, most risky last.' },
      ...tool('t41', 'Bash', { command: 'npm outdated --json' }, '9 packages'),
      { kind: 'assistant', text: 'Nine packages are out of date. I propose three steps:\n\n1. **Patch and minor versions** (6 packages). No change in the code.\n2. **The test runner**, one major version. Two config keys change name.\n3. **The navigation library**, two major versions. The screens that use nested routes need changes.\n\nTell me which step to start with.', sub: false },
      { kind: 'result', ok: true, subtype: 'success', cost: 0.44, ms: 64100, turns: 3 },
    ],
  }),
  session({
    n: 5, title: 'Audit the login flow', proj: 'web-shop', cwd: shop, mode: 'plan', model: 'opus', modelId: 'claude-opus-5-5',
    cost: 2.18, tokens: tk(1210, 28800, 2410000, 174000), age: 3 * HOUR, ctx: { used: 91200, max: 1000000 }, branch: 'fix/checkout-form', changed: 1, add: 1,
    turns: [{ prompt: 'Review the login flow for security problems.', cost: 2.18, ms: 187e3, subs: 2 }],
    events: [{ kind: 'user', text: 'Review the login flow for security problems.' }, { kind: 'assistant', text: 'I found two problems. The details are below.', sub: false }, { kind: 'result', ok: true, subtype: 'success', cost: 2.18, ms: 187000, turns: 9 }],
  }),
  session({
    n: 6, title: 'Profile the slow queries', proj: 'api-service', cwd: api, mode: 'default', model: 'sonnet', modelId: 'claude-sonnet-5-5',
    cost: 1.05, tokens: tk(880, 17400, 1502000, 88000), age: 26 * HOUR, ctx: { used: 55100, max: 200000 }, branch: 'feature/pagination', changed: 3, add: 21, del: 1, aheadBase: 2,
    turns: [{ prompt: 'Find the three slowest queries of the orders API.', cost: 1.05, ms: 142e3 }],
    events: [{ kind: 'user', text: 'Find the three slowest queries of the orders API.' }, { kind: 'assistant', text: 'The three slowest queries all miss an index on `customerId`.', sub: false }, { kind: 'result', ok: true, subtype: 'success', cost: 1.05, ms: 142000, turns: 6 }],
  }),
  session({
    n: 7, orgId: 'perso', title: 'Sort the holiday photos', proj: 'design-system', cwd: path.join(WS, 'design-system'), mode: 'default', model: 'haiku', modelId: 'claude-haiku-5-5',
    cost: 0.03, tokens: tk(120, 2100, 180000, 14000), age: 2 * DAY, ctx: { used: 12000, max: 200000 }, branch: 'main',
    turns: [{ prompt: 'Write a script that sorts photos by date.', cost: 0.03, ms: 22e3 }],
    events: [{ kind: 'user', text: 'Write a script that sorts photos by date.' }, { kind: 'result', ok: true, subtype: 'success', cost: 0.03, ms: 22000, turns: 2 }],
  }),
];
const ids = sessions.map(s => s.id);

const sound = pack => ({ enabled: true, pack, volume: 0.6, events: { waiting: true, done: true, error: true, switch: true } });
const write = (file, data) => fs.writeFileSync(path.join(DATA, file), JSON.stringify(data));
write('sessions.json', sessions);
write('settings.json', { orgs: [
  { id: 'default', name: 'Work', icon: 'briefcase', root: WS, auth: 'account', theme: { preset: 'nebula' }, sound: sound('cristal'), lastAuthCheck: null, smartAgents: true, claudeLang: '', budget: { amount: 150, currency: 'USD' } },
  { id: 'perso', name: 'Personal', icon: 'house', root: WS, auth: 'account', theme: { preset: 'aurora' }, sound: sound('bulle'), lastAuthCheck: null, smartAgents: true, claudeLang: '' },
  { id: 'client', name: 'Client: Atlas', icon: 'rocket', root: WS, auth: 'account', theme: { preset: 'synthwave' }, sound: sound('neon'), lastAuthCheck: null, smartAgents: true, claudeLang: '' },
] });
write('ui.json', { sound: false, notify: false, railHidden: false, activeOrg: 'default', orgs: {
  default: { boards: [{ id: 'b1', name: 'Shop 2.4', layout: '4', panes: ids.slice(0, 4) }, { id: 'b2', name: 'Reviews', layout: '2', panes: [ids[4], ids[5]] }], active: 'b1', focus: 0, closed: [] },
  perso: { boards: [{ id: 'b3', name: 'Main', layout: '1', panes: [ids[6]] }], active: 'b3', focus: 0, closed: [] },
} });
write('rates.json', { base: 'USD', date: new Date(now).toISOString().slice(0, 10), rates: { USD: 1, EUR: 0.92, GBP: 0.77, JPY: 160.4, CNY: 6.67, KRW: 1312, BRL: 5.69, CAD: 1.42, CHF: 0.85, AUD: 1.52 }, fetchedAt: now, source: 'European Central Bank' });
write('prices.json', { unit: { fable: 1.5e-5, opus: 5e-6, sonnet: 3e-6, haiku: 1e-6, autre: 5e-6 }, window: {} });

// Spend history: 30 days, quieter at the weekend. Fixed numbers, so two runs give the same picture.
const wave = [7.2, 9.8, 4.1, 11.6, 8.3, 1.2, 0.4, 6.9, 12.4, 10.1, 5.6, 9.2, 0.8, 0, 8.8, 13.9, 7.4, 6.1, 10.7, 2.1, 0.6, 9.5, 11.2, 14.8, 8.1, 12.9, 1.9, 0.3, 10.4, 8.4];
const ledger = { default: { h: {}, d: {} }, perso: { h: {}, d: {} } };
wave.forEach((cost, i) => {
  const day = new Date(now - (wave.length - 1 - i) * DAY).toISOString().slice(0, 10);
  if (cost) ledger.default.d[day] = { cost, tokens: Math.round(cost * 1.9e6), fam: { opus: +(cost * 0.62).toFixed(3), sonnet: +(cost * 0.33).toFixed(3), haiku: +(cost * 0.05).toFixed(3) } };
  if (i % 6 === 5) ledger.perso.d[day] = { cost: 0.4, tokens: 5e5, fam: { haiku: 0.4 } };
});
[0.6, 1.1, 0.3, 1.9, 2.2, 1.4, 0.9].forEach((c, i) => { ledger.default.h[new Date(now - (6 - i) * HOUR).toISOString().slice(0, 13)] = c; });
write('ledger.json', ledger);
// A brain for the Cerebro picture: fake notes, written by the same script as the tests (it refuses any folder outside the temp folder).
execFileSync(process.execPath, [path.join(REPO, 'server', 'test', 'seed-brain.mjs'), DATA, 'default', '180'], { stdio: 'ignore' });

// ---------- What the page sees ----------
// The server marks every session idle when it starts, and the plan limits need a real account.
// The page gets the demo states and limits through this script, which runs before the app.
const LIVE = { [ids[0]]: { status: 'running' }, [ids[1]]: { status: 'waiting', pending: [{ id: APPROVAL, kind: 'approval', toolName: 'Bash' }] } };
const LIMITS = { available: true, kind: 'account', plan: 'max', extra: null, at: now, limits: [
  { key: 'session', group: 'session', label: 'Session de 5 h', pct: 38, resetsAt: new Date(now + 2.6 * HOUR).toISOString() },
  { key: 'weekly_all', group: 'weekly', label: 'Semaine, tous modèles', pct: 61, resetsAt: new Date(now + 3.2 * DAY).toISOString() },
  { key: 'weekly_scoped:Opus', group: 'weekly', label: 'Semaine, {model}', model: 'Opus', pct: 44, resetsAt: new Date(now + 3.2 * DAY).toISOString() },
] };
const inject = lang => `(() => {
  try { localStorage.clear(); localStorage.setItem('deck.lang', ${JSON.stringify(lang)}); } catch (e) {}
  // The look of the macOS app, with the language of the picture.
  window.__MARCEL_DESKTOP__ = { version: '', os: 'macos', schemes: [], lang: ${JSON.stringify(lang)}, setLang() {}, ready: Promise.resolve() };
  const LIVE = ${JSON.stringify(LIVE)}, LIMITS = ${JSON.stringify(LIMITS)};
  const fixSessions = list => list.map(s => LIVE[s.id] ? { ...s, ...LIVE[s.id] } : s);
  const limitsOf = id => { const k = { perso: 0.25, client: 0.55 }[id] || 1; return { ...LIMITS, plan: k === 1 ? 'max' : 'pro', limits: LIMITS.limits.filter(l => k === 1 || !l.model).map(l => ({ ...l, pct: Math.round(l.pct * k) })) }; };
  const fixMsg = raw => { try { const m = JSON.parse(raw); if (m.type === 'sessions') { m.sessions = fixSessions(m.sessions); return JSON.stringify(m); } if (m.type === 'limits') return JSON.stringify({ ...m, limits: limitsOf(m.orgId) }); } catch (e) {} return raw; };
  const Real = window.WebSocket;
  window.WebSocket = new Proxy(Real, { construct(T, args) {
    const ws = new T(...args), add = ws.addEventListener.bind(ws);
    const wrap = fn => e => fn.call(ws, new MessageEvent('message', { data: fixMsg(e.data) }));
    ws.addEventListener = (type, fn, o) => add(type, type === 'message' ? wrap(fn) : fn, o);
    Object.defineProperty(ws, 'onmessage', { set(fn) { add('message', wrap(fn)); } });
    return ws;
  } });
  const real = window.fetch.bind(window), json = d => new Response(JSON.stringify(d), { headers: { 'content-type': 'application/json' } });
  window.fetch = async (url, o = {}) => {
    const u = String(url), get = !o.method || o.method === 'GET';
    if (!get && u.startsWith('/api/ui')) return json({ ok: true });
    const lim = get && u.match(/^\\/api\\/orgs\\/([^/]+)\\/limits/);
    if (lim) return json(limitsOf(lim[1]));
    const r = await real(url, o);
    if (get && u === '/api/sessions') return json(fixSessions(await r.json()));
    return r;
  };
})();`;

// ---------- Server and browser ----------
const kids = [];
const stop = () => { for (const k of kids) try { k.kill('SIGTERM'); } catch { /* gone */ } fs.rmSync(BASE, { recursive: true, force: true }); };
process.on('exit', stop);
process.on('SIGINT', () => process.exit(1));

const env = { ...process.env, HOME, USERPROFILE: HOME, PORT: String(PORT), WORKSPACE: WS, DATA_DIR: DATA, CLAUDE_CONFIG_DIR: path.join(HOME, '.claude') };
delete env.ANTHROPIC_API_KEY; delete env.CLAUDE_CODE_OAUTH_TOKEN;
kids.push(spawn(process.execPath, [path.join(REPO, 'server', 'server.mjs')], { env, stdio: 'ignore' }));
kids.push(spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${path.join(BASE, 'chrome')}`, '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio', '--force-color-profile=srgb', 'about:blank'], { stdio: 'ignore' }));

async function waitFor(url) {
  for (let i = 0; i < 80; i++) { try { const r = await fetch(url); if (r.ok) return r; } catch { /* not up yet */ } await sleep(250); }
  throw new Error(`No answer from ${url}`);
}
await waitFor(`http://127.0.0.1:${PORT}/api/info`);
await waitFor(`http://127.0.0.1:${DEBUG_PORT}/json/version`);

async function tab() {
  const t = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let n = 0; const wait = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && wait.has(m.id)) { const [res, rej] = wait.get(m.id); wait.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); } };
  const send = (method, params = {}) => new Promise((res, rej) => { wait.set(++n, [res, rej]); ws.send(JSON.stringify({ id: n, method, params })); });
  const run = async code => { const r = await send('Runtime.evaluate', { expression: `(async () => { ${code} })()`, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'page error'); return r.result.value; };
  return { send, run, close: () => { ws.close(); return fetch(`http://127.0.0.1:${DEBUG_PORT}/json/close/${t.id}`).catch(() => {}); } };
}

const click = (sel, ms = 900) => `{ const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('not found: ' + ${JSON.stringify(sel)}); el.click(); await new Promise(r => setTimeout(r, ${ms})); }`;
const SHOTS = {
  main: '',
  theme: click('#openSettings') + click('.settings-nav button[data-t=theme]'),
  git: click('.pane .git-chip') + click('.git-pop [data-a=graph]', 2200) + click('#gitView .gr:not(.wip)', 1500),
  stats: click('#openStats', 1800),
  // The stars fly out of the core at the opening: the picture waits until they settle.
  cerebro: click('#openCerebro', 5200),
};

const CLIP = { theme: '.dialog' };
const only = (process.env.ONLY || '').split(',').filter(Boolean);
for (const lang of langs) {
  fs.mkdirSync(path.join(OUT, lang), { recursive: true });
  for (const [name, steps] of Object.entries(SHOTS)) {
    if (only.length && !only.includes(name)) continue;
    const t = await tab();
    await t.send('Page.enable');
    await t.send('Emulation.setDeviceMetricsOverride', { width: VIEW.width, height: VIEW.height, deviceScaleFactor: VIEW.scale, mobile: false });
    await t.send('Page.addScriptToEvaluateOnNewDocument', { source: inject(lang) });
    await t.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await t.run(`await document.fonts.ready; for (let i = 0; i < 60 && !document.querySelector('.pane .msg'); i++) await new Promise(r => setTimeout(r, 150)); await new Promise(r => setTimeout(r, 1400));`);
    if (steps) await t.run(steps);
    // A dialog is small on the page: frame it, with the same 16:10 shape as the other pictures.
    let clip;
    if (CLIP[name]) {
      const r = await t.run(`const b = document.querySelector(${JSON.stringify(CLIP[name])}).getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height };`);
      const w = Math.min(VIEW.width, Math.max(r.w + 96, (r.h + 60) * 1.6)), h = w / 1.6;
      clip = { x: Math.max(0, Math.min(VIEW.width - w, r.x + r.w / 2 - w / 2)), y: Math.max(0, Math.min(VIEW.height - h, r.y + r.h / 2 - h / 2)), width: w, height: h, scale: 1 };
    }
    const { data } = await t.send('Page.captureScreenshot', { format: 'webp', quality: 82, ...(clip ? { clip } : {}) });
    fs.writeFileSync(path.join(OUT, lang, `${name}.webp`), Buffer.from(data, 'base64'));
    await t.close();
  }
  console.log(`${lang}: done`);
}
process.exit(0);
