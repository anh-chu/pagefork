// Iframe edits: the store, bundle and commands with chrome.* faked at the boundary (extension/frames, css, sessions).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEditStore } from '../extension/edits.js';
import { createCommands } from '../extension/commands.js';
import { makeBundle, parseBundle } from '../extension/lib/bundle.js';

function memStorage(seed = {}) {
  const data = structuredClone(seed);
  return {
    data,
    get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in data).map((k) => [k, structuredClone(data[k])])),
    set: async (o) => void Object.assign(data, structuredClone(o)),
  };
}
const TOP = 'https://top.test/page';
const TOPG = 'https://top.test/*';
const FR = 'https://pay.test/*';
const frameEdit = (kind, extra = {}) => ({ pattern: TOPG, frame: FR, kind, payload: kind === 'css' ? { css: 'f{}' } : kind === 'js' ? { code: 'fj' } : { selector: '#x', html: '<i></i>' }, ...extra });

// ---- store
test('store: edits without a frame key behave exactly as before (matching, page, toggle); frame edits are left out of matching', async () => {
  const seed = { edits: [{ id: 'e1', seq: 1, pattern: TOPG, kind: 'css', payload: { css: 'a{}' } }, { id: 'e2', seq: 2, pattern: TOPG, kind: 'js', payload: { code: 'j' }, set: 'S' }], seq: 2 };
  const s = createEditStore(memStorage(seed));
  assert.deepEqual((await s.matching(TOP, ['css', 'js'])).map((e) => e.id), ['e1', 'e2']);
  assert.deepEqual((await s.page(TOP)).map((x) => [x.name, x.edits.length]), [['default', 1], ['S', 1]]);
  await s.toggle(TOP, 'S', false);
  assert.deepEqual((await s.matching(TOP, ['css', 'js'])).map((e) => e.id), ['e1']);
  const f = await s.add(frameEdit('css'));
  assert.equal(f.frame, FR);
  assert.deepEqual((await s.matching(TOP, ['css'])).map((e) => e.id), ['e1'], 'a frame edit is not a top-frame edit');
  assert.deepEqual((await s.matching(TOP, ['css'], { frames: true })).map((e) => e.id), ['e1', f.id], 'badge counts include it');
  assert.ok(!('frame' in (await s.list())[0]));
});

test('store: matchingFrame needs the top page to match pattern and the iframe to match frame; a set that is off is skipped', async () => {
  const s = createEditStore(memStorage());
  const e = await s.add(frameEdit('css'));
  assert.deepEqual((await s.matchingFrame(TOP, 'https://pay.test/card', ['css'])).map((x) => x.id), [e.id]);
  assert.equal((await s.matchingFrame(TOP, 'https://other.test/card', ['css'])).length, 0);
  assert.equal((await s.matchingFrame('https://elsewhere.test/', 'https://pay.test/card', ['css'])).length, 0);
  assert.deepEqual((await s.frameEdits(TOP)).map((x) => x.id), [e.id]);
  await s.toggle(TOP, 'default', false);
  assert.equal((await s.matchingFrame(TOP, 'https://pay.test/card', ['css'])).length, 0);
  assert.equal((await s.frameEdits(TOP)).length, 0);
});

// ---- bundle
test('bundle: no frame edits stays version 1 without a frame key; one frame edit makes version 2 and round-trips through import', async () => {
  const s = createEditStore(memStorage());
  await s.add({ pattern: TOPG, kind: 'css', payload: { css: 'a{}' }, set: 'plain' });
  const v1 = await s.exportSets(['plain']);
  assert.equal(v1.version, 1);
  assert.ok(!JSON.stringify(v1).includes('"frame"'));
  await s.add(frameEdit('css', { set: 'withframe' }));
  const v2 = await s.exportSets(['withframe']);
  assert.equal(v2.version, 2);
  assert.equal(v2.sets[0].edits[0].frame, FR);
  assert.equal((await s.exportSets(['plain'])).version, 1, 'exporting only the plain set stays version 1');
  const t = createEditStore(memStorage());
  await t.importSets(JSON.stringify(v2));
  const [imported] = await t.list();
  assert.equal(imported.frame, FR);
  assert.equal(imported.pattern, TOPG);
});

test('bundle: parseBundle accepts versions 1 and 2, rejects 3 and an empty or 8193-character frame', () => {
  const file = (version, frame) => ({ format: 'pagefork/sets', version, sets: [{ name: 'n', edits: [{ pattern: TOPG, kind: 'css', payload: { css: 'a{}' }, ...(frame !== undefined && { frame }) }] }] });
  assert.ok(parseBundle(file(1)));
  assert.ok(parseBundle(file(2, FR)));
  assert.throws(() => parseBundle(file(3)), /Unsupported file version 3/);
  assert.throws(() => parseBundle(file(2, '')), /frame pattern must be 1-8192 characters/);
  assert.throws(() => parseBundle(file(2, 'x'.repeat(8193))), /frame pattern must be 1-8192 characters/);
  assert.ok(parseBundle(file(2, 'x'.repeat(8192))));
  assert.equal(makeBundle([{ name: 'n' }], []).version, 1);
});

// ---- commands
function rig(seed) {
  const store = createEditStore(memStorage(seed));
  const log = [];
  let frameList = [{ frameId: 0, url: TOP, documentId: 'D0' }, { frameId: 5, url: 'https://pay.test/card', documentId: 'D5' }];
  let docNow = { 5: 'D5' };
  const blocked = [];
  const cdp = [];
  let failWith = null;
  let hang = null;
  let gate = null;
  const send = async (method, params) => {
    cdp.push([method, params]);
    if (failWith) throw new Error(failWith);
    if (hang && params?.expression?.includes(hang)) return new Promise(() => {});
    return { result: { type: 'number', value: 1 } };
  };
  const c = createCommands({
    store,
    marks: { touch: async () => {}, refresh: async () => {}, live: async () => 0 },
    page: { stamp: async () => {} },
    access: { has: async (u) => !blocked.some((b) => u.startsWith(b)) },
    tabs: { list: async () => [{ id: 1, url: TOP }], url: async () => TOP, reload: async (id) => log.push(['reload', id]), wake: async () => {}, matching: async (p) => (TOP.startsWith(p.replace('*', '')) ? [{ id: 1, url: TOP }] : []) },
    runtime: { run: async () => ({}) },
    css: {
      insert: async (...a) => void log.push(['insert', ...a]),
      remove: async (...a) => void log.push(['remove', ...a]),
    },
    sessions: { send: async () => send, frame: async (tabId, mark) => (await gate, log.push(['frame', tabId, typeof mark]), { send, contextId: 77, done: async () => log.push(['done']) }) },
    frames: {
      all: async () => frameList,
      get: async (tabId, frameId) => ({ frameId, documentId: docNow[frameId] }),
      mark: async (tabId, doc) => void log.push(['mark', tabId, doc]),
      unmark: async (tabId, doc) => void log.push(['unmark', tabId, doc]),
    },
    warn: (...a) => log.push(['warn', ...a]),
  });
  return { store, c, log, cdp, send, failWith: (m) => (failWith = m), hangOn: (expr) => (hang = expr), hold: () => { let go; gate = new Promise((r) => (go = r)); return () => go(); }, setFrames: (f) => (frameList = f), setDoc: (frameId, d) => (docNow[frameId] = d), block: (p) => blocked.push(p) };
}
const F5 = { frameId: 5, documentId: 'D5', frameUrl: 'https://pay.test/card' };
const B5 = { ...F5, budgetMs: 10000 }; // what the bridge adds to a frame call: its deadline, relative

test('add_css with a frame inserts into that document only; without frame args css.insert gets exactly two arguments', async () => {
  const { c, log } = rig();
  await c.commands.add_css({ tabId: 1, css: 'a{}', ...F5 });
  assert.deepEqual(log.find((l) => l[0] === 'insert'), ['insert', 1, 'a{}', { documentIds: ['D5'] }]);
  log.length = 0;
  await c.commands.add_css({ tabId: 1, css: 'b{}' });
  assert.deepEqual(log.find((l) => l[0] === 'insert'), ['insert', 1, 'b{}']);
});

test('a frame whose site is not allowed: the frame message, nothing inserted, no marker set', async () => {
  const { c, log, block } = rig();
  block('https://pay.test');
  await assert.rejects(c.commands.add_css({ tabId: 1, css: 'a{}', ...F5 }), /iframe's site \(pay\.test\).*all sites/);
  await assert.rejects(c.commands.run_js({ tabId: 1, code: '1', ...F5 }), /iframe's site/);
  assert.ok(!log.some((l) => l[0] === 'insert' || l[0] === 'mark'));
});

test('run_js, get_html in a frame run in its context and the marker is set and removed; without frame args no contextId is sent', async () => {
  const { c, cdp, log } = rig();
  assert.deepEqual(await c.commands.run_js({ tabId: 1, code: '1', ...F5 }), { value: 1 });
  assert.equal(cdp.find(([m]) => m === 'Runtime.evaluate')[1].contextId, 77);
  assert.deepEqual(log.filter((l) => ['mark', 'unmark', 'done'].includes(l[0])).map((l) => l[0]), ['mark', 'unmark', 'done']);
  cdp.length = 0;
  await c.commands.run_js({ tabId: 1, code: '1' });
  assert.ok(cdp.length && cdp.every(([, p]) => !('contextId' in (p ?? {}))));
  cdp.length = 0;
  await c.commands.get_html({ tabId: 1, selector: 'p', ...F5 });
  assert.ok(cdp.some(([m, p]) => m === 'Runtime.evaluate' && p.contextId === 77));
});

test('persisting with a frame stores pattern, frame and kind', async () => {
  const { c, store } = rig();
  const r = await c.commands.add_css({ tabId: 1, css: 'a{}', ...F5, frame: FR, persist: true, pattern: TOPG, url: TOP });
  assert.equal(r.editId, 'e1');
  assert.deepEqual((await store.list()).map((e) => [e.pattern, e.frame, e.kind]), [[TOPG, FR, 'css']]);
});

test('navigated mid-call: a changed documentId fails the call although evaluate resolved (the measured OOPIF behaviour)', async () => {
  const r = rig();
  r.setDoc(5, 'D5-new'); // the frame has another document by the time the call returns
  await assert.rejects(r.c.commands.run_js({ tabId: 1, code: '1', ...F5 }), /Frame https:\/\/pay\.test\/card navigated during the call; the result was discarded/);
  assert.ok(r.log.some((l) => l[0] === 'unmark'), 'the marker is still removed');
});

test('navigated mid-call: Chrome and CDP errors for a gone context or document map to the same message', async () => {
  for (const msg of ['Execution context was destroyed.', 'Cannot find context with specified id', 'No document with id 9', 'No session with given id', 'frame context not found']) {
    const r = rig();
    r.failWith(msg);
    await assert.rejects(r.c.commands.run_js({ tabId: 1, code: '1', ...F5 }), /navigated during the call/, msg);
  }
});

// ---- frame replay
const flush = () => new Promise((r) => setTimeout(r, 5));

test('frame replay: css, html, css in seq order into that document only; a second commit on the same frame stops the old one', async () => {
  const r = rig();
  await r.store.add(frameEdit('css', { payload: { css: 'c1{}' } }));
  await r.store.add(frameEdit('html'));
  await r.store.add(frameEdit('css', { payload: { css: 'c3{}' } }));
  await r.c.onCommitted(1, TOP, 'D0');
  r.log.length = 0;
  await r.c.onFrameCommitted(1, 5, 'https://pay.test/card', 'D5');
  await r.c.onFrameReady(1, 5, 'https://pay.test/card', 'D5');
  const seq = r.log.filter((l) => l[0] === 'insert' || l[0] === 'frame').map((l) => (l[0] === 'insert' ? `${l[2]}@${l[3].documentIds}` : 'html'));
  assert.deepEqual(seq, ['c1{}@D5', 'html', 'c3{}@D5']);
  assert.ok(r.cdp.some(([m]) => m === 'DOM.setOuterHTML' || m === 'DOM.requestNode' || m === 'Runtime.evaluate'));
});

test('frame replay does not touch the top navs: a top replay running at the same time still completes', async () => {
  const r = rig();
  await r.store.add({ pattern: TOPG, kind: 'css', payload: { css: 'top{}' } });
  await r.store.add({ pattern: TOPG, kind: 'js', payload: { code: 'topjs' } });
  await r.store.add(frameEdit('css'));
  await r.c.onCommitted(1, TOP, 'D0');
  const ready = r.c.onDomReady(1, TOP, 'D0');
  await r.c.onFrameCommitted(1, 5, 'https://pay.test/card', 'D5');
  await r.c.onFrameReady(1, 5, 'https://pay.test/card', 'D5');
  await ready;
  assert.deepEqual(r.log.filter((l) => l[0] === 'insert').map((l) => l[2]), ['top{}', 'f{}']);
  assert.ok(r.cdp.some(([, p]) => p?.expression === 'topjs'), 'the top js ran');
  assert.ok(r.log.filter((l) => l[0] === 'insert' && l[2] === 'top{}').every((l) => l.length === 3), 'the top css has no target');
});

test('frame replay: a new commit for the frame while the old replay waits cancels the old one', async () => {
  const r = rig();
  await r.store.add(frameEdit('js'));
  await r.store.add(frameEdit('js', { payload: { code: 'second' } }));
  await r.c.onCommitted(1, TOP, 'D0');
  await r.c.onFrameCommitted(1, 5, 'https://pay.test/card', 'D5');
  const release = r.hold(); // the first edit's frame lookup waits
  const first = r.c.onFrameReady(1, 5, 'https://pay.test/card', 'D5');
  await flush();
  await r.c.onFrameCommitted(1, 5, 'https://pay.test/card', 'D5b'); // the frame navigated: D5's record is replaced
  release();
  await first;
  assert.equal(r.cdp.filter(([, p]) => p?.expression === 'second').length, 0, 'the old replay stopped before the second edit');
});

test('frame replay: no access to the iframe site replays nothing; frames added after the page load get their edits; nested frames get css', async () => {
  const blocked = rig();
  await blocked.store.add(frameEdit('css'));
  blocked.block('https://pay.test');
  await blocked.c.onCommitted(1, TOP, 'D0');
  await blocked.c.onFrameCommitted(1, 5, 'https://pay.test/card', 'D5');
  await blocked.c.onFrameReady(1, 5, 'https://pay.test/card', 'D5');
  assert.ok(!blocked.log.some((l) => l[0] === 'insert'));

  const r = rig();
  await r.store.add(frameEdit('css'));
  await r.c.onCommitted(1, TOP, 'D0');
  await r.c.onDomReady(1, TOP, 'D0');
  await r.c.onLoaded(1, TOP, 'D0');
  await r.c.onFrameCommitted(1, 9, 'https://pay.test/late', 'D9'); // added after load
  await r.c.onFrameCommitted(1, 12, 'https://pay.test/nested', 'D12'); // a frame inside a frame: same events, any depth
  assert.deepEqual(r.log.filter((l) => l[0] === 'insert').map((l) => [l[3].documentIds[0]]), [['D9'], ['D12']]);
  await r.c.onFrameCommitted(1, 13, 'https://other.test/', 'D13');
  assert.equal(r.log.filter((l) => l[0] === 'insert').length, 2, 'a frame the pattern does not cover gets nothing');
});

test('frame replay: edits without a frame never go into a frame, and old edits keep top behaviour', async () => {
  const r = rig();
  await r.store.add({ pattern: TOPG, kind: 'css', payload: { css: 'top{}' } });
  await r.c.onCommitted(1, TOP, 'D0');
  await r.c.onFrameCommitted(1, 5, 'https://pay.test/card', 'D5');
  assert.deepEqual(r.log.filter((l) => l[0] === 'insert').map((l) => l.slice(1)), [[1, 'top{}']]);
});

test('frame replay: the tab\'s own site not allowed (frame site allowed) replays nothing and attaches nothing', async () => {
  const r = rig();
  await r.store.add(frameEdit('css'));
  await r.store.add(frameEdit('js', { payload: { code: 'fj' } }));
  r.block('https://top.test');
  await r.c.onCommitted(1, TOP, 'D0');
  await r.c.onFrameCommitted(1, 5, 'https://pay.test/card', 'D5');
  await r.c.onFrameReady(1, 5, 'https://pay.test/card', 'D5');
  assert.ok(!r.log.some((l) => l[0] === 'insert' || l[0] === 'frame' || l[0] === 'mark'));
});

test('a frame edit persisted while its iframe is mid-replay is not applied again by that replay', async () => {
  const r = rig();
  await r.c.onCommitted(1, TOP, 'D0');
  await r.c.onFrameCommitted(1, 5, 'https://pay.test/card', 'D5');
  const res = await r.c.commands.run_js({ tabId: 1, code: 'once', ...F5, frame: FR, persist: true, pattern: TOPG, url: TOP });
  assert.equal(res.editId, 'e1');
  await r.c.onFrameReady(1, 5, 'https://pay.test/card', 'D5');
  assert.equal(r.cdp.filter(([, p]) => p?.expression === 'once').length, 1, 'ran once, not twice');
});

// ---- live set changes
test('use_set off removes a frame css edit from every matching frame by frameId, leaves the top alone; on puts it back', async () => {
  const r = rig();
  r.setFrames([{ frameId: 0, url: TOP, documentId: 'D0' }, { frameId: 5, url: 'https://pay.test/a', documentId: 'D5' }, { frameId: 6, url: 'https://pay.test/b', documentId: 'D6' }, { frameId: 7, url: 'https://other.test/', documentId: 'D7' }]);
  await r.store.add(frameEdit('css'));
  await r.store.add({ pattern: TOPG, kind: 'css', payload: { css: 'top{}' } });
  assert.deepEqual(await r.c.commands.use_set({ tabId: 1, url: TOP, set: 'default', on: false }), { reloaded: false });
  const removes = r.log.filter((l) => l[0] === 'remove');
  assert.deepEqual(removes.map((l) => [l[2], l[3]?.frameIds?.[0]]).sort(), [['f{}', 5], ['f{}', 6], ['top{}', undefined]].sort());
  r.log.length = 0;
  await r.c.commands.use_set({ tabId: 1, url: TOP, set: 'default', on: true });
  assert.deepEqual(r.log.filter((l) => l[0] === 'insert').map((l) => [l[2], l[3]?.frameIds?.[0]]).sort(), [['f{}', 5], ['f{}', 6], ['top{}', undefined]].sort());
});

test('a frame html edit toggled reloads the tab; remove_edit and delete_set take frame css out of matching frames', async () => {
  const r = rig();
  await r.store.add(frameEdit('html', { set: 'h' }));
  assert.deepEqual(await r.c.commands.use_set({ tabId: 1, url: TOP, set: 'h', on: false }), { reloaded: true });
  const e = await r.store.add(frameEdit('css', { set: 'k' }));
  r.log.length = 0;
  await r.c.commands.remove_edit({ id: e.id });
  assert.deepEqual(r.log.filter((l) => l[0] === 'remove').map((l) => [l[1], l[2], l[3]]), [[1, 'f{}', { frameIds: [5] }]], 'not removed from the top');
  await r.store.add(frameEdit('css', { set: 'd' }));
  r.log.length = 0;
  await r.c.commands.delete_set({ name: 'd', tabId: 1, url: TOP });
  assert.deepEqual(r.log.filter((l) => l[0] === 'remove').map((l) => l[3]), [{ frameIds: [5] }]);
});

test('save_set keeps frame, and a changed frame counts as a changed edit', async () => {
  const r = rig();
  const e = await r.store.add(frameEdit('css', { set: 's' }));
  r.log.length = 0;
  const kept = { id: e.id, kind: 'css', pattern: TOPG, frame: FR, payload: { css: 'f{}' } };
  await r.c.commands.save_set({ name: 's', edits: [kept], seen: [e.id] });
  assert.ok(!r.log.some((l) => l[0] === 'remove' || l[0] === 'insert'), 'unchanged: nothing moves');
  assert.equal((await r.store.list())[0].frame, FR);
  await r.c.commands.save_set({ name: 's', edits: [{ ...kept, frame: 'https://pay.test/card*' }], seen: [e.id] });
  assert.deepEqual(r.log.filter((l) => l[0] === 'remove').map((l) => l[3]), [{ frameIds: [5] }]);
  assert.deepEqual(r.log.filter((l) => l[0] === 'insert').map((l) => l[3]), [{ frameIds: [5] }]);
  assert.equal((await r.store.list())[0].frame, 'https://pay.test/card*');
});

// ---- review blockers
test('a page error in a frame that has not navigated is returned as the page error', async () => {
  const r = rig();
  r.failWith('ReferenceError: x is not defined');
  await assert.rejects(r.c.commands.run_js({ tabId: 1, code: 'x', ...F5 }), /ReferenceError: x is not defined/);
});

test('a page error in a frame whose document changed by then reports the navigation instead', async () => {
  const r = rig();
  r.failWith('ReferenceError: x is not defined');
  r.setDoc(5, 'D5-new');
  await assert.rejects(r.c.commands.run_js({ tabId: 1, code: 'x', ...F5 }), /navigated during the call/);
});

test('frame calls queue per tab: another tab is not held up by a stuck one', async () => {
  const r = rig();
  const release = r.hold();
  const a = r.c.commands.run_js({ tabId: 1, code: '1', ...F5 }); // stuck at sessions.frame
  await flush();
  const b = r.c.commands.run_js({ tabId: 2, code: '2', ...F5 });
  await flush();
  assert.ok(r.log.filter((l) => l[0] === 'mark').some((l) => l[1] === 2), 'tab 2 started while tab 1 was held');
  release();
  await Promise.allSettled([a, b]);
});

test('a frame call that waited past the bridge deadline in its tab queue is not started (default 15s deadline: 8s + 8s)', async (t) => {
  const r = rig();
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const release = r.hold();
  const first = r.c.commands.run_js({ tabId: 1, code: '1', ...F5 }); // a replay-style call with no budget: it holds the queue
  await flush();
  const second = r.c.commands.run_js({ tabId: 1, code: 'mutate()', ...F5, budgetMs: 15000 });
  await flush();
  t.mock.timers.tick(8000); // the first call takes 8s to get its frame session ...
  t.mock.timers.tick(8000); // ... and 8s more: the second has queued for 16s, the bridge reported a timeout at 15s
  release();
  await first;
  await assert.rejects(second, /was not started/);
  assert.ok(!r.cdp.some(([, p]) => p?.expression === 'mutate()'), 'the late call never ran');
});

test('a queued call whose budget is spent is not started (300ms bridge deadline)', async (t) => {
  const r = rig();
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const release = r.hold();
  const first = r.c.commands.run_js({ tabId: 1, code: '1', ...F5 });
  await flush();
  const second = r.c.commands.run_js({ tabId: 1, code: 'mutate()', ...F5, budgetMs: 300 });
  await flush();
  t.mock.timers.tick(450);
  release();
  await first;
  await assert.rejects(second, /was not started/);
  assert.ok(!r.cdp.some(([, p]) => p?.expression === 'mutate()'));
});

test('a call that attaches slowly and finds its budget spent before the page code would start is not started (300ms deadline, 450ms attach)', async (t) => {
  const r = rig();
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const release = r.hold();
  const only = r.c.commands.run_js({ tabId: 1, code: 'mutate()', ...F5, budgetMs: 300 }); // alone in the queue
  await flush();
  t.mock.timers.tick(450);
  release();
  await assert.rejects(only, /was not started/);
  assert.ok(!r.cdp.some(([, p]) => p?.expression?.includes('mutate()')), 'the page code never ran');
});

test('a call that starts with 6s of a 15s budget left runs with a script timeout of what is left minus the margin, and terminates there', async (t) => {
  const r = rig();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const tick = async () => { for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res)); };
  const release = r.hold();
  const first = r.c.commands.run_js({ tabId: 1, code: '1', ...F5 });
  await tick();
  r.hangOn('slow()');
  const second = r.c.commands.run_js({ tabId: 1, code: 'slow()', ...F5, budgetMs: 15000 });
  await tick();
  t.mock.timers.tick(9000);
  release();
  await first;
  await tick();
  const terminated = () => r.cdp.some(([m]) => m === 'Runtime.terminateExecution');
  assert.ok(r.cdp.some(([, p]) => p?.expression?.includes('slow()')), 'it started with 6s left');
  t.mock.timers.tick(5899);
  assert.ok(!terminated());
  const failed = assert.rejects(second, /Script still running after 5900ms/);
  t.mock.timers.tick(1);
  await failed;
  assert.ok(terminated());
});

test('a frame call without a budget (replay, old bridge) waits as long as it takes and keeps the default script timeout', async (t) => {
  const r = rig();
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const release = r.hold();
  const first = r.c.commands.run_js({ tabId: 1, code: '1', ...F5 });
  await flush();
  const second = r.c.commands.run_js({ tabId: 1, code: 'late()', ...F5 });
  await flush();
  t.mock.timers.tick(60000);
  release();
  await first;
  await second;
  assert.ok(r.cdp.some(([, p]) => p?.expression === 'late()'));
});

test('a long frame pattern the bridge accepts saves, exports and imports back', async () => {
  const long = `https://pay.test/card?${'q=1&'.repeat(506)}`; // 2,030 characters
  assert.ok(long.length > 2000);
  const s = createEditStore(memStorage());
  await s.add(frameEdit('css', { frame: long, set: 'long' }));
  const t = createEditStore(memStorage());
  await t.importSets(JSON.stringify(await s.exportSets(['long'])));
  assert.equal((await t.list())[0].frame, long);
});

// ---- frame pattern cap: one limit on every path
const EDGE = `https://pay.test/${'x'.repeat(8192 - 17)}`;
const OVER = EDGE + 'x';

test('an 8192-character frame pattern is stored, saved through a set, exported and imported back; 8193 is refused everywhere and nothing is stored', async () => {
  assert.equal(EDGE.length, 8192);
  const s = createEditStore(memStorage());
  await s.add(frameEdit('css', { frame: EDGE, set: 'a' }));
  await s.saveSet('b', { edits: [{ kind: 'css', pattern: TOPG, frame: ` ${EDGE} `, payload: { css: 'f{}' } }] });
  const file = JSON.stringify(await s.exportSets(['a', 'b']));
  const t = createEditStore(memStorage());
  await t.importSets(file);
  assert.deepEqual((await t.list()).map((e) => e.frame), [EDGE, EDGE]);

  const u = createEditStore(memStorage());
  await assert.rejects(u.add(frameEdit('css', { frame: OVER })), /frame pattern must be 1-8192 characters/);
  await assert.rejects(u.saveSet('c', { edits: [{ kind: 'css', pattern: TOPG, frame: OVER, payload: { css: 'f{}' } }] }), /Edit 1: The frame pattern must be 1-8192 characters/);
  const bad = JSON.parse(file);
  bad.sets[0].edits[0].frame = OVER;
  await assert.rejects(u.importSets(JSON.stringify(bad)), /frame pattern must be 1-8192 characters/);
  assert.throws(() => parseBundle(bad), /frame pattern must be 1-8192 characters/);
  assert.deepEqual(await u.list(), [], 'nothing was stored');
});

test('commands: save_set and a persisted run_js refuse an 8193-character frame and store nothing; no-frame edits are unaffected', async () => {
  const r = rig();
  await assert.rejects(r.c.commands.save_set({ name: 's', edits: [{ kind: 'css', pattern: TOPG, frame: OVER, payload: { css: 'f{}' } }], seen: [] }), /frame pattern must be 1-8192 characters/);
  await assert.rejects(r.c.commands.run_js({ tabId: 1, code: 'x', ...F5, persist: true, pattern: TOPG, url: TOP, frame: OVER }), /frame pattern must be 1-8192 characters/);
  assert.deepEqual(await r.store.list(), []);
  r.setFrames([{ frameId: 0, url: TOP, documentId: 'D0' }, { frameId: 5, url: EDGE, documentId: 'D5' }]);
  await r.c.commands.run_js({ tabId: 1, code: 'x', ...F5, frameUrl: EDGE, persist: true, pattern: TOPG, url: TOP, frame: EDGE });
  assert.equal((await r.store.list())[0].frame.length, 8192, 'the bridge-accepted 8192-character frame is stored');
  await r.store.clear(TOPG);
  await r.c.commands.save_set({ name: 's', edits: [{ kind: 'css', pattern: TOPG, payload: { css: 'a{}' } }], seen: [] });
  assert.deepEqual((await r.store.list()).map((e) => 'frame' in e), [false]);
});
