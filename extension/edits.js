import { urlMatches, patternCovers } from './lib/match.js';
import { checkFramePattern, checkPayload, makeBundle, parseBundle, previewBundle } from './lib/bundle.js';

export const DEFAULT_SET = 'default';
import { KINDS } from './lib/bundle.js';
export { KINDS };
export const MAX_VERSIONS = 20;

// `storage` is chrome.storage.local-like: get(key) -> Promise<{[key]: value}>, set(obj) -> Promise.
// Edits belong to a named set (edits saved before sets existed count as DEFAULT_SET).
// sets: {[name]: {enabled?, overview?, paused?}}; a set with no entry is enabled. Sets switch on and off
// independently; `paused` marks the ones "all off" turned off, so "all on" brings back the same ones.
export function createEditStore(storage) {
  let chain = Promise.resolve();
  const serial = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };
  const load = async () => {
    const { edits = [], seq = 0, sets = {} } = await storage.get(['edits', 'seq', 'sets']);
    return {
      edits: edits.map((e) => (e.set ? e : { ...e, set: DEFAULT_SET })),
      seq: Math.max(seq, ...edits.map((e) => e.seq)),
      sets,
    };
  };
  const enabled = (sets, name) => sets[name]?.enabled !== false;
  // Versions: {[set]: [{v, at, label, overview?, edits}]}, newest last, kept apart from `sets` so listings stay small.
  // Every change to a set records the set as it is afterwards; a change that leaves it as it was records nothing.
  const strip = ({ id, seq, pattern, frame, kind, payload, note, createdAt }) => ({ id, seq, pattern, ...(frame && { frame }), kind, payload, ...(note && { note }), createdAt });
  const record = async (edits, sets, names, label) => {
    const { versions = {} } = await storage.get(['versions']);
    const next = { ...versions };
    for (const name of new Set(names)) {
      const mine = edits.filter((e) => e.set === name).sort((a, b) => a.seq - b.seq).map(strip);
      if (!mine.length) continue;
      const list = next[name] ?? [];
      const last = list.at(-1);
      const overview = sets[name]?.overview;
      if (last && last.overview === overview && JSON.stringify(last.edits) === JSON.stringify(mine)) continue;
      next[name] = [...list, { v: (last?.v ?? 0) + 1, at: new Date().toISOString(), label, ...(overview && { overview }), edits: mine }].slice(-MAX_VERSIONS);
    }
    return next;
  };
  const forUrl = (edits, url, kinds = KINDS) =>
    edits.filter((e) => kinds.includes(e.kind) && urlMatches(e.pattern, url)).sort((a, b) => a.seq - b.seq);
  // Frame edits (with a `frame` iframe pattern) never apply to the top document, so every top-frame consumer skips them.
  const topOnly = (list) => list.filter((e) => !e.frame);

  // Edits are written first; the history write is best effort, so a full storage quota never loses an edit.
  const commit = async (patch, versions) => {
    await storage.set(patch);
    try {
      await storage.set({ versions: await versions() });
    } catch (err) {
      console.warn('pagefork: could not save set version', err?.message);
    }
  };

  return {
    list: () => load().then((s) => s.edits),
    sets: () => load().then((s) => s.sets),
    add: ({ pattern, kind, payload, set = DEFAULT_SET, note, frame }) =>
      serial(async () => {
        const badFrame = frame && checkFramePattern(frame);
        if (badFrame) throw new Error(badFrame);
        const { edits, seq, sets } = await load();
        const edit = { id: `e${seq + 1}`, seq: seq + 1, pattern, ...(frame && { frame }), kind, payload, set, ...(note && { note }), createdAt: new Date().toISOString() };
        const next = [...edits, edit];
        await commit({ edits: next, seq: edit.seq}, () => record(next, sets, [set], `Added ${kind} edit${note ? `: ${note}` : ''}`));
        return edit;
      }),
    remove: (id) =>
      serial(async () => {
        const { edits, sets } = await load();
        const gone = edits.find((e) => e.id === id);
        if (gone) {
          const next = edits.filter((e) => e.id !== id);
          await commit({ edits: next}, () => record(next, sets, [gone.set], `Removed ${gone.kind} edit ${gone.id}`));
        }
        return gone ?? null;
      }),
    clear: (pattern) =>
      serial(async () => {
        const { edits, sets } = await load();
        const gone = edits.filter((e) => patternCovers(pattern, e.pattern));
        if (gone.length) {
          const next = edits.filter((e) => !gone.includes(e));
          await commit({ edits: next}, () => record(next, sets, gone.map((e) => e.set), `Cleared edits for ${pattern}`));
        }
        return gone;
      }),
    // Edits that apply to a page: matching URL, kind, and an enabled set. Frame edits are left out unless
    // `frames` is set (badge counts, reload on grant): they apply to iframes, see matchingFrame.
    matching: async (url, kinds, { frames = false } = {}) => {
      const { edits, sets } = await load();
      const hits = forUrl(edits, url, kinds).filter((e) => enabled(sets, e.set));
      return frames ? hits : topOnly(hits);
    },
    // Enabled frame edits for one iframe: the top page matches `pattern`, the iframe's URL matches `frame`.
    matchingFrame: async (url, frameUrl, kinds) => {
      const { edits, sets } = await load();
      return forUrl(edits, url, kinds).filter((e) => e.frame && urlMatches(e.frame, frameUrl) && enabled(sets, e.set));
    },
    // Enabled frame edits of a top page, whatever the iframe: what a set switch moves in and out.
    frameEdits: async (url) => {
      const { edits, sets } = await load();
      return forUrl(edits, url).filter((e) => e.frame && enabled(sets, e.set));
    },
    // Every set with edits for this URL, enabled or not, in order of first edit.
    page: async (url) => {
      const { edits, sets } = await load();
      const names = [...new Set(forUrl(edits, url).map((e) => e.set))];
      return names.map((name) => ({ name, ...sets[name], enabled: enabled(sets, name), edits: forUrl(edits, url).filter((e) => e.set === name) }));
    },
    // Every set that has edits, anywhere, with its edit count and on/off.
    allSets: async () => {
      const { edits, sets } = await load();
      const names = [...new Set(edits.sort((a, b) => a.seq - b.seq).map((e) => e.set))];
      return names.map((name) => ({ name, overview: sets[name]?.overview, enabled: enabled(sets, name), count: edits.filter((e) => e.set === name).length }));
    },
    exportSets: async (names) => {
      const { edits, sets } = await load();
      const missing = names.filter((n) => !edits.some((e) => e.set === n));
      if (missing.length) throw new Error(`No set named ${missing.map((n) => `"${n}"`).join(', ')}`);
      return makeBundle(names.map((name) => ({ name, overview: sets[name]?.overview })), edits);
    },
    previewImport: async (text) => {
      const { edits } = await load();
      return previewBundle(parseBundle(text), new Set(edits.map((e) => e.set)));
    },
    // Adds the file's sets as new sets, switched on; a name already in use gets a suffix. Never touches existing edits.
    importSets: (text) =>
      serial(async () => {
        const bundle = parseBundle(text);
        const { edits, seq, sets } = await load();
        const plan = previewBundle(bundle, new Set(edits.map((e) => e.set)));
        let n = seq;
        const added = [];
        const nextSets = { ...sets };
        bundle.sets.forEach((s, i) => {
          const name = plan[i].name;
          nextSets[name] = { enabled: true, ...(s.overview && { overview: s.overview }) };
          for (const e of s.edits) {
            n += 1;
            added.push({ id: `e${n}`, seq: n, pattern: e.pattern, ...(e.frame && { frame: e.frame }), kind: e.kind, payload: e.payload, set: name, ...(e.note && { note: e.note }), createdAt: new Date().toISOString() });
          }
        });
        const next = [...edits, ...added];
        await commit({ edits: next, seq: n, sets: nextSets}, () => record(next, nextSets, added.map((e) => e.set), 'Imported'));
        return plan.map(({ from, name, kinds, sites }) => ({ from, name, kinds, sites }));
      }),
    // Deletes a set and all its edits; returns the removed edits and whether the set was on.
    deleteSet: (name) =>
      serial(async () => {
        const { edits, sets } = await load();
        const gone = edits.filter((e) => e.set === name);
        if (!gone.length) throw new Error(`No set named "${name}"`);
        const { [name]: info, ...rest } = sets;
        const { versions = {} } = await storage.get(['versions']);
        const { [name]: _v, ...keep } = versions;
        await storage.set({ edits: edits.filter((e) => e.set !== name), sets: rest, versions: keep });
        return { gone, wasOn: info?.enabled !== false };
      }),
    // Replaces a set's edits and overview from the editor. Edits keep their id and seq when `id` names one of
    // the set's edits; others are added. `seen` lists the ids the editor loaded: edits saved into the set since
    // (say by the agent) are kept. Returns the replaced edits, their replacements, and whether the set is on.
    saveSet: (name, { overview, edits: input, seen = [], label = 'Saved in editor' }) =>
      serial(async () => {
        if (!input.length) throw new Error('A set needs at least one edit. Delete the set instead.');
        input.forEach((e, i) => {
          const bad = !KINDS.includes(e.kind)
            ? `unknown kind ${e.kind}`
            : typeof e.pattern !== 'string' || !e.pattern.trim()
              ? 'pages pattern is empty'
              : checkPayload(e.kind, e.payload);
          if (bad) throw new Error(`Edit ${i + 1}: ${bad}`);
          const badFrame = e.frame?.trim() && checkFramePattern(e.frame.trim());
          if (badFrame) throw new Error(`Edit ${i + 1}: ${badFrame}`);
        });
        const { edits, seq, sets } = await load();
        const before = edits.filter((e) => e.set === name && seen.includes(e.id));
        let n = seq;
        const after = input.map(({ id, pattern, kind, payload, note, frame }) => {
          const old = before.find((e) => e.id === id && e.kind === kind);
          const base = old ? { id: old.id, seq: old.seq, createdAt: old.createdAt } : { id: `e${++n}`, seq: n, createdAt: new Date().toISOString() };
          return { ...base, pattern: pattern.trim(), ...(frame?.trim() && { frame: frame.trim() }), kind, payload, set: name, ...(note?.trim() && { note: note.trim().slice(0, 200) }) };
        });
        const { overview: _, ...info } = sets[name] ?? {};
        const nextInfo = { ...info, ...(overview?.trim() && { overview: overview.trim().slice(0, 1000) }) };
        const nextEdits = [...edits.filter((e) => !before.includes(e)), ...after];
        const nextSets = { ...sets, [name]: nextInfo };
        await commit({ edits: nextEdits, seq: n, sets: nextSets}, () => record(nextEdits, nextSets, [name], label));
        return { before, after, on: enabled(sets, name) };
      }),
    // Switches the variant in use on every component edit of that name in the set: all of them, or none (and an error).
    useVariant: (set, name, variant) =>
      serial(async () => {
        const { edits, sets } = await load();
        const target = edits.filter((e) => e.set === set && e.kind === 'component' && e.payload.name === name);
        if (!target.length) throw new Error(`No component "${name}" in set "${set}"`);
        const lacking = target.find((e) => !Object.hasOwn(e.payload.variants ?? {}, variant));
        if (lacking) throw new Error(`Unknown variant "${variant}" for component "${name}" (variants: ${Object.keys(lacking.payload.variants ?? {}).join(', ') || 'none'})`);
        const after = target.map((e) => ({ ...e, payload: { ...e.payload, variant } }));
        const next = edits.map((e) => after.find((x) => x.id === e.id) ?? e);
        await commit({ edits: next}, () => record(next, sets, [set], `Variant "${variant}" for ${name}`));
        return { before: target, after, on: enabled(sets, set) };
      }),
    describe: (name, overview) =>
      serial(async () => {
        const { edits, sets } = await load();
        const nextSets = { ...sets, [name]: { ...sets[name], overview } };
        await commit({ sets: nextSets}, () => record(edits, nextSets, [name], 'Overview changed'));
      }),
    // A set's saved versions, newest last: {v, at, label, overview?, edits}.
    versions: async (name) => {
      const { versions = {} } = await storage.get(['versions']);
      return versions[name] ?? [];
    },
    // Switch sets for this URL. `name` switches one set; name null switches all of them: off pauses the ones
    // that are on, on brings back the paused ones (or every set, if none is paused).
    toggle: (url, name, on) =>
      serial(async () => {
        const { edits, sets } = await load();
        const names = [...new Set(forUrl(edits, url).map((e) => e.set))];
        if (name !== null && !names.includes(name)) throw new Error(`No edits in set "${name}" apply to ${url}`);
        const next = { ...sets };
        const put = (n, patch) => (next[n] = { ...sets[n], ...patch });
        if (name !== null) put(name, { enabled: on, paused: false });
        else if (!on) names.filter((n) => enabled(sets, n)).forEach((n) => put(n, { enabled: false, paused: true }));
        else {
          const paused = names.filter((n) => sets[n]?.paused);
          (paused.length ? paused : names).forEach((n) => put(n, { enabled: true, paused: false }));
        }
        await storage.set({ sets: next });
      }),
  };
}
