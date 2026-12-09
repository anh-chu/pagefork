import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { checkTokens, tokensCss } from '../extension/lib/tokens.js';

const BS = String.fromCharCode(92); // backslash, by code point U+005C

test('checkTokens names', () => {
  assert.equal(checkTokens({ '--a': 'x' }), null);
  assert.equal(checkTokens({ ['--' + 'a'.repeat(60)]: 'x' }), null);
  for (const n of ['--', '-a', '--' + 'a'.repeat(61), '--a.b', '--a b', '--é']) assert.match(checkTokens({ [n]: 'x' }), /token name/, n);
  assert.ok(checkTokens({}));
  assert.ok(checkTokens([]));
  assert.ok(checkTokens(null));
});

test('checkTokens values', () => {
  for (const v of ['', '   ', 'a;b', 'a{', 'a}', '<b', 'a\u000ab', 'a\u000d', 'a\u000c', 'calc(1px', ')(', '(]', 'a]', '"abc', "'abc", 'a/*b', `a${BS}b`]) {
    assert.ok(checkTokens({ '--x': v }), JSON.stringify(v));
  }
  assert.match(checkTokens({ '--x': '"abc' }), /token --x: value has an unclosed string/);
  for (const v of ['calc(1px + (2px))', '"Inter", sans-serif', 'url("a(b).png")', 'rgb(0 0 0 / 50%)', 'red !important', 'x']) assert.equal(checkTokens({ '--x': v }), null, v);
});

test('tokensCss: gated, plain, escaped, deterministic', () => {
  assert.equal(tokensCss({ '--a': 'red', '--b': '1px' }, 'brand'), 'html[data-pagefork-sets~="brand"]{--a:red !important;--b:1px !important}');
  for (const set of [null, 'a b', 'a\u0009b', 'a\u000ab', 'a\u000cb', 'a\u000db']) assert.equal(tokensCss({ '--a': 'red' }, set), 'html{--a:red !important}');
  assert.equal(tokensCss({ '--a': 'r' }, `a"b${BS}c`), `html[data-pagefork-sets~="a${BS}"b${BS}${BS}c"]{--a:r !important}`);
  assert.equal(tokensCss({ '--a': 'r' }, 'x\u0001'), `html[data-pagefork-sets~="x${BS}1 "]{--a:r !important}`);
  assert.equal(tokensCss({ '--a': 'red !important' }, 'x'), 'html[data-pagefork-sets~="x"]{--a:red !important}');
  assert.equal(tokensCss({ '--a': 'r' }, 'x'), tokensCss({ '--a': 'r' }, 'x'));
});

function findShell() {
  if (process.env.PAGEFORK_HEADLESS_SHELL) return process.env.PAGEFORK_HEADLESS_SHELL;
  const root = join(process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'));
  if (!existsSync(root)) return null;
  const dirs = readdirSync(root).filter((d) => d.startsWith('chromium_headless_shell-')).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  for (const d of dirs) for (const sub of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell']) if (existsSync(join(root, d, sub))) return join(root, d, sub);
  return null;
}
const shell = findShell();
const skip = shell ? false : 'no Chromium headless shell found';
let browser;
before(async () => {
  if (shell) browser = await chromium.launch({ executablePath: shell });
});
after(() => browser?.close());

async function color(t, sheets, sets) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html><style>:root{--brand:red}[data-pagefork-c=x]{color:var(--brand)}</style>${sheets.map((s) => `<style>${s}</style>`).join('')}<p data-pagefork-c="x">hi</p>`);
  const read = () => page.evaluate(() => getComputedStyle(document.querySelector('p')).color);
  const set = (v) => page.evaluate((x) => document.documentElement.setAttribute('data-pagefork-sets', x), v);
  return { read, set };
}

test('tokens beat :root, follow the set attribute, and later wins per name', { skip }, async (t) => {
  const BLUE = 'rgb(0, 0, 255)';
  const gated = await color(t, [tokensCss({ '--brand': 'blue' }, 'brand')]);
  await gated.set('brand');
  assert.equal(await gated.read(), BLUE);
  await gated.set('other');
  assert.equal(await gated.read(), 'rgb(255, 0, 0)');
  const plain = await color(t, [tokensCss({ '--brand': 'blue' }, null)]);
  assert.equal(await plain.read(), BLUE); // beats :root{--brand:red}
  const both = await color(t, [tokensCss({ '--brand': 'blue' }, 'brand'), tokensCss({ '--brand': 'lime' }, null)]);
  await both.set('brand');
  assert.equal(await both.read(), BLUE); // an unsaved call does not override a saved name in a set that is on
  const two = await color(t, [tokensCss({ '--brand': 'blue' }, 'a'), tokensCss({ '--brand': 'lime' }, 'a')]);
  await two.set('a');
  assert.equal(await two.read(), 'rgb(0, 255, 0)');
});
