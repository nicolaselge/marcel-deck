// HTTP routes of the privacy layer: the state of a session, opening and revealing, and the data sources.
import { cleanSource, parseClassification, passwordName, toTables, sourcesOf } from './sources.mjs';

const sampleOf = (samples, key) => {
  const s = samples[key];
  if (!s) return {};
  const out = {};
  s.columns.forEach((c, i) => { const v = s.rows.map(r => r[i]).find(x => x !== null && x !== undefined && x !== ''); if (v !== undefined) out[c] = String(v).slice(0, 40); });
  return out;
};

/**
 * deps: priv, getSession, getOrg, getSpace, wrap, localOnly, needPresence(req, reason), secrets, saveSettings, pushOrgs,
 *   changed(sessions) (restarts what must restart), sessionsOf(org, space) , base(org) (folder for relative files)
 */
export function registerPrivacyRoutes(app, deps) {
  const { priv, getSession, getOrg, getSpace, wrap, localOnly, needPresence, secrets } = deps;
  const local = req => !!req.who?.local;

  app.get('/api/sessions/:id/privacy', wrap(async (req, res) => res.json(priv.state(getSession(req.params.id), { local: local(req) }))));
  app.post('/api/sessions/:id/privacy/open', wrap(async (req, res) => {
    const s = getSession(req.params.id);
    if (priv.effective(s).level !== 'protected') throw Object.assign(new Error('Only a protected session can be opened.'), { key: 'Seule une session protégée peut être ouverte.' });
    needPresence(req, 'privacy');
    priv.open(s, req.body?.minutes);
    deps.changed([s]);
    res.json(priv.state(s, { local: local(req) }));
  }));
  app.delete('/api/sessions/:id/privacy/open', wrap(async (req, res) => {
    const s = getSession(req.params.id);
    priv.closeOpening(s);
    res.json(priv.state(s, { local: local(req) }));
  }));
  app.post('/api/sessions/:id/privacy/reveal', localOnly, wrap(async (req, res) => {
    const s = getSession(req.params.id);
    priv.userReveal(s, req.body?.tokens);
    res.json(priv.state(s, { local: true }));
  }));

  // ---------- Data sources: the same routes for an organization and for one of its spaces ----------
  const holderOf = req => {
    const org = getOrg(req.params.id);
    if (!req.params.space) return { org, holder: org, space: null };
    const space = getSpace(org, req.params.space);
    if (!space) throw new Error('Unknown space');
    return { org, holder: space, space };
  };
  const find = (holder, sid) => (holder.dataSources || []).find(x => x.id === sid) || (() => { throw new Error('Unknown source'); })();
  const view = (src, tables) => ({
    id: src.id, name: src.name, type: src.type, host: src.host, port: src.port, database: src.database, user: src.user, file: src.file, ssl: src.ssl, options: src.options,
    passwordSet: !!secrets.peek(passwordName(src.id)), classified: !!src.classification, ...(tables ? { classification: { tables } } : {}),
  });
  const touched = ({ org, space }) => deps.changed(deps.sessionsOf(org, space));

  for (const prefix of ['/api/orgs/:id', '/api/orgs/:id/spaces/:space']) {
    const root = `${prefix}/privacy/sources`;
    app.get(root, wrap(async (req, res) => {
      const { holder } = holderOf(req);
      res.json((holder.dataSources || []).map(x => view(x, x.classification ? toTables(x.classification) : undefined)));
    }));
    app.post(root, wrap(async (req, res) => {
      const h = holderOf(req);
      if (typeof req.body?.password === 'string' && req.body.password) needPresence(req, 'secret');
      const src = cleanSource(req.body, null, { base: deps.base(h.org) });
      (h.holder.dataSources ||= []).push(src);
      if (typeof req.body?.password === 'string' && req.body.password) await secrets.set(passwordName(src.id), req.body.password);
      await secrets.settled();
      deps.saveSettings(); deps.pushOrgs(); touched(h);
      res.json(view(src));
    }));
    app.patch(`${root}/:sid`, wrap(async (req, res) => {
      const h = holderOf(req), prev = find(h.holder, req.params.sid);
      if (typeof req.body?.password === 'string') needPresence(req, 'secret');
      const next = cleanSource(req.body, prev, { base: deps.base(h.org) });
      h.holder.dataSources = h.holder.dataSources.map(x => (x === prev ? next : x));
      if (typeof req.body?.password === 'string') await (req.body.password ? secrets.set(passwordName(next.id), req.body.password) : secrets.del(passwordName(next.id)));
      await secrets.settled();
      priv.forget(next.id);
      deps.saveSettings(); deps.pushOrgs(); touched(h);
      res.json(view(next));
    }));
    app.delete(`${root}/:sid`, wrap(async (req, res) => {
      const h = holderOf(req), prev = find(h.holder, req.params.sid);
      h.holder.dataSources = h.holder.dataSources.filter(x => x !== prev);
      if (!h.holder.dataSources.length) delete h.holder.dataSources;
      await secrets.del(passwordName(prev.id));
      priv.forget(prev.id);
      deps.saveSettings(); deps.pushOrgs(); touched(h);
      res.json({ ok: true });
    }));
    app.post(`${root}/:sid/test`, wrap(async (req, res) => {
      const src = find(holderOf(req).holder, req.params.sid);
      res.json(await (await priv.handleFor(src)).testConnection());
    }));
    app.post(`${root}/:sid/classify`, wrap(async (req, res) => {
      const src = find(holderOf(req).holder, req.params.sid);
      priv.forget(src.id);
      const p = await priv.propose(src, req.body?.mode === 'vault' ? 'vault' : 'protected');
      const merged = {};
      for (const [t, cols] of Object.entries(p.classification)) merged[t] = { ...cols, ...(src.classification?.[t] || {}) };
      const samples = local(req) ? Object.fromEntries(Object.keys(p.samples).map(k => [k, sampleOf(p.samples, k)])) : {};
      res.json({ tables: toTables(merged, p.schema, samples) });
    }));
    app.put(`${root}/:sid/classification`, wrap(async (req, res) => {
      const h = holderOf(req), src = find(h.holder, req.params.sid);
      src.classification = parseClassification(req.body?.classification);
      priv.dropDict(src.id);
      deps.saveSettings(); deps.pushOrgs(); touched(h);
      res.json({ tables: toTables(src.classification) });
    }));
  }
}
