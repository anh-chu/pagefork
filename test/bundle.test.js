import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeBundle, parseBundle, previewBundle, freeName, checkPayload } from '../extension/lib/bundle.js';
import { createEditStore } from '../extension/edits.js';

const mem = () => {
  const data = {};
  return { get: async (keys) => Object.fromEntries([].concat(keys).map((k) => [k, data[k]])), set: async (o) => void Object.assign(data, o) };
};
const P = 'https://a.com/p';

async function seeded() {
  const store = createEditStore(mem());
  await store.add({ pattern: P, kind: 'css', payload: { css: 'a{}' }, set: 'compact', note: 'tight' });
  await store.add({ pattern: P, kind: 'js', payload: { code: 'x()' }, set: 'toolkit' });
  await store.add({ pattern: P, kind: 'html', payload: { selector: 'h1', html: '<h1>hi</h1>', mode: 'outer' }, set: 'compact' });
  await store.describe('compact', 'Denser.');
  return store;
}

test('export -> import round-trips sets, edits in order, notes and overview; clashing names get a suffix', async () => {
  const from = await seeded();
  const file = JSON.stringify(await from.exportSets(['compact']));
  const bundle = parseBundle(file);
  assert.deepEqual(bundle.sets.map((s) => [s.name, s.overview, s.edits.map((e) => e.kind)]), [['compact', 'Denser.', ['css', 'html']]]);
  assert.equal(bundle.sets[0].edits[0].note, 'tight');
  assert.equal('id' in bundle.sets[0].edits[0], false, 'ids are local, not exported');

  const to = await seeded(); // already has a "compact"
  const done = await to.importSets(file);
  assert.deepEqual(done.map((d) => [d.from, d.name]), [['compact', 'compact (2)']]);
  const imported = (await to.page(P)).find((s) => s.name === 'compact (2)');
  assert.deepEqual([imported.enabled, imported.overview, imported.edits.map((e) => e.kind)], [true, 'Denser.', ['css', 'html']]);
  assert.equal((await to.list()).length, 5, 'existing edits untouched, 2 added');
  assert.deepEqual((await to.list()).map((e) => e.id), ['e1', 'e2', 'e3', 'e4', 'e5']);
});

test('exporting a set that does not exist errors', async () => {
  await assert.rejects((await seeded()).exportSets(['nope']), /No set named "nope"/);
});

test('parseBundle rejects files that are not ours or are malformed, with a readable reason', () => {
  const good = makeBundle([{ name: 'A' }], [{ set: 'A', seq: 1, pattern: P, kind: 'css', payload: { css: 'a{}' } }]);
  assert.equal(parseBundle(JSON.stringify(good)).sets[0].name, 'A');
  const bad = (mut) => {
    const b = structuredClone(good);
    mut(b);
    return JSON.stringify(b);
  };
  assert.throws(() => parseBundle('{oops'), /Not a JSON file/);
  assert.throws(() => parseBundle('{}'), /Not a Pagefork sets file/);
  assert.throws(() => parseBundle(bad((b) => (b.version = 2))), /Unsupported file version 2/);
  assert.throws(() => parseBundle(bad((b) => (b.sets = []))), /no sets/);
  assert.throws(() => parseBundle(bad((b) => (b.sets[0].name = ''))), /name of 1-40/);
  assert.throws(() => parseBundle(bad((b) => (b.sets[0].edits[0].kind = 'exe'))), /unknown edit kind exe/);
  assert.throws(() => parseBundle(bad((b) => (b.sets[0].edits[0].payload = { css: 1 }))), /css must be a string/);
  assert.throws(() => parseBundle(bad((b) => (b.sets[0].edits[0] = { kind: 'html', pattern: P, payload: { selector: 'h1', html: '', mode: 'x' } }))), /mode must be/);
  assert.throws(() => parseBundle(bad((b) => delete b.sets[0].edits[0].pattern)), /no URL pattern/);
});

test('previewBundle lists kinds and sites, and renames clashes inside the file too', () => {
  const b = makeBundle([{ name: 'A' }, { name: 'B' }], [
    { set: 'A', seq: 1, pattern: P, kind: 'js', payload: { code: '1' } },
    { set: 'B', seq: 2, pattern: 'https://b.com/*', kind: 'css', payload: { css: 'b{}' } },
  ]);
  b.sets[1].name = 'A'; // two sets called A in one file
  const plan = previewBundle(b, new Set(['A']));
  assert.deepEqual(plan.map((p) => [p.name, p.kinds.js, p.sites]), [['A (2)', 1, [P]], ['A (3)', 0, ['https://b.com/*']]]);
  assert.equal(freeName('x'.repeat(40), new Set(['x'.repeat(40)])), `${'x'.repeat(36)} (2)`);
});

const COMPONENT = { name: 'btn', match: { selector: '#app > li > button' }, level: 'restyle', css: '[data-pagefork-c="btn"]{color:red}' };

test('a bundle with a component edit round-trips with the payload intact; an old bundle still imports', async () => {
  const a = createEditStore(mem());
  await a.add({ pattern: P, kind: 'component', payload: COMPONENT, set: 'S', note: 'buttons' });
  const text = JSON.stringify(await a.exportSets(['S']));
  const b = createEditStore(mem());
  const [plan] = await b.importSets(text);
  assert.equal(plan.kinds.component, 1);
  const [e] = await b.list();
  assert.deepEqual([e.kind, e.payload, e.note], ['component', COMPONENT, 'buttons']);
  const old = { format: 'live-edit-bridge/sets', version: 1, exportedAt: 'x', sets: [{ name: 'Old', edits: [{ pattern: P, kind: 'css', payload: { css: 'a{}' } }] }] };
  assert.deepEqual((await b.importSets(JSON.stringify(old)))[0].kinds, { css: 1, html: 0, js: 0, component: 0 });
});

test('checkPayload: component needs a plain name, a selector, level restyle and css; html checks are unchanged', () => {
  const ok = (p) => checkPayload('component', p);
  assert.equal(ok(COMPONENT), null);
  assert.equal(ok({ ...COMPONENT, template: '<b/>', variants: {} }), null); // room for later levels
  assert.match(ok({ ...COMPONENT, name: 'a"b' }), /name/);
  assert.match(ok({ ...COMPONENT, name: 'a b' }), /name/);
  assert.match(ok({ ...COMPONENT, match: {} }), /selector/);
  assert.match(ok({ ...COMPONENT, level: 'replace' }), /level must be restyle/);
  assert.match(ok({ ...COMPONENT, css: '' }), /css/);
  assert.match(checkPayload('html', { selector: 'p' }), /html needs/);
  assert.equal(checkPayload('html', { selector: 'p', html: '<p/>' }), null);
});
