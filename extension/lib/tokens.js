// Design tokens: CSS custom properties a set puts on <html>. Pure: used by the extension, the bridge and tests.
export const NAME = /^--[A-Za-z0-9_-]{1,60}$/;
const SPACE = /[\u0020\u0009\u000a\u000c\u000d]/;
const BAD = /[;{}<\u000a\u000d\u000c\\]|\/\*/;

// Why a value cannot be a custom property value here, or null. Rejects anything that could end the declaration or the rule.
function checkValue(name, v) {
  const at = `token ${name}: value`;
  if (typeof v !== 'string' || !v.trim()) return `${at} must be a non-empty string`;
  if (BAD.test(v)) return `${at} must not contain ; { } < a line break, a backslash or a comment`;
  const stack = [];
  let quote = null;
  for (const c of v) {
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[') stack.push(c === '(' ? ')' : ']');
    else if (c === ')' || c === ']') {
      if (stack.pop() !== c) return `${at} has unbalanced brackets`;
    }
  }
  if (quote) return `${at} has an unclosed string`;
  if (stack.length) return `${at} has unbalanced brackets`;
  return null;
}

// An error string, or null. tokens: {"--name": "value"}.
export function checkTokens(t) {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return 'tokens must be an object of "--name": "value"';
  const names = Object.keys(t);
  if (!names.length) return 'tokens needs at least one entry';
  for (const n of names) {
    if (!NAME.test(n)) return `token name ${JSON.stringify(n)} must be -- then 1-60 letters, digits, - or _`;
    const bad = checkValue(n, t[n]);
    if (bad) return bad;
  }
  return null;
}

const esc = (s) => s.replace(/["\\]/g, '\\$&').replace(/[\u0000-\u001f\u007f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `);

// The sheet for one tokens edit. set: the set's name, or null for an unsaved edit. A set with whitespace in its name
// cannot be a ~= selector value, so it (and every unsaved edit) goes on plain html: it still comes and goes with the
// set's other css. `!important` so a page's own :root{--x} cannot win on specificity. Deterministic: css.remove matches the text.
export function tokensCss(tokens, set) {
  const body = Object.entries(tokens)
    .map(([k, v]) => `${k}:${/!\s*important\s*$/i.test(v) ? v : `${v} !important`}`)
    .join(';');
  const gated = typeof set === 'string' && !SPACE.test(set);
  return `${gated ? `html[data-pagefork-sets~="${esc(set)}"]` : 'html'}{${body}}`;
}
