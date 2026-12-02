import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveTab } from '../bridge/targeting.js';

const t = (id, url, title = `t${id}`) => ({ id, url, title });
const tabs = [t(42, 'https://a.com/'), t(7, 'https://b.com/x')];

test('integer and numeric-string are tabIds', () => {
  assert.equal(resolveTab(42, tabs).id, 42);
  assert.equal(resolveTab('42', tabs).id, 42);
  assert.throws(() => resolveTab(99, tabs), /No tab matches id 99/);
});

test('substring and glob', () => {
  assert.equal(resolveTab('b.com', tabs).id, 7);
  assert.equal(resolveTab('https://b.com/*', tabs).id, 7);
});

test('zero matches', () => {
  assert.throws(() => resolveTab('github', tabs), /No tab matches "github"/);
});

test('three matches list all three as `id url title`', () => {
  const three = [t(1, 'https://github.com/a'), t(2, 'https://github.com/b'), t(3, 'https://github.com/c')];
  assert.throws(
    () => resolveTab('github', three),
    (e) => /3 tabs match/.test(e.message) && three.every((x) => e.message.includes(`${x.id} ${x.url} ${x.title}`)),
  );
});

test('25 candidates: first 20 listed plus "and 5 more"', () => {
  const many = Array.from({ length: 25 }, (_, i) => t(i + 1, `https://github.com/${i}`));
  assert.throws(
    () => resolveTab('github', many),
    (e) => e.message.includes('…and 5 more') && e.message.includes('20 https://github.com/19') && !e.message.includes('21 https://github.com/20'),
  );
});

test('U+202E in a title is escaped', () => {
  const two = [t(1, 'https://x.com/a', 'evil‮txt'), t(2, 'https://x.com/b')];
  assert.throws(
    () => resolveTab('x.com', two),
    (e) => e.message.includes('evil\\u202etxt') && !e.message.includes('‮'),
  );
});

test('glob matches a tab whose URL has a query string and fragment', () => {
  const q = [t(42, 'https://example.com/a/edit?x=1#section'), t(7, 'https://other.com/')];
  assert.equal(resolveTab('https://example.com/*/edit', q).id, 42);
  assert.equal(resolveTab('https://example.com/a/edit?x=*', q).id, 42);
});
