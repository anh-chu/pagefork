import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLOCKED_TEXT, accessText, cacheValid, clusters, components, coverage, pageKind } from '../extension/lib/panel-view.js';

const comp = (id, name, extra = {}) => ({ id, kind: 'component', pattern: 'https://a.com/*', payload: { name, match: { selector: 'x' }, css: 'c', level: 'restyle', ...extra } });
const set = (name, edits, enabled = true) => ({ name, enabled, edits });

test('pageKind: web page with and without access, chrome://, the Web Store and file://', () => {
  assert.equal(pageKind('https://a.com/', true), 'ok');
  assert.equal(pageKind('https://a.com/', false), 'noAccess');
  for (const u of ['chrome://settings', 'https://chromewebstore.google.com/x', 'file:///x']) assert.equal(pageKind(u, true), 'blocked', u);
  assert.equal(BLOCKED_TEXT, "Chrome doesn't let extensions change this kind of page.");
  assert.equal(accessText('https://a.com/x', true), 'Pagefork needs access to edit a.com and apply your saved changes.');
});

test('components: two edits of one name in a set are one row with summed counts; one name in two sets is two rows', () => {
  const rows = components([set('s1', [comp('e1', 'btn'), comp('e2', 'btn')]), set('s2', [comp('e3', 'btn')])], { e1: 3, e2: 4, e3: 5 });
  assert.deepEqual(rows.map((r) => [r.set, r.name, r.ids, r.count]), [['s1', 'btn', ['e1', 'e2'], 7], ['s2', 'btn', ['e3'], 5]]);
});

test('components: level is the effective one with a variant; variants listed', () => {
  const p = { level: 'restyle', variant: 'big', variants: { big: { level: 'replace', template: '<b></b>' }, small: {} } };
  const [r] = components([set('s', [comp('e1', 'btn', p)])], {});
  assert.deepEqual([r.level, r.variant, r.variants], ['replace', 'big', ['big', 'small']]);
});

test('components: a held id keeps its previous count; a disabled set counts 0 and is flagged off', () => {
  const sets = [set('s', [comp('e1', 'btn')]), set('off', [comp('e2', 'btn')], false)];
  const rows = components(sets, { e1: 0, e2: 9 }, { 's\u0000btn': 6 }, ['e1']);
  assert.deepEqual(rows.map((r) => [r.count, r.enabled]), [[6, true], [0, false]]);
});

test('clusters: dropped when a saved rule has the fingerprint, when fully marked, or when no member is shown; else listed with unmarked count', () => {
  const d = (f, n = 1) => ({ id: f, name: f, fingerprint: f, count: n });
  const out = clusters([d('saved'), d('all'), d('some'), d('none'), d('fresh', 4)], { saved: { members: 5, marked: 0 }, all: { members: 5, marked: 5 }, some: { members: 10, marked: 3 }, none: { members: 0, marked: 0 }, fresh: { members: 4, marked: 0 } }, new Set(['saved']));
  assert.deepEqual(out.map((c) => [c.fingerprint, c.count]), [['some', 7], ['fresh', 4]]);
});

test('coverage: null without detection or with no instances; a disabled component is excluded', () => {
  const row = (level, count, enabled = true) => ({ level, count, enabled });
  assert.equal(coverage([row('replace', 4)], null), null);
  assert.equal(coverage([], { f: { members: 0, marked: 0 } }), null);
  assert.deepEqual(coverage([row('replace', 4), row('replace', 50, false)], { f: { members: 6, marked: 0 } }), { percent: 40, replaced: 4, reshaped: 0, restyled: 0, original: 6, covered: 4, total: 10 });
});

test('coverage: the 4/2/6/8 split exactly', () => {
  const rows = [{ level: 'replace', count: 4, enabled: true }, { level: 'reshape', count: 2, enabled: true }, { level: 'restyle', count: 6, enabled: true }];
  assert.deepEqual(coverage(rows, { f: { members: 8, marked: 0 } }), { percent: 60, replaced: 4, reshaped: 2, restyled: 6, original: 8, covered: 12, total: 20 });
});

test('cacheValid: false for another document or a missing entry', () => {
  assert.equal(cacheValid({ documentId: 'd1', clusters: [] }, 'd1'), true);
  assert.equal(cacheValid({ documentId: 'd1', clusters: [] }, 'd2'), false);
  assert.equal(cacheValid(undefined, 'd1'), false);
  assert.equal(cacheValid({ documentId: undefined, clusters: [] }, undefined), false);
});

test('components blocker 6: the variants offered are those every edit of the component has', () => {
  const two = [comp('e1', 'Card', { variants: { regular: {}, compact: {} }, variant: 'regular' }), comp('e2', 'Card', { variants: { regular: {} }, variant: 'regular' })];
  const [r] = components([set('s', two)], {});
  assert.deepEqual(r.variants, ['regular']);
});

test('coverage: one component whose edits differ in level splits its instances by each edit\'s level', () => {
  const rows = components([set('s', [comp('e1', 'Card'), comp('e2', 'Card', { level: 'replace', template: '<div></div>' })])], { e1: 1, e2: 3 });
  assert.equal(rows.length, 1);
  const c = coverage(rows, { f: { members: 0, marked: 0 } });
  assert.deepEqual([c.restyled, c.replaced], [1, 3]);
});
