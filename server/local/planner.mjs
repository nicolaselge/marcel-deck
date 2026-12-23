// Chooses what fits on this machine, and how to start it.
// Pure functions of a machine profile (profile.mjs) and a catalog entry: easy to test with invented machines.

const GB = 1024 ** 3, MB = 1024 ** 2;

export const FITS = ['ideal', 'ok', 'tight', 'too-big'];

/** Weights on disk = weights in memory (GGUF is loaded as is). */
export const weightsOf = m => m.files.reduce((n, f) => n + (f.size || 0), 0);

/** Cache bytes at q8_0 (1.0625 bytes per value instead of 2): the engines always start with a q8_0 cache. */
const Q8 = 1.0625 / 2;
export function cacheBytes(m, ctx) {
  // No header data (a model found on Hugging Face before download): a cautious 128 KB per token.
  const per = m.kv?.perToken ?? 128 * 1024, fixed = m.kv?.fixed ?? 0;
  return Math.round((per * ctx + fixed) * Q8);
}

/** Memory a model needs with a context: weights, cache, compute buffers and the runtime. */
export function needOf(m, ctx) {
  if (m.engine === 'stt') return Math.round(weightsOf(m) * 1.3 + 200 * MB);   // whisper: encoder buffers
  const w = weightsOf(m);
  return w + cacheBytes(m, ctx) + Math.round(400 * MB + w * 0.04);
}

/** Memory the engines may use on this machine (bytes), and whether it is shared with the system (Apple Silicon). */
export function capacityOf(p) {
  const ram = p.total;
  if (p.gpu?.unified) return { bytes: p.gpu.memory, unified: true };
  // A discrete GPU holds the layers it can; the rest (or the experts of a MoE) runs from the RAM on the CPU.
  // Half of the RAM at most: the user's own programs keep the rest.
  return { bytes: (p.gpu?.memory || 0) + Math.round(ram * 0.5), unified: false, vram: p.gpu?.memory || 0 };
}

/** Margin kept free: 1.5 GB or 15 %, the larger. */
export const marginOf = bytes => Math.max(1.5 * GB, Math.round(bytes * 0.15));

// What the other engines of the recommended pack take beside a chat model (embeddings + voice).
const PACK_OTHERS = 1.6 * GB;

/**
 * The fit of a model on a machine, and the context it would start with.
 * ideal: a 32K context and room for the other engines; ok: 16K; tight: 4K (or a MoE with experts in RAM); too-big.
 */
export function fitOf(m, p) {
  const cap = capacityOf(p), room = cap.bytes - marginOf(cap.bytes);
  if (m.engine === 'stt') {
    const need = needOf(m, 0);
    return { fit: need * 4 < room ? 'ideal' : need < room ? 'ok' : 'too-big', need, ctx: 0 };
  }
  if (m.role === 'embed') {
    const ctx = 8192, need = needOf(m, ctx);
    return { fit: need * 4 < room ? 'ideal' : need < room ? 'ok' : 'too-big', need, ctx };
  }
  const native = m.context || 32768;
  const at = ctx => needOf(m, Math.min(ctx, native));
  if (at(32768) + PACK_OTHERS <= room) return { fit: 'ideal', need: at(32768), ctx: Math.min(32768, native) };
  if (at(16384) <= room) return { fit: 'ok', need: at(16384), ctx: Math.min(16384, native) };
  if (at(4096) <= room) return { fit: 'tight', need: at(4096), ctx: Math.min(4096, native) };
  // A MoE on a discrete GPU: the experts stay in RAM (--n-cpu-moe), only the shared layers need the GPU.
  if (m.experts && !cap.unified && at(4096) <= Math.round(p.total * 0.6) + (cap.vram || 0)) return { fit: 'tight', need: at(4096), ctx: 4096, moeOffload: true };
  return { fit: 'too-big', need: at(4096), ctx: 4096 };
}

/** Threads for an engine: the performance cores minus one (the user keeps one), 1 at least. */
export const threadsOf = p => Math.max(1, (p.perfCores || 2) - 1);

/**
 * The command-line options of llama-server for a model. `ctx` may be lowered by the caller (a retry after a refusal).
 * Never an option that opens something: no web UI, no slots, no props, no tools, no download.
 */
export function llmArgs(m, p, { ctx, parallel = 1, files }) {
  const args = ['-m', files[0], '--ctx-size', String(ctx * parallel), '--parallel', String(parallel), '--threads', String(threadsOf(p)),
    '--no-webui', '--no-slots', '--offline', '--no-mmproj',
    '--flash-attn', 'on', '--cache-type-k', 'q8_0', '--cache-type-v', 'q8_0',
    // llama.cpp places the layers itself, keeping 1 GB free on each device.
    '--fit', 'on', '--fit-target', '1024'];
  if (m.role === 'embed') args.push('--embeddings', '--pooling', m.pooling || 'last', '--ubatch-size', String(Math.min(ctx, 8192)), '--batch-size', String(Math.min(ctx, 8192)));
  else {
    args.push('--jinja', '--reasoning-format', 'deepseek');
    // Every expert layer in RAM (999 = all): only when the model does not fit otherwise.
    if (fitOf(m, p).moeOffload) args.push('--n-cpu-moe', '999');
  }
  return args;
}

/** The options of whisper-server for a voice model. */
export function sttArgs(m, p, { files }) {
  return ['-m', files[0], '--threads', String(Math.max(1, Math.min(threadsOf(p), 8))), '--no-timestamps', '--language', 'auto'];
}

/** The order of preference inside a role: the catalog lists the models from the lightest to the best. */
function best(models, p, role, wanted = ['ideal']) {
  const ok = models.filter(m => m.role === role && wanted.includes(fitOf(m, p).fit));
  return ok[ok.length - 1] || null;
}

/** The recommended pack of a machine: one chat model, one embedding model, one voice model (ids, null when none fits). */
export function recommend(catalog, p) {
  const models = catalog.models || catalog;
  const chat = best(models, p, 'chat') || best(models, p, 'chat', ['ok']) || best(models, p, 'small', ['ideal', 'ok']);
  const embed = best(models, p, 'embed', ['ideal', 'ok']);
  // Voice: the turbo model on a GPU with room, else small, else base.
  const voice = p.backend === 'cpu' ? models.find(m => m.id === 'whisper-small' && fitOf(m, p).fit !== 'too-big') || best(models, p, 'voice', ['ideal', 'ok'])
    : best(models, p, 'voice', ['ideal']) || best(models, p, 'voice', ['ok']);
  return { chat: chat?.id || null, embed: embed?.id || null, voice: voice?.id || null };
}
