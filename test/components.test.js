// The component runtime engine, in Chromium headless shell (never full Chrome). It is loaded only through
// page.evaluate(pageforkComponents, msg): the same toString serialisation chrome.scripting uses, so a
// reference to module scope inside the engine fails here. Needs no extension.
// Browser: PAGEFORK_HEADLESS_SHELL, else the newest ~/.cache/ms-playwright/chromium_headless_shell-*.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { pageforkComponents } from '../extension/components.js';

function findShell() {
  if (process.env.PAGEFORK_HEADLESS_SHELL) return process.env.PAGEFORK_HEADLESS_SHELL;
  const root = join(process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'));
  if (!existsSync(root)) return null;
  const dirs = readdirSync(root).filter((d) => d.startsWith('chromium_headless_shell-')).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  for (const d of dirs) {
    for (const sub of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell']) {
      if (existsSync(join(root, d, sub))) return join(root, d, sub);
    }
  }
  return null;
}

const shell = findShell();
const skip = shell ? false : 'no Chromium headless shell found: set PAGEFORK_HEADLESS_SHELL to its executable';
const FIXTURE = readFileSync(new URL('./fixtures/components.html', import.meta.url), 'utf8');
const SSR = `<!doctype html><ul id="app">${'<li><button class="x">Buy</button></li>'.repeat(1000)}</ul><style>[data-pagefork-c="btn"]{color:rgb(255,0,0)}</style>`;
const BTN = { id: 'e1', name: 'btn', selector: '#app > li > button' };

let browser;
before(async () => {
  if (shell) browser = await chromium.launch({ executablePath: shell });
});
after(() => browser?.close());

async function open(t, html = FIXTURE) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('http://fixture.test/**', (r) => r.fulfill({ contentType: 'text/html', body: html }));
  await page.goto('http://fixture.test/');
  const api = {
    page,
    run: (msg) => page.evaluate(pageforkComponents, msg),
    frames: (n = 2) => page.evaluate(async (k) => { for (let i = 0; i < k; i++) await new Promise((r) => requestAnimationFrame(r)); }, n),
    marked: () => page.evaluate(() => window.marked()),
    passes: () => page.evaluate(() => globalThis.__pageforkComponents?.passes ?? -1),
  };
  return api;
}

test('R1: sync marks exactly the matches at once: 0, 1 and 1000', { skip }, async (t) => {
  const p = await open(t);
  for (const [selector, n] of [['#app > li > nothing', 0], ['#app > li:first-child > button', 1], ['#app > li > button', 1000]]) {
    const r = await p.page.evaluate(([fn, msg]) => { const out = globalThis.eval(`(${fn})`)(msg); return [out.count, window.marked()]; }, [pageforkComponents.toString(), { sync: [{ id: 'e1', name: 'btn', selector }] }]);
    assert.deepEqual(r, [n, n], selector); // same task as the call: no frame wait
  }
  assert.equal(await p.page.evaluate(() => window.red()), 1000);
});

test('R2: marks survive removal and re-insertion, innerHTML replacement, appended nodes and attribute churn', { skip }, async (t) => {
  const p = await open(t);
  await p.run({ sync: [BTN] });
  await p.page.evaluate(() => { const li = document.querySelector('#app > li'); const next = li.nextSibling; li.remove(); next.before(li); });
  await p.frames();
  assert.equal(await p.marked(), 1000);
  await p.page.evaluate(() => window.render(1000));
  await p.frames();
  assert.deepEqual([await p.marked(), await p.page.evaluate(() => window.red())], [1000, 1000]);
  await p.page.evaluate(() => document.getElementById('app').insertAdjacentHTML('beforeend', '<li><button>New</button></li>'));
  await p.frames();
  assert.equal(await p.marked(), 1001);
  // churn: the page strips the mark; a match stops matching; matches again
  await p.page.evaluate(() => document.querySelector('#app > li > button').removeAttribute('data-pagefork-c'));
  await p.frames();
  assert.equal(await p.marked(), 1001);
  await p.page.evaluate(() => { const b = document.querySelector('#app > li > button'); b.parentElement.id = 'gone'; b.parentElement.setAttribute('hidden', ''); document.getElementById('app').dataset.x = '1'; });
  await p.run({ sync: [{ ...BTN, selector: '#app > li:not([hidden]) > button' }] });
  assert.equal(await p.marked(), 1000);
  await p.page.evaluate(() => document.querySelector('#gone').removeAttribute('hidden'));
  await p.frames();
  assert.equal(await p.marked(), 1001);
});

test('R2: matches that appear later are marked, even when the count started at 0', { skip }, async (t) => {
  const p = await open(t);
  await p.page.evaluate(() => (document.getElementById('app').innerHTML = ''));
  assert.equal((await p.run({ sync: [BTN] })).count, 0);
  await p.page.evaluate(() => window.render(3));
  await p.frames();
  assert.equal(await p.marked(), 3);
});

test('R2: batching: 10 synchronous re-renders are one pass, idle is zero, a page stripping the mark every frame cannot loop', { skip }, async (t) => {
  const p = await open(t);
  await p.run({ sync: [BTN] });
  await p.frames(3);
  const base = await p.passes();
  await p.page.evaluate(() => { for (let i = 0; i < 10; i++) window.render(1000); });
  await p.frames(3);
  assert.equal((await p.passes()) - base, 1);
  assert.equal(await p.marked(), 1000);
  const settled = await p.passes();
  await p.page.waitForTimeout(500);
  assert.equal(await p.passes(), settled, 'idle: no passes');
  const r = await p.page.evaluate(async () => {
    const S = globalThis.__pageforkComponents;
    const before = S.passes;
    let frames = 0;
    const end = performance.now() + 1000;
    await new Promise((done) => {
      const tick = () => {
        document.querySelector('#app > li > button').removeAttribute('data-pagefork-c'); // the page fights the mark
        frames += 1;
        performance.now() < end ? requestAnimationFrame(tick) : done();
      };
      tick();
    });
    return { frames, passes: S.passes - before };
  });
  assert.ok(r.passes <= r.frames + 1, `passes ${r.passes} <= frames ${r.frames}`);
  await p.frames(3);
  assert.equal(await p.marked(), 1000);
});

test('R2: 1000 matches re-rendered 10 times finish within 1 s (measured number is printed)', { skip }, async (t) => {
  const p = await open(t);
  await p.run({ sync: [BTN] });
  const ms = await p.page.evaluate(async () => {
    const start = performance.now();
    for (let i = 0; i < 10; i++) {
      window.render(1000);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      if (window.marked() !== 1000) throw new Error(`round ${i}: ${window.marked()} marked`);
    }
    return performance.now() - start;
  });
  console.log(`# 10 x 1000 re-renders: ${ms.toFixed(0)} ms`);
  assert.ok(ms < 1000, `${ms} ms`);
});

test('R3 order: installed at document start it marks after load, and a sync at DOMContentLoaded marks at once', { skip }, async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('http://fixture.test/**', (r) => r.fulfill({ contentType: 'text/html', body: SSR }));
  await page.addInitScript(`(${pageforkComponents})(${JSON.stringify({ sync: [BTN] })})`);
  await page.goto('http://fixture.test/', { waitUntil: 'load' });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-pagefork-c]').length), 1000);
  assert.equal(await page.evaluate(() => window.red = [...document.querySelectorAll('button')].filter((b) => getComputedStyle(b).color === 'rgb(255, 0, 0)').length), 1000);
  const sync = await page.evaluate(([fn, msg]) => { document.querySelectorAll('[data-pagefork-c]').forEach((e) => e.removeAttribute('data-pagefork-c')); globalThis.eval(`(${fn})`)(msg); return document.querySelectorAll('[data-pagefork-c]').length; }, [pageforkComponents.toString(), { sync: [BTN] }]);
  assert.equal(sync, 1000);
});

test('failure: check reports a bad selector; a bad rule does not stop a good one', { skip }, async (t) => {
  const p = await open(t);
  const c = await p.run({ check: '#app >>> x' });
  assert.equal(typeof c.error, 'string');
  assert.ok(c.error.length > 0);
  assert.equal((await p.run({ check: '#app > li' })).count, 1000);
  const r = await p.run({ sync: [{ id: 'e1', name: 'bad', selector: '#app >>> x' }, BTN] });
  assert.equal(r.count, 1000);
  assert.equal(await p.marked(), 1000);
});

test('teardown: sync [] removes every mark and stops observing; sync again re-marks without a reload; live rules survive a sync', { skip }, async (t) => {
  const p = await open(t);
  await p.run({ sync: [BTN] });
  await p.page.evaluate(() => document.body.setAttribute('data-pagefork-c', 'stray')); // owned by no rule
  await p.run({ sync: [BTN] });
  assert.equal(await p.page.evaluate(() => document.body.hasAttribute('data-pagefork-c')), false);
  assert.equal((await p.run({ sync: [] })).count, 0);
  assert.equal(await p.marked(), 0);
  assert.equal(await p.passes(), -1, 'state dropped');
  await p.page.evaluate(() => window.render(5));
  await p.frames(3);
  assert.equal(await p.marked(), 0, 'no observer left');
  assert.equal((await p.run({ sync: [BTN] })).count, 5);
  await p.run({ live: { name: 'live', selector: '#app' } });
  assert.equal((await p.run({ sync: [] })).count, 1, 'the live rule stays');
  assert.equal(await p.page.evaluate(() => document.getElementById('app').getAttribute('data-pagefork-c')), 'live');
});

test('R2: a page mutation made synchronously in response to a mark is not lost (custom element appends a matching sibling)', { skip }, async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('http://fixture.test/**', (r) => r.fulfill({ contentType: 'text/html', body: '<main id="m"></main>' }));
  await page.goto('http://fixture.test/');
  await page.evaluate(() => {
    customElements.define('x-card', class extends HTMLElement {
      static observedAttributes = ['data-pagefork-c'];
      attributeChangedCallback(name, old, now) {
        if (now && !this.dataset.spawned) {
          const s = document.createElement('div');
          s.dataset.spawned = '1';
          this.after(s);
        }
      }
    });
  });
  await page.evaluate(pageforkComponents, { sync: [{ id: 'e1', name: 'card', selector: 'main > *' }] });
  await page.evaluate(() => document.getElementById('m').append(document.createElement('x-card')));
  await page.evaluate(async () => { for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r)); });
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('main > *')].map((e) => e.getAttribute('data-pagefork-c'))), ['card', 'card']);
});

test('set editor: a component row opens with its selector and saves unchanged (real editor.js, stubbed chrome.runtime)', { skip }, async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const ext = (f) => readFileSync(new URL(`../extension/${f}`, import.meta.url), 'utf8');
  await page.route('http://editor.test/**', (r) => {
    const f = new URL(r.request().url()).pathname.slice(1).split('?')[0];
    r.fulfill({ contentType: f.endsWith('.js') ? 'text/javascript' : 'text/html', body: ext(f) });
  });
  const payload = { name: 'btn', match: { selector: 'button' }, level: 'restyle', css: '[data-pagefork-c="btn"]{color:red}' };
  await page.addInitScript((edit) => {
    window.sent = [];
    window.chrome = { runtime: { sendMessage: async (m) => (window.sent.push(m), m.type === 'setEdits' ? { ok: true, result: { edits: [edit], overview: '' } } : { ok: true, result: { needReload: 0 } }) } };
  }, { id: 'e1', kind: 'component', pattern: 'https://a.com/*', payload });
  await page.goto('http://editor.test/editor.html?set=S');
  await page.waitForSelector('.edit');
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('.edit input')].map((i) => i.value)[2]), 'button');
  await page.click('#save');
  await page.waitForFunction(() => document.getElementById('status').textContent === 'Saved.');
  const saved = await page.evaluate(() => window.sent.find((m) => m.type === 'saveSet'));
  assert.deepEqual(saved.edits[0].payload, payload);
});
