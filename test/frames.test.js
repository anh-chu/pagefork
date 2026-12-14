import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickFrame, framesFor } from '../extension/lib/frames.js';

const F = (frameId, url, documentId = `d${frameId}`) => ({ frameId, url, documentId });

test('pickFrame: one match returns frameId, documentId and url', () => {
  const frames = [F(0, 'https://top.test/'), F(3, 'https://ads.test/x'), F(4, 'https://pay.test/y')];
  assert.deepEqual(pickFrame(frames, 'https://pay.test/*'), { frameId: 4, documentId: 'd4', url: 'https://pay.test/y' });
});

test('pickFrame: 0 matches lists the frames; no iframes says so', () => {
  const frames = [F(0, 'https://top.test/'), F(3, 'https://ads.test/x')];
  assert.throws(() => pickFrame(frames, 'https://nope.test/*'), (e) => /No frame in this tab matches "https:\/\/nope\.test\/\*"/.test(e.message) && e.message.includes('3 https://ads.test/x'));
  assert.throws(() => pickFrame([F(0, 'https://top.test/')], '*'), /The tab has no iframes/);
});

test('pickFrame: 2 matches gives the count and lists them', () => {
  const frames = [F(0, 'https://top.test/'), F(1, 'https://a.test/1'), F(2, 'https://a.test/2')];
  assert.throws(() => pickFrame(frames, 'https://a.test/*'), (e) => e.message.startsWith('2 frames match') && e.message.includes('1 https://a.test/1') && e.message.includes('2 https://a.test/2'));
});

test('pickFrame: the top frame never matches, even when the glob does', () => {
  const frames = [F(0, 'https://top.test/'), F(1, 'https://top.test/inner')];
  assert.deepEqual(framesFor(frames, 'https://top.test/*').map((f) => f.frameId), [1]);
  assert.throws(() => pickFrame([F(0, 'https://top.test/')], 'https://top.test/*'), /No frame/);
});

test('pickFrame: a right-to-left override in a URL is listed escaped', () => {
  const frames = [F(0, 'https://top.test/'), F(1, 'https://a.test/‮gnp.exe')];
  assert.throws(() => pickFrame(frames, 'https://zzz.test/*'), (e) => e.message.includes('\\u202e') && !e.message.includes('‮'));
});

test('pickFrame: U+00A0 matches literally and %20 does not', () => {
  const frames = [F(0, 'https://top.test/'), F(1, 'https://a.test/a b')];
  assert.equal(pickFrame(frames, 'https://a.test/a b').frameId, 1);
  assert.throws(() => pickFrame(frames, 'https://a.test/a%20b'), /No frame/);
});

test('pickFrame: 25 frames list 20 plus a count of the rest', () => {
  const frames = [F(0, 'https://top.test/'), ...Array.from({ length: 25 }, (_, i) => F(i + 1, `https://a.test/${i}`))];
  assert.throws(() => pickFrame(frames, 'https://a.test/*'), (e) => e.message.startsWith('25 frames match') && e.message.includes('…and 5 more'));
});
