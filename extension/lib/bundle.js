// A shareable file of change sets. Pure: used by the extension store and by tests.
import { checkTokens } from './tokens.js';
export const FORMAT = 'pagefork/sets';
const OLD_FORMAT = 'live-edit-bridge/sets'; // files exported before the rename still import
export const VERSION = 1;
export const FRAME_VERSION = 2; // written only when an exported edit carries a frame pattern, so old extensions refuse it instead of misapplying it
export const KINDS = ['css', 'html', 'js', 'component', 'tokens'];
const MAX_EDITS = 500;
// One limit for a frame pattern on every path (bridge argument, store, editor, set save, import, export file): what any of them
// accepts, all of them accept, so nothing can be stored that cannot be exported and imported back.
export const MAX_FRAME_PATTERN = 8192;
export const FRAME_PATTERN_ERROR = `The frame pattern must be 1-${MAX_FRAME_PATTERN} characters`;
export const checkFramePattern = (frame) => (typeof frame === 'string' && frame.length > 0 && frame.length <= MAX_FRAME_PATTERN ? null : FRAME_PATTERN_ERROR);
export const LEVELS = ['restyle', 'reshape', 'replace'];
export const POSITIONS = ['before', 'after', 'prepend', 'append'];
const NAME = /^[A-Za-z0-9_-]{1,40}$/;

export function makeBundle(sets, edits, exportedAt = new Date().toISOString()) {
  const hasFrame = edits.some((e) => e.frame && sets.some((s) => s.name === e.set));
  return {
    format: FORMAT,
    version: hasFrame ? FRAME_VERSION : VERSION,
    exportedAt,
    sets: sets.map(({ name, overview }) => ({
      name,
      ...(overview && { overview }),
      edits: edits
        .filter((e) => e.set === name)
        .sort((a, b) => a.seq - b.seq)
        .map(({ pattern, kind, payload, note, frame }) => ({ pattern, ...(frame && { frame }), kind, payload, ...(note && { note }) })),
    })),
  };
}

const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;

// The effective config of a component edit: the base fields with the defined fields of the variant in use laid over
// them (a variant field replaces the base field; nothing is merged or appended).
export function componentConfig(p, v = p.variant) {
  const o = (v !== undefined && p.variants?.[v]) || {};
  const pick = (k) => (o[k] !== undefined ? o[k] : p[k]);
  return { name: p.name, selector: p.match.selector, ...(p.match.fingerprint !== undefined && { fingerprint: p.match.fingerprint }), level: pick('level'), css: pick('css'), template: pick('template'), position: pick('position') };
}

function checkConfig(c, where) {
  if (!LEVELS.includes(c.level)) return `${where}level must be restyle, reshape or replace`;
  if (c.level !== 'restyle' && !str(c.template, 200000)) return `${where}level ${c.level} needs a template`;
  if (c.level === 'reshape' && !POSITIONS.includes(c.position)) return `${where}level reshape needs a position (before, after, prepend or append)`;
  return null;
}

function checkComponent(p) {
  if (typeof p.name !== 'string' || !NAME.test(p.name)) return 'name must be 1-40 letters, digits, - or _';
  const hasSel = p.match?.selector !== undefined;
  const hasFp = p.match?.fingerprint !== undefined;
  if (hasSel === hasFp) return 'component needs exactly one of match.selector or match.fingerprint';
  if (hasSel && !str(p.match.selector, 1000)) return 'match.selector must be a string of 1-1000 characters';
  if (hasFp && !str(p.match.fingerprint, 10000)) return 'match.fingerprint must be a string of 1-10000 characters';
  if (!str(p.css, 200000)) return 'css must be a string';
  if (p.template !== undefined && !str(p.template, 200000)) return 'template must be a string';
  if (p.position !== undefined && !POSITIONS.includes(p.position)) return 'position must be before, after, prepend or append';
  if (p.level !== undefined && !LEVELS.includes(p.level)) return 'level must be restyle, reshape or replace';
  const { variants, variant } = p;
  if (variants !== undefined) {
    if (!variants || typeof variants !== 'object' || Array.isArray(variants)) return 'variants must be an object';
    const names = Object.keys(variants);
    if (names.length > 50) return 'at most 50 variants';
    for (const k of names) {
      const v = variants[k];
      if (!NAME.test(k)) return `variant name "${k}" must be 1-40 letters, digits, - or _`;
      if (!v || typeof v !== 'object' || Array.isArray(v)) return `variant "${k}" must be an object`;
      const extra = Object.keys(v).find((f) => !['css', 'template', 'level', 'position'].includes(f));
      if (extra) return `variant "${k}": unknown field ${extra}`;
      if (v.css !== undefined && !str(v.css, 200000)) return `variant "${k}": css must be a string`;
      if (v.template !== undefined && !str(v.template, 200000)) return `variant "${k}": template must be a string`;
      if (v.position !== undefined && !POSITIONS.includes(v.position)) return `variant "${k}": position must be before, after, prepend or append`;
      if (v.level !== undefined && !LEVELS.includes(v.level)) return `variant "${k}": level must be restyle, reshape or replace`;
    }
  }
  if (variant !== undefined && !(typeof variant === 'string' && variants && Object.hasOwn(variants, variant))) return 'variant must be one of variants';
  const bad = checkConfig(componentConfig(p, undefined), '');
  if (bad) return bad;
  for (const k of Object.keys(variants ?? {})) {
    const e = checkConfig(componentConfig(p, k), `variant "${k}": `);
    if (e) return e;
  }
  return null;
}

export function checkPayload(kind, p) {
  if (!p || typeof p !== 'object') return 'payload missing';
  if (kind === 'css') return str(p.css, 200000) ? null : 'css must be a string';
  if (kind === 'js') return str(p.code, 200000) ? null : 'code must be a string';
  if (kind === 'component') return checkComponent(p);
  if (kind === 'tokens') return checkTokens(p.tokens);
  if (!str(p.selector, 1000) || typeof p.html !== 'string') return 'html needs selector and html';
  return p.mode === undefined || p.mode === 'outer' || p.mode === 'inner' ? null : 'mode must be outer or inner';
}

// Parse and check a file's text; throws with a message a person can act on.
export function parseBundle(text) {
  let b;
  try {
    b = typeof text === 'string' ? JSON.parse(text) : text;
  } catch {
    throw new Error('Not a JSON file');
  }
  if (b?.format !== FORMAT && b?.format !== OLD_FORMAT) throw new Error('Not a Pagefork sets file');
  if (b.version !== VERSION && b.version !== FRAME_VERSION) throw new Error(`Unsupported file version ${b.version}`);
  if (!Array.isArray(b.sets) || !b.sets.length) throw new Error('The file has no sets');
  let count = 0;
  for (const s of b.sets) {
    if (!str(s?.name, 40)) throw new Error('Every set needs a name of 1-40 characters');
    if (s.overview !== undefined && !str(s.overview, 1000)) throw new Error(`Set "${s.name}": overview is too long`);
    if (!Array.isArray(s.edits) || !s.edits.length) throw new Error(`Set "${s.name}" has no edits`);
    for (const e of s.edits) {
      if (!KINDS.includes(e?.kind)) throw new Error(`Set "${s.name}": unknown edit kind ${e?.kind}`);
      if (!str(e.pattern, 2000)) throw new Error(`Set "${s.name}": an edit has no URL pattern`);
      const bad = checkPayload(e.kind, e.payload);
      if (bad) throw new Error(`Set "${s.name}": ${bad}`);
      if (e.frame !== undefined && checkFramePattern(e.frame)) throw new Error(`Set "${s.name}": ${FRAME_PATTERN_ERROR}`);
      if (e.note !== undefined && !str(e.note, 200)) throw new Error(`Set "${s.name}": a note is too long`);
    }
    count += s.edits.length;
  }
  if (count > MAX_EDITS) throw new Error(`Too many edits (${count}; at most ${MAX_EDITS})`);
  return b;
}

// What an import would do, for a person to confirm: sets, edit kinds, sites, and the new name on a clash.
export function previewBundle(bundle, takenNames) {
  const taken = new Set(takenNames);
  return bundle.sets.map((s) => {
    const name = freeName(s.name, taken);
    taken.add(name);
    const kinds = Object.fromEntries(KINDS.map((k) => [k, s.edits.filter((e) => e.kind === k).length]));
    return { from: s.name, name, overview: s.overview, kinds, sites: [...new Set(s.edits.map((e) => e.pattern))] };
  });
}

export function freeName(name, taken) {
  if (!taken.has(name)) return name;
  for (let i = 2; ; i++) {
    const candidate = `${name.slice(0, 36)} (${i})`;
    if (!taken.has(candidate)) return candidate;
  }
}
