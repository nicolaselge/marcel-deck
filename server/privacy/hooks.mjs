// What the hooks of Claude Code decide, as functions of a tool call. They take the hook input and a context, and return
// the hook output. The server wires them to the SDK (runtime.mjs); the tests call them directly.
import { redactToolOutput, rehydrateDeep, scanText, SKIP_KEYS } from './index.mjs';
import { maskImage, setPaths } from './images.mjs';
import { namesFile } from './sources.mjs';
import { rank, countKinds } from './session.mjs';

/** Tools that run a command: the real values come back in their input, nowhere else. Never Edit, Write or NotebookEdit. */
export const REHYDRATE_TOOLS = new Set(['Bash', 'PowerShell', 'mcp__deck__terminal_run', 'mcp__deck__data_query', 'mcp__deck__data_write']);
/** Tools whose input must not name a declared file. */
export const GUARDED_TOOLS = new Set(['Read', 'Grep', 'Glob', 'Bash', 'PowerShell', 'Monitor']);
/** Tools whose output is the answer the user asked for: never masked. */
export const OPEN_TOOLS = new Set(['mcp__deck__reveal']);

export const DENY_SOURCE = 'Marcel Deck: this file is a data source. Claude does not read it directly. Use the tools data_sources, data_schema and data_query of the deck.';

const preDeny = reason => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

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
 * PreToolUse. ctx: { level, vault, files, cwd }. At 'protected' and above:
 *   a tool that names a declared data file is refused;
 *   a command tool gets the real values back in its input.
 */
export function preToolUse(input, ctx) {
  if (rank(ctx.level) < 2) return {};
  const tool = input?.tool_name;
  if (GUARDED_TOOLS.has(tool) && namesFile(tool, input.tool_input, ctx.files, ctx.cwd)) return preDeny(DENY_SOURCE);
  if (REHYDRATE_TOOLS.has(tool) && ctx.vault && ctx.vault.size) {
    const next = rehydrateDeep(input.tool_input, ctx.vault);
    if (JSON.stringify(next) !== JSON.stringify(input.tool_input)) return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: next } };
  }
  return {};
}

/**
 * PostToolUse. ctx: { level, vault, dictionary, allow, vision, record(event) }.
 *   'discreet'   counts what it finds, changes nothing.
 *   'protected'  replaces personal data by tokens and blurs images; 'vault' blurs every image.
 * `record` gets { type, tool, kinds, count, tokens } for the journal and the counters.
 */
export async function postToolUse(input, ctx) {
  const lv = rank(ctx.level), tool = input?.tool_name, out = input?.tool_response;
  if (lv < 1 || OPEN_TOOLS.has(tool) || out === undefined || out === null) return {};
  if (lv === 1) {
    const r = scanDeep(out, { dictionary: ctx.dictionary });
    if (r.count) ctx.record?.({ type: 'seen', tool, kinds: r.byKind, count: r.count });
    return {};
  }
  const r = redactToolOutput(tool, out, { vault: ctx.vault, dictionary: ctx.dictionary, allow: ctx.allow });
  let output = r.output, changed = r.hits.length > 0;
  if (r.images.length) {
    const edits = [];
    let n = 0;
    for (const im of r.images) {
      const m = await maskImage(im.block, { vision: ctx.vision, dictionary: ctx.dictionary, all: ctx.level === 'vault' });
      if (m.block === im.block) continue;
      // Bash with isImage: the picture is the `stdout` of the output, and the block is the whole output.
      if (im.block.isImage === true && im.path.length === 1 && im.path[0] === 'stdout') edits.push({ path: [], value: { ...output, stdout: m.block.stdout, isImage: m.block.isImage } });
      else edits.push({ path: im.path, value: m.block });
      n++;
    }
    if (n) { output = setPaths(output, edits); changed = true; ctx.record?.({ type: 'image', tool, count: n }); }
  }
  if (r.hits.length) ctx.record?.({ type: 'masked', tool, kinds: countKinds(r.hits), count: r.hits.length, tokens: [...new Set(r.hits.map(h => h.token))] });
  return changed ? { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: output } } : {};
}
