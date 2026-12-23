// Errors the interface translates: the French sentence is the key (as everywhere in the deck), the numbers go in vars.

/** An error whose message is the French sentence with its values, and whose `key` and `vars` let the page translate it. */
export function uerr(key, vars = {}, code) {
  const e = new Error(key.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)));
  e.key = key; e.vars = vars;
  if (code) e.code = code;
  return e;
}
