// HTTP routes of the local models screen, and the dictation messages of the WebSocket.
// The routes are behind the deck's own guards (launch key or device session, lock, origin, follow-only devices).

import { createDictation, decodeChunk } from './dictation.mjs';
import { validId } from './store.mjs';
import { validRepo } from './hf.mjs';

/** A route: JSON in, JSON out; an error gives 400 with the sentence the page translates. */
const route = fn => (req, res) => Promise.resolve().then(() => fn(req, res)).then(v => { if (!res.headersSent) res.json(v ?? { ok: true }); })
  .catch(e => res.status(e.code === 'BUSY' ? 503 : 400).json({ error: e.message, key: e.key || e.message, vars: e.vars, code: e.code || null }));

const idOf = req => { const id = String(req.params.id || ''); if (!validId(id)) throw new Error('Identifiant de modèle invalide.'); return id; };

export function registerLocalRoutes(app, { local }) {
  app.get('/api/local', route(() => local.state()));
  app.post('/api/local/models/:id/download', route(req => local.download(idOf(req))));
  app.post('/api/local/models/:id/pause', route(req => local.pause(idOf(req))));
  app.post('/api/local/models/:id/resume', route(req => local.resume(idOf(req))));
  app.post('/api/local/models/:id/cancel', route(req => local.cancel(idOf(req))));
  app.delete('/api/local/models/:id', route(req => local.remove(idOf(req))));
  app.post('/api/local/pack', route(() => local.downloadPack()));
  app.put('/api/local/roles', route(req => local.setRoles(req.body?.roles || {})));
  app.put('/api/local/settings', route(req => local.saveSettings(req.body || {})));
  app.get('/api/local/logs/:role', route(req => ({ lines: local.logs(String(req.params.role)) })));
  // A short test of a model: one question, its answer and its speed.
  app.post('/api/local/test/:role', route(async req => {
    const role = String(req.params.role);
    if (role === 'embed') { const r = await local.embed(['test']); return { ok: true, model: r.model, dims: r.dims }; }
    if (!['chat', 'small'].includes(role)) throw new Error('Rôle inconnu.');
    const r = await local.ask({ role, prompt: String(req.body?.prompt || 'Réponds seulement : OK').slice(0, 2000), maxTokens: 64 });
    return { ok: true, text: r.text, model: r.model, ms: r.ms, tokens: r.tokens };
  }));
  app.get('/api/local/hf/search', route(req => local.hfSearch(String(req.query.q || ''))));
  app.get('/api/local/hf/repo', route(req => { const repo = String(req.query.repo || ''); if (!validRepo(repo)) throw new Error('Nom de dépôt invalide.'); return local.hfRepo(repo); }));
  app.post('/api/local/hf/download', route(req => {
    const repo = String(req.body?.repo || ''), quant = String(req.body?.quant || '');
    if (!validRepo(repo) || !quant || quant.length > 60) throw new Error('Nom de dépôt invalide.');
    return local.hfDownload(repo, quant, { confirm: req.body?.confirm === true });
  }));
}

/**
 * Dictation over the WebSocket. One dictation per socket at a time; the text goes back to this socket only.
 * Messages: dictate.start { id, lang }, dictate.chunk { id, pcm (base64 Int16 16 kHz mono) }, dictate.stop { id }, dictate.cancel { id }.
 * Returns true when the message was a dictation message.
 */
export function dictationMessage(ws, msg, { local, uiLang = () => 'fr' }) {
  if (typeof msg.type !== 'string' || !msg.type.startsWith('dictate.')) return false;
  const send = m => { try { if (ws.readyState === 1) ws.send(JSON.stringify(m)); } catch { /* closing */ } };
  const id = String(msg.id || '').slice(0, 40);
  if (msg.type === 'dictate.start') {
    ws.dictation?.cancel();
    const pref = local.store.settings().dictation?.lang || 'ui';
    const asked = /^[a-z]{2}$/.test(msg.lang || '') ? msg.lang : null;
    const lang = pref === 'auto' ? 'auto' : pref === 'ui' ? (asked || uiLang()) : pref;
    local.dictationStart();
    const d = createDictation({ id, lang, transcribe: (pcm, o) => local.transcribe(pcm, o), send, onEnd: () => { local.dictationEnd(); if (ws.dictation === d) ws.dictation = null; } });
    ws.dictation = d;
    if (!ws.dictationHooked) { ws.dictationHooked = true; ws.on('close', () => ws.dictation?.cancel()); }
    // The voice engine starts now, while the user begins to speak: the first words do not wait for it.
    local.has('voice').then(ok => {
      if (!ok) { send({ type: 'dictate.error', id, message: 'Aucun modèle de voix installé.', key: 'Aucun modèle de voix installé.', code: 'NO_MODEL' }); d.cancel(); return; }
      send({ type: 'dictate.ready', id, lang });
      return local.warm('voice');
    }).catch(e => { send({ type: 'dictate.error', id, message: e.message, key: e.key || e.message, vars: e.vars, code: e.code || null }); d.cancel(); });
    return true;
  }
  const d = ws.dictation;
  if (!d) return true;
  if (msg.type === 'dictate.chunk') {
    try { d.push(decodeChunk(msg.pcm)); } catch (e) { send({ type: 'dictate.error', id, message: e.message, key: e.message }); d.cancel(); }
  } else if (msg.type === 'dictate.stop') d.stop();
  else if (msg.type === 'dictate.cancel') d.cancel();
  return true;
}
