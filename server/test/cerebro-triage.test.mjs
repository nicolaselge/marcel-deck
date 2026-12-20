// Tests of the Cerebro triage: the one switch, the experts and their domains, the science sources file, the policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { cerebroOn, deckAgents, DECK_AGENTS, CEREBRO_POLICY, SOURCES_FILE, METHOD_FILE, EXPERT_DOMAINS } from '../usage.mjs';

const experts = a => Object.keys(a).filter(n => n.startsWith('deck-expert-'));

test('cerebroOn: smartAgents migrates, cerebro.on overrides', () => {
  assert.equal(cerebroOn({}), true);
  assert.equal(cerebroOn({ smartAgents: false }), false);
  assert.equal(cerebroOn({ smartAgents: false, cerebro: {} }), false);
  assert.equal(cerebroOn({ smartAgents: false, cerebro: { on: true } }), true);
  assert.equal(cerebroOn({ smartAgents: true, cerebro: { on: false } }), false);
});

test('experts: all five by default, read-only, sonnet', () => {
  const a = deckAgents({});
  assert.deepEqual(experts(a).sort(), ['deck-expert-3d', 'deck-expert-business', 'deck-expert-design', 'deck-expert-dev', 'deck-expert-science']);
  for (const n of experts(a)) {
    assert.equal(a[n].model, 'sonnet');
    assert.equal(a[n].effort, 'medium');
    assert.deepEqual(a[n].tools, ['Read', 'Grep', 'Glob', 'Bash', 'WebFetch', 'WebSearch', 'mcp__deck__brain_search', 'mcp__deck__brain_read']);   // read the brain, never write it
    assert.ok(!a[n].description.includes('\n'));
  }
  assert.deepEqual(deckAgents({}), deckAgents({ cerebro: { on: true } }), 'same settings, same agents');
});

test('experts are filtered by org.cerebro.domains', () => {
  assert.deepEqual(experts(deckAgents({ cerebro: { domains: ['dev', 'science'] } })).sort(), ['deck-expert-dev', 'deck-expert-science']);
  assert.deepEqual(experts(deckAgents({ cerebro: { domains: [] } })), []);
  assert.ok(deckAgents({ cerebro: { domains: [] } })['deck-scout'], 'base agents stay');
  assert.equal(experts(DECK_AGENTS).length, EXPERT_DOMAINS.length);
});

test('science expert holds the real path of sources.md', () => {
  const p = deckAgents({})['deck-expert-science'].prompt;
  assert.ok(p.includes(SOURCES_FILE));
  assert.ok(fs.existsSync(SOURCES_FILE));
  assert.ok(fs.readFileSync(SOURCES_FILE, 'utf8').includes('https://api.gbif.org/v1/species/match'));
  assert.ok(p.includes(METHOD_FILE) && CEREBRO_POLICY.includes(METHOD_FILE));
  const m = fs.readFileSync(METHOD_FILE, 'utf8');
  for (const part of ['Realism contract', 'coherence matrix', 'independent verifier', 'Facts in the brain']) assert.ok(m.toLowerCase().includes(part.toLowerCase()), part);
  assert.doesNotMatch(p + CEREBRO_POLICY, /realisme-scientifique|\.claude\/skills|cerebro:/);   // nothing tied to a Claude account
});

test('CEREBRO_POLICY names every expert', () => {
  for (const n of experts(DECK_AGENTS)) assert.ok(CEREBRO_POLICY.includes(n), n);
  assert.match(CEREBRO_POLICY, /council/);
});
