// Downloads, one at a time: resumable (<file>.part + Range), checked (size and SHA-256) before a file gets its name.
// Progress goes to `onChange` at most four times a second.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeFetch, fileUrl, validPath } from './hf.mjs';
import { localName } from './store.mjs';
import { freeDisk } from './profile.mjs';
import { uerr } from './errors.mjs';

const GB = 1024 ** 3;
const STALL_MS = 60000;   // no byte for a minute: the connection is dropped and tried again
const TRIES = 4;

/** SHA-256 of what a file already holds, to go on hashing where a download stopped. */
async function hashOf(file) {
  const h = crypto.createHash('sha256');
  try { for await (const chunk of fs.createReadStream(file, { highWaterMark: 4 << 20 })) h.update(chunk); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return h;
}

export function createDownloader(store, { onChange = () => {}, fetchFn = fetch, freeDiskFn = freeDisk, mirror = () => store.settings().mirror } = {}) {
  const jobs = new Map();   // id -> job
  const order = [];         // ids waiting, in order
  let current = null;

  const view = j => ({ id: j.id, name: j.entry.name, state: j.state, done: j.done, total: j.total, speed: j.speed, error: j.error || null, file: Math.min(j.fileIndex + 1, j.entry.files.length), files: j.entry.files.length });
  let last = 0;
  const notify = (j, force) => { const now = Date.now(); if (!force && now - last < 250) return; last = now; onChange(view(j)); };

  /** Bytes still to fetch for an entry (what the .part files already hold is counted). */
  function remaining(entry) {
    let n = 0;
    for (const f of entry.files) {
      const target = path.join(store.dirOf(entry.id), localName(f.path));
      if (fs.existsSync(target)) continue;
      let have = 0; try { have = fs.statSync(target + '.part').size; } catch { /* none */ }
      n += Math.max(0, f.size - have);
    }
    return n;
  }

  /** Free disk check: the files, plus 10 %, plus 2 GB for the system. */
  function checkDisk(entry) {
    const need = remaining(entry);
    const free = freeDiskFn(store.root);
    if (need * 1.1 + 2 * GB > free) {
      throw uerr('Pas assez de place sur le disque : il faut {need} Go, il reste {free} Go.', { need: (need * 1.1 / GB + 2).toFixed(1), free: (free / GB).toFixed(1) }, 'DISK');
    }
  }

  async function fetchFile(j, f, signal) {
    if (!validPath(f.path)) throw new Error(`Chemin refusé : ${f.path}`);
    if (!/^[a-f0-9]{64}$/.test(f.sha256 || '')) throw new Error(`Empreinte SHA-256 absente pour ${f.path}`);
    const dir = store.dirOf(j.id);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const target = path.join(dir, localName(f.path)), part = target + '.part';
    if (fs.existsSync(target)) return;
    for (let attempt = 1; ; attempt++) {
      let have = 0; try { have = fs.statSync(part).size; } catch { /* new */ }
      if (have > f.size) { await fsp.rm(part, { force: true }); have = 0; }
      const hash = await hashOf(part);
      const base = j.entry.files.slice(0, j.fileIndex).reduce((n, x) => n + x.size, 0);   // the files already done
      try {
        if (have < f.size) {
          const ctrl = new AbortController(), stop = () => ctrl.abort(signal.reason);
          signal.addEventListener('abort', stop, { once: true });
          let stall = setTimeout(() => ctrl.abort(new Error('stall')), STALL_MS);
          try {
            const r = await safeFetch(fileUrl(j.entry.repo, f.path, mirror()), { headers: have ? { Range: `bytes=${have}-` } : {}, signal: ctrl.signal, mirror: mirror(), fetchFn });
            if (r.status === 429 || r.status >= 500) { const e = new Error(`HTTP ${r.status}`); e.retry = true; throw e; }
            if (r.status === 401 || r.status === 403) throw uerr('Ce dépôt demande un compte Hugging Face.');
            if (!(r.status === 206 || (r.status === 200 && !have) || (r.status === 200 && have))) throw new Error(`HTTP ${r.status}`);
            // A server that ignores the range sends the whole file: start again from zero.
            const append = r.status === 206 && have > 0;
            if (!append) have = 0;   // the write below starts the file again ('w')
            const h = append ? hash : crypto.createHash('sha256');
            const out = fs.createWriteStream(part, { flags: append ? 'a' : 'w', mode: 0o600 });
            let got = have, tick = Date.now(), tickBytes = got;
            j.done = base + got;
            try {
              for await (const chunk of r.body) {
                clearTimeout(stall); stall = setTimeout(() => ctrl.abort(new Error('stall')), STALL_MS);
                got += chunk.length;
                if (got > f.size) throw uerr('Le fichier reçu est plus grand que prévu.');
                h.update(chunk);
                if (!out.write(chunk)) await new Promise(res => out.once('drain', res));
                j.done = base + got;
                const now = Date.now();
                if (now - tick >= 1000) { j.speed = Math.round((got - tickBytes) * 1000 / (now - tick)); tick = now; tickBytes = got; }
                notify(j);
              }
            } finally { await new Promise(res => out.end(res)); }
            if (got !== f.size) { const e = new Error('Téléchargement interrompu.'); e.retry = true; throw e; }
            const digest = h.digest('hex');
            if (digest !== f.sha256) { await fsp.rm(part, { force: true }); throw uerr('Fichier altéré : son empreinte ne correspond pas ({file}).', { file: f.path }); }
          } finally { clearTimeout(stall); signal.removeEventListener('abort', stop); }
        } else {
          const digest = hash.digest('hex');
          if (digest !== f.sha256) { await fsp.rm(part, { force: true }); throw uerr('Fichier altéré : son empreinte ne correspond pas ({file}).', { file: f.path }); }
        }
        await fsp.rename(part, target);
        return;
      } catch (e) {
        if (signal.aborted) throw signal.reason || e;
        j.done = base + (fs.existsSync(part) ? fs.statSync(part).size : 0);
        const retry = e.retry || e.message === 'stall' || /fetch failed|ECONNRESET|socket|terminated|other side closed/i.test(e.message || '') || e.cause;
        if (!retry || attempt >= TRIES) throw e;
        await new Promise(res => setTimeout(res, Math.min(30000, 2000 * 2 ** attempt)));
      }
    }
  }

  async function run() {
    if (current) return;
    const id = order.shift();
    if (!id) return;
    const j = jobs.get(id);
    if (!j || j.state !== 'waiting') return run();
    current = j;
    j.state = 'running'; j.error = null; j.ctrl = new AbortController();
    notify(j, true);
    try {
      checkDisk(j.entry);
      for (j.fileIndex = 0; j.fileIndex < j.entry.files.length; j.fileIndex++) await fetchFile(j, j.entry.files[j.fileIndex], j.ctrl.signal);
      store.add(j.entry, { source: j.source });
      j.state = 'done'; j.done = j.total;
      notify(j, true);
      jobs.delete(id);
    } catch (e) {
      if (j.state === 'cancelling') {
        await fsp.rm(store.dirOf(id), { recursive: true, force: true }).catch(() => {});
        j.state = 'cancelled'; jobs.delete(id);
      } else if (j.state === 'pausing') j.state = 'paused';
      else { j.state = 'error'; j.error = e.message || String(e); }
      notify(j, true);
    } finally {
      current = null;
      setImmediate(run);
    }
  }

  return {
    /** Queues a model. Throws at once when the disk is too small. */
    start(entry, { source = 'catalog' } = {}) {
      if (store.get(entry.id)) throw uerr('Ce modèle est déjà installé.');
      const old = jobs.get(entry.id);
      if (old && ['waiting', 'running'].includes(old.state)) return view(old);
      checkDisk(entry);
      const total = entry.files.reduce((n, f) => n + f.size, 0);
      const j = { id: entry.id, entry, source, state: 'waiting', done: total - remaining(entry), total, speed: 0, fileIndex: 0 };
      jobs.set(entry.id, j); order.push(entry.id);
      notify(j, true);
      setImmediate(run);
      return view(j);
    },
    pause(id) {
      const j = jobs.get(id);
      if (!j) return null;
      if (j.state === 'running') { j.state = 'pausing'; j.ctrl.abort(new Error('paused')); }
      else if (j.state === 'waiting') { j.state = 'paused'; order.splice(order.indexOf(id), 1); notify(j, true); }
      return view(j);
    },
    resume(id) {
      const j = jobs.get(id);
      if (!j || !['paused', 'error'].includes(j.state)) return j ? view(j) : null;
      checkDisk(j.entry);
      j.state = 'waiting'; j.error = null; order.push(id); notify(j, true); setImmediate(run);
      return view(j);
    },
    async cancel(id) {
      const j = jobs.get(id);
      if (!j) { await fsp.rm(store.dirOf(id), { recursive: true, force: true }).catch(() => {}); return null; }
      if (j.state === 'running') { j.state = 'cancelling'; j.ctrl.abort(new Error('cancelled')); return view(j); }
      const i = order.indexOf(id); if (i >= 0) order.splice(i, 1);
      jobs.delete(id);
      await fsp.rm(store.dirOf(id), { recursive: true, force: true }).catch(() => {});
      j.state = 'cancelled'; notify(j, true);
      return view(j);
    },
    list: () => [...jobs.values()].map(view),
    busy: id => jobs.has(id),
  };
}
