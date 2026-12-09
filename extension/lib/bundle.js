// A shareable file of change sets. Pure: used by the extension store and by tests.
export const FORMAT = 'pagefork/sets';
const OLD_FORMAT = 'live-edit-bridge/sets'; // files exported before the rename still import
export const VERSION = 1;
const KINDS = ['css', 'html', 'js', 'component'];
const MAX_EDITS = 500;

export function makeBundle(sets, edits, exportedAt = new Date().toISOString()) {
  return {
    format: FORMAT,
    version: VERSION,
    exportedAt,
    sets: sets.map(({ name, overview }) => ({
      name,
      ...(overview && { overview }),
      edits: edits
        .filter((e) => e.set === name)
        .sort((a, b) => a.seq - b.seq)
        .map(({ pattern, kind, payload, note }) => ({ pattern, kind, payload, ...(note && { note }) })),
    })),
  };
}

const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;

export function checkPayload(kind, p) {
  if (!p || typeof p !== 'object') return 'payload missing';
  if (kind === 'css') return str(p.css, 200000) ? null : 'css must be a string';
  if (kind === 'js') return str(p.code, 200000) ? null : 'code must be a string';
  if (kind === 'component') {
    if (typeof p.name !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(p.name)) return 'name must be 1-40 letters, digits, - or _';
    if (!str(p.match?.selector, 1000)) return 'component needs match.selector';
    if (p.level !== 'restyle') return 'level must be restyle';
    return str(p.css, 200000) ? null : 'css must be a string';
  }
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
  if (b.version !== VERSION) throw new Error(`Unsupported file version ${b.version}`);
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
