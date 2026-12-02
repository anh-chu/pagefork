import { test } from 'node:test';
import assert from 'node:assert/strict';
import { badgeFor, createMarks, EDIT_COLOR } from '../extension/marks.js';

const memStorage = () => {
  const data = {};
  return { get: async (k) => ({ [k]: data[k] }), set: async (o) => void Object.assign(data, o) };
};

test('badgeFor: count with a loud colour; zero falls back to the global badge', () => {
  assert.deepEqual(badgeFor(3), { text: '✎3', color: EDIT_COLOR });
  assert.equal(badgeFor(0).text, null);
});

test('marks: saved edits plus unsaved touches set the tab badge; a new document resets the unsaved count', async () => {
  const calls = [];
  const saved = { n: 2 };
  const marks = createMarks({
    session: memStorage(),
    store: { matching: async () => Array(saved.n).fill({}) },
    action: { setBadgeText: async (o) => calls.push(o), setBadgeBackgroundColor: async () => {} },
    tabUrl: async () => 'https://a.com/',
  });
  await marks.touch(7);
  await marks.touch(7);
  assert.equal(await marks.live(7), 2);
  assert.deepEqual(calls.at(-1), { tabId: 7, text: '✎4' });
  saved.n = 0;
  await marks.reset(7, 'https://a.com/');
  assert.equal(await marks.live(7), 0);
  assert.deepEqual(calls.at(-1), { tabId: 7, text: null });
});
