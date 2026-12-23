// What the hooks of Claude Code decide, as functions of a tool call. They take the hook input and a context, and return
// the hook output. The server wires them to the SDK (runtime.mjs); the tests call them directly.
import { redactToolOutput, rehydrate, scanText, SKIP_KEYS } from './index.mjs';
import { maskImage, setPaths, MASKED_TEXT } from './images.mjs';
import { namesFile } from './sources.mjs';
import { dataDirHit, hasNetClient, PATH_KEYS, SHELL_TOOLS, realish } from './guard.mjs';
import { rank, countKinds } from './session.mjs';

/** Tools whose command is run from a script: the real values come back there, nowhere else. Never Edit, Write or NotebookEdit. */
export const SCRIPT_TOOLS = new Set(['Bash']);
/** Tools that run a command and may not name a declared file. */
export const GUARDED_TOOLS = new Set(['Read', 'Grep', 'Glob', 'Bash', 'PowerShell', 'Monitor']);
/** Tools that may not name the data folder of the deck. */
export const DATA_GUARDED = new Set(['Read', 'Grep', 'Glob', 'LS', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell', 'Monitor']);
/** Tools whose output is the answer the user asked for: never masked. */
export const OPEN_TOOLS = new Set(['mcp__deck__reveal']);
/** The tools of the deck that type a command in a terminal: not available at 'protected' and above (the sandbox and the hooks do not reach them). */
export const TERMINAL_RUN = 'mcp__deck__terminal_run';

export const DENY_SOURCE = 'Marcel Deck: this file is a data source. Claude does not read it directly. Use the tools data_sources, data_schema and data_query of the deck.';
export const DENY_DATA_DIR = 'Marcel Deck: this folder holds the keys and the private data of the application. It is not for Claude. Do not try to read it another way.';
export const DENY_TERMINAL = 'Marcel Deck: terminal_run is off while data privacy is on (a typed command is out of reach of the sandbox and of the filters). Use the Bash tool instead. terminal_read still works.';
export const DENY_RACE = 'Marcel Deck: the privacy level of this session changed while it works. Commands are off until the next turn, when the sandbox of the new level starts. Retry next turn.';
export const DENY_NET = 'Marcel Deck: the user did not allow this command to reach the network with real values. Work without sending the data out.';
/** What stands in the place of an output that could not be checked. */
export const WITHHELD_TEXT = '[sortie masquée : filtre indisponible]';

const preDeny = reason => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
const rewrite = (updatedInput, extra = {}) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput, ...extra } });

/** Counts the personal data in every string of a value, without changing it (level Discret). */
export function scanDeep(value, opts = {}) {
  const byKind = {}, seen = new WeakSet();
  let count = 0;
  const walk = (v, depth) => {
    if (typeof v === 'string') { const r = scanText(v, opts); count += r.count; for (const [k, n] of Object.entries(r.byKind)) byKind[k] = (byKind[k] || 0) + n; }
    else if (v && typeof v === 'object' && depth < 64 && !seen.has(v)) {
      seen.add(v);
      for (const [k, x] of Array.isArray(v) ? v.entries() : Object.entries(v)) if (!SKIP_KEYS.has(k) && !(k === 'data' && typeof x === 'string' && x.length > 2000)) walk(x, depth + 1);
    }
  };
  walk(value, 0);
  return { count, byKind };
}

/**
 * PreToolUse. At 'protected' and above (ctx: { level, vault, files, cwd, dataDir, allowDirs, sandboxed, script(id, command) -> command,
 * link(tokenised, real) -> path, approveNetwork(info) -> Promise<boolean>, record(event) }):
 *   terminal_run is refused;
 *   while the query runs without the sandbox of this level, the command tools are refused (the level just rose);
 *   a tool that names a declared data file or the data folder of the deck is refused;
 *   a Bash command runs from a script that holds the real values, so the conversation keeps tokens only;
 *   a command with a real value that talks to the network needs the approval of the user, in every permission mode;
 *   a path made of tokens is replaced by a link named after them.
 */
export async function preToolUse(input, ctx) {
  if (rank(ctx.level) < 2) return {};
  const tool = input?.tool_name, ti = input?.tool_input;
  if (tool === TERMINAL_RUN) return preDeny(DENY_TERMINAL);
  if ((SHELL_TOOLS.has(tool)) && ctx.sandboxed === false) return preDeny(DENY_RACE);
  const real = ctx.vault && ctx.vault.size && ti && typeof ti === 'object' ? withRealPaths(tool, ti, ctx.vault) : ti;   // only the path fields
  const named = [ti, real];
  for (const t of named) {
    if (GUARDED_TOOLS.has(tool) && namesFile(tool, t, ctx.files, ctx.cwd)) return preDeny(DENY_SOURCE);
    if (DATA_GUARDED.has(tool) && ctx.dataDir && dataDirHit(tool, t, { dataDir: ctx.dataDir, allow: ctx.allowDirs, cwd: ctx.cwd })) { ctx.record?.({ type: 'deny', tool }); return preDeny(DENY_DATA_DIR); }
  }
  if (SCRIPT_TOOLS.has(tool) && ti && typeof ti.command === 'string') return bashScript(input, ctx);
  if (PATH_KEYS[tool] && real !== ti && ctx.link) {
    const next = { ...ti };
    for (const k of PATH_KEYS[tool]) {
      if (typeof ti[k] !== 'string' || real[k] === ti[k]) continue;
      try { next[k] = ctx.link(ti[k], realish(real[k])); } catch { return preDeny('Marcel Deck: this path could not be opened.'); }
    }
    return rewrite(next);
  }
  return {};
}

/** The input with the real values in its path fields (nothing else changes). */
function withRealPaths(tool, ti, vault) {
  const keys = PATH_KEYS[tool];
  if (!keys) return ti;
  let out = ti;
  for (const k of keys) if (typeof ti[k] === 'string') { const r = rehydrate(ti[k], vault); if (r !== ti[k]) out = { ...out, [k]: r }; }
  return out;
}

async function bashScript(input, ctx) {
  const ti = input.tool_input, cmd = ti.command;
  const real = ctx.vault && ctx.vault.size ? rehydrate(cmd, ctx.vault) : cmd;
  let approved = false;
  if (real !== cmd) {
    const t = { ...ti, command: real };
    if (namesFile('Bash', t, ctx.files, ctx.cwd)) return preDeny(DENY_SOURCE);
    if (ctx.dataDir && dataDirHit('Bash', t, { dataDir: ctx.dataDir, allow: ctx.allowDirs, cwd: ctx.cwd })) return preDeny(DENY_DATA_DIR);
  }
  if (real !== cmd && hasNetClient(real)) {
    if (!(await ctx.approveNetwork?.({ tool: input.tool_name, input: ti, command: cmd }))) { ctx.record?.({ type: 'deny', tool: 'Bash', note: 'network' }); return preDeny(DENY_NET); }
    approved = true;
  }
  if (!ctx.script) return real === cmd ? {} : preDeny('Marcel Deck: this command could not be prepared.');
  const wrapped = ctx.script(input.tool_use_id, real, cmd);
  // The user just approved this exact command: no second question. In plan mode the usual rules still decide.
  return rewrite({ ...ti, command: wrapped }, approved && input.permission_mode !== 'plan'
    ? { permissionDecision: 'allow', permissionDecisionReason: 'Approved by the user in Marcel Deck, with the real command shown.' } : {});
}

const withheld = () => ({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: WITHHELD_TEXT } });

/**
 * PostToolUse. ctx: { level, vault, dictionary, allow, ready, vision, record(event) }.
 *   'discreet'   counts what it finds, changes nothing.
 *   'protected'  replaces personal data by tokens and blurs images; 'vault' blurs every image.
 * At 'protected' and above it never lets an output pass unchecked: when the filter is not ready (no vault, a dictionary of a
 * data source not loaded), or when it throws, the output is replaced by `WITHHELD_TEXT`.
 * `record` gets { type, tool, kinds, count, tokens } for the journal and the counters.
 */
export async function postToolUse(input, ctx) {
  const lv = rank(ctx.level), tool = input?.tool_name, out = input?.tool_response;
  if (lv < 1 || OPEN_TOOLS.has(tool) || out === undefined || out === null) return {};
  try {
    if (lv === 1) {
      const r = scanDeep(out, { dictionary: ctx.dictionary });
      if (r.count) ctx.record?.({ type: 'seen', tool, kinds: r.byKind, count: r.count });
      return {};
    }
    if (!ctx.vault || ctx.ready === false) throw new Error('filter not ready');
    return await protect(tool, out, ctx);
  } catch (e) {
    ctx.log?.(`Privacy: ${e?.message || e}`);
    return lv >= 2 ? withheld() : {};
  }
}

async function protect(tool, out, ctx) {
  const r = redactToolOutput(tool, out, { vault: ctx.vault, dictionary: ctx.dictionary, allow: ctx.allow });
  let output = r.output, changed = r.hits.length > 0 || r.docs > 0;
  if (r.images.length) {
    const edits = [];
    let n = 0;
    for (const im of r.images) {
      const m = await maskImage(im.block, { vision: ctx.vision, dictionary: ctx.dictionary, all: ctx.level === 'vault', budgetMs: ctx.imageBudgetMs });
      if (m.block === im.block) continue;
      // Bash with isImage: the picture is the `stdout` of the output, and the block is the whole output.
      if (im.block.isImage === true && im.path.length === 1 && im.path[0] === 'stdout') edits.push({ path: [], value: { ...output, stdout: m.block.stdout, isImage: m.block.isImage } });
      else edits.push({ path: im.path, value: m.block });
      n++;
    }
    if (n) { output = setPaths(output, edits); changed = true; ctx.record?.({ type: 'image', tool, count: n }); }
  }
  if (r.docs) ctx.record?.({ type: 'image', tool, count: r.docs, note: 'document' });
  if (r.hits.length) ctx.record?.({ type: 'masked', tool, kinds: countKinds(r.hits), count: r.hits.length, tokens: [...new Set(r.hits.map(h => h.token))] });
  return changed ? { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: output } } : {};
}

export { MASKED_TEXT };
