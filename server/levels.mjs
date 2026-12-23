// Settings by level: application > organization > space > session.
// A level that leaves a key unset takes it from the level above. The most specific level that sets it wins.
// The context is the exception: it adds up (see contextPolicy in server.mjs).

export const MODES = ['default', 'auto', 'acceptEdits', 'plan', 'bypassPermissions'];
export const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
export const ANSWER_STYLES = ['standard', 'concise', 'synthesis', 'detailed', 'custom'];
const SKILL_STATES = ['on', 'name-only', 'off'];
const MAX_STYLE = 4000;

/** The levels of one session, most specific first. Missing levels are skipped. */
export const chainOf = (app, org, space, session) => [session, space, org, app].filter(Boolean);

/** The value of `key` from the most specific level that sets it, and the index of that level in the chain (-1: none). */
export function resolve(chain, key) {
  for (let i = 0; i < chain.length; i++) {
    const v = chain[i]?.[key];
    if (v !== undefined && v !== null && v !== '') return { value: v, at: i };
  }
  return { value: undefined, at: -1 };
}
export const pick = (chain, key) => resolve(chain, key).value;

/** Tools of the chain merged from the application down to the session: each key of a lower level replaces the same key above. */
export function mergeTools(chain) {
  const out = { mcp: {}, plugins: {}, skills: {} };
  for (const lvl of [...chain].reverse()) {
    const t = lvl?.tools;
    if (!t) continue;
    for (const k of ['mcp', 'plugins', 'skills']) Object.assign(out[k], t[k] || {});
    if (typeof t.connectors === 'boolean') out.connectors = t.connectors;
    if (typeof t.bundled === 'boolean') out.bundled = t.bundled;
  }
  return out;
}

/** Claude Code settings for merged tools. `keep`: MCP server names that are the app's own and never go off. */
export function toolSettings(tools, keep = []) {
  const settings = {};
  const off = Object.entries(tools.mcp).filter(([n, on]) => on === false && !keep.includes(n)).map(([serverName]) => ({ serverName }));
  if (off.length) settings.deniedMcpServers = off;
  if (Object.keys(tools.plugins).length) settings.enabledPlugins = { ...tools.plugins };
  const skills = Object.fromEntries(Object.entries(tools.skills).filter(([, v]) => v !== 'on'));
  if (Object.keys(skills).length) settings.skillOverrides = skills;
  if (tools.connectors === false) settings.disableClaudeAiConnectors = true;
  if (tools.bundled === false) settings.disableBundledSkills = true;
  return settings;
}

const cleanName = v => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);

/** The tools of one level, sent whole: maps of name -> state. A name left out inherits. null clears the level. */
function cleanTools(patch) {
  if (patch === null) return undefined;
  if (typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid tools');
  const out = { mcp: {}, plugins: {}, skills: {} };
  for (const k of ['mcp', 'plugins']) {
    for (const [name, v] of Object.entries(patch[k] || {})) {
      const n = cleanName(name);
      if (!n) continue;
      if (typeof v === 'boolean') out[k][n] = v; else if (v !== null) throw new Error('Invalid tools');
    }
  }
  for (const [name, v] of Object.entries(patch.skills || {})) {
    const n = cleanName(name);
    if (!n) continue;
    if (SKILL_STATES.includes(v)) out.skills[n] = v; else if (v !== null) throw new Error('Invalid tools');
  }
  for (const k of ['connectors', 'bundled']) {
    if (typeof patch[k] === 'boolean') out[k] = patch[k];
  }
  for (const k of ['mcp', 'plugins', 'skills']) {
    const keys = Object.keys(out[k]);
    if (keys.length > 500) out[k] = Object.fromEntries(Object.entries(out[k]).slice(0, 500));
    if (!keys.length) delete out[k];
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Applies the inheritable keys of `body` to one level (`target`: the app settings, an organization, a space or a session).
 * '' or null on a key removes it: the level inherits again. `session`: a session always has a permission mode.
 */
export function applyLevel(target, body, { session = false } = {}) {
  if (!body || typeof body !== 'object') return;
  const set = (k, v) => { if (v === undefined) delete target[k]; else target[k] = v; };
  if (body.model !== undefined) set('model', body.model ? String(body.model).trim().slice(0, 120) || undefined : undefined);
  if (body.effort !== undefined) {
    if (body.effort !== null && !EFFORTS.includes(body.effort)) throw new Error('Unknown effort level');
    set('effort', body.effort || undefined);
  }
  if (body.permissionMode !== undefined && !session) {
    if (body.permissionMode !== null && body.permissionMode !== '' && !MODES.includes(body.permissionMode)) throw new Error('Unknown permission mode');
    set('permissionMode', body.permissionMode || undefined);
  }
  // 'auto': Claude follows the language of the user. Unset: as the level above.
  if (body.claudeLang !== undefined) {
    const l = String(body.claudeLang ?? '').trim().slice(0, 40);
    if (l && !/^[\p{L} ()-]+$/u.test(l)) throw new Error('Invalid language name');
    set('claudeLang', l || undefined);
  }
  if (body.answer !== undefined) {
    const a = body.answer;
    if (a === null || a === '' || a?.style === '') set('answer', undefined);
    else {
      const style = typeof a === 'string' ? a : a?.style;
      if (!ANSWER_STYLES.includes(style)) throw new Error('Unknown answer style');
      const text = style === 'custom' ? String(a?.text ?? '').replace(/\r\n?/g, '\n').trim().slice(0, MAX_STYLE) : '';
      set('answer', style === 'custom' ? { style, text } : { style });
    }
  }
  if (body.lightView !== undefined) set('lightView', typeof body.lightView === 'boolean' ? body.lightView : undefined);
  if (body.tools !== undefined) set('tools', cleanTools(body.tools));
}

// ---------- How Claude writes its answers ----------

// The rules are written here, in the app: they do not depend on a skill or on a Claude account.
const STYLE_TEXT = {
  concise: `Answer briefly. Give the answer first. Then add only what the user needs to act. No preamble, no recap of the question, no closing offer, no filler. Use a short list when it is clearer than a paragraph. Keep code, commands and exact values complete.`,
  synthesis: `Write in a simplified technical style, close to ASD-STE100 Simplified Technical English rules, in the language of the answer. At least 80 % of sentences follow these rules:
- Give the answer or the result first.
- One idea per sentence. One instruction per sentence.
- An instruction has 20 words or fewer. A description has 25 words or fewer.
- Write instructions in the imperative. Use the active voice and simple tenses.
- Use common words. Use one word for one meaning, and keep the same word for the same thing.
- Keep noun groups to 3 words or fewer. Keep the articles.
- Put a condition before its action. Put a warning before the step it applies to.
- A paragraph has 6 sentences or fewer. Number the steps of a procedure.
- Remove filler, repetitions and words that add nothing.
Exceptions: code, commands, names, citations, and a nuance that needs a longer sentence. Never simplify safety data, doses, amounts or contract conditions: keep them exact and complete. Do not mention these rules or a score.`,
  detailed: `Explain in detail. Give the reasons behind each choice, the steps in order, the alternatives you considered and their trade-offs, and an example when it helps. Organize long answers with short headings.`,
};

/** The rule for the system prompt, '' for the standard style. */
export function answerPolicy(answer) {
  const style = answer?.style;
  const body = style === 'custom' ? answer.text : STYLE_TEXT[style];
  if (!body) return '';
  return `Answer style (set by the user in Marcel Deck, the app that runs this session). It applies to every message you write to the user. It is the user's explicit choice: it wins over any other rule about the length or the form of answers, including rules from skills, plugins, output styles or CLAUDE.md files. It does not change the content of code, files or commands you write.\n${body}`;
}
/** The reminder that rides with each message: a system prompt rule alone loses against long contexts. */
export function answerNote(answer) {
  const style = answer?.style;
  if (!style || style === 'standard' || (style === 'custom' && !answer.text)) return '';
  const name = { concise: 'concise', synthesis: 'simplified technical (synthesis)', detailed: 'detailed', custom: 'the custom style in the system prompt' }[style];
  return `<deck-setting>Answer style chosen by the user in Marcel Deck: ${name}. Follow it in your messages to the user.</deck-setting>`;
}
