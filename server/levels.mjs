// Settings by level: application > organization > space > environment > session.
// A level that leaves a key unset takes it from the level above. The most specific level that sets it wins.
// The context is the exception: it adds up (see contextPolicy in server.mjs).
// An environment (Dev, Staging, Prod…) belongs to an organization; a session chooses one, and it sits just above it.

export const MODES = ['default', 'auto', 'acceptEdits', 'plan', 'bypassPermissions'];
export const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
export const ANSWER_STYLES = ['standard', 'concise', 'synthesis', 'detailed', 'custom'];
/** Data privacy, from the least to the most protective (privacy/session.mjs holds the rules). Unset means 'open'. */
export const PRIVACY_LEVELS = ['open', 'discreet', 'protected', 'vault'];
const SKILL_STATES = ['on', 'name-only', 'off'];
const MAX_STYLE = 4000;

/** The levels of one session, most specific first. Missing levels are skipped. */
export const chainOf = (app, org, space, session, env = envOf(org, session)) => [session, env, space, org, app].filter(Boolean);
/** The environment a session chose, from those of its organization. */
export const envOf = (org, session) => (session?.envId && org?.envs?.find(e => e.id === session.envId)) || null;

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
  if (body.privacy !== undefined) {
    if (body.privacy !== null && body.privacy !== '' && !PRIVACY_LEVELS.includes(body.privacy)) throw new Error('Unknown privacy level');
    set('privacy', body.privacy || undefined);
  }
  if (body.lightView !== undefined) set('lightView', typeof body.lightView === 'boolean' ? body.lightView : undefined);
  if (body.tools !== undefined) set('tools', cleanTools(body.tools));
  if (body.vars !== undefined) set('vars', cleanVars(body.vars, target.vars));
}

// ---------- Variables ----------
// $NAME in a message is replaced by its value before it goes (web/app.js). A secret variable is never sent to a page
// nor written in a conversation: Claude and the terminals get it as an environment variable, and know only its name.

const VAR_NAME = /^[A-Z][A-Z0-9_]{0,39}$/;
// Names the system or the deck needs: a variable cannot hide them.
const RESERVED = /^(PATH|HOME|SHELL|USER|LOGNAME|PWD|TMPDIR|TERM|LANG|LC_\w*|(CLAUDE|ANTHROPIC|NODE|NPM|DECK|MARCEL|LD|DYLD|SSH|GIT)_\w*)$/;
const MAX_VARS = 100, MAX_VALUE = 4000;
/** Variables the deck writes itself in a message. */
export const BUILTIN_VARS = ['DATE', 'HEURE', 'SESSION', 'ESPACE', 'ORGANISATION', 'DOSSIER', 'BRANCHE', 'ENVIRONNEMENT'];
export const varNameOk = n => VAR_NAME.test(n) && !RESERVED.test(n) && !BUILTIN_VARS.includes(n);

/** The variables of one level, sent whole: [{ name, value, secret }]. A secret sent without a value keeps the one it had. */
function cleanVars(list, before = []) {
  if (list === null) return undefined;
  if (!Array.isArray(list)) throw new Error('Invalid variables');
  const old = new Map((before || []).map(v => [v.name, v]));
  const out = [], seen = new Set();
  for (const v of list.slice(0, MAX_VARS)) {
    const name = String(v?.name ?? '').trim().toUpperCase();
    if (!name) continue;
    if (!varNameOk(name)) throw Object.assign(new Error(`Invalid variable name: ${name}`), { key: 'Nom de variable invalide : {name}', vars: { name } });
    if (seen.has(name)) continue;
    seen.add(name);
    const secret = !!v.secret;
    let value = v.value === undefined || v.value === null ? undefined : String(v.value).replace(/\r\n?/g, '\n').slice(0, MAX_VALUE);
    if (value === undefined && secret && old.get(name)?.secret) value = old.get(name).value;   // kept: the page never had it
    out.push({ name, value: value ?? '', ...(secret ? { secret: true } : {}) });
  }
  return out.length ? out : undefined;
}
/** The variables of a chain merged: name -> { value, secret }, the most specific level winning. */
export function varsOf(chain) {
  const out = new Map();
  for (const lvl of [...chain].reverse()) for (const v of lvl?.vars || []) out.set(v.name, { value: v.value, secret: !!v.secret });
  return out;
}
/** The environment variables a session gives Claude and its terminals: every variable of its chain, secrets included. */
export function envVars(chain) {
  return Object.fromEntries([...varsOf(chain)].filter(([, v]) => v.value !== '').map(([n, v]) => [n, v.value]));
}
/** A level as a page may see it: the value of each secret is left out (`set` says one is kept). */
export function masked(level) {
  if (!level?.vars?.some(v => v.secret)) return level;
  return { ...level, vars: level.vars.map(v => v.secret ? { name: v.name, secret: true, set: v.value !== '' } : v) };
}

// ---------- Environments ----------

export const ENV_COLORS = ['green', 'blue', 'violet', 'amber', 'red', 'gray'];
/** The environments of an organization, sent whole. Each one is a level: model, effort, permission mode, variables. */
export function cleanEnvs(list, before = []) {
  if (list === null) return undefined;
  if (!Array.isArray(list)) throw new Error('Invalid environments');
  const old = new Map((before || []).map(e => [e.id, e]));
  const out = [];
  for (const e of list.slice(0, 20)) {
    const name = cleanName(e?.name).slice(0, 40);
    if (!name) continue;
    let id = /^[\w-]{1,40}$/.test(e.id || '') ? e.id : '';
    if (!id || out.some(o => o.id === id)) id = `env-${Math.random().toString(36).slice(2, 10)}`;
    const prev = old.get(id) || {};
    const env = { id, name, color: ENV_COLORS.includes(e.color) ? e.color : 'gray', ...(e.confirm ? { confirm: true } : {}) };
    for (const k of ['model', 'effort', 'permissionMode']) if (prev[k] !== undefined) env[k] = prev[k];
    if (prev.vars) env.vars = prev.vars;
    applyLevel(env, { model: e.model, effort: e.effort, permissionMode: e.permissionMode, vars: e.vars });
    out.push(env);
  }
  return out.length ? out : undefined;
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
