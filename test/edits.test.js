import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEditStore } from '../extension/edits.js';
import { createCommands } from '../extension/commands.js';

function memStorage(seed = {}) {
  const data = structuredClone(seed);
  return {
    data,
    get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in data).map((k) => [k, structuredClone(data[k])])),
    set: async (o) => void Object.assign(data, structuredClone(o)),
  };
}
const A = 'https://a.com/*';
const add = (s, kind = 'css', pattern = A) => s.add({ pattern, kind, payload: { css: 'x' } });

test('ids are e1,e2,e3 in creation order; seq is never reused', async () => {
  const s = createEditStore(memStorage());
  assert.deepEqual([(await add(s)).id, (await add(s)).id, (await add(s)).id], ['e1', 'e2', 'e3']);
  await s.remove('e2');
  assert.equal((await add(s)).id, 'e4');
});

test('concurrent adds get distinct ids', async () => {
  const s = createEditStore(memStorage());
  const ids = (await Promise.all([add(s), add(s), add(s), add(s)])).map((e) => e.id);
  assert.deepEqual(ids, ['e1', 'e2', 'e3', 'e4']);
});

test('pre-seeded e7,e9 with seq=9: next is e10, reapply order e7 then e9', async () => {
  const seed = {
    seq: 9,
    edits: [
      { id: 'e9', seq: 9, pattern: A, kind: 'js', payload: { code: 'b' } },
      { id: 'e7', seq: 7, pattern: A, kind: 'css', payload: { css: 'a' } },
    ],
  };
  const s = createEditStore(memStorage(seed));
  assert.equal((await add(s)).id, 'e10');
  assert.deepEqual((await s.matching('https://a.com/x', ['css', 'js'])).map((e) => e.id), ['e7', 'e9', 'e10']);
});

test('seq recovers from the edits when the counter is missing', async () => {
  const s = createEditStore(memStorage({ edits: [{ id: 'e5', seq: 5, pattern: A, kind: 'css', payload: {} }] }));
  assert.equal((await add(s)).id, 'e6');
});

test("clear('*') empties; clear(glob) removes only matching patterns", async () => {
  const s = createEditStore(memStorage());
  await add(s, 'css', 'https://a.com/x');
  await add(s, 'css', 'https://b.com/x');
  assert.deepEqual((await s.clear('https://a.com/*')).map((e) => e.id), ['e1']);
  assert.deepEqual((await s.list()).map((e) => e.id), ['e2']);
  await s.clear('*');
  assert.deepEqual(await s.list(), []);
});

test('matching ignores non-matching URLs and filters by kind', async () => {
  const s = createEditStore(memStorage());
  await add(s, 'css', 'https://a.com/p');
  await add(s, 'js', 'https://a.com/p');
  assert.equal((await s.matching('https://a.com/p?x=1', ['css'])).length, 1);
  assert.equal((await s.matching('https://a.com/other', ['css', 'js'])).length, 0);
});

// ---- commands with chrome.* faked at the boundary
const quietMarks = { touch: async () => {}, refresh: async () => {}, live: async () => 0 };
const quietPage = { stamp: async () => {} };
const allowAll = { has: async () => true };

function rig(seedEdits = []) {
  const store = createEditStore(memStorage());
  const log = [];
  const cdp = [];
  const send = async (method, params) => {
    cdp.push([method, params]);
    if (method === 'Runtime.evaluate') {
      if (params.expression === 'bad') return { exceptionDetails: { text: 'x', exception: { description: 'Error: bad' } } };
      return { result: { type: 'number', value: 1 } };
    }
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.querySelectorAll') return { nodeIds: [2] };
    return {};
  };
  const openTabs = [{ id: 1, url: 'https://a.com/p' }, { id: 2, url: 'https://b.com/' }];
  let live = 0;
  let checkCount = 0;
  let checkExtra = {};
  let detected = [];
  const stamps = [];
  const blocked = [];
  const c = createCommands({
    store,
    marks: quietMarks,
    access: allowAll,
    tabs: { list: async () => openTabs, url: async (id) => openTabs.find((t) => t.id === id)?.url ?? '', reload: async (id) => log.push(['reload', id]), wake: async (id) => log.push(['wake', id]), matching: async (p) => openTabs.filter((t) => t.url.startsWith(p.replace('*', ''))) },
    runtime: { run: async (id, msg) => (log.push(['run', id, msg]), msg.detect ? { clusters: detected } : msg.check === undefined && msg.checkFingerprint === undefined ? { count: 0 } : checkCount === 'bad' ? { error: 'not a selector' } : { count: checkCount, ...checkExtra }) },
    css: { insert: async (id, css) => log.push(['insert', id, css]), remove: async (id, css) => log.push(['remove', id, css]) },
    sessions: { send: async () => (log.push(['attach']), send) },
    marks: { ...quietMarks, touch: async (id) => void log.push(['touch', id]), live: async () => live },
    page: { stamp: async (id, names) => void stamps.push([id, names]) },
    access: { has: async (url) => !blocked.some((b) => url.startsWith(b)) },
    warn: (...a) => log.push(['warn', ...a]),
  });
  return { store, c, log, cdp, stamps, openTabs, setCheck: (n) => (checkCount = n), setCheckExtra: (o) => (checkExtra = o), setDetected: (d) => (detected = d), setLive: (n) => (live = n), block: (prefix) => blocked.push(prefix) };
}

test('run_js, get_html and set_html wake a discarded tab before attaching', async () => {
  for (const [cmd, args] of [['run_js', { code: '1' }], ['get_html', {}], ['set_html', { selector: 'p', html: '<p></p>' }]]) {
    const { c, log } = rig();
    await c.commands[cmd]({ tabId: 2, ...args });
    assert.deepEqual(log.slice(0, 2), [['wake', 2], ['attach']], cmd);
  }
});

test('persist=true applies now and stores; result carries the edit id', async () => {
  const { c, log, store } = rig();
  const r = await c.commands.add_css({ tabId: 1, css: 'a{}', persist: true, pattern: 'https://a.com/p' });
  assert.deepEqual(r, { editId: 'e1', pattern: 'https://a.com/p', set: 'default' });
  assert.deepEqual(log.slice(0, 2), [['wake', 1], ['insert', 1, 'a{}']]);
  assert.equal((await store.list()).length, 1);
  assert.deepEqual(await c.commands.add_css({ tabId: 1, css: 'b{}', persist: false }), {});
  assert.equal((await store.list()).length, 1);
});

test('failed run_js is not persisted', async () => {
  const { c, store } = rig();
  await assert.rejects(c.commands.run_js({ tabId: 1, code: 'bad', persist: true, pattern: 'https://a.com/p' }), /Error: bad/);
  assert.equal((await store.list()).length, 0);
});

test('navigation: css at commit, html+js at DOMContentLoaded, creation order, failures skipped', async () => {
  const { c, log, cdp } = rig();
  const p = 'https://a.com/p';
  await c.commands.add_css({ tabId: 1, css: 'one{}', persist: true, pattern: p }); // e1
  await c.commands.run_js({ tabId: 1, code: 'bad2', persist: true, pattern: p }); // e2 (kept: evaluate ok)
  await c.commands.set_html({ tabId: 1, selector: '#x', html: '<i></i>', mode: 'outer', persist: true, pattern: p }); // e3
  await c.commands.add_css({ tabId: 1, css: 'two{}', persist: true, pattern: p }); // e4
  log.length = 0;
  cdp.length = 0;
  await c.onCommitted(1, 'https://a.com/p?reload=1');
  assert.deepEqual(log.filter((l) => l[0] === 'insert').map((l) => l[2]), ['one{}']); // only the leading CSS run is early
  log.length = 0;
  await c.onDomReady(1, 'https://a.com/p?reload=1');
  assert.deepEqual(log.filter((l) => l[0] === 'insert').map((l) => l[2]), ['two{}']); // the rest, after js and html
  const order = cdp.filter(([m]) => m === 'Runtime.evaluate' || m === 'DOM.setOuterHTML').map(([m]) => m);
  assert.deepEqual(order, ['Runtime.evaluate', 'DOM.setOuterHTML']); // js (e2) then html (e3)
  // non-matching URL: nothing applied
  log.length = 0;
  cdp.length = 0;
  await c.onCommitted(1, 'https://a.com/other');
  await c.onDomReady(1, 'https://a.com/other');
  assert.equal(log.length + cdp.length, 0);
});

test('page load re-applies only html edits (hydration overwrote them); a stale or unknown document is ignored', async () => {
  const { c, cdp } = rig();
  const p = 'https://a.com/p';
  await c.commands.set_html({ tabId: 1, selector: '#x', html: '<i></i>', persist: true, pattern: p });
  await c.commands.run_js({ tabId: 1, code: 'once()', persist: true, pattern: p });
  await c.commands.add_css({ tabId: 1, css: 'a{}', persist: true, pattern: p });
  await c.onLoaded(1, p, 'd1'); // nothing committed yet
  assert.equal(cdp.length > 0 && cdp.filter(([m]) => m === 'DOM.setOuterHTML').length, 1, 'only the live set_html so far');
  await c.onCommitted(1, p, 'd1');
  await c.onDomReady(1, p, 'd1');
  cdp.length = 0;
  await c.onLoaded(1, p, 'd1');
  assert.deepEqual(cdp.map(([m]) => m), ['DOM.getDocument', 'DOM.querySelectorAll', 'DOM.setOuterHTML']);
  cdp.length = 0;
  await c.onLoaded(1, p, 'old-doc');
  assert.deepEqual(cdp, []);
});

test('one failing edit is logged and the rest still apply', async () => {
  const { c, log, store, cdp } = rig();
  await store.add({ pattern: 'https://a.com/p', kind: 'js', payload: { code: 'bad' } });
  await store.add({ pattern: 'https://a.com/p', kind: 'js', payload: { code: 'good' } });
  await c.onDomReady(1, 'https://a.com/p');
  assert.ok(log.some((l) => l[0] === 'warn' && /e1/.test(l[1])));
  assert.deepEqual(cdp.filter(([m]) => m === 'Runtime.evaluate').map(([, p]) => p.expression), ['bad', 'good']);
});

test('remove_edit removes live css from matching tabs; unknown id errors; clear_edits too', async () => {
  const { c, log } = rig();
  await c.commands.add_css({ tabId: 1, css: 'one{}', persist: true, pattern: 'https://a.com/p' });
  await c.commands.add_css({ tabId: 1, css: 'two{}', persist: true, pattern: 'https://a.com/p' });
  log.length = 0;
  assert.deepEqual(await c.commands.remove_edit({ id: 'e1' }), { removed: 'e1' });
  assert.deepEqual(log, [['remove', 1, 'one{}']]);
  await assert.rejects(c.commands.remove_edit({ id: 'e99' }), /No edit with id e99/);
  assert.deepEqual(await c.commands.clear_edits({ pattern: '*' }), { removed: ['e2'] });
  assert.deepEqual(log[1], ['remove', 1, 'two{}']);
});

// ---- replay order and document identity (review blockers 3 and 4)
function orderedRig() {
  const store = createEditStore(memStorage());
  const events = [];
  let release = null;
  let hold = false;
  const send = async (method, params) => {
    if (method === 'Runtime.evaluate') events.push(['js', params.expression]);
    return method === 'Runtime.evaluate' ? { result: { type: 'number', value: 1 } } : {};
  };
  const c = createCommands({
    store,
    marks: quietMarks,
    page: quietPage,
    access: allowAll,
    tabs: { list: async () => [], reload: async () => {}, matching: async () => [] },
    css: { insert: async (id, css) => void events.push(['css', css]), remove: async () => {} },
    sessions: {
      send: async (tabId) => {
        events.push(['attach', tabId]);
        if (hold) await new Promise((r) => (release = r));
        return send;
      },
    },
    warn: () => {},
  });
  return { store, c, events, holdAttach: () => (hold = true), release: () => release() };
}
const P = 'https://a.com/p';

test('js saved before css replays js first: onCommitted then onDomReady keep creation order', async () => {
  const { store, c, events } = orderedRig();
  await store.add({ pattern: P, kind: 'js', payload: { code: 'sees-no-sheet' } });
  await store.add({ pattern: P, kind: 'css', payload: { css: 'late{}' } });
  await c.onCommitted(1, P);
  assert.deepEqual(events, []); // css must not jump ahead of the earlier js
  await c.onDomReady(1, P);
  assert.deepEqual(events.filter((e) => e[0] !== 'attach'), [['js', 'sees-no-sheet'], ['css', 'late{}']]);
});

test('css saved first is inserted at commit and not repeated at DOMContentLoaded', async () => {
  const { store, c, events } = orderedRig();
  await store.add({ pattern: P, kind: 'css', payload: { css: 'early{}' } });
  await store.add({ pattern: P, kind: 'js', payload: { code: 'later' } });
  await c.onCommitted(1, P);
  assert.deepEqual(events, [['css', 'early{}']]);
  await c.onDomReady(1, P);
  assert.deepEqual(events.filter((e) => e[0] !== 'attach'), [['css', 'early{}'], ['js', 'later']]);
});

test('replay for document A is dropped when the tab commits a non-matching document B during attach', async () => {
  const { store, c, events, holdAttach, release } = orderedRig();
  await store.add({ pattern: P, kind: 'js', payload: { code: 'for-A' } });
  await c.onCommitted(1, P);
  holdAttach();
  const replay = c.onDomReady(1, P);
  await new Promise((r) => setTimeout(r, 10));
  await c.onCommitted(1, 'https://b.com/other');
  release();
  await replay;
  assert.deepEqual(events.filter((e) => e[0] === 'js'), []);
});

test('a stale DOMContentLoaded for A arriving after B committed does nothing', async () => {
  const { store, c, events } = orderedRig();
  await store.add({ pattern: P, kind: 'js', payload: { code: 'for-A' } });
  await c.onCommitted(1, 'https://b.com/other');
  await c.onDomReady(1, P);
  assert.deepEqual(events, []);
});

test('reload of the same URL: a new commit cancels the previous document\'s replay (documentId differs)', async () => {
  const { store, c, events, holdAttach, release } = orderedRig();
  await store.add({ pattern: P, kind: 'js', payload: { code: 'x' } });
  await c.onCommitted(1, P, 'doc1');
  holdAttach();
  const replay = c.onDomReady(1, P, 'doc1');
  await new Promise((r) => setTimeout(r, 10));
  await c.onCommitted(1, P, 'doc2');
  release();
  await replay;
  assert.deepEqual(events.filter((e) => e[0] === 'js'), []);
});

// ---- review blockers after round 1: overlapping phases, attach failure
test('DOMContentLoaded during a slow commit-time insert waits: each edit once, creation order', async () => {
  const store = createEditStore(memStorage());
  const done = [];
  let releaseFirst;
  const c = createCommands({
    store,
    marks: quietMarks,
    page: quietPage,
    access: allowAll,
    tabs: { list: async () => [], reload: async () => {}, matching: async () => [] },
    css: {
      insert: async (id, css) => {
        if (css === 'c1{}' && !releaseFirst) await new Promise((r) => (releaseFirst = r));
        done.push(css);
      },
      remove: async () => {},
    },
    sessions: { send: async () => async (m, p) => (done.push(p.expression), { result: { type: 'number', value: 1 } }) },
    warn: () => {},
  });
  await store.add({ pattern: P, kind: 'css', payload: { css: 'c1{}' } });
  await store.add({ pattern: P, kind: 'css', payload: { css: 'c2{}' } });
  await store.add({ pattern: P, kind: 'js', payload: { code: 'j3' } });
  const commit = c.onCommitted(1, P, 'd');
  await new Promise((r) => setTimeout(r, 10));
  const ready = c.onDomReady(1, P, 'd');
  await new Promise((r) => setTimeout(r, 10));
  releaseFirst();
  await Promise.all([commit, ready]);
  assert.deepEqual(done, ['c1{}', 'c2{}', 'j3']);
});

test('debugger attach failure skips html/js but still applies later css', async () => {
  const store = createEditStore(memStorage());
  const events = [];
  const c = createCommands({
    store,
    marks: quietMarks,
    page: quietPage,
    access: allowAll,
    tabs: { list: async () => [], reload: async () => {}, matching: async () => [] },
    css: { insert: async (id, css) => void events.push(['css', css]), remove: async () => {} },
    sessions: { send: async () => { throw new Error('Cannot attach'); } },
    warn: (m) => events.push(['warn', m]),
  });
  await store.add({ pattern: P, kind: 'js', payload: { code: 'j1' } });
  await store.add({ pattern: P, kind: 'css', payload: { css: 'c2{}' } });
  await c.onCommitted(1, P, 'd');
  await c.onDomReady(1, P, 'd');
  assert.deepEqual(events, [['warn', 'attach failed; skipping html/js edits'], ['css', 'c2{}']]);
});

// ---- sets
test('store: edits saved before sets existed load as the default set and stay enabled', async () => {
  const mem = memStorage();
  await mem.set({ edits: [{ id: 'e1', seq: 1, pattern: 'https://a.com/p', kind: 'css', payload: { css: 'a{}' } }], seq: 1 });
  const store = createEditStore(mem);
  assert.equal((await store.list())[0].set, 'default');
  assert.equal((await store.matching('https://a.com/p', ['css'])).length, 1);
});

test('store: sets switch independently; all-off pauses the ones that were on and all-on brings exactly those back', async () => {
  const store = createEditStore(memStorage());
  const p = 'https://a.com/p';
  await store.add({ pattern: p, kind: 'css', payload: { css: 'a{}' }, set: 'A', note: 'red' });
  await store.add({ pattern: p, kind: 'css', payload: { css: 'b{}' }, set: 'B' });
  await store.add({ pattern: p, kind: 'css', payload: { css: 'c{}' }, set: 'C' });
  await store.add({ pattern: 'https://other.com/', kind: 'css', payload: { css: 'o{}' }, set: 'O' });
  const on = async () => (await store.matching(p, ['css'])).map((e) => e.set);
  assert.deepEqual(await on(), ['A', 'B', 'C'], 'several sets on at once, in edit order');
  await store.toggle(p, 'B', false);
  assert.deepEqual(await on(), ['A', 'C']);
  await store.toggle(p, null, false);
  assert.deepEqual(await on(), []);
  await store.toggle(p, null, true);
  assert.deepEqual(await on(), ['A', 'C'], 'B stays off: it was off before all-off');
  await store.toggle(p, 'A', false);
  await store.toggle(p, 'C', false);
  await store.toggle(p, null, true);
  assert.deepEqual(await on(), ['A', 'B', 'C'], 'nothing paused: all-on switches every set on');
  assert.equal((await store.sets()).O, undefined, 'a set on another page is untouched');
  await assert.rejects(store.toggle(p, 'O', true), /No edits in set "O"/);
  await store.describe('A', 'Makes the title red.');
  const a = (await store.page(p)).find((s) => s.name === 'A');
  assert.equal(a.overview, 'Makes the title red.');
  assert.equal(a.edits[0].note, 'red');
});

test('unsaved add_css and set_html mark the tab; unsaved run_js does not (reads are not edits)', async () => {
  const { c, log } = rig();
  await c.commands.add_css({ tabId: 1, css: 'a{}' });
  await c.commands.set_html({ tabId: 1, selector: '#x', html: '<i></i>' });
  await c.commands.run_js({ tabId: 1, code: 'document.title' });
  assert.deepEqual(log.filter((l) => l[0] === 'touch'), [['touch', 1], ['touch', 1]]);
});

test('saving into set B switches B on and leaves A on: no css removed, no reload', async () => {
  const { c, log, store } = rig();
  const p = 'https://a.com/p';
  await c.commands.add_css({ tabId: 1, url: p, css: 'a{}', persist: true, pattern: p, set: 'A' });
  await store.toggle(p, 'A', false);
  await c.commands.add_css({ tabId: 1, url: p, css: 'b{}', persist: true, pattern: p, set: 'B' });
  await c.commands.add_css({ tabId: 1, url: p, css: 'a2{}', persist: true, pattern: p, set: 'A' });
  assert.deepEqual((await store.matching(p, ['css'])).map((e) => e.payload.css), ['a{}', 'b{}', 'a2{}'], 'saving into A switched A back on');
  assert.deepEqual(log.filter((l) => l[0] === 'remove' || l[0] === 'reload'), []);
});

test('use_set: css-only switches in place; html/js or unsaved edits need a reload', async () => {
  const p = 'https://a.com/p';
  {
    const { c, log } = rig();
    await c.commands.add_css({ tabId: 1, url: p, css: 'a{}', persist: true, pattern: p, set: 'A' });
    await c.commands.add_css({ tabId: 1, url: p, css: 'b{}', persist: true, pattern: p, set: 'B' });
    log.length = 0;
    assert.deepEqual(await c.commands.use_set({ tabId: 1, url: p, set: 'B', on: false }), { reloaded: false });
    assert.deepEqual(log, [['remove', 1, 'b{}']]);
    log.length = 0;
    assert.deepEqual(await c.commands.use_set({ tabId: 1, url: p, set: 'B', on: true }), { reloaded: false });
    assert.deepEqual(log, [['insert', 1, 'b{}']]);
    log.length = 0;
    assert.deepEqual(await c.commands.use_set({ tabId: 1, url: p, on: false }), { reloaded: false }); // all off
    assert.deepEqual(log, [['remove', 1, 'a{}'], ['remove', 1, 'b{}']]);
  }
  {
    const { c, log } = rig();
    await c.commands.set_html({ tabId: 1, url: p, selector: '#x', html: '<i></i>', persist: true, pattern: p, set: 'A' });
    log.length = 0;
    assert.deepEqual(await c.commands.use_set({ tabId: 1, url: p, set: 'A', on: false }), { reloaded: true });
    assert.deepEqual(log.filter((l) => l[0] === 'reload'), [['reload', 1]]);
  }
  {
    const { c, setLive } = rig();
    await c.commands.add_css({ tabId: 1, url: p, css: 'a{}', persist: true, pattern: p, set: 'A' });
    setLive(2);
    assert.deepEqual(await c.commands.use_set({ tabId: 1, url: p, on: false }), { reloaded: true });
  }
});

test('a set that is off replays nothing at commit, DOMContentLoaded or load', async () => {
  const { c, log, cdp, store } = rig();
  const p = 'https://a.com/p';
  await c.commands.add_css({ tabId: 1, url: p, css: 'a{}', persist: true, pattern: p, set: 'A' });
  await c.commands.set_html({ tabId: 1, url: p, selector: '#x', html: '<i></i>', persist: true, pattern: p, set: 'A' });
  await c.commands.run_js({ tabId: 1, url: p, code: '1', persist: true, pattern: p, set: 'A' });
  await store.toggle(p, null, false);
  log.length = 0;
  cdp.length = 0;
  await c.onCommitted(1, p, 'd1');
  await c.onDomReady(1, p, 'd1');
  await c.onLoaded(1, p, 'd1');
  assert.deepEqual(log.filter((l) => l[0] === 'insert'), []);
  assert.deepEqual(cdp, []);
});

test('pageState lists the sets on the page with notes, and the unsaved count', async () => {
  const { c, setLive } = rig();
  const p = 'https://a.com/p';
  await c.commands.add_css({ tabId: 1, url: p, css: 'a{}', persist: true, pattern: p, set: 'A', note: 'red title' });
  await c.commands.describe_set({ set: 'A', overview: 'Red title.' });
  setLive(1);
  const st = await c.pageState(1, p);
  assert.equal(st.live, 1);
  assert.deepEqual(st.sets.map((s) => [s.name, s.enabled, s.overview, s.edits[0].note]), [['A', true, 'Red title.', 'red title']]);
});

// ---- set awareness
test('the page is told which sets are on: at commit, again at DOMContentLoaded, and after a switch without reload', async () => {
  const { c, store, stamps } = rig();
  const p = 'https://a.com/p';
  await c.commands.add_css({ tabId: 1, url: p, css: 'a{}', persist: true, pattern: p, set: 'compact' });
  await c.commands.run_js({ tabId: 1, url: p, code: '1', persist: true, pattern: p, set: 'toolkit' });
  assert.deepEqual(stamps.at(-1), [1, ['compact', 'toolkit']], 'saving into a set tells the page');
  stamps.length = 0;
  await c.onCommitted(1, p, 'd1');
  await c.onDomReady(1, p, 'd1');
  assert.deepEqual(stamps, [[1, ['compact', 'toolkit']], [1, ['compact', 'toolkit']]]);
  stamps.length = 0;
  await c.commands.use_set({ tabId: 1, url: p, set: 'compact', on: false }); // css only: no reload
  assert.deepEqual(stamps, [[1, ['toolkit']]]);
  await store.toggle(p, null, false);
  stamps.length = 0;
  await c.onCommitted(1, p, 'd2');
  assert.deepEqual(stamps, [[1, []]], 'all off: the page still hears it, as an empty list');
});

test('a failing stamp (e.g. a chrome:// page) is logged and replay goes on', async () => {
  const store = createEditStore(memStorage());
  const inserted = [];
  const warns = [];
  const c = createCommands({
    store,
    marks: quietMarks,
    access: allowAll,
    page: { stamp: async () => { throw new Error('Cannot access contents'); } },
    tabs: { list: async () => [], reload: async () => {}, matching: async () => [] },
    css: { insert: async (id, x) => void inserted.push(x), remove: async () => {} },
    sessions: { send: async () => async () => ({}) },
    warn: (...a) => warns.push(a.join(' ')),
  });
  await store.add({ pattern: 'https://a.com/', kind: 'css', payload: { css: 'a{}' } });
  await c.onCommitted(1, 'https://a.com/', 'd1');
  assert.deepEqual(inserted, ['a{}']);
  assert.match(warns[0], /stamp Cannot access contents/);
});

test('list_sets gives the sets for the page with on/off', async () => {
  const { c, store } = rig();
  const p = 'https://a.com/p';
  await c.commands.add_css({ tabId: 1, url: p, css: 'a{}', persist: true, pattern: p, set: 'A' });
  await c.commands.add_css({ tabId: 1, url: p, css: 'b{}', persist: true, pattern: p, set: 'B' });
  await store.toggle(p, 'A', false);
  assert.deepEqual((await c.commands.list_sets({ url: p })).map((s) => [s.name, s.enabled]), [['A', false], ['B', true]]);
});

// ---- deleting sets
test('delete_set removes the set and its edits; css leaves open tabs; the tab reloads only if it had html/js from an on set', async () => {
  const p = 'https://a.com/p';
  {
    const { c, log, store } = rig();
    await c.commands.add_css({ tabId: 1, url: p, css: 'a{}', persist: true, pattern: p, set: 'A', note: 'x' });
    await c.commands.set_html({ tabId: 1, url: p, selector: '#x', html: '<i></i>', persist: true, pattern: p, set: 'A' });
    await c.commands.add_css({ tabId: 1, url: p, css: 'b{}', persist: true, pattern: p, set: 'B' });
    await c.commands.describe_set({ set: 'A', overview: 'gone soon' });
    log.length = 0;
    assert.deepEqual(await c.commands.delete_set({ name: 'A', tabId: 1, url: p }), { removed: 2, reloaded: true });
    assert.deepEqual(log.filter((l) => l[0] === 'remove' || l[0] === 'reload'), [['remove', 1, 'a{}'], ['reload', 1]]);
    assert.deepEqual((await store.list()).map((e) => e.set), ['B']);
    assert.equal((await store.sets()).A, undefined, 'overview and state go too');
    await assert.rejects(c.commands.delete_set({ name: 'A' }), /No set named "A"/);
  }
  {
    const { c, log, store } = rig();
    await c.commands.set_html({ tabId: 1, url: p, selector: '#x', html: '<i></i>', persist: true, pattern: p, set: 'A' });
    await store.toggle(p, 'A', false);
    log.length = 0;
    assert.deepEqual(await c.commands.delete_set({ name: 'A', tabId: 1, url: p }), { removed: 1, reloaded: false }, 'an off set is not on the page');
    assert.equal(log.some((l) => l[0] === 'reload'), false);
  }
});

// ---- optional site access
test('without site access every page command fails with what to tell the user, and touches nothing', async () => {
  const { c, log, cdp, block } = rig();
  block('https://a.com');
  for (const [cmd, args] of [['run_js', { code: '1' }], ['get_html', {}], ['set_html', { selector: 'p', html: '<p></p>' }], ['add_css', { css: 'a{}' }], ['screenshot', {}]]) {
    await assert.rejects(c.commands[cmd]({ tabId: 1, ...args }), /doesn't have access to a\.com yet\. Ask the user to click the Pagefork icon/, cmd);
  }
  assert.deepEqual(cdp, []);
  assert.equal(log.some((l) => l[0] === 'insert' || l[0] === 'wake'), false);
  assert.equal((await c.commands.run_js({ tabId: 2, code: '1' })).value, 1, 'another site with access still works');
});

test('without site access saved edits are not replayed on that page', async () => {
  const { c, log, cdp, block, store } = rig();
  const p = 'https://a.com/p';
  await store.add({ pattern: p, kind: 'css', payload: { css: 'a{}' } });
  await store.add({ pattern: p, kind: 'js', payload: { code: '1' } });
  await store.add({ pattern: p, kind: 'html', payload: { selector: '#x', html: '<i></i>' } });
  block('https://a.com');
  await c.onCommitted(1, p, 'd1');
  await c.onDomReady(1, p, 'd1');
  await c.onLoaded(1, p, 'd1');
  assert.deepEqual([log.filter((l) => l[0] === 'insert'), cdp], [[], []]);
  assert.equal((await c.pageState(1, p)).access, false);
});

test('saveSet keeps ids of kept edits, adds new ones, drops removed ones and sets the overview', async () => {
  const s = createEditStore(memStorage());
  const e1 = await s.add({ pattern: A, kind: 'css', payload: { css: 'a{}' }, set: 'x' });
  await s.add({ pattern: A, kind: 'js', payload: { code: '1' }, set: 'x' });
  await s.add({ pattern: A, kind: 'css', payload: { css: 'o{}' }, set: 'other' });
  const { before, after, on } = await s.saveSet('x', {
    overview: ' Reworked ',
    seen: ['e1', 'e2'],
    edits: [
      { id: e1.id, kind: 'css', pattern: 'https://*.a.com/*', payload: { css: 'b{}' }, note: 'wider' },
      { kind: 'html', pattern: A, payload: { selector: 'h1', html: '<h1>Hi</h1>', mode: 'outer' } },
    ],
  });
  assert.equal(on, true);
  assert.deepEqual(before.map((e) => e.id), ['e1', 'e2']);
  assert.deepEqual(after.map((e) => [e.id, e.pattern, e.kind, e.note]), [['e1', 'https://*.a.com/*', 'css', 'wider'], ['e4', A, 'html', undefined]]);
  assert.deepEqual((await s.list()).map((e) => e.id).sort(), ['e1', 'e3', 'e4']);
  assert.equal((await s.sets()).x.overview, 'Reworked');
  await assert.rejects(s.saveSet('x', { edits: [] }), /at least one edit/);
  await assert.rejects(s.saveSet('x', { edits: [{ kind: 'css', pattern: ' ', payload: { css: 'a' } }] }), /Edit 1: pages pattern is empty/);
  await assert.rejects(s.saveSet('x', { edits: [{ kind: 'html', pattern: A, payload: { html: 'x' } }] }), /Edit 1: html needs selector/);
});

test('save_set swaps css in open tabs and reloads tabs whose html/js changed', async () => {
  const { c, log, store } = rig();
  const css = await store.add({ pattern: 'https://a.com/p', kind: 'css', payload: { css: 'old{}' }, set: 'x' });
  const js = await store.add({ pattern: 'https://a.com/p', kind: 'js', payload: { code: '1' }, set: 'x' });
  log.length = 0;
  const r = await c.commands.save_set({
    name: 'x',
    seen: [css.id, js.id],
    edits: [
      { id: css.id, kind: 'css', pattern: 'https://a.com/p', payload: { css: 'new{}' } },
      { id: js.id, kind: 'js', pattern: 'https://a.com/p', payload: { code: '1' } },
    ],
  });
  assert.deepEqual(r, { needReload: 0 });
  assert.deepEqual(log.filter(([k]) => k === 'remove' || k === 'insert' || k === 'reload'), [['remove', 1, 'old{}'], ['insert', 1, 'new{}']]);
  log.length = 0;
  assert.deepEqual(await c.commands.save_set({ name: 'x', seen: [css.id, js.id], edits: [{ id: css.id, kind: 'css', pattern: 'https://a.com/p', payload: { css: 'new{}' } }, { id: js.id, kind: 'js', pattern: 'https://a.com/p', payload: { code: '2' } }] }), { needReload: 1 });
  assert.deepEqual(log.filter(([k]) => k === 'reload'), []);
});

test('save_set on a switched-off set only takes old css out', async () => {
  const { c, log, store } = rig();
  const css = await store.add({ pattern: 'https://a.com/p', kind: 'css', payload: { css: 'old{}' }, set: 'x' });
  await store.toggle('https://a.com/p', 'x', false);
  log.length = 0;
  await c.commands.save_set({ name: 'x', seen: [css.id], edits: [{ id: css.id, kind: 'css', pattern: 'https://a.com/p', payload: { css: 'new{}' } }] });
  assert.deepEqual(log.filter(([k]) => k === 'insert' || k === 'reload'), []);
});

test('saveSet keeps edits saved into the set after the editor loaded it', async () => {
  const s = createEditStore(memStorage());
  const e1 = await s.add({ pattern: A, kind: 'css', payload: { css: 'a{}' }, set: 'x' });
  const late = await s.add({ pattern: A, kind: 'css', payload: { css: 'late{}' }, set: 'x' });
  const { before } = await s.saveSet('x', { seen: [e1.id], edits: [{ id: e1.id, kind: 'css', pattern: A, payload: { css: 'b{}' } }] });
  assert.deepEqual(before.map((e) => e.id), [e1.id]);
  assert.deepEqual((await s.list()).filter((e) => e.set === 'x').map((e) => [e.id, e.payload.css]).sort(), [[e1.id, 'b{}'], [late.id, 'late{}']]);
});

// ---- component edits (in-page runtime, no debugger)
const CP = (css = '[data-pagefork-c="btn"]{color:red}', selector = '#app > button') => ({ name: 'btn', match: { selector }, level: 'restyle', css });
const runs = (log) => log.filter((l) => l[0] === 'run');
const syncOf = (l) => l[2].sync?.map((r) => r.selector ?? r.fingerprint);

test('set_component: persist stores the component edit and applies it at once; 0 matches is success', async () => {
  const { c, log, store } = rig();
  const a = { tabId: 1, name: 'btn', selector: '#app > button', css: CP().css, persist: true, pattern: 'https://a.com/p', url: 'https://a.com/p', set: 'S' };
  const r = await c.commands.set_component(a);
  assert.deepEqual(r, { matched: 0, editId: 'e1', pattern: 'https://a.com/p', set: 'S' });
  const [e] = await store.list();
  assert.deepEqual([e.kind, e.payload, e.set], ['component', CP(), 'S']);
  assert.deepEqual(log.filter((l) => l[0] === 'insert'), [['insert', 1, CP().css]]);
  assert.deepEqual(runs(log).map((l) => l[2].check ?? syncOf(l)), ['#app > button', ['#app > button']]);
});

test('set_component: matched count comes from the page; persist:false marks the tab and stores nothing', async () => {
  const { c, log, store, setCheck } = rig();
  setCheck(1000);
  const r = await c.commands.set_component({ tabId: 1, name: 'btn', selector: 'b', css: 'x{}', persist: false });
  assert.deepEqual(r, { matched: 1000 });
  assert.deepEqual(await store.list(), []);
  assert.ok(log.some((l) => l[0] === 'touch'));
  assert.deepEqual(runs(log)[1][2], { live: { name: 'btn', selector: 'b', level: 'restyle' } });
});

test('set_component: a bad selector errors, saves nothing and inserts no css', async () => {
  const { c, log, store, setCheck } = rig();
  setCheck('bad');
  await assert.rejects(c.commands.set_component({ tabId: 1, name: 'btn', selector: '>>', css: 'x{}', persist: true, pattern: 'https://a.com/p' }), /Invalid selector >>: not a selector/);
  assert.deepEqual(await store.list(), []);
  assert.equal(log.filter((l) => l[0] === 'insert').length, 0);
});

test('no site access: set_component throws; commit and DOM-ready insert no css and call no runtime', async () => {
  const { c, log, store, block } = rig();
  await store.add({ pattern: 'https://a.com/p', kind: 'component', payload: CP() });
  block('https://a.com');
  await assert.rejects(c.commands.set_component({ tabId: 1, name: 'btn', selector: 'b', css: 'x{}', persist: true }), /access/i);
  log.length = 0;
  await c.onCommitted(1, 'https://a.com/p', 'd1');
  await c.onDomReady(1, 'https://a.com/p', 'd1');
  assert.deepEqual(log, []);
});

test('replay: css and component edits need no debugger; component css lands in seq order; marks are synced at commit and again before html/js', async () => {
  const { c, log, store } = rig();
  const p = 'https://a.com/p';
  await store.add({ pattern: p, kind: 'css', payload: { css: 'one{}' } });
  await store.add({ pattern: p, kind: 'component', payload: CP('two{}') });
  await store.add({ pattern: p, kind: 'css', payload: { css: 'three{}' } });
  await c.onCommitted(1, p, 'd1');
  await c.onDomReady(1, p, 'd1');
  assert.ok(!log.some((l) => l[0] === 'attach'), 'no debugger');
  assert.deepEqual(log.filter((l) => l[0] === 'insert').map((l) => l[2]), ['one{}', 'two{}', 'three{}']);
  assert.equal(runs(log).length, 2);
  await store.add({ pattern: p, kind: 'html', payload: { selector: '#x', html: '<i></i>', mode: 'outer' } });
  log.length = 0;
  await c.onCommitted(1, p, 'd2');
  await c.onDomReady(1, p, 'd2');
  const at = (name) => log.findIndex((l) => l[0] === name);
  assert.ok(at('attach') > log.findLastIndex((l) => l[0] === 'run'), 'runtime sync happens before the debugger html edit');
});

test('replay: the leading css run goes through component edits and stops at the first html/js', async () => {
  const { c, log, store } = rig();
  const p = 'https://a.com/p';
  await store.add({ pattern: p, kind: 'component', payload: CP('c1{}') });
  await store.add({ pattern: p, kind: 'js', payload: { code: '1' } });
  await store.add({ pattern: p, kind: 'css', payload: { css: 'c2{}' } });
  await c.onCommitted(1, p, 'd1');
  assert.deepEqual(log.filter((l) => l[0] === 'insert').map((l) => l[2]), ['c1{}']);
  await c.onDomReady(1, p, 'd1');
  assert.deepEqual(log.filter((l) => l[0] === 'insert').map((l) => l[2]), ['c1{}', 'c2{}']);
});

async function twoTabs(set = 'S') {
  const r = rig();
  r.openTabs.push({ id: 3, url: 'https://a.com/p' });
  await r.store.add({ pattern: 'https://a.com/p', kind: 'component', payload: CP(), set });
  r.log.length = 0;
  return r;
}

test('use_set off/on on a component-only set: css and marks leave and return on every open tab, no reload', async () => {
  const { c, log } = await twoTabs();
  const off = await c.commands.use_set({ tabId: 1, url: 'https://a.com/p', set: 'S', on: false });
  assert.deepEqual(off, { reloaded: false });
  assert.deepEqual(log.filter((l) => l[0] === 'remove').map((l) => l[1]).sort(), [1, 3]);
  assert.deepEqual(runs(log).map((l) => [l[1], l[2].sync]).sort(), [[1, []], [3, []]]);
  assert.ok(!log.some((l) => l[0] === 'reload'));
  log.length = 0;
  await c.commands.use_set({ tabId: 1, url: 'https://a.com/p', set: 'S', on: true });
  assert.deepEqual(log.filter((l) => l[0] === 'insert').map((l) => l[1]).sort(), [1, 3]);
  assert.deepEqual(runs(log).map((l) => [l[1], syncOf(l)]).sort(), [[1, ['#app > button']], [3, ['#app > button']]]);
  assert.ok(!log.some((l) => l[0] === 'reload'));
});

test('use_set on a mixed set with an html edit still reloads', async () => {
  const { c, log, store } = await twoTabs();
  await store.add({ pattern: 'https://a.com/p', kind: 'html', payload: { selector: 'p', html: '', mode: 'outer' }, set: 'S' });
  assert.deepEqual(await c.commands.use_set({ tabId: 1, url: 'https://a.com/p', set: 'S', on: false }), { reloaded: true });
  assert.ok(log.some((l) => l[0] === 'reload'));
});

test('remove_edit, clear_edits and delete_set on a component edit: css leaves and marks sync away, no reload', async () => {
  for (const [name, run] of [
    ['remove_edit', (c) => c.commands.remove_edit({ id: 'e1' })],
    ['clear_edits', (c) => c.commands.clear_edits({ pattern: 'https://a.com/p' })],
    ['delete_set', (c) => c.commands.delete_set({ name: 'S', tabId: 1, url: 'https://a.com/p' })],
  ]) {
    const { c, log } = await twoTabs();
    const r = await run(c);
    assert.deepEqual(log.filter((l) => l[0] === 'remove').map((l) => l[1]).sort(), [1, 3], name);
    assert.deepEqual(runs(log).map((l) => [l[1], l[2].sync]).sort(), [[1, []], [3, []]], name);
    assert.ok(!log.some((l) => l[0] === 'reload'), name);
    if (name === 'delete_set') assert.equal(r.reloaded, false);
  }
});

test('save_set with a component edit: unchanged keeps id and payload; changed css swaps css, needs no reload', async () => {
  const { c, log, store } = await twoTabs();
  const [orig] = await store.list();
  const row = { id: orig.id, kind: 'component', pattern: orig.pattern, note: '', payload: CP() };
  assert.deepEqual(await c.commands.save_set({ name: 'S', edits: [row], seen: ['e1'] }), { needReload: 0 });
  const [kept] = await store.list();
  assert.deepEqual([kept.id, kept.payload], ['e1', CP()]);
  log.length = 0;
  const r = await c.commands.save_set({ name: 'S', edits: [{ ...row, payload: CP('new{}') }], seen: ['e1'] });
  assert.equal(r.needReload, 0);
  assert.ok(log.some((l) => l[0] === 'remove' && l[2] === CP().css));
  assert.ok(log.some((l) => l[0] === 'insert' && l[2] === 'new{}'));
  assert.equal((await store.list())[0].payload.css, 'new{}');
});

test('edits saved by 0.4.0 (no set, css/html/js) load and replay as before', async () => {
  const { store, c, log } = rig();
  await store.add({ pattern: 'https://a.com/p', kind: 'css', payload: { css: 'a{}' } });
  const old = memStorage({ edits: [{ id: 'e1', seq: 1, pattern: 'https://a.com/*', kind: 'css', payload: { css: 'a{}' } }, { id: 'e2', seq: 2, pattern: 'https://a.com/*', kind: 'js', payload: { code: '1' } }], seq: 2 });
  const s = createEditStore(old);
  assert.deepEqual((await s.list()).map((e) => [e.id, e.set]), [['e1', 'default'], ['e2', 'default']]);
  assert.deepEqual((await s.matching('https://a.com/x', ['css', 'js'])).map((e) => e.id), ['e1', 'e2']);
  assert.equal((await s.page('https://a.com/x'))[0].edits.length, 2);
  await c.onCommitted(1, 'https://a.com/p', 'd');
  assert.ok(!log.some((l) => l[0] === 'run'), 'no component runtime call for pages without component edits');
});

test('use_set from /a updates a /b tab covered by a different pattern of the same global set, in both directions, and restamps it', async () => {
  const { c, log, store, stamps, openTabs } = rig();
  openTabs.push({ id: 3, url: 'https://a.com/b' }, { id: 4, url: 'https://a.com/p' });
  await store.add({ pattern: 'https://a.com/p', kind: 'component', payload: CP('pa{}'), set: 'S' });
  await store.add({ pattern: 'https://a.com/b', kind: 'component', payload: CP('pb{}', '.b'), set: 'S' });
  log.length = 0;
  await c.commands.use_set({ tabId: 1, url: 'https://a.com/p', set: 'S', on: false });
  assert.deepEqual(log.filter((l) => l[0] === 'remove').map((l) => [l[1], l[2]]).sort(), [[1, 'pa{}'], [3, 'pb{}'], [4, 'pa{}']]);
  assert.deepEqual(runs(log).map((l) => [l[1], l[2].sync]).sort(), [[1, []], [3, []], [4, []]]);
  assert.deepEqual(stamps.filter(([id]) => id === 3).at(-1), [3, []]);
  assert.deepEqual(stamps.filter(([id]) => id === 4).at(-1), [4, []], 'a second tab on the same page is restamped too');
  log.length = 0;
  await c.commands.use_set({ tabId: 1, url: 'https://a.com/p', set: 'S', on: true });
  assert.deepEqual(log.filter((l) => l[0] === 'insert').map((l) => [l[1], l[2]]).sort(), [[1, 'pa{}'], [3, 'pb{}'], [4, 'pa{}']]);
  assert.deepEqual(runs(log).filter((l) => l[1] === 3).map(syncOf), [['.b']]);
  assert.deepEqual(stamps.filter(([id]) => id === 3).at(-1), [3, ['S']]);
});

test('set_component with an explicit pattern for another URL saves the edit and touches nothing in this tab, without throwing', async () => {
  const { c, log, store } = rig();
  const r = await c.commands.set_component({ tabId: 1, name: 'btn', selector: 'b', css: 'x{}', persist: true, pattern: 'https://a.com/other', url: 'https://a.com/p', set: 'fresh' });
  assert.deepEqual(r, { applied: false, editId: 'e1', pattern: 'https://a.com/other', set: 'fresh' });
  assert.equal((await store.list()).length, 1);
  assert.deepEqual(log.filter((l) => l[0] === 'insert' || (l[0] === 'run' && !l[2].check)), []);
});

test('add_css into a switched-off set with a pattern for another page still switches the set on, as in 0.4.0', async () => {
  const { c, store } = rig();
  const a = 'https://a.com/a';
  await c.commands.add_css({ tabId: 1, css: 'a{}', persist: true, pattern: a, url: a, set: 'S' });
  await c.commands.use_set({ tabId: 1, url: a, set: 'S', on: false });
  await c.commands.add_css({ tabId: 1, css: 'b{}', persist: true, pattern: 'https://a.com/b', url: a, set: 'S' });
  assert.equal((await store.list()).length, 2);
  assert.deepEqual((await store.matching(a, ['css'])).map((e) => e.payload.css), ['a{}'], 'S is on again, so its /a edit replays');
});

test('saving a component into a switched-off set brings the older css back in creation order, here and in other open tabs', async () => {
  const { c, log, store, openTabs } = rig();
  openTabs.push({ id: 3, url: 'https://a.com/p' });
  const p = 'https://a.com/p';
  await c.commands.set_component({ tabId: 1, name: 'btn', selector: 'b', css: 'red{}', persist: true, pattern: p, url: p, set: 'S' });
  await c.commands.use_set({ tabId: 1, url: p, set: 'S', on: false });
  log.length = 0;
  await c.commands.set_component({ tabId: 1, name: 'btn', selector: 'b', css: 'blue{}', persist: true, pattern: p, url: p, set: 'S' });
  const tab1 = log.filter((l) => (l[0] === 'insert' || l[0] === 'remove') && l[1] === 1).map((l) => `${l[0]} ${l[2]}`);
  assert.deepEqual(tab1, ['insert blue{}', 'remove blue{}', 'insert red{}', 'insert blue{}']);
  assert.deepEqual(log.filter((l) => l[0] === 'insert' && l[1] === 3).map((l) => l[2]), ['red{}', 'blue{}']);
  assert.deepEqual(runs(log).filter((l) => l[1] === 3).map(syncOf), [['b', 'b']]);
});

// ---- component slice 2: reshape, replace, variants
const TPL = '<button class="r">{{text}}</button>';
const REPLACE = (extra = {}) => ({ name: 'btn', match: { selector: '#app > button' }, level: 'replace', css: 'base{}', template: TPL, ...extra });
const VARIANTS = { compact: { css: 'compact{}', template: '<b>{{text}}</b>' }, base: {} };
const setComponent = (c, over = {}) => c.commands.set_component({ tabId: 1, name: 'btn', selector: '#app > button', css: 'base{}', persist: true, pattern: P, url: P, set: 'S', ...over });
const inserts = (log) => log.filter((l) => l[0] === 'insert').map((l) => [l[1], l[2]]);
const removes = (log) => log.filter((l) => l[0] === 'remove').map((l) => [l[1], l[2]]);

test('set_component: replace with variants stores every field; the css inserted and the rule synced are the effective ones', async () => {
  const { c, log, store } = rig();
  await setComponent(c, { level: 'replace', template: TPL, variants: VARIANTS, variant: 'compact' });
  const [e] = await store.list();
  assert.deepEqual(e.payload, REPLACE({ variants: VARIANTS, variant: 'compact' }));
  assert.deepEqual(inserts(log), [[1, 'compact{}']]);
  const sync = runs(log).find((l) => l[2].sync)[2].sync;
  assert.deepEqual(sync, [{ id: 'e1', name: 'btn', selector: '#app > button', level: 'replace', template: '<b>{{text}}</b>' }]);
  assert.deepEqual(runs(log)[0][2], { check: '#app > button', templates: ['<b>{{text}}</b>', '<b>{{text}}</b>', TPL] });
});

test('set_component: reshape stores template and position; a restyle call with no new arguments still stores the slice 1 payload', async () => {
  const { c, store } = rig();
  await setComponent(c, { level: 'reshape', template: '<i/>', position: 'append' });
  await setComponent(c);
  const [a, b] = await store.list();
  assert.deepEqual(a.payload, { name: 'btn', match: { selector: '#app > button' }, level: 'reshape', css: 'base{}', template: '<i/>', position: 'append' });
  assert.deepEqual(b.payload, CP('base{}'));
});

test('set_component R3: replace is refused when any match is a form control (also when only a variant replaces); reshape and restyle are allowed', async () => {
  const { c, log, store, setCheck, setCheckExtra } = rig();
  setCheck(5);
  setCheckExtra({ forms: 3 });
  const msg = /Refused: level replace can't be used on form controls: 3 of 5 matches are or contain input, select, textarea, \[contenteditable\] or a form-associated custom element/;
  await assert.rejects(setComponent(c, { level: 'replace', template: TPL }), msg);
  await assert.rejects(setComponent(c, { variants: { r: { level: 'replace', template: TPL } } }), msg);
  assert.deepEqual(await store.list(), []);
  assert.equal(inserts(log).length, 0);
  await setComponent(c, { level: 'reshape', template: '<i/>', position: 'before' });
  await setComponent(c);
  assert.equal((await store.list()).length, 2);
});

test('set_component failures: reshape without position, replace without template, a variant not in variants and a templateError store nothing', async () => {
  const { c, log, store, setCheckExtra } = rig();
  await assert.rejects(setComponent(c, { level: 'reshape', template: '<i/>' }), /Invalid component: .*position/);
  await assert.rejects(setComponent(c, { level: 'replace' }), /Invalid component: .*template/);
  await assert.rejects(setComponent(c, { variants: { a: {} }, variant: 'b' }), /Invalid component: variant must be one of/);
  setCheckExtra({ templateError: 'a template needs exactly one root element' });
  await assert.rejects(setComponent(c, { level: 'replace', template: '<a/><b/>' }), /Invalid template: a template needs exactly one root/);
  assert.deepEqual(await store.list(), []);
  assert.equal(inserts(log).length, 0);
});

async function variantRig() {
  const r = rig();
  r.openTabs.push({ id: 3, url: P });
  await r.store.add({ pattern: P, kind: 'component', payload: REPLACE({ variants: VARIANTS, variant: 'base' }), set: 'S' }); // e1
  await r.store.add({ pattern: P, kind: 'css', payload: { css: 'later{}' }, set: 'S' }); // e2
  await r.store.add({ pattern: 'https://b.com/*', kind: 'component', payload: REPLACE({ variants: VARIANTS }), set: 'S' }); // e3
  r.log.length = 0;
  return r;
}

test('use_variant R5: every open tab the edit covers swaps css in creation order and syncs the variant template, with no reload', async () => {
  const { c, log, store } = await variantRig();
  const r = await c.commands.use_variant({ name: 'btn', variant: 'compact', set: 'S' });
  assert.deepEqual(r, { on: true, tabs: 3 });
  for (const id of [1, 3]) {
    assert.deepEqual(removes(log).filter((x) => x[0] === id), [[id, 'base{}'], [id, 'later{}']]);
    assert.deepEqual(inserts(log).filter((x) => x[0] === id), [[id, 'compact{}'], [id, 'later{}']]);
    assert.equal(runs(log).find((l) => l[1] === id).at(2).sync[0].template, '<b>{{text}}</b>');
  }
  assert.ok(!log.some((l) => l[0] === 'reload'));
  assert.deepEqual((await store.list()).map((e) => e.payload.variant), ['compact', undefined, 'compact']);
  // b.com tab: the edit e3 has the same name in the same set, so it switches as well
  assert.deepEqual(removes(log).filter((x) => x[0] === 2), [[2, 'base{}']]);
});

test('use_variant R5 failures: unknown variant, unknown component, or one same-name edit lacking it change nothing', async () => {
  const { c, log, store } = await variantRig();
  const before = JSON.stringify(await store.list());
  await assert.rejects(c.commands.use_variant({ name: 'btn', variant: 'nope', set: 'S' }), /Unknown variant "nope" for component "btn" \(variants: compact, base\)/);
  await assert.rejects(c.commands.use_variant({ name: 'ghost', variant: 'compact', set: 'S' }), /No component "ghost" in set "S"/);
  await store.add({ pattern: P, kind: 'component', payload: REPLACE({ variants: { only: {} } }), set: 'S' });
  log.length = 0;
  const mixed = JSON.stringify(await store.list());
  await assert.rejects(c.commands.use_variant({ name: 'btn', variant: 'compact', set: 'S' }), /Unknown variant "compact"/);
  assert.equal(JSON.stringify(await store.list()), mixed);
  assert.notEqual(before, mixed);
  assert.deepEqual(log, []);
});

test('use_variant with the set off: saved, no tab touched; use_set on then inserts the variant css', async () => {
  const { c, log, store } = await variantRig();
  await c.commands.use_set({ tabId: 1, url: P, set: 'S', on: false });
  log.length = 0;
  assert.deepEqual(await c.commands.use_variant({ name: 'btn', variant: 'compact', set: 'S' }), { on: false, tabs: 0 });
  assert.deepEqual(log, []);
  assert.equal((await store.list())[0].payload.variant, 'compact');
  await c.commands.use_set({ tabId: 1, url: P, set: 'S', on: true });
  assert.ok(inserts(log).some((x) => x[1] === 'compact{}'));
});

test('use_variant persists: a reload replays the variant css and syncs the variant template; export and import keep variants', async () => {
  const { c, log, store } = await variantRig();
  await c.commands.use_variant({ name: 'btn', variant: 'compact', set: 'S' });
  log.length = 0;
  await c.onCommitted(1, P, 'd1');
  await c.onDomReady(1, P, 'd1');
  assert.deepEqual(inserts(log).map((x) => x[1]), ['compact{}', 'later{}']);
  assert.equal(runs(log).at(-1)[2].sync[0].template, '<b>{{text}}</b>');
  const file = JSON.stringify(await store.exportSets(['S']));
  const other = createEditStore(memStorage());
  await other.importSets(file);
  const [e] = await other.list();
  assert.deepEqual([e.payload.variant, e.payload.variants], ['compact', VARIANTS]);
});

test('R6: use_set off/on, remove_edit, clear_edits and delete_set on a replace edit take its css and nodes out of both tabs without a reload', async () => {
  const flows = {
    off: (c) => c.commands.use_set({ tabId: 1, url: P, set: 'S', on: false }),
    remove: (c, id) => c.commands.remove_edit({ id }),
    clear: (c) => c.commands.clear_edits({ pattern: P }),
    delete: (c) => c.commands.delete_set({ name: 'S', tabId: 1, url: P }),
  };
  for (const [name, run] of Object.entries(flows)) {
    const r = rig();
    r.openTabs.push({ id: 3, url: P });
    const e = await r.store.add({ pattern: P, kind: 'component', payload: REPLACE({ variants: VARIANTS, variant: 'compact' }), set: 'S' });
    r.log.length = 0;
    await run(r.c, e.id);
    assert.deepEqual(removes(r.log).map((x) => x[0]).sort(), [1, 3], name);
    assert.ok(removes(r.log).every((x) => x[1] === 'compact{}'), name);
    assert.deepEqual(runs(r.log).map((l) => [l[1], l[2].sync]).sort(), [[1, []], [3, []]], name);
    assert.ok(!r.log.some((l) => l[0] === 'reload'), name);
  }
  const r = rig();
  const e = await r.store.add({ pattern: P, kind: 'component', payload: REPLACE({ variants: VARIANTS, variant: 'compact' }), set: 'S' });
  await r.c.commands.use_set({ tabId: 1, url: P, set: 'S', on: false });
  r.log.length = 0;
  await r.c.commands.use_set({ tabId: 1, url: P, set: 'S', on: true });
  assert.deepEqual(runs(r.log).at(-1)[2].sync, [{ id: e.id, name: 'btn', selector: '#app > button', level: 'replace', template: '<b>{{text}}</b>' }]);
});

test('save_set: an unchanged variants payload keeps id and payload; a changed variant css swaps the old effective css for the new, no reload', async () => {
  const { c, log, store } = rig();
  const payload = REPLACE({ variants: VARIANTS, variant: 'compact' });
  const e = await store.add({ pattern: P, kind: 'component', payload, set: 'S' });
  const same = await c.commands.save_set({ name: 'S', edits: [{ id: e.id, pattern: P, kind: 'component', payload }], seen: [e.id] });
  assert.deepEqual([same, (await store.list())[0].payload, (await store.list())[0].id], [{ needReload: 0 }, payload, e.id]);
  log.length = 0;
  const next = { ...payload, variants: { ...VARIANTS, compact: { ...VARIANTS.compact, css: 'compact2{}' } } };
  const r = await c.commands.save_set({ name: 'S', edits: [{ id: e.id, pattern: P, kind: 'component', payload: next }], seen: [e.id] });
  assert.equal(r.needReload, 0);
  assert.deepEqual([removes(log), inserts(log)], [[[1, 'compact{}']], [[1, 'compact2{}']]]);
});

test('existing data: a 0.4.0 restyle payload replays as before, and an old css-only bundle still imports', async () => {
  const { c, log, store } = rig();
  await store.add({ pattern: P, kind: 'component', payload: CP('old{}') });
  await c.onCommitted(1, P, 'd1');
  await c.onDomReady(1, P, 'd1');
  assert.deepEqual(inserts(log), [[1, 'old{}']]);
  assert.deepEqual(runs(log).at(-1)[2].sync, [{ id: 'e1', name: 'btn', selector: '#app > button', level: 'restyle' }]);
});

test('use_variant R5: overlapping switches end with exactly the last variant sheet applied, whatever pauses in the css adapter', async () => {
  const store = createEditStore(memStorage());
  const sheets = []; // what the tab has: [css]
  let release;
  let paused = false;
  const gate = new Promise((r) => (release = r));
  const c = createCommands({
    store,
    marks: quietMarks,
    access: allowAll,
    tabs: { list: async () => [{ id: 1, url: P }], url: async () => P, reload: async () => {}, wake: async () => {}, matching: async () => [] },
    runtime: { run: async () => ({ count: 0 }) },
    css: {
      insert: async (id, css) => void sheets.push(css),
      remove: async (id, css) => {
        if (css === 'base{}' && !paused) { // use_variant A's old css removal waits here
          paused = true;
          await gate;
        }
        const i = sheets.indexOf(css);
        if (i >= 0) sheets.splice(i, 1);
      },
    },
    sessions: { send: async () => async () => ({}) },
    page: { stamp: async () => {} },
    warn: () => {},
  });
  const variants = { A: { css: 'A{}' }, B: { css: 'B{}' } };
  await store.add({ pattern: P, kind: 'component', payload: REPLACE({ variants }), set: 'S' });
  sheets.push('base{}');
  const a = c.commands.use_variant({ name: 'btn', variant: 'A', set: 'S' });
  await new Promise((r) => setTimeout(r, 20));
  const b = c.commands.use_variant({ name: 'btn', variant: 'B', set: 'S' });
  await new Promise((r) => setTimeout(r, 20));
  release();
  assert.deepEqual(await Promise.all([a, b]), [{ on: true, tabs: 1 }, { on: true, tabs: 1 }]);
  assert.deepEqual(sheets, ['B{}']);
  assert.equal((await store.list())[0].payload.variant, 'B');
});

// ---- slice 3: fingerprint matching and detect_components
const FP = 'button||span,|inline-block|8px|8px|8px|8px|4px|4px|4px|4px|1px|1px|1px|1px|solid|solid|solid|solid|14px|400|rgb(0, 0, 255)|rgb(255, 255, 255)';
const fpArgs = (over = {}) => ({ tabId: 1, name: 'btn', fingerprint: FP, css: '[data-pagefork-c="btn"]{color:red}', persist: true, pattern: 'https://a.com/p', url: 'https://a.com/p', set: 'S', ...over });

test('set_component R3: a fingerprint is stored as match.fingerprint with no selector key; rules and the check carry it', async () => {
  const { c, log, store, setCheck } = rig();
  setCheck(12);
  const r = await c.commands.set_component(fpArgs());
  assert.deepEqual(r, { matched: 12, editId: 'e1', pattern: 'https://a.com/p', set: 'S' });
  const [e] = await store.list();
  assert.deepEqual(e.payload, { name: 'btn', match: { fingerprint: FP }, level: 'restyle', css: '[data-pagefork-c="btn"]{color:red}' });
  assert.equal(Object.hasOwn(e.payload.match, 'selector'), false);
  assert.deepEqual(runs(log).map((l) => l[2]), [{ checkFingerprint: FP }, { sync: [{ id: 'e1', name: 'btn', fingerprint: FP, level: 'restyle' }] }]);
});

test('set_component R3: live rules carry the fingerprint when nothing is persisted', async () => {
  const { c, log } = rig();
  await c.commands.set_component(fpArgs({ persist: false }));
  assert.deepEqual(runs(log)[1][2], { live: { name: 'btn', fingerprint: FP, level: 'restyle' } });
});

test('set_component R3: both selector and fingerprint, or neither, is an error that stores nothing, inserts no css and runs nothing', async () => {
  const { c, log, store } = rig();
  await assert.rejects(c.commands.set_component(fpArgs({ selector: 'button' })), /exactly one of selector or fingerprint/);
  await assert.rejects(c.commands.set_component(fpArgs({ fingerprint: undefined })), /exactly one of selector or fingerprint/);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(log.filter((l) => l[0] === 'insert' || l[0] === 'run'), []);
});

test('set_component R3: replace on fingerprint matches that are form controls is refused (the runtime got checkFingerprint); a fingerprint matching nothing is saved', async () => {
  const { c, log, store, setCheck, setCheckExtra } = rig();
  setCheck(5);
  setCheckExtra({ forms: 2 });
  await assert.rejects(c.commands.set_component(fpArgs({ level: 'replace', template: '<button>{{text}}</button>' })), /Refused: level replace can't be used on form controls: 2 of 5 matches/);
  assert.deepEqual(runs(log)[0][2], { checkFingerprint: FP, templates: ['<button>{{text}}</button>'] });
  assert.deepEqual(await store.list(), []);
  setCheck(0);
  setCheckExtra({});
  assert.equal((await c.commands.set_component(fpArgs())).matched, 0);
  assert.equal((await store.list()).length, 1);
});

test('replay R4: a persisted fingerprint component replays at commit and at DOM-ready as a sync rule carrying the fingerprint, with no debugger', async () => {
  const { c, log, store } = rig();
  await store.add({ pattern: 'https://a.com/p', kind: 'component', payload: { name: 'btn', match: { fingerprint: FP }, level: 'restyle', css: 'x{}' }, set: 'S' });
  await c.onCommitted(1, 'https://a.com/p', 'doc1');
  await c.onDomReady(1, 'https://a.com/p', 'doc1');
  assert.deepEqual(runs(log).map((l) => l[2].sync), [[{ id: 'e1', name: 'btn', fingerprint: FP, level: 'restyle' }], [{ id: 'e1', name: 'btn', fingerprint: FP, level: 'restyle' }]]);
  assert.equal(log.some((l) => l[0] === 'attach'), false);
});

test('detect_components: runs in the page with the given limits and returns the clusters; no site access rejects without a runtime call', async () => {
  const { c, log, setDetected, block } = rig();
  setDetected([{ id: 'a', name: 'button', count: 12, fingerprint: FP, selector: null, sampleHtml: '<b/>', rect: { x: 0, y: 0, width: 1, height: 1 } }]);
  const r = await c.commands.detect_components({ tabId: 1, minCount: 3, limit: 30 });
  assert.equal(r.clusters[0].count, 12);
  assert.deepEqual(runs(log)[0][2], { detect: { minCount: 3, limit: 30 } });
  block('https://a.com');
  log.length = 0;
  await assert.rejects(c.commands.detect_components({ tabId: 1, minCount: 3, limit: 30 }), /Pagefork/);
  assert.deepEqual(runs(log), []);
});

test('save_set keeps a fingerprint component and syncs its rule into open tabs', async () => {
  const { c, log, store } = rig();
  const e = await store.add({ pattern: 'https://a.com/p', kind: 'component', payload: { name: 'btn', match: { fingerprint: FP }, level: 'restyle', css: 'old{}' }, set: 'x' });
  log.length = 0;
  await c.commands.save_set({ name: 'x', seen: [e.id], edits: [{ id: e.id, kind: 'component', pattern: 'https://a.com/p', payload: { name: 'btn', match: { fingerprint: FP }, level: 'restyle', css: 'new{}' } }] });
  assert.deepEqual((await store.list())[0].payload.match, { fingerprint: FP });
  const rule = [{ id: e.id, name: 'btn', fingerprint: FP, level: 'restyle' }];
  assert.deepEqual(runs(log).map((l) => l[2].sync), [rule, rule]); // the old edit leaves, the new one arrives: both sync
});

// ---- side panel: Before (hold-out of one tab), inventory
const named = (name, css, selector, extra = {}) => ({ name, match: { selector }, level: 'restyle', css, ...extra });
async function holdRig() {
  const r = rig();
  r.openTabs.push({ id: 3, url: P });
  const a = await r.store.add({ pattern: P, kind: 'component', payload: named('a', 'a{}', 'sel-a'), set: 'S' });
  const h = await r.store.add({ pattern: P, kind: 'component', payload: named('h', 'h{}', 'sel-h', { variants: { v2: { css: 'h2{}' } } }), set: 'S' });
  const z = await r.store.add({ pattern: P, kind: 'component', payload: named('z', 'z{}', 'sel-z'), set: 'S' });
  const o = await r.store.add({ pattern: P, kind: 'component', payload: named('o', 'o{}', 'sel-o'), set: 'T' });
  r.log.length = 0;
  return { ...r, a, h, z, o };
}
const syncsTo = (log, id) => runs(log).filter((l) => l[1] === id && l[2].sync).map((l) => l[2].sync.map((x) => x.selector));
const heldCss = (log, id) => inserts(log).filter(([t, css]) => t === id && /^h\d?\{\}$/.test(css));

test('panel hold: takes the edit out of this tab only, syncs this tab without it, and leaves the store alone', async () => {
  const { c, log, store, h } = await holdRig();
  const [edits, sets] = [await store.list(), await store.sets()];
  await c.panel.hold(1, P, [h.id]);
  assert.deepEqual(removes(log), [[1, 'h{}']]);
  assert.deepEqual(syncsTo(log, 1), [['sel-a', 'sel-z', 'sel-o']]);
  assert.deepEqual(runs(log).filter((l) => l[1] === 3), []);
  assert.deepEqual([await store.list(), await store.sets()], [edits, sets]);
});

test('panel hold: no site access is a no-op', async () => {
  const { c, log, block, h } = await holdRig();
  block('https://a.com/');
  await c.panel.hold(1, P, [h.id]);
  assert.deepEqual(log, []);
});

test('panel hold: use_variant, a set switch, save_set and an agent save never put the held css back on this tab or sync it in; the other tab gets everything', async () => {
  const { c, log, h, a, z, openTabs } = await holdRig();
  await c.panel.hold(1, P, [h.id]);
  const check = (what, otherTab) => {
    assert.deepEqual(heldCss(log, 1), [], `${what}: no held css inserted on tab 1`);
    for (const s of syncsTo(log, 1)) assert.ok(!s.includes('sel-h'), `${what}: sync to tab 1 without the held rule`);
    if (otherTab) assert.ok(heldCss(log, 3).length && syncsTo(log, 3).some((s) => s.includes('sel-h')), `${what}: tab 3 is not held`);
    log.length = 0;
  };
  log.length = 0;
  await c.commands.use_variant({ name: 'h', variant: 'v2', set: 'S' });
  check('use_variant', true);
  await c.commands.use_set({ tabId: 1, url: P, set: 'S', on: false });
  log.length = 0;
  await c.commands.use_set({ tabId: 1, url: P, set: 'S', on: true });
  assert.ok(inserts(log).some(([t, css]) => t === 1 && css === 'a{}'), 'the others come back');
  check('use_set off/on', true);
  await c.commands.use_set({ tabId: 1, url: P, set: 'T', on: false });
  await c.commands.use_set({ tabId: 1, url: P, set: 'T', on: true });
  check('use_set other set', false);
  const rows = [a, h, z].map((e) => ({ id: e.id, kind: 'component', pattern: P, note: '', payload: e.id === h.id ? { ...e.payload, css: 'h3{}' } : e.payload }));
  await c.commands.save_set({ name: 'S', edits: rows, seen: [a.id, h.id, z.id] });
  assert.deepEqual(heldCss(log, 1), []);
  for (const s of syncsTo(log, 1)) assert.ok(!s.includes('sel-h'));
  assert.ok(inserts(log).some(([t, css]) => t === 3 && css === 'h3{}'), 'tab 3 gets the saved css');
  log.length = 0;
  await c.commands.set_component({ tabId: 1, name: 'n', selector: 'sel-n', css: 'n{}', persist: true, pattern: P, url: P, set: 'S' });
  check('agent set_component', false);
  assert.equal(openTabs.length, 3);
});

test('panel restore: sheets from the first held one on go back in creation order, then every rule syncs; a switched-off set is not inserted', async () => {
  const { c, log, h } = await holdRig();
  await c.panel.hold(1, P, [h.id]);
  log.length = 0;
  await c.panel.restore(1, P);
  assert.deepEqual(removes(log), [[1, 'h{}'], [1, 'z{}'], [1, 'o{}']]);
  assert.deepEqual(inserts(log), [[1, 'h{}'], [1, 'z{}'], [1, 'o{}']]);
  assert.deepEqual(log.map((l) => l[0]), ['remove', 'remove', 'remove', 'insert', 'insert', 'insert', 'run']);
  assert.deepEqual(syncsTo(log, 1), [['sel-a', 'sel-h', 'sel-z', 'sel-o']]);
  await c.panel.hold(1, P, [h.id]);
  await c.commands.use_set({ tabId: 1, url: P, set: 'S', on: false });
  log.length = 0;
  await c.panel.restore(1, P);
  assert.deepEqual(inserts(log), [], 'the held sheet is gone with its set and nothing else is touched');
  assert.deepEqual(heldCss(log, 1), []);
});

test('panel: after navigation the replay inserts every component css and the sync includes the held rule', async () => {
  const { c, log, h } = await holdRig();
  await c.panel.hold(1, P, [h.id]);
  log.length = 0;
  await c.onCommitted(1, P, 'doc2');
  assert.deepEqual(inserts(log).map(([, css]) => css), ['a{}', 'h{}', 'z{}', 'o{}']);
  assert.deepEqual(syncsTo(log, 1).at(-1), ['sel-a', 'sel-h', 'sel-z', 'sel-o']);
});

test('panel inventory: without access only { access: false }; with access the page\'s component sets and the runtime reply', async () => {
  const { c, block } = await holdRig();
  const r = await c.panel.inventory(1, P, ['f']);
  assert.equal(r.access, true);
  assert.deepEqual(r.sets.map((s) => [s.name, s.enabled, s.edits.map((e) => e.payload.name)]), [['S', true, ['a', 'h', 'z']], ['T', true, ['o']]]);
  block('https://a.com/');
  assert.deepEqual(await c.panel.inventory(1, P, ['f']), { access: false });
});

// ---- review blockers: Before across a same-document URL change, and the DOM-ready replay
test('panel blocker 3: restore after a same-document URL change brings back the held sheet and rule of the URL it was held at', async () => {
  const { c, log, store } = rig();
  const e = await store.add({ pattern: 'https://a.com/a', kind: 'component', payload: named('only-a', 'a{}', 'sel-a'), set: 'S' });
  await c.panel.hold(1, 'https://a.com/a', [e.id]);
  log.length = 0;
  await c.panel.restore(1, 'https://a.com/b'); // the panel only knows the new address
  assert.deepEqual(inserts(log), [[1, 'a{}']]);
  assert.deepEqual(syncsTo(log, 1), [['sel-a']]);
});

test('panel blocker 4: the DOM-ready replay does not put a held component css back; After then restores it once, in order', async () => {
  const { c, log, store } = rig();
  await store.add({ pattern: P, kind: 'js', payload: { code: 'x' }, set: 'S' });
  const h = await store.add({ pattern: P, kind: 'component', payload: named('h', 'article{color:red}', 'sel-h'), set: 'S' });
  await c.onCommitted(1, P, 'd1'); // the leading css run is empty: the js edit comes first
  await c.panel.hold(1, P, [h.id]);
  log.length = 0;
  await c.onDomReady(1, P, 'd1');
  assert.deepEqual(inserts(log), [], 'held css stays out');
  for (const s of syncsTo(log, 1)) assert.ok(!s.includes('sel-h'));
  await c.panel.restore(1, P);
  assert.deepEqual(inserts(log), [[1, 'article{color:red}']]);
});

test('panel re-review 3: a component saved live while the page loads comes back on After', async () => {
  const { c, log, store } = rig();
  await store.add({ pattern: P, kind: 'js', payload: { code: 'x' }, set: 'S' });
  await c.onCommitted(1, P, 'd1');
  const r = await c.commands.set_component({ tabId: 1, url: P, name: 'live', selector: 'article', css: 'article{color:red}', persist: true, pattern: P, set: 'S' });
  await c.panel.hold(1, P, [r.editId]);
  log.length = 0;
  await c.panel.restore(1, P);
  assert.deepEqual(inserts(log), [[1, 'article{color:red}']]);
  log.length = 0;
  await c.onDomReady(1, P, 'd1');
  assert.deepEqual(inserts(log), [], 'replay does not insert it a second time');
});

// ---- design tokens
const T = (tokens) => ({ tokens });
const sheetsOf = (log, kind) => log.filter((l) => l[0] === kind).map((l) => [l[1], l[2]]);
const TP = 'https://a.com/p';

test('set_tokens: a bad name or value is rejected before anything is inserted or stored', async () => {
  const { c, log, store } = rig();
  for (const tokens of [{ 'bad': 'x' }, { '--a': 'x;y' }, { '--a': '' }, {}]) {
    await assert.rejects(c.commands.set_tokens({ tabId: 1, tokens, persist: true, pattern: TP, url: TP }), /Invalid tokens/);
  }
  assert.equal(log.filter((l) => l[0] === 'insert').length, 0);
  assert.deepEqual(await store.list(), []);
});

test('set_tokens unsaved: one plain html sheet, then the badge; nothing stored', async () => {
  const { c, log, store } = rig();
  assert.deepEqual(await c.commands.set_tokens({ tabId: 1, tokens: { '--a': 'red' }, persist: false }), {});
  assert.deepEqual(log.filter((l) => l[0] === 'insert' || l[0] === 'touch'), [['insert', 1, 'html{--a:red !important}'], ['touch', 1]]);
  assert.deepEqual(await store.list(), []);
});

test('set_tokens persisted: inserted text equals the stored edit\'s css (default set too); remove_edit removes that text from every matching tab', async () => {
  const { c, log, store, openTabs } = rig();
  openTabs.push({ id: 3, url: TP });
  const r = await c.commands.set_tokens({ tabId: 1, tokens: { '--a': 'red' }, persist: true, pattern: TP, url: TP });
  assert.deepEqual(r, { editId: 'e1', pattern: TP, set: 'default' });
  const text = 'html[data-pagefork-sets~="default"]{--a:red !important}';
  assert.ok(sheetsOf(log, 'insert').every(([, t]) => t === text));
  assert.deepEqual((await store.list()).map((e) => [e.kind, e.payload]), [['tokens', T({ '--a': 'red' })]]);
  log.length = 0;
  await c.commands.remove_edit({ id: 'e1' });
  assert.deepEqual(sheetsOf(log, 'remove').sort(), [[1, text], [3, text]]);
});

test('set_tokens persisted into an enabled set reaches every other open tab the pattern covers', async () => {
  const { c, log, store, openTabs } = rig();
  openTabs.push({ id: 3, url: TP });
  await store.add({ pattern: TP, kind: 'tokens', payload: T({ '--z': '1px' }), set: 'brand' }); // the set exists and is on
  log.length = 0;
  await c.commands.set_tokens({ tabId: 1, tokens: { '--brand': 'blue' }, persist: true, pattern: TP, url: TP, set: 'brand' });
  const text = 'html[data-pagefork-sets~="brand"]{--brand:blue !important}';
  for (const id of [1, 3]) assert.equal(sheetsOf(log, 'insert').filter(([t, x]) => t === id && x === text).length >= 1, true, `tab ${id}`);
  assert.equal(sheetsOf(log, 'insert').some(([t]) => t === 2), false);
});

test('set_tokens with a pattern that does not cover the tab: saved, nothing inserted', async () => {
  const { c, log, store } = rig();
  const r = await c.commands.set_tokens({ tabId: 1, tokens: { '--a': 'red' }, persist: true, pattern: 'https://a.com/other', url: TP, set: 'fresh' });
  assert.equal(r.applied, false);
  assert.equal(log.filter((l) => l[0] === 'insert').length, 0);
  assert.equal((await store.list()).length, 1);
});

test('tokens follow sets across every open tab: off removes and restamps, on reinserts in seq order, delete_set and clear_edits remove', async () => {
  const { c, log, store, stamps, openTabs } = rig();
  openTabs.push({ id: 3, url: TP });
  await store.add({ pattern: TP, kind: 'tokens', payload: T({ '--a': 'red' }), set: 'S' });
  await store.add({ pattern: TP, kind: 'tokens', payload: T({ '--a': 'blue' }), set: 'S' });
  const t1 = 'html[data-pagefork-sets~="S"]{--a:red !important}';
  const t2 = 'html[data-pagefork-sets~="S"]{--a:blue !important}';
  await c.commands.use_set({ tabId: 1, url: TP, set: 'S', on: false });
  assert.deepEqual(sheetsOf(log, 'remove').sort(), [[1, t1], [1, t2], [3, t1], [3, t2]].sort());
  assert.deepEqual(stamps.slice(-2).map((s) => s[0]).sort(), [1, 3]);
  log.length = 0;
  await c.commands.use_set({ tabId: 1, url: TP, set: 'S', on: true });
  for (const id of [1, 3]) assert.deepEqual(sheetsOf(log, 'insert').filter(([t]) => t === id).map(([, x]) => x).slice(-2), [t1, t2]);
  log.length = 0;
  await c.commands.delete_set({ name: 'S', tabId: 1, url: TP });
  assert.deepEqual(sheetsOf(log, 'remove').sort(), [[1, t1], [1, t2], [3, t1], [3, t2]].sort());
  await store.add({ pattern: TP, kind: 'tokens', payload: T({ '--a': 'red' }), set: 'S' });
  log.length = 0;
  await c.commands.clear_edits({ pattern: '*' });
  assert.deepEqual(sheetsOf(log, 'remove').sort(), [[1, t1], [3, t1]]);
});

test('retoken: saving e1 changed leaves e1-new then e2 on the tab, so e2 still wins, as after a reload', async () => {
  const { c, log, store } = rig();
  const e1 = await store.add({ pattern: TP, kind: 'tokens', payload: T({ '--a': 'red' }), set: 'S' });
  await store.add({ pattern: TP, kind: 'tokens', payload: T({ '--a': 'blue' }), set: 'S' });
  log.length = 0;
  await c.commands.save_set({ name: 'S', edits: [{ id: e1.id, kind: 'tokens', pattern: TP, note: '', payload: T({ '--a': 'green' }) }, { id: 'e2', kind: 'tokens', pattern: TP, note: '', payload: T({ '--a': 'blue' }) }], seen: ['e1', 'e2'] });
  const ins = sheetsOf(log, 'insert').map(([, t]) => t);
  assert.deepEqual(ins.slice(-2), ['html[data-pagefork-sets~="S"]{--a:green !important}', 'html[data-pagefork-sets~="S"]{--a:blue !important}']);
});

test('retoken: saving a new tokens edit into a switched-off set brings the older ones back before it', async () => {
  const { c, log, store } = rig();
  await store.add({ pattern: TP, kind: 'tokens', payload: T({ '--a': 'red' }), set: 'S' });
  await c.commands.use_set({ tabId: 1, url: TP, set: 'S', on: false });
  log.length = 0;
  await c.commands.set_tokens({ tabId: 1, tokens: { '--b': '1px' }, persist: true, pattern: TP, url: TP, set: 'S' });
  const ins = sheetsOf(log, 'insert').map(([, t]) => t);
  assert.deepEqual(ins.slice(-2), ['html[data-pagefork-sets~="S"]{--a:red !important}', 'html[data-pagefork-sets~="S"]{--b:1px !important}']);
});

test('replay: onCommitted inserts tokens sheets in the leading css run, same text as set_tokens', async () => {
  const { c, log, store } = rig();
  await store.add({ pattern: TP, kind: 'tokens', payload: T({ '--a': 'red' }), set: 'S' });
  await store.add({ pattern: TP, kind: 'css', payload: { css: 'x{}' }, set: 'S' });
  log.length = 0;
  await c.onCommitted(1, TP, 'd');
  assert.deepEqual(sheetsOf(log, 'insert').map(([, t]) => t), ['html[data-pagefork-sets~="S"]{--a:red !important}', 'x{}']);
});

// ---- capture_component and the export reads
function capRig({ runtime, sessions, visible, access = allowAll, sets = {}, url = TP } = {}) {
  const store = createEditStore(memStorage({ sets }));
  const log = [];
  const c = createCommands({
    store,
    marks: { touch: async () => void log.push(['touch']), refresh: async () => {}, live: async () => 0 },
    page: { stamp: async () => void log.push(['stamp']) },
    access,
    tabs: { list: async () => [], url: async () => { if (url === null) throw new Error('No tab with id 1'); return url; }, reload: async () => {}, wake: async () => {}, matching: async () => [], active: async () => ({ id: 1, url }) },
    css: { insert: async () => void log.push(['insert']), remove: async () => void log.push(['remove']) },
    runtime: { run: async (id, msg) => (log.push(['run', msg]), runtime(msg)) },
    sessions: sessions ?? { send: async () => async (m, p) => (log.push(['cdp', m]), { data: 'PNG' }) },
    visible: visible ?? { shot: async () => { throw new Error('no visible fake'); } },
    warn: () => {},
  });
  return { c, store, log };
}
const rt = (over = {}) => (m) => (m.captureAfter ? { count: 2, rect: { x: 1, y: 2, width: 3, height: 4 }, view: { x: 0, y: 5, dpr: 2 }, rendered: '<i></i>' } : m.captureBefore ? { rect: { x: 1, y: 2, width: 3, height: 4 }, view: { x: 0, y: 5, dpr: 2 }, original: '<b></b>' } : { ok: true, ...over });
const addComp = (store, set = 'S', pattern = 'https://a.com/*') => store.add({ pattern, kind: 'component', payload: CP(), set });
const msgs = (log) => log.filter((l) => l[0] === 'run').map((l) => Object.keys(l[1])[0]);

test('capture_component: after, skip, before, then skip:null and captureEnd; the store and sheets are untouched', async () => {
  const { c, store, log } = capRig({ runtime: rt() });
  await addComp(store);
  const before = structuredClone(await store.list());
  const r = await c.commands.capture_component({ tabId: 1, id: 'e1' });
  assert.deepEqual([r.present, r.count, r.rendered, r.original, r.after, r.before, r.errors], [true, 2, '<i></i>', '<b></b>', 'PNG', 'PNG', []]);
  assert.deepEqual(msgs(log), ['captureAfter', 'skip', 'captureBefore', 'skip', 'captureEnd']);
  assert.equal(log.filter((l) => l[0] === 'run')[3][1].skip, null);
  assert.deepEqual(await store.list(), before);
  assert.ok(!log.some((l) => ['insert', 'remove', 'stamp', 'touch'].includes(l[0])));
});

test('capture_component: a screenshot that throws mid-hold still restores', async () => {
  let n = 0;
  const { c, store, log } = capRig({ runtime: rt(), sessions: { send: async () => async () => { if (++n === 2) throw new Error('shot died'); return { data: 'PNG' }; } } });
  await addComp(store);
  const r = await c.commands.capture_component({ tabId: 1, id: 'e1' });
  assert.ok(r.errors.some((e) => /shot died/.test(e)));
  assert.deepEqual(msgs(log).slice(-2), ['skip', 'captureEnd']);
  const { c: c2, store: s2, log: l2 } = capRig({ runtime: (m) => { if (m.captureBefore) throw new Error('page gone'); return rt()(m); } });
  await addComp(s2);
  assert.ok((await c2.commands.capture_component({ tabId: 1, id: 'e1' })).errors.some((e) => /page gone/.test(e)));
  assert.deepEqual(msgs(l2).slice(-2), ['skip', 'captureEnd']);
});

test('capture_component: debugger refused and the visible shot refused too gives html samples, no pngs, and the failure with the debugger message', async () => {
  const { c, store } = capRig({ runtime: rt(), sessions: { send: async () => { throw new Error('Another debugger is already attached'); } }, visible: { shot: async () => { throw new Error('the tab must be visible in its window for a screenshot without the debugger'); } } });
  await addComp(store);
  const r = await c.commands.capture_component({ tabId: 1, id: 'e1' });
  assert.deepEqual([r.rendered, r.original, r.after, r.before], ['<i></i>', '<b></b>', undefined, undefined]);
  assert.match(r.errors[0], /^screenshot: the tab must be visible.*\(debugger: Another debugger is already attached\)$/);
});

test('capture_component: with the debugger refused, captureVisibleTab samples are used, clipped to rect and view', async () => {
  const calls = [];
  const { c, store, log } = capRig({ runtime: rt(), sessions: { send: async () => { throw new Error('another extension or DevTools is using the debugger on this tab'); } }, visible: { shot: async (tabId, o) => (calls.push([tabId, o]), 'VIS') } });
  await addComp(store);
  const r = await c.commands.capture_component({ tabId: 1, id: 'e1' });
  assert.deepEqual([r.after, r.before, r.method, r.errors], ['VIS', 'VIS', 'captureVisibleTab', []]);
  const clip = { rect: { x: 1, y: 2, width: 3, height: 4 }, view: { x: 0, y: 5, dpr: 2 } };
  assert.deepEqual(calls, [[1, { format: 'png', clip }], [1, { format: 'png', clip }]]);
  assert.deepEqual(msgs(log), ['captureAfter', 'skip', 'captureBefore', 'skip', 'captureEnd']);
});

test('capture_component: with the debugger available the method is debugger and visible.shot is never called', async () => {
  let n = 0;
  const { c, store } = capRig({ runtime: rt(), visible: { shot: async () => void n++ } });
  await addComp(store);
  assert.equal((await c.commands.capture_component({ tabId: 1, id: 'e1' })).method, 'debugger');
  assert.equal(n, 0);
});

test('screenshot: debugger first; when attaching fails the visible tab is captured, fullPage says it is the visible area only', async () => {
  const busy = 'another extension or DevTools is using the debugger on this tab';
  const mk = (visible, sessions) => capRig({ runtime: rt(), sessions, visible }).c.commands.screenshot;
  const down = { send: async () => { throw new Error(busy); } };
  assert.deepEqual(await mk({ shot: async () => 'JPG' }, down)({ tabId: 1 }), { data: 'JPG', method: 'captureVisibleTab' });
  assert.deepEqual(await mk({ shot: async () => 'JPG' }, down)({ tabId: 1, fullPage: true }), { data: 'JPG', method: 'captureVisibleTab', note: 'visible area only; full page needs the debugger' });
  const V = 'the tab must be visible in its window for a screenshot without the debugger';
  await assert.rejects(mk({ shot: async () => { throw new Error(V); } }, down)({ tabId: 1 }), new RegExp(`${V}.*\\(debugger: ${busy}\\)`));
  let n = 0;
  const calls = [];
  const up = { send: async () => async (m, p) => (calls.push([m, p]), { data: 'PNG' }) };
  assert.deepEqual(await mk({ shot: async () => void n++ }, up)({ tabId: 1 }), { data: 'PNG', method: 'debugger' });
  assert.deepEqual(calls, [['Page.captureScreenshot', { format: 'jpeg', quality: 70 }]]);
  assert.equal(n, 0);
});

test('capture_component: tab gone, no access, held by the panel, set off, pattern off, zero instances', async () => {
  const gone = capRig({ runtime: rt(), url: null });
  await addComp(gone.store);
  await assert.rejects(gone.c.commands.capture_component({ tabId: 1, id: 'e1' }), /No tab/);
  const noAccess = capRig({ runtime: rt(), access: { has: async () => false } });
  await addComp(noAccess.store);
  await assert.rejects(noAccess.c.commands.capture_component({ tabId: 1, id: 'e1' }), /access/i);
  const heldRig = capRig({ runtime: rt() });
  await addComp(heldRig.store);
  await heldRig.c.panel.hold(1, TP, ['e1']);
  heldRig.log.length = 0;
  assert.deepEqual(await heldRig.c.commands.capture_component({ tabId: 1, id: 'e1' }), { present: false, held: true });
  assert.deepEqual(heldRig.log.filter((l) => l[0] === 'run' && 'skip' in l[1]), []);
  const off = capRig({ runtime: rt(), sets: { S: { enabled: false } } });
  await addComp(off.store);
  assert.deepEqual(await off.c.commands.capture_component({ tabId: 1, id: 'e1' }), { present: false, reason: 'its set is off' });
  const elsewhere = capRig({ runtime: rt() });
  await addComp(elsewhere.store, 'S', 'https://other.com/*');
  assert.match((await elsewhere.c.commands.capture_component({ tabId: 1, id: 'e1' })).reason, /pattern does not cover/);
  const none = capRig({ runtime: (m) => (m.captureAfter ? { count: 0 } : { ok: true }) });
  await addComp(none.store);
  assert.deepEqual(await none.c.commands.capture_component({ tabId: 1, id: 'e1' }), { present: false, count: 0, reason: '0 instances on the captured page' });
});

test('design_set and active_tab: ordered component and tokens edits; errors for no set or nothing to export', async () => {
  const { c, store } = capRig({ runtime: rt() });
  await store.add({ pattern: TP, kind: 'css', payload: { css: 'a{}' }, set: 'cssonly' });
  await store.add({ pattern: TP, kind: 'tokens', payload: T({ '--a': '1' }), set: 'S', note: 'n' });
  await addComp(store);
  await store.add({ pattern: TP, kind: 'css', payload: { css: 'a{}' }, set: 'S' });
  const d = await c.commands.design_set({ set: 'S' });
  assert.deepEqual(d.edits.map((e) => [e.id, e.kind]), [['e2', 'tokens'], ['e3', 'component']]);
  assert.equal(d.enabled, true);
  await assert.rejects(c.commands.design_set({ set: 'cssonly' }), /no component or tokens edits/);
  await assert.rejects(c.commands.design_set({ set: 'zzz' }), /No set named "zzz"/);
  assert.deepEqual(await c.commands.active_tab(), { id: 1, url: TP });
});

test('versions: every change to a set records it; a no-op change records nothing; sets are independent', async () => {
  const s = createEditStore(memStorage());
  await add(s);
  await s.add({ pattern: A, kind: 'css', payload: { css: 'y' }, set: 'other', note: 'n' });
  await s.describe('default', 'About');
  await s.describe('default', 'About');
  await s.remove('e1');
  assert.deepEqual((await s.versions('default')).map((v) => [v.v, v.label, v.edits.length]), [[1, 'Added css edit', 1], [2, 'Overview changed', 1]]);
  assert.deepEqual((await s.versions('other')).map((v) => [v.v, v.label]), [[1, 'Added css edit: n']]);
  assert.equal((await s.versions('nope')).length, 0);
});

test('versions: capped at 20, newest kept; deleting the set drops them; listings stay free of snapshots', async () => {
  const st = memStorage();
  const s = createEditStore(st);
  for (let i = 0; i < 25; i++) await add(s);
  const vs = await s.versions('default');
  assert.deepEqual([vs.length, vs[0].v, vs.at(-1).v], [20, 6, 25]);
  assert.ok(!JSON.stringify(await s.sets()).includes('versions'));
  await s.deleteSet('default');
  assert.equal((await s.versions('default')).length, 0);
});

test('restore_version (command) restores edits, overview and order, and is itself a version', async () => {
  const { c, store } = rig();
  const e1 = await store.add({ pattern: 'https://a.com/*', kind: 'css', payload: { css: 'one' }, note: 'one' });
  await store.add({ pattern: 'https://a.com/*', kind: 'css', payload: { css: 'two' } });
  await store.add({ pattern: 'https://a.com/*', kind: 'js', payload: { code: '1' }, frame: 'https://f.com/*' });
  await store.add({ pattern: 'https://a.com/*', kind: 'component', payload: { name: 'card', level: 'restyle', match: { selector: '.c' }, css: 'x{}' } });
  await store.add({ pattern: 'https://a.com/*', kind: 'tokens', payload: { tokens: { '--x': '1px' } } });
  await store.describe('default', 'first');
  const order = async () => (await store.matching('https://a.com/p', ['css', 'js', 'component', 'tokens'], { frames: true })).map((e) => [e.kind, e.payload.css ?? e.payload.code ?? e.payload.name ?? 'tokens']);
  const v = (await c.commands.list_versions({ name: 'default' })).at(-1);
  assert.deepEqual([v.edits, v.overview], [5, 'first']);
  const want = await order();
  await c.commands.remove_edit({ id: e1.id });
  await store.describe('default', 'changed');
  assert.notDeepEqual(await order(), want);
  await c.commands.restore_version({ name: 'default', v: v.v });
  assert.deepEqual(await order(), want);
  assert.equal((await store.sets()).default.overview, 'first');
  const last = (await c.commands.list_versions({ name: 'default' })).at(-1);
  assert.equal(last.label, `Restored v${v.v}`);
  await assert.rejects(c.commands.restore_version({ name: 'default', v: 99 }), /No version 99/);
});

test('a failing version write never loses the edit', async () => {
  const st = memStorage();
  const s = createEditStore({ ...st, set: async (o) => ('versions' in o ? Promise.reject(new Error('QUOTA')) : st.set(o)) });
  const warn = console.warn;
  console.warn = () => {};
  try {
    await add(s);
  } finally {
    console.warn = warn;
  }
  assert.equal((await s.list()).length, 1);
  assert.equal((await s.versions('default')).length, 0);
});
