// The set editor page in Chromium headless shell (never full Chrome), chrome.runtime stubbed at the boundary.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

function findShell() {
  if (process.env.PAGEFORK_HEADLESS_SHELL) return process.env.PAGEFORK_HEADLESS_SHELL;
  const root = join(process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'));
  if (!existsSync(root)) return null;
  const dirs = readdirSync(root).filter((d) => d.startsWith('chromium_headless_shell-')).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  for (const d of dirs) for (const sub of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell']) if (existsSync(join(root, d, sub))) return join(root, d, sub);
  return null;
}
const shell = findShell();
const skip = shell ? false : 'no Chromium headless shell found: set PAGEFORK_HEADLESS_SHELL to its executable';
const EXT = new URL('../extension/', import.meta.url).pathname;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript' };
let browser;
before(async () => {
  if (shell) browser = await chromium.launch({ executablePath: shell });
});
after(() => browser?.close());

const P = 'https://a.com/*';
const EDITS = [
  { id: 'e1', kind: 'tokens', pattern: P, payload: { tokens: { '--a': 'red', '--b': '1px' } } },
  { id: 'e2', kind: 'css', pattern: P, payload: { css: 'a{}' } },
  { id: 'e3', kind: 'js', pattern: P, payload: { code: 'x()' } },
  { id: 'e4', kind: 'html', pattern: P, payload: { selector: '#x', html: '<i></i>', mode: 'outer' } },
  { id: 'e5', kind: 'component', pattern: P, payload: { name: 'btn', match: { selector: 'b' }, level: 'restyle', css: 'b{}' } },
];

async function open(t, saveError) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('http://panel.test/**', (r) => {
    const path = join(EXT, new URL(r.request().url()).pathname);
    return existsSync(path) ? r.fulfill({ contentType: TYPES[extname(path)] ?? 'text/plain', body: readFileSync(path) }) : r.fulfill({ status: 404, body: '' });
  });
  await page.addInitScript(([edits, err]) => {
    window.__sent = [];
    window.chrome = {
      runtime: {
        sendMessage: async (m) => {
          window.__sent.push(m);
          if (m.type === 'setEdits') return { ok: true, result: { edits, overview: '' } };
          if (m.type === 'versions') return { ok: true, result: [{ v: 1, at: '2026-12-17T07:00:00Z', label: 'Added css edit', edits: 1 }, { v: 2, at: '2026-12-17T07:05:00Z', label: 'Saved in editor', edits: 2 }] };
          if (m.type === 'restoreVersion') return { ok: true, result: { needReload: 0 } };
          if (m.type === 'saveSet') return err ? { ok: false, error: err } : { ok: true, result: { needReload: 0 } };
          return { ok: false, error: 'unexpected' };
        },
      },
    };
  }, [EDITS, saveError]);
  await page.goto('http://panel.test/editor.html?set=S');
  await page.waitForSelector('.edit');
  return page;
}
const saves = (page) => page.evaluate(() => window.__sent.filter((m) => m.type === 'saveSet'));

test('a tokens row shows pretty JSON; editing it sends the new payload; other rows save as before', { skip }, async (t) => {
  const page = await open(t);
  const ta = page.locator('.edit').first().locator('textarea.code');
  assert.equal(await ta.inputValue(), JSON.stringify({ '--a': 'red', '--b': '1px' }, null, 2));
  assert.equal(await page.locator('.edit').first().locator('label', { hasText: 'Tokens (JSON)' }).count(), 1);
  await ta.fill('{"--a":"blue"}');
  await page.click('#save');
  await page.waitForFunction(() => document.getElementById('status').textContent === 'Saved.');
  const [m] = await saves(page);
  assert.deepEqual(m.edits.map((e) => [e.id, e.kind, e.payload]), [
    ['e1', 'tokens', { tokens: { '--a': 'blue' } }],
    ['e2', 'css', { css: 'a{}' }],
    ['e3', 'js', { code: 'x()' }],
    ['e4', 'html', { selector: '#x', html: '<i></i>', mode: 'outer' }],
    ['e5', 'component', EDITS[4].payload],
  ]);
});

test('invalid JSON shows an error and sends no saveSet; a server error is shown as is', { skip }, async (t) => {
  const bad = await open(t);
  await bad.locator('.edit').first().locator('textarea.code').fill('{nope');
  await bad.click('#save');
  await bad.waitForFunction(() => document.getElementById('status').classList.contains('error'));
  assert.match(await bad.locator('#status').textContent(), /Edit 1: tokens must be a JSON object/);
  assert.equal((await saves(bad)).length, 0);
  const server = await open(t, 'Edit 1: token --a: value has an unclosed string');
  await server.click('#save');
  await server.waitForFunction(() => document.getElementById('status').classList.contains('error'));
  assert.equal(await server.locator('#status').textContent(), 'Edit 1: token --a: value has an unclosed string');
});

test('an edit with a frame shows it in the Frame field and Save returns it; an empty Frame field drops the key; edits without one round-trip with no frame key', { skip }, async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('http://panel.test/**', (r) => {
    const path = join(EXT, new URL(r.request().url()).pathname);
    return existsSync(path) ? r.fulfill({ contentType: TYPES[extname(path)] ?? 'text/plain', body: readFileSync(path) }) : r.fulfill({ status: 404, body: '' });
  });
  const edits = [
    { id: 'f1', kind: 'css', pattern: P, frame: 'https://pay.test/*', payload: { css: 'a{}' } },
    { id: 'f2', kind: 'css', pattern: P, frame: 'https://pay.test/*', payload: { css: 'b{}' } },
    { id: 'f3', kind: 'js', pattern: P, payload: { code: 'x()' } },
  ];
  await page.addInitScript((e) => {
    window.__sent = [];
    window.chrome = { runtime: { sendMessage: async (m) => (window.__sent.push(m), m.type === 'setEdits' ? { ok: true, result: { edits: e, overview: '' } } : { ok: true, result: { needReload: 0 } }) } };
  }, edits);
  await page.goto('http://panel.test/editor.html?set=S');
  await page.waitForSelector('.edit');
  assert.equal(await page.locator('.edit').nth(0).locator('label', { hasText: 'Frame' }).count(), 1);
  assert.equal(await page.locator('.edit').nth(0).locator('input[placeholder*="iframe"]').inputValue(), 'https://pay.test/*');
  await page.locator('.edit').nth(1).locator('input[placeholder*="iframe"]').fill('');
  await page.click('#save');
  await page.waitForFunction(() => document.getElementById('status').textContent === 'Saved.');
  const [m] = await saves(page);
  assert.deepEqual(m.edits.map((x) => [x.id, 'frame' in x ? x.frame : '(none)']), [['f1', 'https://pay.test/*'], ['f2', '(none)'], ['f3', '(none)']]);
});

test('an 8193-character Frame is refused in the editor with the shared message and sends no saveSet; 8192 is sent', { skip }, async (t) => {
  const page = await open(t);
  const frame = page.locator('.edit').nth(1).locator('input[placeholder*="iframe"]');
  await frame.fill(`https://pay.test/${'x'.repeat(8192 - 17 + 1)}`);
  await page.click('#save');
  await page.waitForFunction(() => document.getElementById('status').classList.contains('error'));
  assert.equal(await page.locator('#status').textContent(), 'Edit 2: The frame pattern must be 1-8192 characters');
  assert.equal((await saves(page)).length, 0);
  await frame.fill(`https://pay.test/${'x'.repeat(8192 - 17)}`);
  await page.click('#save');
  await page.waitForFunction(() => window.__sent.some((m) => m.type === 'saveSet'));
  assert.equal((await saves(page))[0].edits[1].frame.length, 8192);
});

test('history lists versions newest first; only older ones restore, and restoring reloads the set', { skip }, async (t) => {
  const page = await open(t);
  const rows = await page.locator('#versions li').allInnerTexts();
  assert.match(rows[0], /v2 · Saved in editor · 2 edits[\s\S]*Current/);
  assert.match(rows[1], /v1 · Added css edit · 1 edit\b/);
  assert.equal(await page.locator('#versions li button').count(), 1);
  await page.locator('#versions li button').click();
  await page.waitForFunction(() => document.getElementById('status').textContent.startsWith('Restored version 1'));
  assert.deepEqual(await page.evaluate(() => window.__sent.filter((m) => m.type === 'restoreVersion')), [{ type: 'restoreVersion', set: 'S', v: 1 }]);
});
