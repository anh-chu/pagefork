import { componentConfig } from './bundle.js';

const short = (s, n = 70) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// One line per edit: Claude's note when it left one, else the edit itself.
export function describeEdit(e) {
  if (e.note) return e.note;
  if (e.kind === 'html') return `Replace ${e.payload.selector}`;
  if (e.kind === 'component') {
    const { name, match, level = 'restyle', variant } = e.payload;
    const used = componentConfig(e.payload).level;
    const by = match.selector ?? `fingerprint ${short(match.fingerprint, 40)}`;
    return level === 'restyle' && used === 'restyle' && !variant ? `Component ${name} (${by})` : `Component ${name}: ${used}${variant ? `, variant ${variant}` : ''} (${by})`;
  }
  if (e.kind === 'tokens') return short(`Tokens ${Object.keys(e.payload.tokens).join(', ')}`);
  if (e.kind === 'css') return short(e.payload.css);
  return short(e.payload.code);
}


// One line per version: what changed and when.
export function describeVersion(v) {
  return `${v.label} · ${new Date(v.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`;
}
