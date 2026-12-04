import { test } from 'node:test';
import assert from 'node:assert/strict';
import { urlMatches, defaultPattern, patternCovers } from '../extension/lib/match.js';

test('glob matches and respects host boundaries', () => {
  assert.equal(urlMatches('https://github.com/*/issues*', 'https://github.com/a/b/issues?q=1'), true);
  assert.equal(urlMatches('https://github.com/*/issues*', 'https://gitlab.com/a/issues'), false);
});

test('regex metacharacters are literal', () => {
  assert.equal(urlMatches('https://a.com/x', 'https://aXcom/x'), false);
  assert.equal(urlMatches('https://a.com/c++', 'https://a.com/c++'), true);
  assert.equal(urlMatches('https://a.com/c++', 'https://a.com/cccc'), false);
  assert.equal(urlMatches('https://a.com/f(x)', 'https://a.com/f(x)'), true);
  assert.equal(urlMatches('https://a.com/f(x)', 'https://a.com/fx'), false);
  assert.equal(urlMatches('https://a.com/p?q=1', 'https://a.com/p?q=1'), true);
  assert.equal(urlMatches('https://a.com/p?q=1', 'https://a.com/pq=1'), false);
});

test('pattern without ? matches a URL with a query string; with ? it does not', () => {
  assert.equal(urlMatches('https://a.com/p', 'https://a.com/p?x=1'), true);
  assert.equal(urlMatches('https://a.com/p?x=2', 'https://a.com/p?x=1'), false);
});

test('hash is ignored', () => {
  assert.equal(urlMatches('https://a.com/p', 'https://a.com/p#frag'), true);
  assert.equal(urlMatches('https://a.com/p#frag', 'https://a.com/p'), false);
});

test('empty pattern matches nothing', () => {
  assert.equal(urlMatches('', 'https://a.com/'), false);
});

test('U+00A0 and %20 are distinct', () => {
  const nbsp = 'https://a.com/a b';
  const enc = 'https://a.com/a%20b';
  assert.equal(urlMatches(nbsp, nbsp), true);
  assert.equal(urlMatches(nbsp, enc), false);
  assert.equal(urlMatches(enc, enc), true);
  assert.equal(urlMatches(enc, nbsp), false);
  assert.equal(urlMatches('https://a.com/a b', enc), false);
});

test('defaultPattern is origin + path', () => {
  assert.equal(defaultPattern('https://a.com/p/q?x=1#h'), 'https://a.com/p/q');
});

test('patternCovers: equality, glob, star', () => {
  assert.equal(patternCovers('*', 'https://a.com/x'), true);
  assert.equal(patternCovers('https://a.com/*', 'https://a.com/x'), true);
  assert.equal(patternCovers('https://a.com/*', 'https://b.com/x'), false);
  assert.equal(patternCovers('https://a.com/x', 'https://a.com/x'), true);
});

test('* in the host matches subdomains, not the bare domain', () => {
  assert.equal(urlMatches('https://*.example.com/*', 'https://docs.example.com/a'), true);
  assert.equal(urlMatches('https://*.example.com/*', 'https://example.com/a'), false);
  assert.equal(urlMatches('https://*example.com/*', 'https://example.com/a'), true);
  assert.equal(urlMatches('https://*.example.com/*', 'https://evil.com/?x=.example.com/'), false);
  assert.equal(urlMatches('*://*.example.com/*', 'https://evil.com/?x=.example.com/'), false);
  assert.equal(urlMatches('*://*.example.com/*', 'http://a.example.com/x'), true);
});
