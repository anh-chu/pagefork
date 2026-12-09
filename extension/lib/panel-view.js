import { componentConfig } from './bundle.js';
import { originPattern } from './access.js';

// Pure view logic for the side panel (no chrome.*), so it can be tested without a browser.
// `sets` is what the inventory message returns: [{ name, enabled, edits: [component edit] }] for the page.

export const BLOCKED_TEXT = "Chrome doesn't let extensions change this kind of page.";
export const accessText = (url, hasSets) => `Pagefork needs access to edit ${new URL(url).hostname}${hasSets ? ' and apply your saved changes' : ''}.`;

// 'blocked': Chrome won't let an extension on this page; 'noAccess': needs the user's grant; 'ok'.
export function pageKind(url, access) {
  if (!originPattern(url)) return 'blocked';
  return access ? 'ok' : 'noAccess';
}

export const componentSets = (sets) => sets.filter((s) => s.edits.some((e) => e.kind === 'component')).map((s) => ({ name: s.name, enabled: s.enabled }));

export const savedFingerprints = (sets) => new Set(sets.flatMap((s) => s.edits).map((e) => e.payload?.match?.fingerprint).filter((f) => f !== undefined));

export const rowKey = (set, name) => `${set}\u0000${name}`;

// One row per (set, component name): edits of the same name (one per URL pattern) are one component.
// `variants` are the ones every edit has: use_variant refuses a name any of them lacks.
// A held group (Before) keeps the count it had: its rules are out of the page, so the runtime reports none.
export function components(sets, counts = {}, prev = {}, held = []) {
  const rows = [];
  for (const s of sets) {
    const groups = new Map();
    for (const e of s.edits) {
      if (e.kind !== 'component') continue;
      if (!groups.has(e.payload.name)) groups.set(e.payload.name, []);
      groups.get(e.payload.name).push(e);
    }
    for (const [name, edits] of groups) {
      const ids = edits.map((e) => e.id);
      const key = rowKey(s.name, name);
      const cfg = componentConfig(edits[0].payload);
      const isHeld = ids.some((id) => held.includes(id));
      const count = !s.enabled ? 0 : isHeld ? (prev[key] ?? 0) : ids.reduce((n, id) => n + (counts[id] ?? 0), 0);
      // Per level, for coverage: edits of one component can differ in level (or variant).
      const byLevel = {};
      if (s.enabled && !isHeld) for (const e of edits) byLevel[componentConfig(e.payload).level] = (byLevel[componentConfig(e.payload).level] ?? 0) + (counts[e.id] ?? 0);
      rows.push({ key, set: s.name, name, ids, level: cfg.level, variant: edits[0].payload.variant, variants: Object.keys(edits[0].payload.variants ?? {}).filter((v) => edits.every((e) => Object.hasOwn(e.payload.variants ?? {}, v))), count, byLevel, enabled: s.enabled });
    }
  }
  return rows;
}

// Detected clusters no saved component covers. `stats` is { [fingerprint]: { members, marked } } from the page;
// marked members already belong to a rule. A cluster whose fingerprint a saved rule uses is that component, not a new one.
export function clusters(detected, stats, saved) {
  const out = [];
  for (const d of detected) {
    if (saved.has(d.fingerprint)) continue;
    const s = stats?.[d.fingerprint] ?? { members: d.count, marked: 0 };
    const count = s.members - s.marked;
    if (count > 0) out.push({ id: d.id, name: d.name, fingerprint: d.fingerprint, count });
  }
  return out;
}

// Share of this page's component instances an enabled rule covers. null until the page has been scanned.
export function coverage(rows, stats) {
  if (!stats) return null;
  const by = (level) => rows.filter((r) => r.enabled).reduce((n, r) => n + (r.byLevel ? (r.byLevel[level] ?? 0) : r.level === level ? r.count : 0), 0);
  const replaced = by('replace');
  const reshaped = by('reshape');
  const restyled = by('restyle');
  const original = Object.values(stats).reduce((n, s) => n + (s.members - s.marked), 0);
  const covered = replaced + reshaped + restyled;
  const total = covered + original;
  if (!total) return null;
  return { percent: Math.round((covered / total) * 100), replaced, reshaped, restyled, original, covered, total };
}

export const cacheValid = (entry, documentId) => Boolean(entry && documentId && entry.documentId === documentId && Array.isArray(entry.clusters));
