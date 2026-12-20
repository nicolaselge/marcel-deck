// Tests of the skills of an organization (orgskills.mjs): discovery, copy, refusals, changes at the source, update, removal.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discover, skillRoots, addSkill, updateSkill, removeSkill, listSkills, pluginFor, pluginDir, MAX_FILES } from '../orgskills.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deck-orgskills-'));
const skill = (dir, name, desc = 'Does ' + name, extra = {}) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\nBody of ${name}\n`);
  for (const [f, c] of Object.entries(extra)) fs.writeFileSync(path.join(dir, f), c);
  return dir;
};
const rejects = (fn, key) => assert.throws(fn, e => (key ? e.key?.startsWith(key) : true));

test('discover finds skills at depth 1 and 3, labels the origin, skips .trash, node_modules and dot-folders', () => {
  const home = tmp(), cfg = tmp();
  skill(path.join(home, '.claude/skills/alpha'), 'alpha');
  skill(path.join(home, '.claude/skills/synced/uuid-1/deep'), 'deep-skill');
  skill(path.join(home, '.claude/skills/.trash/gone'), 'gone');
  skill(path.join(home, '.claude/skills/.hidden/h'), 'hidden');
  skill(path.join(home, '.claude/skills/node_modules/n'), 'nm');
  skill(path.join(home, '.claude/skills/a/b/c/too-deep'), 'too-deep');
  skill(path.join(cfg, 'skills/beta'), 'beta');
  fs.mkdirSync(path.join(home, '.claude/skills/nofm'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude/skills/nofm/SKILL.md'), '# No front matter');
  const list = discover(skillRoots(home, [{ name: 'Work', configDir: cfg }]));
  const names = list.map(s => s.name).sort();
  assert.deepEqual(names, ['alpha', 'beta', 'deep-skill', 'nofm']);
  assert.equal(list.find(s => s.name === 'beta').origin, 'Work');
  assert.equal(list.find(s => s.name === 'alpha').origin, '~/.claude');
  assert.equal(list.find(s => s.name === 'alpha').description, 'Does alpha');
  assert.match(list.find(s => s.name === 'alpha').hash, /^[0-9a-f]{64}$/);
});

test('discover truncates descriptions to 300 characters', () => {
  const home = tmp();
  skill(path.join(home, '.claude/skills/long'), 'long', 'x'.repeat(500));
  assert.equal(discover(skillRoots(home, []))[0].description.length, 300);
});

test('add copies the skill, writes plugin.json and records it', () => {
  const data = tmp(), src = skill(path.join(tmp(), 'My Skill'), 'My Skill', 'desc', { 'extra.txt': 'hi' });
  fs.mkdirSync(path.join(src, 'sub')); fs.writeFileSync(path.join(src, 'sub/f.md'), 'nested');
  const org = { id: 'o1', name: 'Org' };
  const e = addSkill(data, org, src);
  assert.equal(e.slug, 'my-skill');
  assert.equal(org.skills.length, 1);
  const copy = path.join(pluginDir(data, 'o1'), 'skills/my-skill');
  assert.ok(fs.existsSync(path.join(copy, 'SKILL.md')));
  assert.equal(fs.readFileSync(path.join(copy, 'sub/f.md'), 'utf8'), 'nested');
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir(data, 'o1'), '.claude-plugin/plugin.json'), 'utf8'));
  assert.deepEqual(manifest, { name: 'organisation', version: '1.0.0', description: 'Skills added to this organization in Marcel Deck.' });
  assert.equal(pluginFor(data, org), pluginDir(data, 'o1'));
  assert.equal(pluginFor(data, { id: 'o2' }), null);
  assert.ok(e.addedAt && e.hash);
});

test('add refuses a folder without SKILL.md', () => {
  const d = tmp();
  rejects(() => addSkill(tmp(), { id: 'o' }, d), 'Ce dossier ne contient');
  rejects(() => addSkill(tmp(), { id: 'o' }, path.join(d, 'nope')), 'Dossier introuvable');
});

test('add refuses a symlink inside the source', () => {
  const src = skill(path.join(tmp(), 's'), 's'), outside = tmp();
  fs.symlinkSync(outside, path.join(src, 'link'));
  const data = tmp(), org = { id: 'o' };
  rejects(() => addSkill(data, org, src), 'Cette skill contient un lien');
  assert.equal(org.skills?.length || 0, 0);
  assert.equal(fs.existsSync(path.join(pluginDir(data, 'o'), 'skills/s')), false);
});

test('add refuses secret files', () => {
  for (const f of ['.env', '.env.local', 'key.pem', 'server.key', 'credentials.json', 'credentials-prod.json', 'id_rsa', 'id_rsa.pub']) {
    const src = skill(path.join(tmp(), 's'), 's', 'd', { [f]: 'secret' });
    rejects(() => addSkill(tmp(), { id: 'o' }, src), 'Cette skill contient un fichier secret');
  }
});

test('add refuses too many files and too much data', () => {
  const many = skill(path.join(tmp(), 'many'), 'many');
  for (let i = 0; i < MAX_FILES + 1; i++) fs.writeFileSync(path.join(many, `f${i}.txt`), 'x');
  rejects(() => addSkill(tmp(), { id: 'o' }, many), 'Cette skill est trop grosse');
  const big = skill(path.join(tmp(), 'big'), 'big');
  fs.writeFileSync(path.join(big, 'blob.bin'), Buffer.alloc(21 * 1024 * 1024));
  rejects(() => addSkill(tmp(), { id: 'o' }, big), 'Cette skill est trop grosse');
});

test('add refuses a name clash from another source, and the same source twice', () => {
  const data = tmp(), org = { id: 'o' };
  const a = skill(path.join(tmp(), 'a'), 'same'), b = skill(path.join(tmp(), 'b'), 'same');
  addSkill(data, org, a);
  rejects(() => addSkill(data, org, b), 'Une autre skill');
  rejects(() => addSkill(data, org, a), 'Cette skill est déjà');
  assert.equal(org.skills.length, 1);
});

test('list flags sourceChanged and sourceMissing, and hides added skills from available', () => {
  const home = tmp(), data = tmp(), org = { id: 'o', name: 'O' };
  const src = skill(path.join(home, '.claude/skills/one'), 'one');
  skill(path.join(home, '.claude/skills/two'), 'two');
  addSkill(data, org, src);
  const found = () => discover(skillRoots(home, []));
  let l = listSkills(org, found());
  assert.equal(l.added[0].sourceChanged, false);
  assert.deepEqual(l.available.map(s => s.name), ['two']);
  fs.appendFileSync(path.join(src, 'SKILL.md'), 'more\n');
  l = listSkills(org, found());
  assert.equal(l.added[0].sourceChanged, true);
  fs.rmSync(src, { recursive: true });
  l = listSkills(org, found());
  assert.equal(l.added[0].sourceMissing, true);
});

test('update recopies from the source', () => {
  const data = tmp(), org = { id: 'o' }, src = skill(path.join(tmp(), 's'), 's');
  const e = addSkill(data, org, src), old = e.hash;
  fs.writeFileSync(path.join(src, 'new.txt'), 'new');
  fs.appendFileSync(path.join(src, 'SKILL.md'), 'edited\n');
  updateSkill(data, org, 's');
  const copy = path.join(pluginDir(data, 'o'), 'skills/s');
  assert.equal(fs.readFileSync(path.join(copy, 'new.txt'), 'utf8'), 'new');
  assert.match(fs.readFileSync(path.join(copy, 'SKILL.md'), 'utf8'), /edited/);
  assert.notEqual(org.skills[0].hash, old);
  assert.equal(listSkills(org, []).added[0].sourceChanged, false);
});

test('the copy does not depend on the source: it stays when the source is gone', () => {
  const data = tmp(), org = { id: 'o' }, src = skill(path.join(tmp(), 's'), 's');
  addSkill(data, org, src);
  fs.rmSync(src, { recursive: true });
  assert.ok(fs.existsSync(path.join(pluginDir(data, 'o'), 'skills/s/SKILL.md')));
});

test('remove deletes the copy and the record', () => {
  const data = tmp(), org = { id: 'o' };
  addSkill(data, org, skill(path.join(tmp(), 'a'), 'a'));
  addSkill(data, org, skill(path.join(tmp(), 'b'), 'b'));
  removeSkill(data, org, 'a');
  assert.deepEqual(org.skills.map(s => s.slug), ['b']);
  assert.equal(fs.existsSync(path.join(pluginDir(data, 'o'), 'skills/a')), false);
  assert.ok(pluginFor(data, org));
  removeSkill(data, org, 'b');
  assert.equal(org.skills, undefined);
  assert.equal(pluginFor(data, org), null);
  assert.throws(() => removeSkill(data, org, 'b'));
});
