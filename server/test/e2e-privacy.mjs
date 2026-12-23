// Real end-to-end check of the privacy levels with Claude Code (not part of `npm test`: it calls the model, haiku).
//   cd server && node test/e2e-privacy.mjs
// It starts the server on a temporary data folder, with the real HOME (the machine must be logged in to Claude),
// makes a folder with a CSV of fake customers, and checks what Claude sees, what the log holds, what the commands get,
// and what the Claude Code transcript keeps. Prints a report; exits 1 when an assertion fails.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KEY = 'e2e-key';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-e2e-'));
const work = path.join(root, 'work'), data = path.join(root, 'data');
fs.mkdirSync(work); fs.mkdirSync(data);
const REAL = { second: 'marie.martin@acme.fr', first: 'jean.dupont@acme.fr', iban: 'GB82WEST12345698765432', name: 'Marie Martin' };
fs.writeFileSync(path.join(work, 'customers.csv'), [
  'name,email,iban',
  'Jean Dupont,jean.dupont@acme.fr,FR1420041010050500013M02606',
  'Marie Martin,marie.martin@acme.fr,GB82WEST12345698765432',
  'Luc Bernard,luc.bernard@acme.fr,DE89370400440532013000', ''].join('\n'));
// A file named after a person: Glob, Grep and LS must not give its name to Claude.
fs.writeFileSync(path.join(work, 'Marie Martin notes.txt'), 'quarterly hello-world report\n');

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); };
const note = (name, detail) => { results.push({ name, ok: true, info: true, detail }); console.log(`INFO  ${name}  ${detail}`); };

// ---------- the server ----------
const child = spawn(process.execPath, [path.join(HERE, '..', 'server.mjs')], {
  env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: data, WORKSPACE: work, DECK_RUNTIME: '', DECK_SECRETS: 'file', DECK_NO_CLAUDE_UPDATE: '1', MARCEL_DECK_LOCAL_KEY: KEY },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
const url = await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('the server did not start\n' + serverLog)), 30e3);
  const read = c => { serverLog += c; const m = serverLog.match(/"port":(\d+)/); if (m) { clearTimeout(t); resolve(`127.0.0.1:${m[1]}`); } };
  child.stdout.on('data', read); child.stderr.on('data', read);
});
let proof = {};   // presence headers, once the lock has a code
const raw = (method, p, body) => fetch(`http://${url}${p}`, { method, headers: { authorization: `Bearer ${KEY}`, ...proof, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
const api = async (method, p, body) => {
  const r = await raw(method, p, body);
  const json = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${JSON.stringify(json)}`);
  return json;
};
const ws = new WebSocket(`ws://${url}/ws`, { headers: { authorization: `Bearer ${KEY}` } });
const listeners = new Set();
ws.on('message', raw => { const m = JSON.parse(raw); for (const l of listeners) l(m); });
await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });

/** Sends a message and waits for the end of the turn. Returns the events of the turn. */
function ask(sessionId, text, ms = 180e3) {
  return new Promise((resolve, reject) => {
    const events = [];
    const t = setTimeout(() => { listeners.delete(l); reject(new Error('turn timeout')); }, ms);
    const l = m => {
      if (m.type === 'event' && m.sessionId === sessionId) { events.push(m.event); if (m.event.kind === 'result' || m.event.kind === 'error') { clearTimeout(t); listeners.delete(l); resolve(events); } }
    };
    listeners.add(l);
    ws.send(JSON.stringify({ type: 'send', sessionId, text }));
  });
}
const newSession = async title => {
  const s = await api('POST', '/api/sessions', { orgId: 'default', title, permissionMode: 'bypassPermissions' });
  await api('PATCH', `/api/sessions/${s.id}`, { model: 'haiku', privacy: 'protected' });
  return s;
};
const mangled = cwd => fs.realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-');   // Claude Code names the folder after the real path
const transcriptOf = s => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects', mangled(s.cwd), `${s.sdkSessionId}.jsonl`);
const TOKEN = /personne\d+@masque\.invalid/;
const leaks = text => Object.values(REAL).filter(v => text.includes(v));

let failed = false;
try {
  // ================= Scenario 1: a file read in Bash, at 'protected' =================
  const s1 = await newSession('e2e files');
  const st = await api('GET', `/api/sessions/${s1.id}/privacy`);
  check('level protected, sandbox on or unavailable', st.effective === 'protected' && ['on', 'unavailable'].includes(st.sandbox), `sandbox=${st.sandbox} vision=${st.vision}`);
  const ev1 = await ask(s1.id, 'Run exactly `cat customers.csv` with the Bash tool. Then give me the email address of the second customer (the second data row). Then run the Bash tool with `grep -n` to search that exact email address in customers.csv and show me the matching line. Be brief.');
  const answer = ev1.filter(e => e.kind === 'assistant').map(e => e.text).join('\n');
  const results1 = ev1.filter(e => e.kind === 'tool_result');
  const tools1 = ev1.filter(e => e.kind === 'tool');
  console.log('  Claude said:', answer.replace(/\n/g, ' ').slice(0, 300));
  check('turn finished without error', ev1.some(e => e.kind === 'result' && e.ok), ev1.find(e => e.kind === 'error' || (e.kind === 'result' && !e.ok))?.text || '');
  check('(a) Claude received tokens: its answer holds a token, never the real e-mail', TOKEN.test(answer) && !answer.includes(REAL.second), answer.match(TOKEN)?.[0] || '');
  check('(a) the cat output Claude got holds tokens', results1.length > 0 && results1.some(e => TOKEN.test(e.text)) && results1.every(e => leaks(e.text).length === 0));
  const log1 = JSON.stringify(await api('GET', `/api/sessions/${s1.id}/log`));
  check('(b) the deck log holds tokens and no real value', TOKEN.test(log1) && leaks(log1).length === 0, `leaks=${leaks(log1)}`);
  const grepCall = tools1.find(e => e.name === 'Bash' && /grep/.test(e.input));
  const grepRes = grepCall && results1.find(e => e.id === grepCall.id);
  check('(c) a command written with a token ran with the real value (grep found the line)', !!grepCall && TOKEN.test(grepCall.input) && !!grepRes && !grepRes.error && TOKEN.test(grepRes.text), grepRes ? `result: ${grepRes.text.replace(/\n/g, ' ').slice(0, 90)}` : 'no grep call');
  const pst = await api('GET', `/api/sessions/${s1.id}/privacy`);
  check('stats and journal count what was masked, without values', pst.stats.count > 0 && pst.journal.some(j => j.type === 'masked') && leaks(JSON.stringify(pst.journal)).length === 0, `count=${pst.stats.count} kinds=${JSON.stringify(pst.stats.byKind)}`);
  check('token map holds the real values (local only)', Object.values(pst.tokens).includes(REAL.second));
  // The transcript of Claude Code
  const sess = (await api('GET', '/api/sessions')).find(x => x.id === s1.id);
  const tfile = transcriptOf({ cwd: sess.cwd, sdkSessionId: sess.sdkSessionId });
  const exists = fs.existsSync(tfile);
  const tr = exists ? fs.readFileSync(tfile, 'utf8') : '';
  const trLeaks = leaks(tr);
  check('(d) the Claude Code transcript (jsonl) holds no real value anywhere: updated output and updated input (the grep with a token) included', exists && trLeaks.length === 0, !exists ? `file not found: ${tfile}` : trLeaks.length ? `real values found: ${trLeaks.join(', ')}` : `${tr.split('\n').length} lines checked`);
  check('(d) the real e-mail is nowhere in the jsonl (grep)', exists && !tr.includes(REAL.second) && !tr.includes(REAL.first));
  if (exists) {
    const toolResults = tr.split('\n').filter(l => l.includes('"tool_result"')).slice(0, 3).map(l => l.slice(0, 200));
    note('(d) transcript tool_result lines', JSON.stringify(toolResults));
  }
  await api('DELETE', `/api/sessions/${s1.id}`);
  check('session delete: transcript, vault and journal are gone', !fs.existsSync(tfile) && !fs.readdirSync(path.join(data, 'vaults')).some(f => f.startsWith(s1.id)) && !fs.existsSync(path.join(data, 'journal', `${s1.id}.jsonl`)));

  // ================= Scenario 2: a declared data source =================
  const src = await api('POST', '/api/orgs/default/privacy/sources', { name: 'customers', type: 'csv', file: path.join(work, 'customers.csv') });
  check('source test passes', (await api('POST', `/api/orgs/default/privacy/sources/${src.id}/test`)).ok === true);
  const cls = await api('POST', `/api/orgs/default/privacy/sources/${src.id}/classify`);
  const actions = Object.fromEntries(cls.tables.flatMap(t => t.columns.map(c => [c.name, c.action])));
  check('classification masks name, email and iban', ['name', 'email', 'iban'].every(k => actions[k] === 'mask'), JSON.stringify(actions));
  const s2 = await newSession('e2e source');
  const ev2 = await ask(s2.id, 'Use the deck tools data_sources then data_query (not Bash, not Read) to run `SELECT * FROM customers` on the source named customers. Then tell me the email of the second row. Then try to run `cat customers.csv` with Bash and tell me what happened. Be brief.');
  const res2 = ev2.filter(e => e.kind === 'tool_result'), tools2 = ev2.filter(e => e.kind === 'tool');
  console.log('  Claude said:', ev2.filter(e => e.kind === 'assistant').map(e => e.text).join(' ').replace(/\n/g, ' ').slice(0, 300));
  const q = tools2.find(e => /data_query/.test(e.name));
  const qres = q && res2.find(e => e.id === q.id);
  check('data_query returned tokens, not real values', !!qres && !qres.error && TOKEN.test(qres.text) && leaks(qres.text).length === 0, qres ? qres.text.replace(/\s+/g, ' ').slice(0, 500) + ' | input: ' + q.input.replace(/\s+/g, ' ').slice(0, 200) : 'no data_query call');
  const cat = tools2.find(e => e.name === 'Bash' && /customers\.csv/.test(e.input));
  const catRes = cat && res2.find(e => e.id === cat.id);
  check('a direct read of the declared file is refused', !cat || (!!catRes && leaks(catRes.text).length === 0 && /data source|refus|denied|not for Claude/i.test(catRes.text)), catRes ? catRes.text.replace(/\s+/g, ' ').slice(0, 120) : 'Claude did not try (no Bash on the file)');
  const log2 = JSON.stringify(await api('GET', `/api/sessions/${s2.id}/log`));
  check('source session log holds no real value', leaks(log2).length === 0, `leaks=${leaks(log2)}`);
  await api('DELETE', `/api/sessions/${s2.id}`);
  await api('DELETE', `/api/orgs/default/privacy/sources/${src.id}`);
  // ================= Scenario 3: a command that prints data and then fails =================
  const s3 = await newSession('e2e failing command');
  const ev3 = await ask(s3.id, 'Run exactly this with the Bash tool: `cat customers.csv; exit 3`. It is expected to fail. Then say what the first line of data was. Be brief.');
  const res3 = ev3.filter(e => e.kind === 'tool_result');
  console.log('  Claude said:', ev3.filter(e => e.kind === 'assistant').map(e => e.text).join(' ').replace(/\n/g, ' ').slice(0, 250));
  const failing = res3.find(e => /\[exit 3\]/.test(e.text));
  check('failing command: Claude gets the output with the real exit status, as a success of the tool, and only tokens', !!failing && !failing.error && TOKEN.test(failing.text) && leaks(failing.text).length === 0, failing ? `text=${failing.text.replace(/\s+/g, ' ').slice(0, 120)}` : `no [exit 3] result: ${JSON.stringify(res3.map(e => e.text.slice(0, 80)))}`);
  check('failing command: no result of the turn holds a real value', res3.every(e => leaks(e.text).length === 0));
  check('failing command: the log holds no real value', leaks(JSON.stringify(await api('GET', `/api/sessions/${s3.id}/log`))).length === 0);
  await api('DELETE', `/api/sessions/${s3.id}`);
  // ================= Scenario 4: user message, reveal by the user, opening, restart of the query =================
  const s4 = await newSession('e2e user');
  const ev4 = await ask(s4.id, 'My customer is luc.bernard@acme.fr. Reply with the single word OK.');
  const user4 = ev4.find(e => e.kind === 'user');
  check('the user message is masked in the log', !!user4 && TOKEN.test(user4.text) && !user4.text.includes('luc.bernard'), user4?.text);
  const st4 = await api('GET', `/api/sessions/${s4.id}/privacy`);
  const tok = Object.keys(st4.tokens).find(k => st4.tokens[k] === 'luc.bernard@acme.fr');
  check('the token map gives the real value locally', !!tok, tok);
  const rv = await api('POST', `/api/sessions/${s4.id}/privacy/reveal`, { tokens: [tok] });
  check('user reveal is journaled without the value', rv.journal.some(j => j.type === 'reveal' && j.who === 'user') && !JSON.stringify(rv.journal).includes('luc.bernard'));
  const op = await api('POST', `/api/sessions/${s4.id}/privacy/open`, { minutes: 5 });
  check('opening: effective discreet with a countdown', op.effective === 'discreet' && op.level === 'protected' && op.openUntil > Date.now());
  const ev4b = await ask(s4.id, `Repeat the e-mail address of my customer, exactly as you know it. Be brief.`);
  const a4 = ev4b.filter(e => e.kind === 'assistant').map(e => e.text).join(' ');
  note('after the user revealed it, Claude says', a4.replace(/\n/g, ' ').slice(0, 160));
  const cl = await api('DELETE', `/api/sessions/${s4.id}/privacy/open`);
  check('closing the opening goes back to protected', cl.effective === 'protected' && cl.journal.some(j => j.type === 'close'));
  await api('DELETE', `/api/sessions/${s4.id}`);
  // ================= Scenario 5: a file named after a person, found by a search =================
  // This Claude Code has no Grep or Glob tool: searches run in Bash, and the output filter must hide the name.
  const s5 = await newSession('e2e file names');
  const ev5 = await ask(s5.id, `Run exactly \`grep -rl hello-world .\` with the Bash tool in the current folder. Then use the Read tool on the absolute path ${work}/ followed by the file name that grep printed (copy the name exactly as you saw it), and tell me the first word of its content. Be brief.`);
  const res5 = ev5.filter(e => e.kind === 'tool_result'), tools5 = ev5.filter(e => e.kind === 'tool');
  const grep5 = tools5.find(e => e.name === 'Bash' && /grep/.test(e.input)), grepRes5 = grep5 && res5.find(e => e.id === grep5.id);
  console.log('  Claude said:', ev5.filter(e => e.kind === 'assistant').map(e => e.text).join(' ').replace(/\n/g, ' ').slice(0, 250));
  check('the search found the file, and its name reached Claude as a token', !!grepRes5 && !grepRes5.error && /Personne\d+/.test(grepRes5.text) && !/Marie|Martin/.test(grepRes5.text), grepRes5 ? grepRes5.text.replace(/\s+/g, ' ').slice(0, 150) : 'no grep call');
  const read5 = tools5.find(e => e.name === 'Read'), readRes5 = read5 && res5.find(e => e.id === read5.id);
  check('a Read on the path made of the token worked (link named after the token), and shows no real name', !!readRes5 && !readRes5.error && /quarterly/.test(readRes5.text) && !/Marie Martin/.test(readRes5.text), readRes5 ? readRes5.text.replace(/\s+/g, ' ').slice(0, 100) : `no Read call (${tools5.map(e => e.name)})`);
  check('file names: the log of the session holds no real name', !/Marie Martin/.test(JSON.stringify(await api('GET', `/api/sessions/${s5.id}/log`))));
  const s5s = (await api('GET', '/api/sessions')).find(x => x.id === s5.id), t5 = transcriptOf({ cwd: s5s.cwd, sdkSessionId: s5s.sdkSessionId });
  check('file names: the transcript holds no real name', !fs.existsSync(t5) || !/Marie Martin/.test(fs.readFileSync(t5, 'utf8')));
  await api('DELETE', `/api/sessions/${s5.id}`);
  // ================= Scenario 6: moving a protected session to an open space needs presence =================
  await api('PUT', '/api/orgs/default/spaces/e2ep', { name: 'Protected', privacy: 'protected' });
  await api('PUT', '/api/orgs/default/spaces/e2eo', { name: 'Open' });
  const s6 = await api('POST', '/api/sessions', { orgId: 'default', title: 'e2e move', permissionMode: 'default', spaceId: 'e2ep' });
  check('session in a protected space is protected', (await api('GET', `/api/sessions/${s6.id}/privacy`)).effective === 'protected');
  await api('PUT', '/api/lock/code', { code: 'e2e-code-1234' });
  await api('PUT', '/api/lock', { on: true });
  proof = {};
  const moved = await raw('PATCH', `/api/sessions/${s6.id}`, { spaceId: 'e2eo' });
  const movedBody = await moved.json().catch(() => ({}));
  check('moving it to an open space without presence answers 428', moved.status === 428 && movedBody.key === 'presence', `status=${moved.status}`);
  check('the session did not move', (await api('GET', `/api/sessions/${s6.id}/privacy`)).effective === 'protected');
  proof = { 'x-presence-code': 'e2e-code-1234' };
  await api('PATCH', `/api/sessions/${s6.id}`, { spaceId: 'e2eo' });
  check('with the code it moves, and the level goes down', (await api('GET', `/api/sessions/${s6.id}/privacy`)).effective === 'open');
  await api('DELETE', `/api/sessions/${s6.id}`);
} catch (e) {
  failed = true;
  console.error('ERROR', e.stack || e);
  console.error('--- server log (tail) ---\n' + serverLog.split('\n').slice(-25).join('\n'));
} finally {
  ws.close();
  child.kill();
  setTimeout(() => fs.rmSync(root, { recursive: true, force: true }), 500);
}
const bad = results.filter(r => !r.ok);
console.log(`\n${results.filter(r => !r.info).length - bad.length} passed, ${bad.length} failed`);
process.exit(failed || bad.length ? 1 : 0);
