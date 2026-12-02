import { test } from 'node:test';
import assert from 'node:assert/strict';
import { originPattern, noAccessMessage } from '../extension/lib/access.js';

test('originPattern: web pages by host; pages extensions cannot edit give null', () => {
  assert.equal(originPattern('https://news.ycombinator.com/item?id=1#x'), 'https://news.ycombinator.com/*');
  assert.equal(originPattern('http://localhost:3000/a'), 'http://localhost/*');
  for (const u of ['chrome://extensions/', 'file:///tmp/a.html', 'https://chromewebstore.google.com/detail/x', 'about:blank', 'not a url']) assert.equal(originPattern(u), null, u);
});

test('noAccessMessage tells the agent what the user should do, or that the page cannot be edited', () => {
  assert.match(noAccessMessage('https://a.com/p'), /a\.com yet\. Ask the user to click the Pagefork icon/);
  assert.match(noAccessMessage('chrome://settings'), /can't edit this kind of page/);
});
