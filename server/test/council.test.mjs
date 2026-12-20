// Tests of the Cerebro council (council.mjs): settings, automatic approval under the cap, model choice, OpenRouter call, savings.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanCerebro, capUsd, autoDecision, noteBudget, noteExternal, noteBrainSearch, month, flushCounters, listModels, autoModels, askModel, keyInfo, delegation, councilModels } from '../council.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deck-council-'));
const DOMAINS = ['dev', 'design', 'business', '3d', 'science'];
const RATES = { rates: { USD: 1, EUR: 0.9 } };

test('cleanCerebro keeps known fields only, and checks them', () => {
  const c = cleanCerebro({ on: true, domains: ['dev', 'magie', 'dev'], autoApprove: true, monthlyCap: { amount: 12.345, currency: 'eur' }, councilModels: ['google/gemini-x', 'pas un id', 'openai/gpt-y'], evil: 1 }, DOMAINS);
  assert.deepEqual(c, { on: true, domains: ['dev'], autoApprove: true, monthlyCap: { amount: 12.35, currency: 'EUR' }, councilModels: ['google/gemini-x', 'openai/gpt-y'] });
  assert.deepEqual(cleanCerebro({ monthlyCap: null }, DOMAINS), { monthlyCap: null });
  assert.throws(() => cleanCerebro({ monthlyCap: { amount: -1 } }, DOMAINS));
  assert.equal(cleanCerebro({ councilModels: ['a/b', 'c/d', 'e/f', 'g/h', 'i/j'] }, DOMAINS).councilModels.length, 4);
});

test('capUsd converts the cap; an unknown currency gives no cap', () => {
  assert.equal(capUsd({ cerebro: { monthlyCap: { amount: 9, currency: 'EUR' } } }, RATES), 10);
  assert.equal(capUsd({ cerebro: { monthlyCap: { amount: 9, currency: 'JPY' } } }, RATES), null);
  assert.equal(capUsd({ cerebro: {} }, RATES), null);
});

test('autoDecision: asks unless auto is on with a cap, and stops at the cap', () => {
  const d = tmp();
  const org = { id: 'o', cerebro: { autoApprove: true, monthlyCap: { amount: 1, currency: 'USD' } } };
  assert.deepEqual(autoDecision(d, { id: 'o', cerebro: {} }, 0.1, RATES), { auto: false, reason: 'ask' });
  assert.equal(autoDecision(d, { id: 'o', cerebro: { autoApprove: true } }, 0.1, RATES).reason, 'no-cap');
  assert.equal(autoDecision(d, org, 0.6, RATES).auto, true);
  noteBudget(d, 'o', { approved: true, auto: true, estimate: 0.6 });
  const r = autoDecision(d, org, 0.6, RATES);
  assert.equal(r.auto, false); assert.equal(r.reason, 'cap'); assert.equal(r.used, 0.6);
  assert.equal(autoDecision(d, org, 0.4, RATES).auto, true);
  // A budget the user approved does not use the automatic allowance.
  noteBudget(d, 'o', { approved: true, auto: false, estimate: 5 });
  noteBudget(d, 'o', { approved: false, estimate: 1 });
  const m = month(d, 'o');
  assert.equal(m.auto, 0.6); assert.equal(m.approved, 5.6); assert.equal(m.councils, 2); assert.equal(m.refused, 1);
});

test('counters: external spend by model and brain hits are kept per organization and saved', () => {
  const d = tmp();
  noteExternal(d, 'o', 'google/g', 0.01); noteExternal(d, 'o', 'google/g', 0.02); noteExternal(d, 'p', 'openai/x', 1);
  noteBrainSearch(d, 'o', true); noteBrainSearch(d, 'o', false);
  const m = month(d, 'o');
  assert.equal(m.openrouter, 0.03); assert.deepEqual(m.ext['google/g'], { calls: 2, cost: 0.03 });
  assert.equal(m.brainSearches, 2); assert.equal(m.brainHits, 1);
  flushCounters();
  assert.ok(JSON.parse(fs.readFileSync(path.join(d, 'cerebro', 'compteur.json'), 'utf8')).o);
});

const LIVE = { data: [
  { id: 'google/old', created: 1, pricing: { prompt: '0.000001', completion: '0.000004' } },
  { id: 'google/new', created: 9, pricing: { prompt: '0.000001', completion: '0.000005' }, architecture: { output_modalities: ['text'] } },
  { id: 'google/new-image', created: 10, pricing: { prompt: '0.000001', completion: '0.000005' }, architecture: { output_modalities: ['image', 'text'] } },
  { id: 'openai/luxe', created: 9, pricing: { prompt: '0.00003', completion: '0.00006' } },
  { id: 'openai/sage', created: 5, pricing: { prompt: '0.000002', completion: '0.000008' } },
  { id: 'deepseek/r', created: 7, pricing: { prompt: '0.0000005', completion: '0.000002' } },
  { id: 'deepseek/r:free', created: 8, pricing: { prompt: '0', completion: '0' } },
  { id: 'anthropic/claude', created: 11, pricing: { prompt: '0.000003', completion: '0.000015' } },
] };
const fakeFetch = (body, ok = true, status = 200) => async () => ({ ok, status, json: async () => body });

test('autoModels: one per family, the newest at a sane price, text only, never Anthropic; free models for a free account', async () => {
  const models = await listModels({ fetchFn: fakeFetch(LIVE), force: true });
  assert.ok(!models.some(m => m.id === 'google/new-image'));
  assert.equal(models.find(m => m.id === 'deepseek/r:free').free, true);
  assert.equal(models.find(m => m.id === 'openai/sage').completion, 8);
  assert.deepEqual(autoModels(models), ['google/new', 'openai/sage', 'deepseek/r']);
  assert.deepEqual(autoModels(models, { free: true }), ['deepseek/r:free']);
  assert.deepEqual(await councilModels({ cerebro: {} }, ''), []);
  assert.deepEqual(await councilModels({ cerebro: { councilModels: ['x/y'] } }, 'k'), ['x/y']);
  // A free account: the automatic choice holds free models only (the key is checked once, then kept ten minutes).
  let calls = 0;
  const fetchFn = async url => { if (url.endsWith('/key')) { calls++; return { ok: true, status: 200, json: async () => ({ data: { is_free_tier: true } }) }; } return fakeFetch(LIVE)(); };
  assert.deepEqual(await councilModels({ cerebro: {} }, 'sk-free', { fetchFn, force: true }), ['deepseek/r:free']);
  assert.deepEqual(await councilModels({ cerebro: {} }, 'sk-free', { fetchFn }), ['deepseek/r:free']);
  assert.equal(calls, 1);
});

test('askModel says clearly when a paid model needs credit', async () => {
  await assert.rejects(askModel('k', { model: 'openai/sage', prompt: 'x' }, { fetchFn: fakeFetch({ error: { message: 'Insufficient credits' } }, false, 402) }), /paid model.*no credit/);
  await assert.rejects(askModel('k', { model: 'deepseek/r:free', prompt: 'x' }, { fetchFn: fakeFetch({ error: { message: 'Rate limit' } }, false, 429) }), /daily limit/);
});

test('askModel sends the key and the question, and returns the real cost', async () => {
  let seen;
  const fetchFn = async (url, init) => { seen = { url, init }; return { ok: true, status: 200, json: async () => ({ model: 'google/new', choices: [{ message: { content: 'Avis.' } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0012 } }) }; };
  const r = await askModel('sk-or-test', { model: 'google/new', system: 'Avocat du diable.', prompt: 'Faut-il ?' }, { fetchFn });
  assert.deepEqual(r, { text: 'Avis.', cost: 0.0012, tokens: 15, model: 'google/new' });
  assert.match(seen.url, /chat\/completions$/);
  assert.equal(seen.init.headers.authorization, 'Bearer sk-or-test');
  const body = JSON.parse(seen.init.body);
  assert.equal(body.messages[0].role, 'system'); assert.deepEqual(body.usage, { include: true });
  await assert.rejects(askModel('', { model: 'a/b', prompt: 'x' }), /No OpenRouter key/);
  await assert.rejects(askModel('k', { model: 'a/b', prompt: 'x' }, { fetchFn: fakeFetch({ error: { message: 'Insufficient credits' } }, false, 402) }), /no credit/);
});

test('delegation: sub-agents off Opus, their cost and the Opus price of the same tokens', () => {
  const sessions = [{ stats: { agents: {
    main: { kind: 'main', model: 'claude-opus-5-5', tokens: { input: 100 }, cost: 1 },
    a: { kind: 'sub', model: 'claude-sonnet-5-5', tokens: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0.003 },
    b: { kind: 'sub', model: 'claude-haiku-5-5', tokens: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0.001 },
    c: { kind: 'sub', model: 'claude-opus-5-5', tokens: { input: 1000 }, cost: 0.005 },
  } } }];
  const r = delegation(sessions, { priceOf: () => 5e-6, units: t => t.input || 0 });
  assert.equal(r.byModel.length, 2);
  assert.equal(r.cost, 0.004); assert.equal(r.opus, 0.01); assert.equal(r.saved, 0.006);
});

test('keyInfo checks a key for free, and never returns it', async () => {
  let seen;
  const ok = async (url, opts) => { seen = { url, auth: opts.headers.authorization, method: opts.method }; return { ok: true, status: 200, json: async () => ({ data: { label: 'sk-or-v1-abc...xyz', limit: 10, limit_remaining: 7.5, limit_reset: 'monthly', usage_monthly: 2.5, is_free_tier: false } }) }; };
  const r = await keyInfo('sk-or-secret', { fetchFn: ok });
  assert.equal(seen.url, 'https://openrouter.ai/api/v1/key'); assert.equal(seen.auth, 'Bearer sk-or-secret'); assert.equal(seen.method, undefined);
  assert.deepEqual(r, { ok: true, freeTier: false, limit: 10, remaining: 7.5, reset: 'monthly', usageMonthly: 2.5 });
  assert.ok(!JSON.stringify(r).includes('sk-or'));
  const noCap = await keyInfo('k', { fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ data: { limit: null, limit_remaining: null, is_free_tier: true } }) }) });
  assert.equal(noCap.limit, null); assert.equal(noCap.remaining, null); assert.equal(noCap.freeTier, true); assert.equal(noCap.usageMonthly, 0);
  assert.deepEqual(await keyInfo('', { fetchFn: ok }), { ok: false, error: 'no-key' });
  assert.deepEqual(await keyInfo('bad', { fetchFn: async () => ({ ok: false, status: 401, json: async () => ({ error: { code: 401 } }) }) }), { ok: false, error: 'invalid' });
  assert.deepEqual(await keyInfo('k', { fetchFn: async () => ({ ok: false, status: 500, json: async () => ({}) }) }), { ok: false, error: 'http', status: 500 });
  assert.deepEqual(await keyInfo('k', { fetchFn: async () => { throw new Error('down'); } }), { ok: false, error: 'network' });
});
