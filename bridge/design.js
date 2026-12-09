// The design-system handoff folder, as data: [[relPath, string | Buffer]]. Pure and deterministic (no clock, stable order,
// LF endings), so the same input always gives the same bytes. The daemon gathers the input and writes the files.
import { componentConfig } from '../extension/lib/bundle.js';

const HTML_CUT = 20000;
const WEIGHTS = new Set(['thin', 'hairline', 'extra-light', 'ultra-light', 'light', 'normal', 'regular', 'book', 'medium', 'semi-bold', 'demi-bold', 'bold', 'extra-bold', 'ultra-bold', 'black', 'heavy', 'extra-black', 'ultra-black']);

// Cut to `limit` UTF-16 units without splitting a surrogate pair.
export function cutHtml(h, limit = HTML_CUT) {
  if (h.length <= limit) return h;
  const last = h.charCodeAt(limit - 1);
  return h.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

const text = (s) => `${s.replace(/\r\n?/g, '\n').replace(/\n+$/, '')}\n`;
const json = (v) => text(JSON.stringify(v, null, 2));
const NUM = /^-?(\d+\.?\d*|\.\d+)$/;
const num = (s) => NUM.test(s) && Number.isFinite(Number(s)); // a numeral past the double range would serialize as null

// Split a font-family list on commas outside quotes; a part that is one whole quoted string loses its quotes.
function families(v) {
  const parts = [];
  let cur = '';
  let q = null;
  for (const ch of v) {
    if (q) {
      if (ch === q) q = null;
    } else if (ch === '"' || ch === "'") q = ch;
    else if (ch === ',') {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).map((p) => (/^(["'])/.test(p) && p.length > 1 && p.endsWith(p[0]) && !p.slice(1, -1).includes(p[0]) ? p.slice(1, -1) : p)).filter(Boolean);
}

// Folder names come from component names only: the first of a name takes it, later ones (or a name equal ignoring
// case) take -2, -3, ..., so every folder name is unique case-insensitively.
export function folderNames(names) {
  const used = new Set();
  return names.map((name) => {
    let f = name;
    for (let i = 2; used.has(f.toLowerCase()); i++) f = `${name}-${i}`;
    used.add(f.toLowerCase());
    return f;
  });
}

// One token as a DTCG entry. `key` is the name without --. No $type when unsure.
export function tokenEntry(key, raw) {
  const v = raw.trim();
  const k = key.toLowerCase();
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(v)?.[1];
  const fn = /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+)\s*)?\)$/i.exec(v);
  let rgba = null;
  if (hex) {
    const h = hex.length <= 4 ? [...hex].map((c) => c + c).join('') : hex;
    rgba = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1);
  } else if (fn && fn.slice(1, 4).every(num) && (fn[4] === undefined || num(fn[4]))) {
    rgba = [...fn.slice(1, 4).map(Number), fn[4] === undefined ? 1 : Number(fn[4])];
  }
  if (rgba && rgba.slice(0, 3).every((c) => c >= 0 && c <= 255) && rgba[3] >= 0 && rgba[3] <= 1) {
    const [r, g, b, a] = rgba;
    const h2 = (c) => Math.round(c).toString(16).padStart(2, '0');
    return { $value: { colorSpace: 'srgb', components: [r / 255, g / 255, b / 255], ...(a !== 1 && { alpha: a }), hex: `#${h2(r)}${h2(g)}${h2(b)}` }, $type: 'color' };
  }
  const dim = /^(-?(?:\d+\.?\d*|\.\d+))(px|rem)$/.exec(v);
  if (dim && num(dim[1])) return { $value: { value: Number(dim[1]), unit: dim[2] }, $type: 'dimension' };
  const dur = /^(-?(?:\d+\.?\d*|\.\d+))(ms|s)$/.exec(v);
  if (dur && num(dur[1])) return { $value: { value: Number(dur[1]), unit: dur[2] }, $type: 'duration' };
  if (k.includes('weight')) {
    if (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 1000) return { $value: Number(v), $type: 'fontWeight' };
    if (WEIGHTS.has(v.toLowerCase())) return { $value: v.toLowerCase(), $type: 'fontWeight' };
  }
  if (num(v)) return { $value: Number(v), $type: 'number' };
  if ((k.includes('font') || k.includes('family')) && !/weight|size|color/.test(k) && !/[()]/.test(v)) {
    const parts = families(v);
    if (parts.length) return { $value: parts.length === 1 ? parts[0] : parts, $type: 'fontFamily' };
  }
  return { $value: raw };
}

// Every tokens edit merged in creation order (a later one wins per name), keys sorted by code unit.
export function mergeTokens(edits) {
  const all = new Map(); // not a plain object: a token named --__proto__ is a valid name
  for (const e of edits.filter((x) => x.kind === 'tokens')) for (const [n, v] of Object.entries(e.payload.tokens)) all.set(n.replace(/^--/, ''), v);
  return Object.fromEntries([...all.keys()].sort().map((k) => [k, tokenEntry(k, all.get(k))]));
}

function slotsOf(template = '') {
  const found = [];
  for (const m of template.matchAll(/\{\{(text|attr:[^}]+)\}\}/g)) found.push([m.index, `{{${m[1]}}}`]);
  for (const m of template.matchAll(/<pagefork-slot\b[^>]*>/g)) {
    const sel = /\bselector\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(m[0]);
    const name = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(m[0]);
    if (sel) found.push([m.index, `<pagefork-slot selector="${sel[1] ?? sel[2]}">`]);
    else if (name) found.push([m.index, `<pagefork-slot name="${name[1] ?? name[2]}">`]);
  }
  return [...new Set(found.sort((a, b) => a[0] - b[0]).map((f) => f[1]))];
}

const varsOf = (...srcs) => [...new Set(srcs.flatMap((s) => [...(s ?? '').matchAll(/var\(\s*(--[A-Za-z0-9_-]+)/g)].map((m) => m[1])))];

// data: {name, overview, enabled, edits} from the extension's design_set. tabUrl: the capture tab's address, or null.
// captures: {[editId]: capture_component's result | {error}}. captureNote: why nothing was captured at all, or null.
export function buildDesignSystem({ data, tabUrl = null, captures = {}, captureNote = null }) {
  const comps = data.edits.filter((e) => e.kind === 'component');
  const tokens = mergeTokens(data.edits);
  const folders = folderNames(comps.map((e) => e.payload.name));
  const files = [];
  const rows = [];
  comps.forEach((e, i) => {
    const f = folders[i];
    const p = e.payload;
    const cfg = componentConfig(p);
    const cap = captures[e.id];
    const dir = `components/${f}`;
    const present = cap?.present === true;
    const used = varsOf(cfg.css, cfg.template);
    const notes = [...new Set([...(cap?.errors ?? []), ...(cap?.error ? [`not captured: ${cap.error}`] : []), ...(!cap && captureNote ? [`not captured: ${captureNote}`] : [])])];
    const where = present
      ? `${cap.count}`
      : cap?.held
        ? "held out by the side panel's Before: no samples taken"
        : cap?.present === false
          ? `Not on the captured page (${tabUrl}): ${cap.reason ?? 'not present'}`
          : 'unknown (not captured)';
    const slots = slotsOf(cfg.template);
    const spec = [
      `# ${p.name}`,
      '',
      `- Set: ${data.name}`,
      `- Pages: ${e.pattern}`,
      ...(e.note ? [`- Note: ${e.note}`] : []),
      `- Level: ${cfg.level}`,
      `- Variant in use: ${p.variant ?? 'none'}`,
      `- Variants: ${Object.keys(p.variants ?? {}).join(', ') || 'none'}`,
      `- Match: ${p.match.selector !== undefined ? `selector: ${p.match.selector}` : `fingerprint: ${p.match.fingerprint}`}`,
      `- Instances on the captured page: ${where}`,
      `- Slots used: ${slots.join(', ') || 'none'}`,
      `- Tokens referenced: ${used.map((u) => `${u} (${Object.hasOwn(tokens, u.slice(2)) ? 'defined' : 'not defined'} in tokens.json)`).join(', ') || 'none'}`,
      ...(notes.length ? ['', '## Capture notes', '', ...notes.map((n) => `- ${n}`)] : []),
    ].join('\n');
    files.push([`${dir}/spec.md`, text(spec)]);
    if (present && cap.original !== undefined) files.push([`${dir}/original.html`, text(cutHtml(cap.original))]);
    const tpl = cfg.template ?? '';
    const html =
      cfg.level === 'restyle'
        ? '<!-- restyle: the original markup is kept; only new.css changes it -->'
        : present && cap.rendered
          ? cap.rendered
          : `<!-- template, not rendered: the component is not on the captured page -->\n${tpl}`;
    files.push([`${dir}/new.html`, text(html)]);
    files.push([`${dir}/new.css`, text(cfg.css)]);
    if (present && cap.before) files.push([`${dir}/before.png`, Buffer.from(cap.before, 'base64')]);
    if (present && cap.after) files.push([`${dir}/after.png`, Buffer.from(cap.after, 'base64')]);
    rows.push(`| ${f} | ${p.name} | ${cfg.level} | ${p.match.selector !== undefined ? '`selector`' : '`fingerprint`'} |`);
  });
  const readme = [
    `# Design system: ${data.name}`,
    '',
    ...(data.overview ? [data.overview, ''] : []),
    'This folder is a handoff made by Pagefork from the live edits of one set. A coding agent can apply it to the real codebase of the site.',
    '',
    `Captured from: ${tabUrl ?? `not captured (${captureNote ?? 'no capture tab'})`}`,
    '',
    '- `tokens.json`: design tokens in the W3C Design Tokens Community Group format. The key `k` is the CSS custom property `--k`.',
    '- `components/<folder>/`: `spec.md` (level, variants, match, slots, tokens used), `original.html` (one original instance), `new.html` and `new.css` (the replacement), `before.png` and `after.png` (when captured).',
    '',
    '## Components',
    '',
    ...(rows.length ? ['| Folder | Component | Level | Match |', '| --- | --- | --- | --- |', ...rows] : ['None: this set only defines tokens.']),
    '',
    '## Steps for a coding agent',
    '',
    '1. Add every token in `tokens.json` to the codebase as a design token or CSS custom property (`--` plus the key), following how the codebase already defines its own.',
    '2. For each component folder, read `spec.md`, then find the source that renders `original.html` (search for its tag, classes, text and structure).',
    '3. Rebuild it to match `new.html` and `new.css`. Keep behaviour, props, state and accessibility as they are; the pngs show the intended result.',
    '4. Replace literal values (colors, sizes, fonts, durations) with the tokens, using `var(--key)` or the codebase\'s own token system.',
    '5. Compare the rebuilt component with `after.png`, and `before.png` for the unchanged parts, then run the codebase\'s tests.',
  ].join('\n');
  return [['README.md', text(readme)], ['tokens.json', json(tokens)], ...files];
}
