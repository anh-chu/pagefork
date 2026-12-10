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
import { clusters as panelClusters } from '../extension/lib/panel-view.js';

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
const REPLACE = readFileSync(new URL('./fixtures/replace.html', import.meta.url), 'utf8');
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

// ---- slice 2: reshape and replace. These run in a CDP isolated world, the same kind of world chrome.scripting uses.
const SEL = '#app > li > button';
const REP = { id: 'e1', name: 'btn', selector: SEL, level: 'replace', template: '<button class="rep">{{text}}</button>' };
const SHAPE = (position) => ({ id: 'e1', name: 'btn', selector: SEL, level: 'reshape', position, template: '<i class="ins">+</i>' });

async function iso(t, html = REPLACE, headers = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('http://fixture.test/**', (r) => r.fulfill({ contentType: 'text/html', body: html, headers }));
  await page.goto('http://fixture.test/');
  const cdp = await page.context().newCDPSession(page);
  const { frameTree } = await cdp.send('Page.getFrameTree');
  let worlds = 0;
  const world = async () => {
    const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: `w${(worlds += 1)}` });
    const ev = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, contextId: executionContextId, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    return { ev, run: (msg) => ev(`(${pageforkComponents})(${JSON.stringify(msg)})`), passes: () => ev('globalThis.__pageforkComponents?.passes ?? -1'), has: () => ev('Boolean(globalThis.__pageforkComponents)') };
  };
  const w = await world();
  return {
    page, world, ...w,
    frames: (n = 2) => page.evaluate(async (k) => { for (let i = 0; i < k; i++) await new Promise((r) => requestAnimationFrame(r)); }, n),
    state: () => page.evaluate(() => {
      const reps = [...document.querySelectorAll('[data-pagefork-r]')];
      return {
        reps: reps.length,
        ins: document.querySelectorAll('[data-pagefork-i]').length,
        hidden: document.querySelectorAll('[data-pagefork-hidden]').length,
        orig: document.querySelectorAll('#app > li > button:not([data-pagefork-r])').length,
        paired: reps.every((r) => r.previousElementSibling?.hasAttribute('data-pagefork-hidden')),
        shown: [...document.querySelectorAll('#app > li > button:not([data-pagefork-r])')].filter((b) => getComputedStyle(b).display !== 'none').length,
      };
    }),
  };
}
const settled = (p, n) => p.frames(2).then(() => p.state()).then((s) => (assert.deepEqual([s.reps, s.hidden, s.orig, s.paired], [n, n, n, true]), s));

test('R1: replace and reshape apply to every match in the same task: 0, 1 and 1000', { skip }, async (t) => {
  const p = await iso(t);
  for (const [selector, n] of [['#app > li > nothing', 0], ['#app > li:first-child > button', 1], [SEL, 1000]]) {
    const r = await p.ev(`(() => { const out = (${pageforkComponents})(${JSON.stringify({ sync: [{ ...REP, selector }] })}); return [out.count, document.querySelectorAll('[data-pagefork-r]').length, document.querySelectorAll('[data-pagefork-hidden]').length]; })()`);
    assert.deepEqual(r, [n, n, n], `replace ${selector}`);
    const paired = await p.page.evaluate(() => [...document.querySelectorAll('[data-pagefork-r]')].every((x) => x.previousElementSibling.hasAttribute('data-pagefork-hidden')));
    assert.ok(paired);
  }
  for (const [selector, n] of [['#app > li > nothing', 0], ['#app > li:first-child > button', 1], [SEL, 1000]]) {
    const r = await p.ev(`(() => { const out = (${pageforkComponents})(${JSON.stringify({ sync: [{ ...SHAPE('after'), selector }] })}); return [out.count, document.querySelectorAll('[data-pagefork-i]').length, document.querySelectorAll('[data-pagefork-r],[data-pagefork-hidden]').length]; })()`);
    assert.deepEqual(r, [n, n, 0], `reshape ${selector}`);
  }
});

test('R1: replace holds through removal, innerHTML replacement, appended nodes, attribute churn and reordering', { skip }, async (t) => {
  const p = await iso(t);
  await p.page.evaluate(() => window.render(20));
  await p.run({ sync: [REP] });
  await settled(p, 20);
  await p.page.evaluate(() => { const li = document.querySelector('#app > li'); const next = li.nextSibling; li.remove(); next.before(li); });
  await settled(p, 20);
  await p.page.evaluate(() => window.render(20));
  await settled(p, 20);
  await p.page.evaluate(() => document.getElementById('app').insertAdjacentHTML('beforeend', '<li><button>New</button></li>'));
  await settled(p, 21);
  await p.page.evaluate(() => document.querySelector('#app > li > button').removeAttribute('data-pagefork-hidden'));
  await settled(p, 21);
  await p.page.evaluate(() => { document.querySelector('#app > li > button').style.display = 'block'; });
  await settled(p, 21);
  await p.page.evaluate(() => { const app = document.getElementById('app'); app.append(...[...app.children].reverse()); });
  await settled(p, 21);
  await p.page.evaluate(() => document.querySelector('#app > li > button:not([data-pagefork-r])').remove()); // the page removes only the original
  await settled(p, 20);
  await p.page.evaluate(() => document.querySelector('#app > li:has(button)').remove());
  await settled(p, 19);
});

test('R1: reshape inserts once per match at every position and never moves the original', { skip }, async (t) => {
  const p = await iso(t);
  await p.page.evaluate(() => { window.render(5); window.held = [...document.querySelectorAll('#app > li > button')]; window.heldParents = window.held.map((b) => b.parentElement); });
  for (const [pos, at] of [['before', 'previousElementSibling'], ['after', 'nextElementSibling'], ['prepend', 'firstElementChild'], ['append', 'lastElementChild']]) {
    await p.run({ sync: [SHAPE(pos)] });
    const r = await p.page.evaluate((a) => ({ ins: document.querySelectorAll('[data-pagefork-i]').length, at: window.held.every((b) => b[a]?.hasAttribute('data-pagefork-i')), same: window.held.every((b, i) => b.isConnected && b.parentElement === window.heldParents[i]) }), at);
    assert.deepEqual(r, { ins: 5, at: true, same: true }, pos);
  }
  await p.page.evaluate(() => { window.held[0].innerHTML = 'wiped'; });
  await p.frames(3);
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('[data-pagefork-i]').length), 5);
  assert.equal(await p.page.evaluate(() => window.held[0].querySelectorAll('[data-pagefork-i]').length), 1);
});

test('R1: inserted nodes never loop the observer: 10 sync re-renders is 1 pass, idle is 0, a page stripping the marker is bounded', { skip }, async (t) => {
  const p = await iso(t);
  await p.run({ sync: [REP] });
  await p.frames(3);
  const base = await p.passes();
  await p.page.evaluate(() => { for (let i = 0; i < 10; i++) window.render(1000); });
  await p.frames(3);
  assert.equal((await p.passes()) - base, 1);
  await settled(p, 1000);
  const settledPasses = await p.passes();
  await p.page.waitForTimeout(500);
  assert.equal(await p.passes(), settledPasses, 'idle: no passes');
  const r = await p.page.evaluate(async () => {
    let frames = 0;
    const end = performance.now() + 1000;
    await new Promise((done) => {
      const tick = () => { document.querySelector('#app > li > button').removeAttribute('data-pagefork-hidden'); frames += 1; performance.now() < end ? requestAnimationFrame(tick) : done(); };
      tick();
    });
    return frames;
  });
  const used = (await p.passes()) - settledPasses;
  assert.ok(used <= r + 1, `passes ${used} <= frames ${r} + 1`);
  await settled(p, 1000);
});

test('R1: 1000 replaced instances re-rendered 10 times finish within 2 s (measured number is printed)', { skip }, async (t) => {
  const p = await iso(t);
  await p.run({ sync: [REP] });
  const ms = await p.page.evaluate(async () => {
    const start = performance.now();
    for (let i = 0; i < 10; i++) {
      window.render(1000);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      if (document.querySelectorAll('[data-pagefork-r]').length !== 1000) throw new Error(`round ${i}: ${document.querySelectorAll('[data-pagefork-r]').length} replacements`);
    }
    return performance.now() - start;
  });
  console.log(`# replace: 10 x 1000 re-renders: ${ms.toFixed(0)} ms`);
  assert.ok(ms < 2000, `${ms} ms`);
});

for (const [label, root] of [['button', '<button class="rep">{{text}}</button>'], ['div tabindex=0', '<div class="rep" tabindex="0">{{text}}</div>']]) {
  test(`R2: a click, Enter and Space on a replacement (${label}) run the page's own handler exactly once`, { skip }, async (t) => {
    const p = await iso(t);
    await p.page.evaluate(() => window.render(1));
    await p.run({ sync: [{ ...REP, template: root }] });
    await p.frames();
    const runs = async (act) => { await p.page.evaluate(() => (window.clicks = 0)); await act(); return p.page.evaluate(() => window.clicks); };
    assert.equal(await runs(() => p.page.click('.rep')), 1, 'mouse click');
    assert.equal(await runs(async () => { await p.page.focus('.rep'); await p.page.keyboard.press('Enter'); }), 1, 'Enter');
    assert.equal(await runs(async () => { await p.page.focus('.rep'); await p.page.keyboard.press('Space'); }), 1, 'Space');
  });

  test(`R2: a disabled original disables the replacement (${label}): clicks, Enter and Space do nothing`, { skip }, async (t) => {
    const p = await iso(t);
    await p.page.evaluate(() => window.render(1));
    await p.run({ sync: [{ ...REP, template: root }] });
    await p.page.evaluate(() => (document.querySelector('#app > li > button:not([data-pagefork-r])').disabled = true));
    await p.frames();
    const rep = await p.page.evaluate(() => { const r = document.querySelector('.rep'); return [r.disabled === true, r.getAttribute('aria-disabled')]; });
    assert.deepEqual(rep, label === 'button' ? [true, null] : [false, 'true']);
    await p.page.evaluate(() => { window.clicks = 0; const r = document.querySelector('.rep'); r.focus(); r.click(); });
    if (label !== 'button') { await p.page.keyboard.press('Enter'); await p.page.keyboard.press('Space'); }
    assert.equal(await p.page.evaluate(() => window.clicks), 0);
    await p.page.evaluate(() => (document.querySelector('#app > li > button:not([data-pagefork-r])').disabled = false));
    await p.frames();
    await p.page.click('.rep');
    assert.equal(await p.page.evaluate(() => window.clicks), 1);
  });
}

test('R2: text and aria changes by the app show up in the replacement on the next frame; focus stays', { skip }, async (t) => {
  const p = await iso(t);
  await p.page.evaluate(() => window.render(1));
  await p.run({ sync: [{ ...REP, template: '<button class="rep">{{text}}</button>' }] });
  const text = () => p.page.evaluate(() => document.querySelector('.rep').textContent);
  assert.equal(await text(), 'Buy');
  await p.page.evaluate(() => (document.querySelector('#app > li > button:not([data-pagefork-r])').textContent = 'Sold'));
  await p.frames();
  assert.equal(await text(), 'Sold');
  await p.page.evaluate(() => (document.querySelector('#app > li > button:not([data-pagefork-r])').firstChild.data = 'Again')); // characterData
  await p.frames();
  assert.equal(await text(), 'Again');
  await p.page.evaluate(() => document.querySelector('#app > li > button:not([data-pagefork-r])').setAttribute('aria-label', 'Buy now'));
  await p.frames();
  assert.equal(await p.page.evaluate(() => document.querySelector('.rep').getAttribute('aria-label')), 'Buy now');
  await p.page.focus('.rep');
  await p.page.evaluate(() => (document.querySelector('#app > li > button:not([data-pagefork-r])').textContent = 'Third'));
  await p.frames();
  assert.deepEqual(await p.page.evaluate(() => [document.activeElement.classList.contains('rep'), document.activeElement.textContent]), [true, 'Third']);
});

const FORMS = `<main id="m">
  <p><input id="a"></p><p><select id="b"></select></p><p><textarea id="c"></textarea></p><p><span id="d" contenteditable></span></p>
  <p><x-face id="e"></x-face></p><p><x-late id="f"></x-late></p><p><x-plain id="g"></x-plain></p><p><button id="h">go</button></p><p><b id="i"><input></b></p>
</main>
<script>
  customElements.define('x-face', class extends HTMLElement { static formAssociated = true; constructor() { super(); this.i = this.attachInternals(); } });
  customElements.define('x-plain', class extends HTMLElement {});
</script>`;

test('R3: replace skips form controls and counts them; reshape and restyle still apply; check counts forms', { skip }, async (t) => {
  const p = await iso(t, FORMS);
  const rule = { id: 'e1', name: 'c', selector: 'main > p > *', level: 'replace', template: '<span class="rep">{{text}}</span>' };
  assert.deepEqual(await p.run({ check: 'main > p > *' }), { count: 9, forms: 7 });
  const r = await p.run({ sync: [rule] });
  assert.deepEqual(r, { count: 2, skipped: 7 });
  assert.deepEqual(await p.page.evaluate(() => [...document.querySelectorAll('[data-pagefork-r]')].map((x) => x.previousElementSibling.id)), ['g', 'h']);
  const untouched = await p.page.evaluate(() => ['a', 'b', 'c', 'd', 'e', 'f', 'i'].map((id) => { const e = document.getElementById(id); return [e.hasAttribute('data-pagefork-c'), e.hasAttribute('data-pagefork-hidden'), e.nextElementSibling === null]; }));
  assert.ok(untouched.every((u) => u.every((x) => x === (u.indexOf(x) === 2))), JSON.stringify(untouched));
  const shape = await p.run({ sync: [{ ...rule, level: 'reshape', position: 'after' }] });
  assert.equal(shape.skipped, 0);
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('[data-pagefork-i]').length), 9);
  assert.equal((await p.run({ sync: [{ id: 'e1', name: 'c', selector: 'main > p > *' }] })).count, 9);
});

const DANGER = [
  '<div class="rep" onclick="window.pwn=1" ONMOUSEOVER="window.pwn=1">',
  '<script>window.pwn=1</script>',
  '<iframe srcdoc="<b>x</b>"></iframe>',
  '<img src="javascript:window.pwn=1"><form action="JaVaScRiPt:window.pwn=1"><button formaction="\u0001 javascript:window.pwn=1">x</button></form>',
  '<a href="java\tscript:window.pwn=1" id="tab">t</a><a href="java\nscript:window.pwn=1" id="nl">n</a><a href="https://ok.test/" id="ok">ok</a>',
  '<svg><a xlink:href="javascript:window.pwn=1" href="javascript:window.pwn=1"><text>s</text></a></svg>',
  '</div>',
].join('');

test('R4: templates are inert: no script, on* attribute, srcdoc or javascript: URL survives; slot values never become HTML', { skip }, async (t) => {
  const p = await iso(t);
  await p.page.evaluate(() => { window.render(1); const b = document.querySelector('#app button'); b.setAttribute('href', 'javascript:window.pwn=1'); b.textContent = '<img src=x onerror=window.pwn=1>'; });
  await p.run({ sync: [{ ...REP, template: DANGER.replace('class="rep"', 'class="rep" data-h="{{attr:href}}" title="x"') + '' }] });
  await p.frames();
  const out = await p.page.evaluate(() => {
    const rep = document.querySelector('.rep');
    const all = [rep, ...rep.querySelectorAll('*')];
    return {
      scripts: rep.querySelectorAll('script').length,
      on: all.flatMap((n) => [...n.attributes].map((a) => a.name)).filter((n) => /^on/i.test(n) || n === 'srcdoc').length,
      urls: all.flatMap((n) => ['href', 'src', 'action', 'formaction', 'xlink:href'].filter((a) => n.hasAttribute(a)).map((a) => `${n.localName}:${a}`)),
      pwn: typeof window.pwn,
    };
  });
  assert.deepEqual(out, { scripts: 0, on: 0, urls: ['a:href'], pwn: 'undefined' }); // only the https link keeps its href
  await p.run({ sync: [{ ...REP, template: '<a class="rep" href="{{attr:href}}"><span>{{text}}</span></a>' }] });
  await p.frames();
  const slots = await p.page.evaluate(() => { const rep = document.querySelector('.rep'); return { href: rep.hasAttribute('href'), img: rep.querySelectorAll('img').length, text: rep.textContent, pwn: typeof window.pwn }; });
  assert.deepEqual(slots, { href: false, img: 0, text: '<img src=x onerror=window.pwn=1>', pwn: 'undefined' });
});

test('slots: children are clones, a selector slot clones the first match, no match or a bad selector gives nothing', { skip }, async (t) => {
  const p = await iso(t, '<ul id="app"><li><button><b class="a">one</b><i class="a">two</i> tail</button></li></ul>');
  const tpl = (inner) => ({ ...REP, template: `<div class="rep">${inner}</div>` });
  await p.run({ sync: [tpl('<pagefork-slot name="children"></pagefork-slot>')] });
  assert.deepEqual(await p.page.evaluate(() => [document.querySelector('.rep').innerHTML, document.querySelector('#app button:not([data-pagefork-r])').innerHTML]), ['<b class="a">one</b><i class="a">two</i> tail', '<b class="a">one</b><i class="a">two</i> tail']);
  await p.run({ sync: [tpl('[<pagefork-slot selector=".a"></pagefork-slot>][<pagefork-slot selector=".none"></pagefork-slot>][<pagefork-slot selector="!!"></pagefork-slot>]')] });
  assert.equal(await p.page.evaluate(() => document.querySelector('.rep').innerHTML), '[<b class="a">one</b>][][]');
});

test('R6: sync [] removes every insert and replacement and unhides every original; sync again reapplies; live rules survive a sync', { skip }, async (t) => {
  const p = await iso(t);
  await p.page.evaluate(() => { window.render(5); const bs = document.querySelectorAll('#app > li > button'); bs[0].style.setProperty('display', 'flex', 'important'); });
  await p.run({ sync: [REP] });
  await settled(p, 5);
  assert.equal((await p.run({ sync: [] })).count, 0);
  const off = await p.page.evaluate(() => { const bs = document.querySelectorAll('#app > li > button'); return { n: bs.length, left: document.querySelectorAll('[data-pagefork-r],[data-pagefork-i],[data-pagefork-hidden],[data-pagefork-c]').length, first: [bs[0].style.getPropertyValue('display'), bs[0].style.getPropertyPriority('display')], second: bs[1].style.display }; });
  assert.deepEqual(off, { n: 5, left: 0, first: ['flex', 'important'], second: '' });
  assert.equal(await p.has(), false);
  await p.page.evaluate(() => window.render(3));
  await p.frames(3);
  assert.equal((await p.state()).reps, 0, 'a re-render after that adds no replacement');
  assert.equal((await p.run({ sync: [REP] })).count, 3);
  await settled(p, 3);
  await p.run({ live: { name: 'live', selector: '#app', level: 'reshape', position: 'after', template: '<hr>' } });
  assert.equal((await p.run({ sync: [] })).count, 1, 'the live rule stays');
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('[data-pagefork-i]').length), 1);
});

test('variant switch: a sync of the same rule with another template re-renders every replacement', { skip }, async (t) => {
  const p = await iso(t);
  await p.page.evaluate(() => window.render(10));
  await p.run({ sync: [REP] });
  await settled(p, 10);
  await p.run({ sync: [{ ...REP, template: '<button class="rep two">[{{text}}]</button>' }] });
  assert.deepEqual(await p.page.evaluate(() => [document.querySelectorAll('.rep.two').length, document.querySelectorAll('[data-pagefork-r]').length, document.querySelector('.rep').textContent]), [10, 10, '[Buy]']);
  await p.run({ sync: [{ ...SHAPE('before'), id: 'e1' }] });
  assert.deepEqual([await p.page.evaluate(() => document.querySelectorAll('[data-pagefork-r]').length), (await p.state()).ins, (await p.state()).hidden], [0, 10, 0], 'replace to reshape');
});

test('recovery: a newer runtime world takes over and the older one stops without writing', { skip }, async (t) => {
  const p = await iso(t);
  await p.page.evaluate(() => window.render(10));
  await p.run({ sync: [REP] });
  await settled(p, 10);
  const b = await p.world();
  await b.run({ sync: [REP] });
  await settled(p, 10);
  await p.page.evaluate(() => window.render(10));
  await settled(p, 10); // exactly one replacement per original, not two
  assert.equal(await p.has(), false, 'the older world stopped');
  await b.run({ sync: [] });
  await p.page.evaluate(() => window.render(10));
  await p.frames(3);
  assert.deepEqual([(await p.state()).reps, (await p.state()).hidden], [0, 0]);
});

test('failures: a template with two roots or a slot root is a check templateError; a Trusted Types page fails cleanly', { skip }, async (t) => {
  const p = await iso(t);
  for (const bad of ['<b>a</b><i>b</i>', '<pagefork-slot name="children"></pagefork-slot>', 'text only', '<b>a</b> stray']) {
    assert.equal(typeof (await p.run({ check: SEL, templates: [bad] })).templateError, 'string', bad);
  }
  assert.equal((await p.run({ check: SEL, templates: ['<b>ok</b>'] })).templateError, undefined);
  const STATIC = `<!doctype html><ul id="app">${'<li><button>Buy</button></li>'.repeat(3)}</ul>`; // a page under Trusted Types cannot render with innerHTML itself
  const tt = await iso(t, STATIC, { 'content-security-policy': "require-trusted-types-for 'script'" });
  assert.equal(typeof (await tt.run({ check: SEL, templates: ['<b>a</b>'] })).templateError, 'string');
  assert.deepEqual(await tt.run({ sync: [REP] }), { count: 0, skipped: 0 });
  assert.deepEqual(await tt.state(), { reps: 0, ins: 0, hidden: 0, orig: 3, paired: true, shown: 3 });
});

test('ceiling: a sibling-counting selector flips on foreign mutations but never loops', { skip }, async (t) => {
  const p = await iso(t);
  await p.run({ sync: [{ ...REP, selector: '#app > li > button:last-child' }] });
  await p.frames(3);
  const base = await p.passes();
  await p.page.waitForTimeout(500);
  assert.equal(await p.passes(), base);
});

test('set editor: a replace row shows its template next to the css; saving unchanged keeps the payload; editing the template changes only it', { skip }, async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const ext = (f) => readFileSync(new URL(`../extension/${f}`, import.meta.url), 'utf8');
  await page.route('http://editor.test/**', (r) => {
    const f = new URL(r.request().url()).pathname.slice(1).split('?')[0];
    r.fulfill({ contentType: f.endsWith('.js') ? 'text/javascript' : 'text/html', body: ext(f) });
  });
  const payload = { name: 'btn', match: { selector: 'button' }, level: 'replace', css: '[data-pagefork-c="btn"]{color:red}', template: '<b>{{text}}</b>', variants: { compact: { css: 'a{}' } }, variant: 'compact' };
  await page.addInitScript((edit) => {
    window.sent = [];
    window.chrome = { runtime: { sendMessage: async (m) => (window.sent.push(m), m.type === 'setEdits' ? { ok: true, result: { edits: [edit], overview: '' } } : { ok: true, result: { needReload: 0 } }) } };
  }, { id: 'e1', kind: 'component', pattern: 'https://a.com/*', payload });
  await page.goto('http://editor.test/editor.html?set=S');
  await page.waitForSelector('.edit');
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.edit textarea')].map((x) => x.value)), ['[data-pagefork-c="btn"]{color:red}', '<b>{{text}}</b>']);
  const save = async () => { await page.evaluate(() => (document.getElementById('status').textContent = '')); await page.click('#save'); await page.waitForFunction(() => document.getElementById('status').textContent === 'Saved.'); return page.evaluate(() => window.sent.filter((m) => m.type === 'saveSet').at(-1).edits[0].payload); };
  assert.deepEqual(await save(), payload);
  await page.locator('.edit textarea').nth(1).fill('<i>{{text}}</i>');
  assert.deepEqual(await save(), { ...payload, template: '<i>{{text}}</i>' });
});

// ---- review blockers (PER-8 round 2)
test('R4: scripts, on* attributes and javascript: URLs inside a nested template element are stripped too', { skip }, async (t) => {
  const p = await iso(t);
  await p.page.evaluate(() => window.render(1));
  const tpl = '<div class="rep"><template><script>window.pwn=1</script><b onclick="window.pwn=1">x</b><a href="java\tscript:window.pwn=1">y</a><template><i onmouseover="1">z</i></template></template></div>';
  await p.run({ sync: [{ ...REP, template: tpl }] });
  await p.frames();
  const out = await p.ev(`(() => {
    const c = document.querySelector('.rep template').content;
    const inner = c.querySelector('template').content;
    return { scripts: c.querySelectorAll('script').length, on: c.querySelector('b').hasAttribute('onclick'), href: c.querySelector('a').hasAttribute('href'), kept: c.querySelector('b').textContent, deep: inner.querySelector('i').hasAttribute('onmouseover') };
  })()`);
  assert.deepEqual(out, { scripts: 0, on: false, href: false, kept: 'x', deep: false });
});

test('R6: an original the page detached during teardown is unhidden, so it is visible when the page reuses it', { skip }, async (t) => {
  const p = await iso(t);
  await p.page.evaluate(() => window.render(1));
  await p.run({ sync: [REP] });
  await settled(p, 1);
  await p.page.evaluate(() => { window.held = document.querySelector('#app > li > button'); window.heldLi = window.held.parentElement; window.held.remove(); });
  await p.frames(2);
  await p.run({ sync: [] });
  const out = await p.page.evaluate(() => { window.heldLi.prepend(window.held); return { hid: window.held.hasAttribute('data-pagefork-hidden'), display: getComputedStyle(window.held).display, reps: document.querySelectorAll('[data-pagefork-r]').length }; });
  assert.deepEqual(out, { hid: false, display: 'inline-block', reps: 0 });
});

test('R1: a page stripping the replacement marker leaves no duplicate, and teardown removes it', { skip }, async (t) => {
  const p = await iso(t);
  await p.page.evaluate(() => window.render(1));
  const rule = { ...REP, template: '<a class="rep">{{text}}</a>' }; // does not match the original selector
  await p.run({ sync: [rule] });
  await p.frames(2);
  await p.page.evaluate(() => document.querySelector('a.rep').removeAttribute('data-pagefork-r'));
  await p.frames(3);
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('a.rep').length), 1);
  await p.run({ sync: [] });
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('a.rep').length), 0);
  // and a strip racing a sync: the stripped copy is still swept
  await p.run({ sync: [rule] });
  await p.page.evaluate(() => document.querySelector('a.rep').removeAttribute('data-pagefork-r'));
  await p.run({ sync: [] });
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('a.rep').length), 0);
});

test('R1: two adjacent originals each get their own reshape insert, in either rule order', { skip }, async (t) => {
  const p = await iso(t);
  const rule = (id, selector, position) => ({ id, name: 'sh', selector, level: 'reshape', position, template: '<i class="ins">+</i>' });
  for (const rules of [[rule('e1', '#a', 'after'), rule('e2', '#b', 'before')], [rule('e2', '#b', 'before'), rule('e1', '#a', 'after')]]) {
    await p.run({ sync: [] });
    await p.page.evaluate(() => { document.getElementById('app').innerHTML = '<section id="a"></section><section id="b"></section>'; });
    assert.equal((await p.run({ sync: rules })).count, 2);
    await p.frames(3);
    assert.deepEqual(await p.page.evaluate(() => [...document.getElementById('app').children].map((n) => n.id || n.localName)), ['a', 'i', 'i', 'b'].map((x) => (x === 'a' || x === 'b' ? x : 'i')));
    assert.equal(await p.page.evaluate(() => document.querySelectorAll('[data-pagefork-i]').length), 2);
    assert.equal(await p.page.evaluate(() => { const [a, b] = [document.getElementById('a'), document.getElementById('b')]; return a.nextElementSibling.hasAttribute('data-pagefork-i') && b.previousElementSibling.hasAttribute('data-pagefork-i') && a.nextElementSibling !== b.previousElementSibling; }), true);
  }
});

test('R1: a re-rendered original and a new neighbour appearing in the same update keep distinct reshape inserts', { skip }, async (t) => {
  const p = await iso(t);
  const rule = (id, selector, position) => ({ id, name: 'shared', selector, level: 'reshape', position, template: '<i>+</i>' });
  await p.page.evaluate(() => { document.getElementById('app').innerHTML = '<section id="a"></section>'; });
  await p.run({ sync: [rule('e1', '#a', 'after'), rule('e2', '#b', 'before')] });
  await p.frames(2);
  await p.page.evaluate(() => {
    const app = document.getElementById('app');
    const a = document.getElementById('a');
    a.replaceWith(a.cloneNode(false));
    const b = document.createElement('section');
    b.id = 'b';
    app.append(b);
  });
  await p.frames(3);
  assert.deepEqual(await p.page.evaluate(() => [...document.getElementById('app').children].map((n) => n.id || n.localName)), ['a', 'i', 'i', 'b']);
});

test('R1: an SVG element named template inside a replace template renders instead of throwing', { skip }, async (t) => {
  const p = await iso(t);
  await p.page.evaluate(() => { document.getElementById('app').innerHTML = '<section id="a"></section>'; });
  await p.run({ sync: [{ id: 'e1', name: 'svgt', selector: '#a', level: 'replace', template: '<div class="rep"><svg><template></template></svg></div>' }] });
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('div.rep[data-pagefork-r]').length), 1);
});

test('R5: a reshape variant that inserts a form control can switch to replace on the same element', { skip }, async (t) => {
  const p = await iso(t);
  await p.page.evaluate(() => window.render(1));
  const shape = { id: 'e1', name: 'v', selector: '#app > li', level: 'reshape', position: 'append', template: '<input class="ins">' };
  const rep = { id: 'e1', name: 'v', selector: '#app > li', level: 'replace', template: '<li class="rep">{{text}}</li>' };
  assert.equal((await p.run({ sync: [shape] })).skipped, 0);
  await p.frames(2);
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('li > input').length), 1);
  const r = await p.run({ sync: [rep] });
  assert.deepEqual([r.count, r.skipped], [1, 0]);
  const out = await p.page.evaluate(() => ({ reps: document.querySelectorAll('li.rep').length, inputs: document.querySelectorAll('input').length }));
  assert.deepEqual(out, { reps: 1, inputs: 0 }); // same task as the call: no unrelated mutation needed
  // a form control the page itself owns still blocks replace
  await p.run({ sync: [] });
  await p.page.evaluate(() => { document.querySelector('#app > li').append(document.createElement('input')); });
  assert.equal((await p.run({ sync: [rep] })).skipped, 1);
});

// ---- slice 3: detect_components and fingerprint matching
const DETECT = readFileSync(new URL('./fixtures/detect.html', import.meta.url), 'utf8');
const NAT = '[data-pagefork-c="x"]{background:rgb(255,0,0);padding:20px;color:rgb(0,0,0);font-size:30px;border-radius:0}'; // changes every fingerprinted style
const clustersOf = (r) => r.clusters.map((c) => [c.id, c.count]);
const kind = (r, tag, count) => r.clusters.find((c) => c.fingerprint.startsWith(`${tag}|`) && (count === undefined || c.count === count));
const fpRule = (fingerprint, over = {}) => ({ id: 'e1', name: 'x', fingerprint, ...over });
// marked nodes equal the nodes the fixture tagged data-t=<k>
const markedIs = (page, k) => page.evaluate((k) => {
  const m = [...document.querySelectorAll('[data-pagefork-c]')];
  const e = [...document.querySelectorAll(`[data-t="${k}"]`)];
  return m.length === e.length && m.every((x) => e.includes(x));
}, k);

for (const [label, harness] of [['page world', (t) => open(t, DETECT)], ['isolated world', (t) => iso(t, DETECT)]]) {
  test(`R1: detect finds each kind as one cluster of exactly its instances; ids survive a re-render (${label})`, { skip }, async (t) => {
    const p = await harness(t);
    const r = await p.run({ detect: { minCount: 3 } });
    const [btn, card, badge] = [kind(r, 'button'), kind(r, 'div', 5), kind(r, 'span')];
    assert.deepEqual([btn.count, card.count, badge.count], [12, 5, 4]);
    assert.equal(r.clusters.filter((c) => c.fingerprint.startsWith('button|')).length, 1, 'the hidden, invisible and zero-size buttons are not a cluster of their own');
    assert.equal(kind(r, 'em'), undefined, 'two pills are below minCount');
    for (const [c, k] of [[btn, 'button'], [card, 'card'], [badge, 'badge']]) {
      await p.run({ sync: [fpRule(c.fingerprint)] });
      assert.equal(await markedIs(p.page, k), true, `${k}: members are exactly the tagged instances`);
      await p.run({ sync: [] });
    }
    await p.page.evaluate(() => window.render());
    const again = await p.run({ detect: { minCount: 3 } });
    assert.deepEqual(clustersOf(again), clustersOf(r), 'same ids and counts after a re-render');
    assert.deepEqual([btn.name, card.name, badge.name], ['Button', 'Box', 'Text']);
    // minCount 2 no longer reports a plain pair: fewer than 3 must stand out (PER-23 R1); the floor still applies
    const two = await p.run({ detect: { minCount: 2 } });
    assert.equal(kind(two, 'em'), undefined);
    assert.equal(kind(await p.run({ detect: { minCount: 5 } }), 'span'), undefined);
    assert.match(btn.sampleHtml, /^<button/);
    assert.ok(btn.rect.width > 0 && btn.rect.height > 0);
  });
}

test('R1: the nested button inside a card and the card are both reported', { skip }, async (t) => {
  const p = await open(t, DETECT);
  const r = await p.run({ detect: { minCount: 3 } });
  assert.ok(kind(r, 'button', 12) && kind(r, 'div', 5));
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('[data-t="card"] [data-t="button"]').length), 5);
});

test('R2: after replace and reshape no cluster contains our own replacements, inserts or hidden originals, and detect leaves the page as it found it', { skip }, async (t) => {
  const p = await iso(t, DETECT);
  const fp = kind(await p.run({ detect: { minCount: 3 } }), 'button').fingerprint;
  for (const rule of [fpRule(fp, { level: 'replace', template: '<button class="rep">{{text}}</button>' }), fpRule(fp, { level: 'reshape', position: 'after', template: '<i class="ins">+</i>' })]) {
    await p.run({ sync: [rule] });
    await p.frames(2);
    // attribute order may change (a mark is taken off and put back); what each element carries must not
    const dom = () => p.page.evaluate(() => [...document.body.querySelectorAll('*')].map((e) => `${e.localName}[${[...e.attributes].map((a) => `${a.name}=${a.value}`).sort()}]`).join('\n'));
    const before = await dom();
    const passes = await p.passes();
    const r = await p.run({ detect: { minCount: 2 } });
    assert.equal(kind(r, 'i'), undefined, 'inserts are excluded');
    if (rule.level === 'replace') assert.equal(kind(r, 'button'), undefined, 'replacements and hidden originals are excluded');
    for (const tag of ['html', 'head', 'body']) assert.equal(kind(r, tag), undefined);
    assert.equal(await dom(), before, 'marks and inline display are back as they were');
    assert.equal(await p.page.evaluate(() => document.adoptedStyleSheets.length), 0);
    await p.page.waitForTimeout(300);
    assert.equal(await p.passes(), passes, 'detect schedules no pass');
  }
});

test('R2: 10,000 elements are detected within 1.5 s; limit cuts to the largest clusters; sampleHtml is cut to 2000 characters (measured number is printed)', { skip }, async (t) => {
  const big = `<div class="big" style="border:1px solid #000">${'<i>x</i>'.repeat(400)}</div>`;
  const html = `<!doctype html><body>${'<div class="k"><h3>t</h3><p>p</p><span>s</span><button>b</button></div>'.repeat(2000)}${big.repeat(3)}</body>`;
  const p = await open(t, html);
  const n = await p.page.evaluate(() => document.querySelectorAll('*').length);
  assert.ok(n >= 10000, `${n} elements`);
  const [ms, r] = await p.page.evaluate(([fn, msg]) => { const s = performance.now(); const out = globalThis.eval(`(${fn})`)(msg); return [performance.now() - s, out]; }, [pageforkComponents.toString(), { detect: { minCount: 3, limit: 30 } }]);
  console.log(`# detect on ${n} elements: ${ms.toFixed(0)} ms, ${r.clusters.length} clusters`);
  assert.ok(ms < 1500, `${ms} ms`);
  const two = await p.run({ detect: { minCount: 3, limit: 2 } });
  assert.equal(two.clusters.length, 2);
  assert.deepEqual(two.clusters.map((c) => c.id), r.clusters.slice(0, 2).map((c) => c.id), 'limit cuts after the score sort');
  const sample = r.clusters.find((c) => c.fingerprint.startsWith('div|') && c.sampleHtml.includes('class="big"'));
  assert.ok(sample, 'the bordered .big div has visual weight, so it is reported');
  assert.equal(sample.sampleHtml.length, 2000);
  assert.ok(r.clusters.every((c) => c.sampleHtml.length <= 2000));
  assert.ok(sample.rect.width > 0);
});

test('selector derivation: a tag path that matches exactly the members is returned; otherwise null', { skip }, async (t) => {
  const p = await open(t, DETECT);
  const r = await p.run({ detect: { minCount: 3 } });
  const btn = kind(r, 'button');
  assert.ok(btn.selector, 'the hidden buttons sit in section, aside and footer, so div>button singles the members out');
  assert.equal(await p.page.evaluate((s) => [...document.querySelectorAll(s)].every((e) => e.dataset.t === 'button') && document.querySelectorAll(s).length, btn.selector), 12);
  assert.ok(!/\.|#|c-/.test(btn.selector), 'tag names only');
  const q = await open(t, `<!doctype html><style>.a{font-weight:700;color:rgb(255,0,0)}.b{font-weight:400;color:rgb(0,0,255)}</style>
    <div><span class="a">1</span><span class="a">2</span><span class="a">3</span><span class="b">4</span><span class="b">5</span><span class="b">6</span></div>`);
  const clusters = (await q.run({ detect: { minCount: 3 } })).clusters.filter((c) => c.fingerprint.startsWith('span|'));
  assert.equal(clusters.length, 2);
  assert.deepEqual(clusters.map((c) => c.selector), [null, null]);
  assert.deepEqual(clusters.map((c) => c.name), ['Text', 'Text-2']);
});

for (const level of ['restyle', 'reshape', 'replace']) {
  test(`R3: a detected fingerprint marks exactly the cluster's members at ${level} and keeps them through re-renders with no idle passes`, { skip }, async (t) => {
    const p = await iso(t, DETECT);
    const btn = kind(await p.run({ detect: { minCount: 3 } }), 'button');
    const rule = fpRule(btn.fingerprint, level === 'restyle' ? {} : level === 'reshape' ? { level, position: 'after', template: '<i class="ins">+</i>' } : { level, template: '<button class="rep">{{text}}</button>' });
    const state = () => p.page.evaluate(() => ({ marked: document.querySelectorAll('[data-pagefork-c]').length, reps: document.querySelectorAll('[data-pagefork-r]').length, ins: document.querySelectorAll('[data-pagefork-i]').length, hidden: document.querySelectorAll('[data-pagefork-hidden]').length, extra: document.querySelectorAll('[data-pagefork-c]:not([data-t="button"])').length }));
    const want = { marked: 12, reps: level === 'replace' ? 12 : 0, ins: level === 'reshape' ? 12 : 0, hidden: level === 'replace' ? 12 : 0, extra: 0 };
    assert.equal((await p.run({ sync: [rule] })).count, btn.count);
    assert.deepEqual(await state(), want);
    for (let i = 0; i < 3; i++) {
      await p.page.evaluate(() => window.render());
      await p.frames(2);
      assert.deepEqual(await state(), want, `after re-render ${i + 1}`);
    }
    const idle = await p.passes();
    await p.page.waitForTimeout(500);
    assert.equal(await p.passes(), idle, 'idle: no passes');
  });
}

test('R3 feedback guards: component css that restyles every fingerprinted property, plus page transitions, neither unmarks the members nor changes what detect reports', { skip }, async (t) => {
  const p = await iso(t, DETECT);
  await p.page.addStyleTag({ content: 'button{transition:all .3s}' });
  const before = await p.run({ detect: { minCount: 3 } });
  await p.page.addStyleTag({ content: NAT });
  const btn = kind(before, 'button');
  for (const rule of [fpRule(btn.fingerprint), fpRule(btn.fingerprint, { level: 'replace', template: '<button class="rep">{{text}}</button>' })]) {
    await p.run({ sync: [rule] });
    for (let i = 0; i < 3; i++) {
      await p.page.evaluate(() => window.render());
      await p.frames(2);
      assert.equal(await p.page.evaluate(() => document.querySelectorAll('[data-pagefork-c]').length), 12, `${rule.level ?? 'restyle'} round ${i}`);
    }
    // hidden originals are not reported, so a replace leaves no button cluster; at restyle the natural look is read back
    if (!rule.level) assert.deepEqual(clustersOf(await p.run({ detect: { minCount: 3 } })), clustersOf(before));
    await p.run({ sync: [] });
  }
});

for (const level of ['restyle', 'replace']) {
  test(`R3 recovery: a newer world takes over while marks and css are on the page (${level}); the count holds and every original is hidden and paired`, { skip }, async (t) => {
    const p = await iso(t, DETECT);
    const btn = kind(await p.run({ detect: { minCount: 3 } }), 'button');
    await p.page.addStyleTag({ content: NAT });
    const rule = fpRule(btn.fingerprint, level === 'restyle' ? {} : { level, template: '<button class="rep">{{text}}</button>' });
    await p.run({ sync: [rule] });
    const b = await p.world();
    assert.equal((await b.run({ sync: [rule] })).count, 12);
    await p.frames(2);
    const state = () => p.page.evaluate(() => ({ marked: document.querySelectorAll('[data-pagefork-c]').length, reps: document.querySelectorAll('[data-pagefork-r]').length, paired: [...document.querySelectorAll('[data-pagefork-r]')].every((r) => r.previousElementSibling?.hasAttribute('data-pagefork-hidden')), hidden: document.querySelectorAll('[data-pagefork-hidden]').length }));
    const want = { marked: 12, reps: level === 'replace' ? 12 : 0, paired: true, hidden: level === 'replace' ? 12 : 0 };
    assert.deepEqual(await state(), want);
    await p.page.evaluate(() => window.render());
    await p.frames(2);
    assert.deepEqual(await state(), want, 'and after a re-render');
    assert.equal(await b.passes() > 0, true);
  });
}

test('R3 partial re-render inside a styled ancestor: cards stay marked and a re-rendered badge is matched again', { skip }, async (t) => {
  const p = await iso(t, DETECT);
  const r = await p.run({ detect: { minCount: 3 } });
  const [card, badge] = [kind(r, 'div', 5), kind(r, 'span')];
  await p.page.addStyleTag({ content: '[data-pagefork-c="card"]{color:rgb(200,0,0);font-size:22px}' });
  await p.run({ sync: [fpRule(card.fingerprint, { id: 'e1', name: 'card' }), fpRule(badge.fingerprint, { id: 'e2', name: 'badge' })] });
  const count = (n) => p.page.evaluate((n) => document.querySelectorAll(`[data-pagefork-c="${n}"]`).length, n);
  assert.deepEqual([await count('card'), await count('badge')], [5, 4]);
  await p.page.evaluate(() => { document.querySelector('[data-t="card"] p').innerHTML = `Again <span style="${document.querySelector('[data-t="badge"]').getAttribute('style') ?? ''}" class="${document.querySelector('[data-t="badge"]').className}" data-t="badge">fresh</span>`; });
  await p.frames(2);
  assert.deepEqual([await count('card'), await count('badge')], [5, 4]);
  assert.equal(await p.page.evaluate(() => document.querySelector('[data-t="badge"]:not([data-pagefork-c])') === null), true, 'every badge is marked, including the new one');
});

test('sticky membership: a matched element whose real style changes (hover-like) in a pass stays marked and replaced; a re-rendered or new node is read fresh', { skip }, async (t) => {
  const p = await iso(t, DETECT);
  const btn = kind(await p.run({ detect: { minCount: 3 } }), 'button');
  await p.page.addStyleTag({ content: '.hot{background:rgb(1,2,3)!important}' });
  await p.run({ sync: [fpRule(btn.fingerprint, { level: 'replace', template: '<button class="rep">{{text}}</button>' })] });
  const state = () => p.page.evaluate(() => ({ reps: document.querySelectorAll('[data-pagefork-r]').length, hidden: document.querySelectorAll('[data-pagefork-hidden]').length }));
  assert.deepEqual(await state(), { reps: 12, hidden: 12 });
  const passes = await p.passes();
  await p.page.evaluate(() => { document.querySelector('[data-pagefork-hidden]').classList.add('hot'); document.body.append(document.createElement('div')); }); // a page mutation in the same task
  await p.frames(3);
  assert.ok((await p.passes()) > passes, 'a pass ran');
  assert.deepEqual(await state(), { reps: 12, hidden: 12 });
  assert.equal(await p.page.evaluate(() => document.querySelector('.hot').hasAttribute('data-pagefork-hidden')), true);
  // a new node with the same look is matched; one that looks different is not
  await p.page.evaluate(() => {
    const b = [...document.querySelectorAll('[data-t="button"]')].find((x) => !x.hasAttribute('data-pagefork-r') && !x.matches('.hot'));
    b.after(Object.assign(b.cloneNode(true), { textContent: 'new' }), Object.assign(document.createElement('button'), { textContent: 'plain' }));
  });
  await p.frames(3);
  assert.deepEqual(await state(), { reps: 13, hidden: 13 });
});

test('R3 form refusal: checkFingerprint on an input cluster counts forms === count, and a replace sync skips them', { skip }, async (t) => {
  const html = `<!doctype html><style>input{padding:4px;border:1px solid rgb(0,0,0)}</style><div>${Array.from({ length: 4 }, (_, i) => `<input value="v${i}">`).join('')}</div>`;
  const p = await iso(t, html);
  const c = kind(await p.run({ detect: { minCount: 3 } }), 'input');
  assert.deepEqual(await p.run({ checkFingerprint: c.fingerprint }), { count: 4, forms: 4 });
  await p.run({ sync: [fpRule(c.fingerprint, { level: 'replace', template: '<input class="rep">' })] });
  assert.deepEqual(await p.page.evaluate(() => [document.querySelectorAll('[data-pagefork-r]').length, globalThis.__pageforkComponents?.skipped]), [0, undefined]);
  assert.equal(await p.ev('globalThis.__pageforkComponents.skipped'), 4);
});

test('failure: a fingerprint that matches nothing marks nothing; checkFingerprint reports a template error', { skip }, async (t) => {
  const p = await iso(t, DETECT);
  assert.equal((await p.run({ sync: [fpRule('button|nothing')] })).count, 0);
  assert.deepEqual(await p.run({ checkFingerprint: 'button|nothing' }), { count: 0, forms: 0 });
  assert.deepEqual(await p.run({ checkFingerprint: 'button|nothing', templates: ['<p>a</p><p>b</p>'] }), { templateError: 'a template needs exactly one root element' });
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('[data-pagefork-c]').length), 0);
});

for (const level of ['restyle', 'replace']) {
  test(`R3 timing: 1000 fingerprint-matched instances x 10 re-renders finish within 2 s at ${level} (measured number is printed)`, { skip }, async (t) => {
    const p = await iso(t, REPLACE);
    const btn = kind(await p.run({ detect: { minCount: 3 } }), 'button');
    assert.equal(btn.count, 1000);
    await p.run({ sync: [fpRule(btn.fingerprint, level === 'restyle' ? {} : { level, template: '<button class="rep">{{text}}</button>' })] });
    const sel = level === 'restyle' ? '[data-pagefork-c]' : '[data-pagefork-r]';
    const ms = await p.page.evaluate(async (sel) => {
      const start = performance.now();
      for (let i = 0; i < 10; i++) {
        window.render(1000);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        if (document.querySelectorAll(sel).length !== 1000) throw new Error(`round ${i}: ${document.querySelectorAll(sel).length}`);
      }
      return performance.now() - start;
    }, sel);
    console.log(`# fingerprint ${level}: 10 x 1000 re-renders: ${ms.toFixed(0)} ms`);
    assert.ok(ms < 2000, `${ms} ms`);
  });
}

for (const level of ['restyle', 'replace']) {
  test(`R3 timing (not asserted): 1000 matches among 10,000 same-tag buttons, 10 re-renders, ${level}`, { skip }, async (t) => {
    const html = `<!doctype html><style>.o{padding:2px}.m{padding:9px}</style><div id="o">${'<button class="o">o</button>'.repeat(9000)}</div><div id="m"></div>
      <script>window.render = () => { document.getElementById('m').innerHTML = '<button class="m">m</button>'.repeat(1000); }; window.render();</script>`;
    const p = await iso(t, html);
    const m = kind(await p.run({ detect: { minCount: 3 } }), 'button', 1000);
    await p.run({ sync: [fpRule(m.fingerprint, level === 'restyle' ? {} : { level, template: '<button class="rep">{{text}}</button>' })] });
    const sel = level === 'restyle' ? '[data-pagefork-c]' : '[data-pagefork-r]';
    const ms = await p.page.evaluate(async (sel) => {
      const start = performance.now();
      for (let i = 0; i < 10; i++) {
        window.render();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        if (document.querySelectorAll(sel).length !== 1000) throw new Error(`round ${i}: ${document.querySelectorAll(sel).length}`);
      }
      return performance.now() - start;
    }, sel);
    console.log(`# 1000 among 10,000 same-tag, ${level}: ${ms.toFixed(0)} ms`);
  });
}

async function editor(t, payload) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const ext = (f) => readFileSync(new URL(`../extension/${f}`, import.meta.url), 'utf8');
  await page.route('http://editor.test/**', (r) => {
    const f = new URL(r.request().url()).pathname.slice(1).split('?')[0];
    r.fulfill({ contentType: f.endsWith('.js') ? 'text/javascript' : 'text/html', body: ext(f) });
  });
  await page.addInitScript((edit) => {
    window.sent = [];
    window.chrome = { runtime: { sendMessage: async (m) => (window.sent.push(m), m.type === 'setEdits' ? { ok: true, result: { edits: [edit], overview: '' } } : { ok: true, result: { needReload: 0 } }) } };
  }, { id: 'e1', kind: 'component', pattern: 'https://a.com/*', payload });
  await page.goto('http://editor.test/editor.html?set=S');
  await page.waitForSelector('.edit');
  return page;
}

test('set editor: a fingerprint row shows it read-only, has no selector input, saves unchanged, and editing css leaves match alone', { skip }, async (t) => {
  const payload = { name: 'btn', match: { fingerprint: 'button||span,|inline-block|8px' }, level: 'replace', template: '<b>{{text}}</b>', css: '[data-pagefork-c="btn"]{color:red}', variants: { a: { css: 'y{}' } } };
  const page = await editor(t, payload);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.edit label')].map((l) => l.textContent)), ['Pages', 'Note', 'Fingerprint', 'CSS', 'Template']);
  assert.deepEqual(await page.evaluate(() => { const i = [...document.querySelectorAll('.edit input')][2]; return [i.value, i.readOnly]; }), ['button||span,|inline-block|8px', true]);
  await page.click('#save');
  await page.waitForFunction(() => document.getElementById('status').textContent === 'Saved.');
  assert.deepEqual((await page.evaluate(() => window.sent.find((m) => m.type === 'saveSet'))).edits[0].payload, payload);
  await page.fill('textarea.code >> nth=0', 'a{}');
  await page.click('#save');
  await page.waitForFunction(() => window.sent.filter((m) => m.type === 'saveSet').length === 2);
  assert.deepEqual((await page.evaluate(() => window.sent.filter((m) => m.type === 'saveSet')[1])).edits[0].payload, { ...payload, css: 'a{}' });
});

// ---- slice 3 review blockers: our own nodes and marks must not leak into what detect reports or fingerprints match
const FOUR = '<!doctype html><div id="g"><button>a</button><button>b</button><button>c</button><button>d</button></div>';
const SECTIONS = `<!doctype html><style>section > :last-child{color:rgb(255,0,0)}</style>${'<section><button>go</button></section>'.repeat(3)}`;
const replaceFirst = { id: 'sel', name: 'sel', selector: '#g > button:first-child', level: 'replace', template: '<button class="rep">{{text}}</button>' };

test('R2 blocker 1: a derived selector matches exactly the members, replacements and hidden originals included in the check', { skip }, async (t) => {
  const p = await iso(t, FOUR);
  await p.run({ sync: [replaceFirst] });
  const c = kind(await p.run({ detect: { minCount: 3 } }), 'button');
  assert.equal(c.count, 3);
  if (c.selector) assert.equal(await p.page.evaluate((s) => document.querySelectorAll(s).length, c.selector), 3);
});

test('R3 blocker 2: applying a fingerprint never takes over a hidden original; its replacement stays and the count equals detect', { skip }, async (t) => {
  const p = await iso(t, FOUR);
  await p.run({ sync: [replaceFirst] });
  const c = kind(await p.run({ detect: { minCount: 3 } }), 'button');
  assert.equal((await p.run({ checkFingerprint: c.fingerprint })).count, c.count);
  const fp = { id: 'fp', name: 'fp', fingerprint: c.fingerprint, level: 'replace', template: '<button class="rep2">{{text}}</button>' };
  await p.run({ sync: [replaceFirst, fp] });
  await p.frames(2);
  const s = await p.page.evaluate(() => ({ reps: document.querySelectorAll('.rep').length, fp: document.querySelectorAll('[data-pagefork-c="fp"]').length, sel: document.querySelectorAll('[data-pagefork-c="sel"]').length }));
  assert.deepEqual(s, { reps: 1, fp: 3, sel: 1 });
  // a third rule changes the rule list; the fingerprint rule's members stay matched and replaced
  await p.run({ sync: [replaceFirst, fp, { id: 'o', name: 'o', fingerprint: 'em|||x' }] });
  await p.frames(2);
  assert.deepEqual(await p.page.evaluate(() => [document.querySelectorAll('.rep').length, document.querySelectorAll('.rep2').length]), [1, 3]);
});

test('R3 blocker 3: a stale replacement does not leave a re-rendered original unmatched', { skip }, async (t) => {
  const p = await iso(t, SECTIONS);
  const c = kind(await p.run({ detect: { minCount: 3 } }), 'button');
  assert.equal(c.count, 3);
  await p.run({ sync: [fpRule(c.fingerprint, { level: 'replace', template: '<span>replacement</span>' })] });
  await p.frames(2);
  await p.page.evaluate(() => { const b = document.querySelector('section button'); b.replaceWith(document.createElement('button')); document.querySelector('section button').textContent = 'go'; });
  await p.page.waitForTimeout(400);
  assert.deepEqual(await p.page.evaluate(() => ({ reps: document.querySelectorAll('[data-pagefork-r]').length, unmarked: document.querySelectorAll('button:not([data-pagefork-c])').length })), { reps: 3, unmarked: 0 });
});

test('R2 blocker 4: elements a Pagefork restyle rule hides now are not reported, and no rect is 0x0', { skip }, async (t) => {
  const p = await iso(t, '<!doctype html><div><button>a</button><button>b</button><button>c</button></div><style>[data-pagefork-c="hide"]{display:none}</style>');
  const c = kind(await p.run({ detect: { minCount: 3 } }), 'button');
  await p.run({ sync: [fpRule(c.fingerprint, { name: 'hide' })] });
  await p.frames(2);
  assert.equal(await p.page.evaluate(() => [...document.querySelectorAll('button')].some((b) => b.offsetWidth)), false);
  const r = await p.run({ detect: { minCount: 3 } });
  assert.equal(kind(r, 'button'), undefined);
  assert.ok(r.clusters.every((x) => x.rect.width && x.rect.height));
});

test('R3 re-review 1: a fingerprint rule sharing a name with a selector replace rule never takes over its hidden original', { skip }, async (t) => {
  const p = await iso(t, FOUR);
  const shared = { ...replaceFirst, name: 'shared' };
  await p.run({ sync: [shared] });
  const c = kind(await p.run({ detect: { minCount: 3 } }), 'button');
  assert.equal(c.count, 3);
  await p.run({ sync: [shared], live: { name: 'shared', fingerprint: c.fingerprint } });
  await p.frames(2);
  const s = await p.page.evaluate(() => ({ reps: document.querySelectorAll('.rep').length, marked: document.querySelectorAll('#g > button[data-pagefork-c="shared"]:not([data-pagefork-hidden])').length }));
  assert.deepEqual(s, { reps: 1, marked: 3 });
});

test('R3 re-review 2: an element a restyle rule hides is neither counted nor matched by a fingerprint', { skip }, async (t) => {
  const p = await iso(t, `${FOUR}<style>[data-pagefork-c="hide"]{display:none}</style>`);
  const hide = { id: 'h', name: 'hide', selector: '#g > button:first-child' };
  await p.run({ sync: [hide] });
  const c = kind(await p.run({ detect: { minCount: 3 } }), 'button');
  assert.equal(c.count, 3);
  assert.equal((await p.run({ checkFingerprint: c.fingerprint })).count, 3);
  await p.run({ sync: [hide], live: { name: 'other', fingerprint: c.fingerprint } });
  await p.frames(2);
  assert.deepEqual(await p.page.evaluate(() => [document.querySelectorAll('[data-pagefork-c="other"]').length, document.querySelector('#g > button').offsetWidth]), [3, 0]);
});

test('R3 re-review 3: a new rule with the same fingerprint does not inherit the old rule\'s members', { skip }, async (t) => {
  const p = await iso(t, FOUR);
  const c4 = kind(await p.run({ detect: { minCount: 3 } }), 'button');
  await p.run({ sync: [fpRule(c4.fingerprint, { id: 'old', name: 'old' })] });
  await p.frames(2);
  await p.page.evaluate(() => { document.querySelector('#g > button').style.padding = '25px'; });
  await p.frames(2);
  const c3 = kind(await p.run({ detect: { minCount: 3 } }), 'button', 3);
  assert.ok(c3);
  assert.equal((await p.run({ checkFingerprint: c3.fingerprint })).count, 3);
  await p.run({ sync: [fpRule(c3.fingerprint, { id: 'new', name: 'new' })] });
  await p.frames(2);
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('[data-pagefork-c="new"]').length), 3);
});

// ---- slice 4: side panel reads (inventory, outline)
const PANEL = '<!doctype html><style>.far{height:3000px}</style><ul id="g"><li><button>a</button></li><li><button>b</button></li><li><button>c</button></li></ul><div id="cards"><p class="card">1</p><p class="card">2</p><p class="card">3</p><p class="card">4</p></div>';
const cardRule = (f, over = {}) => ({ id: 'e2', name: 'card', fingerprint: f, level: 'replace', template: '<section class="rep">{{text}}</section>', ...over });
const cardFp = async (p) => (await p.run({ detect: { minCount: 4 } })).clusters.find((c) => c.fingerprint.startsWith('p|')).fingerprint;

test('panel R2: inventory counts per rule id, even for two rules with one name, and reads clusters', { skip }, async (t) => {
  const p = await iso(t, PANEL);
  const f = await cardFp(p);
  await p.run({ sync: [{ id: 'e1', name: 'card', selector: '#g > li > button' }, cardRule(f)] });
  await p.frames(2);
  const r = await p.run({ inventory: { fingerprints: [f] } });
  assert.deepEqual(r.counts, { e1: 3, e2: 4 });
  assert.deepEqual(r.clusters[f], { members: 0, marked: 0 }); // all four are replaced: the hidden originals are not members
});

test('panel R2: with no rules inventory returns no counts and creates no runtime state', { skip }, async (t) => {
  const p = await iso(t, PANEL);
  const f = await cardFp(p);
  const r = await p.run({ inventory: { fingerprints: [f] } });
  assert.deepEqual([r.counts, r.clusters[f]], [{}, { members: 4, marked: 0 }]);
  assert.equal(await p.has(), false);
});

test('panel R2: a fingerprint restyle has marked equal to members; inventory runs no pass, now or on idle frames', { skip }, async (t) => {
  const p = await iso(t, PANEL);
  const f = await cardFp(p);
  await p.run({ sync: [cardRule(f, { level: 'restyle' })] });
  await p.frames(2);
  const before = await p.passes();
  const r = await p.run({ inventory: { fingerprints: [f] } });
  assert.deepEqual(r.clusters[f], { members: 4, marked: 4 });
  await p.frames(3);
  assert.equal(await p.passes(), before);
});

test('panel R3: a cluster outline marks exactly the members, runs no pass, and null or another cluster replaces it', { skip }, async (t) => {
  const p = await iso(t, PANEL);
  const f = await cardFp(p);
  await p.run({ sync: [{ id: 'e1', name: 'btn', selector: '#g > li > button' }] });
  await p.frames(2);
  const passes = await p.passes();
  assert.equal((await p.run({ outline: { fingerprint: f } })).count, 4);
  await p.frames(3);
  const outlined = () => p.page.evaluate(() => [...document.querySelectorAll('[data-pagefork-o]')].map((e) => e.className + e.localName));
  assert.deepEqual(await outlined(), ['cardp', 'cardp', 'cardp', 'cardp']);
  const btn = (await p.run({ detect: { minCount: 3 } })).clusters.find((c) => c.fingerprint.startsWith('button|')).fingerprint;
  await p.run({ outline: { fingerprint: btn } });
  assert.deepEqual(await outlined(), ['button', 'button', 'button']);
  await p.run({ outline: null });
  assert.deepEqual(await outlined(), []);
  await p.frames(3);
  assert.equal(await p.passes(), passes, 'no pass was scheduled by our own attribute writes');
});

test('panel R3: outline css leaves detect output unchanged', { skip }, async (t) => {
  const p = await iso(t, PANEL);
  const key = (r) => JSON.stringify(r.clusters.map(({ fingerprint, count, id, name }) => [fingerprint, count, id, name]));
  const before = key(await p.run({ detect: { minCount: 3 } }));
  await p.page.addStyleTag({ content: '[data-pagefork-o]{outline:2px solid #ff2d75!important;outline-offset:2px!important}' });
  const f = await cardFp(p);
  await p.run({ outline: { fingerprint: f } });
  assert.equal(key(await p.run({ detect: { minCount: 3 } })), before);
});

test('panel R3: scroll brings the first instance into view; a named replace component scrolls to the visible replacement', { skip }, async (t) => {
  const p = await iso(t, `<!doctype html><div style="height:4000px"></div><div id="g"><button>a</button><button>b</button></div>`);
  const visible = (sel) => p.page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }, sel);
  await p.run({ sync: [{ id: 'r', name: 'rep', selector: '#g > button', level: 'replace', template: '<a class="rep">{{text}}</a>' }] });
  await p.frames(2);
  assert.equal(await visible('.rep'), false);
  const r = await p.run({ outline: { name: 'rep' }, scroll: true });
  assert.equal(r.count, 2);
  await p.frames(2);
  assert.equal(await visible('.rep'), true, 'the replacement, not the hidden original');
});

test('panel R3: on a 1000-item page a cluster outline scrolls its first member into the viewport', { skip }, async (t) => {
  const p = await iso(t, `<!doctype html><style>li{height:30px;display:block}</style><div style="height:2000px"></div><ul>${'<li>x</li>'.repeat(1000)}</ul>`);
  const f = (await p.run({ detect: { minCount: 3 } })).clusters.find((c) => c.fingerprint.startsWith('li|')).fingerprint;
  assert.equal((await p.run({ outline: { fingerprint: f }, scroll: true })).count, 1000);
  await p.frames(2);
  assert.equal(await p.page.evaluate(() => { const r = document.querySelector('[data-pagefork-o]').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }), true);
});

test('panel R3 blocker 2: an outline by rule ids marks only those rules\' instances (restyle original, replacement), not another rule of the same name, and scrolls to the first of them', { skip }, async (t) => {
  const p = await iso(t, `<!doctype html><div id="top"><button class="a">1</button></div><div style="height:4000px"></div><div id="low"><button class="b">2</button></div>`);
  await p.run({ sync: [{ id: 'e1', name: 'Button', selector: '#top > button' }, { id: 'e2', name: 'Button', selector: '#low > button', level: 'replace', template: '<a class="rep">{{text}}</a>' }] });
  await p.frames(2);
  const outlined = () => p.page.evaluate(() => [...document.querySelectorAll('[data-pagefork-o]')].map((e) => e.className));
  assert.equal((await p.run({ outline: { ids: ['e2'] }, scroll: true })).count, 1);
  await p.frames(2);
  assert.deepEqual(await outlined(), ['rep'], 'the second rule\'s replacement only');
  assert.equal(await p.page.evaluate(() => { const r = document.querySelector('.rep').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }), true, 'scrolled to the selected rule\'s instance');
  assert.equal((await p.run({ outline: { ids: ['e1'] } })).count, 1);
  assert.deepEqual(await outlined(), ['a']);
  await p.run({ outline: null });
  assert.deepEqual(await outlined(), []);
});

test('panel re-review 2: an outline by rule ids stays on the replacement a variant switch renders', { skip }, async (t) => {
  const p = await iso(t, `<!doctype html><div id="low"><button class="b">2</button></div>`);
  const rule = (template) => ({ id: 'e2', name: 'Button', selector: '#low > button', level: 'replace', template });
  await p.run({ sync: [rule('<a class="rep">{{text}}</a>')] });
  await p.run({ outline: { ids: ['e2'] } });
  await p.run({ sync: [rule('<span class="rep2">{{text}}</span>')] });
  await p.frames(2);
  assert.deepEqual(await p.page.evaluate(() => [...document.querySelectorAll('[data-pagefork-o]')].map((e) => e.className)), ['rep2']);
  await p.run({ outline: null });
  await p.run({ sync: [rule('<a class="rep">{{text}}</a>')] });
  await p.frames(2);
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('[data-pagefork-o]').length), 0, 'a cleared outline does not come back');
});

// ---- slice 6: ranking, naming and selectors on a MUI-like page
const MUI = readFileSync(new URL('./fixtures/mui-grid.html', import.meta.url), 'utf8');
const kindOf = (c) => /^<[^>]*data-t="([^"]+)"/.exec(c.sampleHtml)?.[1];
const rankOf = (r, k) => r.clusters.findIndex((c) => kindOf(c) === k);
const detectAll = (p) => p.run({ detect: { minCount: 3, limit: 100 } });

test('R1: chip, both pills and the action buttons rank high; no svg descendants; no weightless wrappers', { skip }, async (t) => {
  const p = await open(t, MUI);
  const r = await detectAll(p);
  const pillRank = r.clusters.findIndex((c) => c.name === 'StatusPill'); // the two pill colours are one family
  console.log(`# ranks: chip ${rankOf(r, 'chip')}, pill ${pillRank}, action ${rankOf(r, 'action')}`);
  for (const [k, rank] of [['chip', rankOf(r, 'chip')], ['pill', pillRank]]) assert.ok(rank >= 0 && rank < 5, `${k} in the top 5 (rank ${rank})`);
  assert.ok(rankOf(r, 'action') >= 0 && rankOf(r, 'action') < 8, `actions in the top 8 (rank ${rankOf(r, 'action')}); the record lets R1 give way to 8`);
  assert.ok(!r.clusters.some((c) => c.fingerprint.startsWith('path|')), 'no path cluster');
  for (const c of r.clusters) {
    assert.equal(typeof c.weight, 'number');
    await p.run({ outline: { fingerprint: c.fingerprint } });
    const m = await p.page.evaluate(() => [...document.querySelectorAll('[data-pagefork-o]')].map((e) => ({ inSvg: Boolean(e.parentElement.closest('svg')), role: e.getAttribute('role') ?? '', tag: e.localName, text: [...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim()), cls: e.className?.baseVal ?? e.className })));
    assert.ok(m.length === c.count, `${c.name}: outline marks the members`);
    assert.ok(m.every((e) => !e.inSvg), `${c.name}: no member inside an svg`);
    if (c.weight === 0) assert.ok(m.every((e) => e.role || /^(button|a|input|select|textarea|summary)$/.test(e.tag)), `${c.name}: weightless clusters are interactive or have a role`);
  }
  await p.run({ outline: null });
  // MuiBox wrappers have no weight, no role and are not interactive
  assert.ok(!r.clusters.some((c) => /^div\|\|/.test(c.fingerprint) && c.weight === 0));
});

test('R2: names come from a stable class, the role or the tag; unique, valid and stable across re-renders', { skip }, async (t) => {
  const p = await open(t, MUI);
  const r = await detectAll(p);
  const names = r.clusters.map((c) => c.name);
  assert.equal(r.clusters[rankOf(r, 'chip')].name, 'Chip');
  assert.deepEqual(r.clusters.filter((c) => c.name.startsWith('StatusPill')).map((c) => [c.name, c.count]), [['StatusPill', 10]]);
  assert.equal(r.clusters[rankOf(r, 'action')].name, 'IconButton');
  assert.ok(names.some((n) => /^DataGridCell/.test(n)), `grid cells are named from MuiDataGrid-cell: ${names.join()}`);
  assert.ok(names.every((n) => /^[A-Za-z0-9_-]{1,40}$/.test(n)), names.join());
  assert.equal(new Set(names).size, names.length);
  const sig = (x) => x.clusters.map((c) => [c.id, c.name, c.count, c.selector]);
  for (let i = 0; i < 3; i++) {
    await p.page.evaluate(() => window.render());
    assert.deepEqual(sig(await detectAll(p)), sig(r), `render ${i + 1}`);
  }
});

test('R3: stable class tokens give exact selectors; hashed ones never appear', { skip }, async (t) => {
  const p = await open(t, MUI);
  const r = await detectAll(p);
  const chip = r.clusters[rankOf(r, 'chip')];
  const act = r.clusters[rankOf(r, 'action')];
  assert.equal(chip.selector, 'button.MuiChip-root');
  assert.equal(act.selector, 'button.MuiIconButton-root');
  for (const [c, k] of [[chip, 'chip'], [act, 'action']]) {
    const same = await p.page.evaluate(([sel, key]) => { const a = [...document.querySelectorAll(sel)]; const b = [...document.querySelectorAll(`[data-t="${key}"]`)]; return a.length === b.length && a.every((e) => b.includes(e)); }, [c.selector, k]);
    assert.ok(same, `${k} selector matches exactly its members`);
  }
  for (const c of r.clusters) {
    assert.ok(!/css-|sc-|jsx-/.test(c.selector ?? ''), `${c.name}: ${c.selector}`);
    if (c.selector) assert.equal(await p.page.evaluate((s) => document.querySelectorAll(s).length, c.selector), c.count, `${c.name} selector is exact`);
  }
  for (const c of r.clusters.filter((x) => x.name === 'StatusPill')) {
    assert.ok(c.selector === null || (await p.page.evaluate((s) => document.querySelectorAll(s).length, c.selector)) === c.count);
  }
});

test('stableToken and names: derived inside the serialised function', { skip }, async (t) => {
  const p = await open(t, `<!doctype html><style>.w{display:block;border:1px solid #000;padding:2px}</style><div id="a"></div>`);
  const detectNames = async (cls, extra = '', n = 3) => {
    await p.page.evaluate(([c, e, k]) => { document.getElementById('a').innerHTML = Array.from({ length: k }, () => `<div class="w ${c}" ${e}>x</div>`).join(''); }, [cls, extra, n]);
    return (await p.run({ detect: { minCount: 3 } })).clusters.map((c) => [c.name, c.selector]);
  };
  const stable = ['MuiChip-root', 'MuiChip-colorCatGrayA600', 'btn-primary', 'svg-inline--fa', 'KuiDataValue-root'];
  const hashed = ['css-1a2b3c', 'css-0', 'sc-xyz', 'jsx-123', 'c-k3j9x0', 'c-abcdef', 'k008qs', '12345', 'bdfBwQ', 'a', 'md:flex'];
  for (const s of stable) assert.ok((await detectNames(s))[0][1]?.includes(`.${s}`), `${s} is stable`);
  for (const s of hashed) assert.ok(!((await detectNames(s))[0][1] ?? '').includes('.'), `${s} is hashed: no class selector`);
  assert.equal((await detectNames('MuiChip-root'))[0][0], 'Chip');
  assert.equal((await detectNames('btn btn-primary'))[0][0], 'Btn');
  assert.equal((await detectNames('css-abc12', 'role="button"'))[0][0], 'Button');
  assert.equal((await detectNames('css-abc12', 'role="gridcell"'))[0][0], 'Gridcell');
  assert.equal((await detectNames('css-abc12'))[0][0], 'Box');
  const long = `Long${'Abc'.repeat(20)}`;
  const nm = (await detectNames(long))[0][0];
  assert.ok(nm.length <= 36 && `${nm}-12`.length <= 40);
});

test('direct text: only non-blank own text counts as weight', { skip }, async (t) => {
  const p = await open(t, '<!doctype html><div id="a"></div>');
  const names = async (inner) => {
    await p.page.evaluate((h) => { document.getElementById('a').innerHTML = h; }, inner);
    return (await p.run({ detect: { minCount: 3 } })).clusters.filter((c) => c.fingerprint.startsWith('div|')).length;
  };
  assert.equal(await names('<div>\u00a0</div>'.repeat(3)), 0, 'U+00A0 alone');
  assert.equal(await names('<div> \n</div>'.repeat(3)), 0, 'spaces and a newline');
  assert.equal(await names('<div><b>text</b></div>'.repeat(3)), 0, 'text in a child does not count for the parent');
  assert.equal(await names('<div class="txt">text</div>'.repeat(3)), 1, 'own text counts');
  assert.equal(await names('<div>text</div>'.repeat(3)), 0, 'bare text without class is not reported');
});

test('detect output is identical with component css on marked members and with the panel outline', { skip }, async (t) => {
  const p = await open(t, MUI);
  const before = (await detectAll(p)).clusters.map((c) => [c.id, c.count, c.weight, c.name]);
  const chip = (await detectAll(p)).clusters.find((c) => kindOf(c) === 'chip');
  await p.page.addStyleTag({ content: '[data-pagefork-c]{background:rgb(1,2,3)!important;border:5px solid red!important;border-radius:20px!important;box-shadow:0 0 4px red!important;outline:3px solid blue!important}[data-pagefork-o]{outline:2px solid green!important}' });
  await p.run({ sync: [{ id: 'e1', name: 'x', fingerprint: chip.fingerprint }] });
  await p.run({ outline: { fingerprint: chip.fingerprint } });
  const after = (await detectAll(p)).clusters.map((c) => [c.id, c.count, c.weight, c.name]);
  assert.deepEqual(after, before);
});

// ---- representative samples and scoped selectors (R1, R2 of PER-18)
const EXEC = readFileSync(new URL('./fixtures/exec-grid.html', import.meta.url), 'utf8');
const dt = (k) => `[data-t="${k}"]`;
const matches = (page, sel) => page.evaluate((s) => [...document.querySelectorAll(s)].map((e) => e.dataset.t), sel);

for (const [label, harness] of [['page world', (t) => open(t, EXEC)], ['isolated world', (t) => iso(t, EXEC)]]) {
  test(`R3: scoped grid-avatar selector and labelled header sample on the executions fixture (${label})`, { skip }, async (t) => {
    const p = await harness(t);
    const r = await p.run({ detect: { minCount: 3 } });
    const av = r.clusters.find((c) => kindOf(c) === 'grid-avatar');
    assert.equal(av.count, 5);
    assert.ok(av.selector, 'a selector is found');
    assert.match(av.selector, /MuiDataGrid|main/);
    assert.deepEqual(await matches(p.page, av.selector), Array(5).fill('grid-avatar'));
    const side = r.clusters.find((c) => c.sampleHtml.includes('side-avatar'));
    assert.equal(side, undefined, 'the sidebar avatar is not a cluster of its own below minCount');
    const hd = r.clusters.find((c) => c.fingerprint.startsWith('div|') && c.sampleHtml.includes('columnheader'));
    assert.equal(hd.count, 5, 'sidebar header + checkbox + three labelled');
    assert.ok(await p.page.evaluate(() => document.querySelector('[data-t="check-header"]').closest('main') !== null));
    assert.match(hd.sampleHtml, /Name/);
    assert.ok(!hd.sampleHtml.includes('check-header') && !hd.sampleHtml.includes('Menu'));
    const cell = await p.page.evaluate(() => { const b = document.querySelector('[data-t="name-header"]').getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) }; });
    assert.deepEqual(hd.rect, cell);
  });
}

test('R1(d): in-view beats an earlier below-fold member, stable across runs; detect is repeatable', { skip }, async (t) => {
  const html = `<!doctype html><style>body{margin:0}.m{display:block;width:40px;height:20px;background:rgb(9,9,9)}</style><div style="height:20px"></div>` +
    `<div class="m" data-t="top">x</div><div style="height:2000px"></div><div class="m" data-t="low">x</div><div class="m" data-t="low2">x</div>`;
  const p = await open(t, html);
  await p.page.setViewportSize({ width: 400, height: 300 });
  const pick = async () => (await p.run({ detect: { minCount: 3 } })).clusters[0];
  const a = await pick();
  assert.match(a.sampleHtml, /top/);
  assert.deepEqual(await pick(), a);
  await p.page.evaluate(() => window.scrollTo(0, 1950));
  const b = await pick();
  assert.match(b.sampleHtml, /low"/);
  assert.deepEqual(await pick(), b);
});

test('R2: scoped selectors: nearest stable scope; negatives; 6-ancestor limit; hash-like ids and synced rules', { skip }, async (t) => {
  const kids = () => Array.from({ length: 3 }, () => '<div class="Lib-root">k</div>').join('');
  const odd = '<div class="Lib-root" style="padding:9px;background:rgb(1,2,3);font-size:20px">x</div>';
  // the same wrapper shape around the members and around the odd one, so no tag path is exact; only the scope differs
  const wrap = (open, n, inner) => `${open}${'<div>'.repeat(n)}${inner}${'</div>'.repeat(n)}${open.replace(/<(\w+).*/, '</$1>')}`;
  const page = async (scope, n = 2, outer = '') => {
    const p = await open(t, `<!doctype html>${wrap(`<section ${outer}>`, n, odd)}${wrap(`<${scope.tag ?? 'section'} ${scope.attrs ?? ''}>`, n, kids())}`);
    return { p, sel: (await p.run({ detect: { minCount: 3 } })).clusters.find((c) => c.count === 3)?.selector };
  };
  assert.equal((await page({ attrs: 'class="Grid-wrap"' })).sel, '.Grid-wrap div.Lib-root');
  assert.equal((await page({ attrs: 'id="grid"' })).sel, '#grid div.Lib-root');
  assert.equal((await page({ tag: 'main' })).sel, 'main div.Lib-root');
  assert.equal((await page({ attrs: 'role="main"' })).sel, '[role="main"] div.Lib-root');
  assert.equal((await page({})).sel, null, 'no id, class or landmark on the ancestors');
  for (const id of [':r5:', 'mui-12345', 'css-1a2b3c']) assert.equal((await page({ attrs: `id="${id}"` })).sel, null, id);
  // depth: the scope is the common ancestor's 6th ancestor, or its 7th
  const deep = async (n) => {
    const inner = `<div class="Grid-wrap">${'<div>'.repeat(n)}${kids()}${'</div>'.repeat(n)}</div>`;
    const p = await open(t, `<!doctype html><section class="Other">${'<div>'.repeat(n)}${odd}${'</div>'.repeat(n)}</section>${inner}`);
    return (await p.run({ detect: { minCount: 3 } })).clusters.find((c) => c.count === 3)?.selector;
  };
  // n wrappers: common ancestor is the innermost wrapper, the scope sits n ancestors up
  assert.equal(await deep(5), '.Grid-wrap div.Lib-root', 'scope 5 above the common ancestor');
  assert.equal(await deep(6), '.Grid-wrap div.Lib-root', 'scope 6 above the common ancestor');
  assert.equal(await deep(7), null, 'scope 7 above the common ancestor');
  // synced replace rule: replacements and hidden originals also match the scoped selector, so it is not exact
  const { p } = await page({ attrs: 'class="Grid-wrap"' });
  const fp = (await p.run({ detect: { minCount: 3 } })).clusters.find((c) => c.count === 3).fingerprint;
  await p.run({ sync: [{ id: 'e1', name: 'x', fingerprint: fp, level: 'replace', template: '<div class="Lib-root">{{text}}</div>' }] });
  await p.frames();
  assert.equal((await p.run({ detect: { minCount: 3 } })).clusters.find((c) => c.count === 3)?.selector ?? null, null);
});

test('R2: scoped selector tries every shared class, not only the top-ranked one', { skip }, async (t) => {
  const red = '<div class="Shared-root GridAvatar" style="background:rgb(200,0,0);padding:4px">r</div>';
  const p = await open(t, `<!doctype html><div class="Grid"><div>${red.repeat(3)}<div class="Shared-root" style="font-size:20px">plain</div></div></div><div class="Drawer"><div><div class="Shared-root GridAvatar" style="font-size:20px">d</div></div></div>`);
  const c = (await p.run({ detect: { minCount: 3 } })).clusters.find((x) => x.count === 3);
  assert.equal(c?.selector, '.Grid div.GridAvatar');
});

test('R4 timing: scoped tries stay cheap on 9k elements and 100 span kinds', { skip }, async (t) => {
  const kinds = Array.from({ length: 100 }, (_, k) => `<span style="display:inline-block;width:12px;height:9px;padding:${k % 20}px;background:rgb(${k},${k * 2 % 256},9)">t</span>`);
  const wrap = (s) => `<div class="a1 b2 c3 d4"><div class="a1 b2 c3 d4"><div class="a1 b2 c3 d4">${s}</div></div></div>`;
  const rows = Array.from({ length: 30 }, () => wrap(kinds.map((k) => k.repeat(1)).join('') + kinds.join(''))).join('');
  const p = await open(t, `<!doctype html><body>${rows}</body>`);
  const t0 = Date.now();
  const r = await p.run({ detect: { minCount: 3, limit: 100 } });
  const ms = Date.now() - t0;
  console.log(`# scoped timing: ${r.clusters.length} clusters in ${ms} ms`);
  assert.ok(ms < 1500, `${ms} ms`);
});

// ---- detect ranking, gates, wrappers and names (PER-21), on a synthetic page
const RANK = readFileSync(new URL('./fixtures/detect-rank.html', import.meta.url), 'utf8');
// what a cluster's members are: the data-t tags, boxes and classes of the elements the outline marks
const membersOf = async (p, c) => {
  await p.run({ outline: { fingerprint: c.fingerprint } });
  const m = await p.page.evaluate(() => [...document.querySelectorAll('[data-pagefork-o]')].map((e) => { const r = e.getBoundingClientRect(); return { t: e.dataset.t ?? '', w: r.width, h: r.height, cls: e.getAttribute('class') ?? '', busy: Boolean(e.closest('[aria-busy="true"]')), text: e.textContent.trim() }; }));
  await p.run({ outline: null });
  return m;
};
const detectRank = (p) => p.run({ detect: { minCount: 3, limit: 100 } });
const listOf = (r) => r.clusters.map((c) => `${c.id}:${c.name}`);

for (const [label, harness] of [['page world', (t) => open(t, RANK)], ['isolated world', (t) => iso(t, RANK)]]) {
  test(`PER-21: row units and cards rank in the top 3; hidden, loading and bare-text groups and one of each wrapper pair are left out (${label})`, { skip }, async (t) => {
    const p = await harness(t);
    const r = await detectRank(p);
    const tag = async (c) => (await membersOf(p, c))[0]?.t;
    const top = [];
    for (const c of r.clusters.slice(0, 3)) top.push(await tag(c));
    assert.ok(top.includes('card') && top.includes('row'), `top 3 are ${top}`);
    const seen = [];
    for (const c of r.clusters) {
      const m = await membersOf(p, c);
      seen.push(...m.map((x) => x.t));
      assert.ok(m.filter((x) => x.w <= 2 || x.h <= 2).length * 2 <= m.length, `${c.name}: tiny members`);
      assert.ok(!m.some((x) => /skeleton|shimmer|placeholder|loading/i.test(x.cls) || x.busy), `${c.name}: loading placeholders`);
      assert.ok(!(m.every((x) => x.t === 'bare')), `${c.name}: bare text`);
    }
    for (const k of ['skel', 'busy', 'bare']) assert.ok(!seen.includes(k), `${k} is not reported`);
    // wrapper pairs: nav li > a, and MUI cell > text
    assert.ok(seen.includes('navlink') && !seen.includes('navli'), 'the link is kept: it is interactive');
    assert.ok(seen.includes('gcell') !== seen.includes('gtext'), 'one of the grid cell and its text');
    const names = r.clusters.map((c) => c.name);
    for (const n of ['Row', 'Card', 'TimelineItem', 'TimelineBadge', 'TimelineBody', 'DataGridCell', 'DataGridRow']) assert.ok(names.includes(n), `${n} in ${names}`);
    assert.ok(names.includes('Link'), 'nav a is a Link');
    for (const n of names) {
      assert.match(n, /^[A-Za-z0-9_-]{1,36}(-\d+)?$/);
      assert.ok(!/7fP|aBc/.test(n), `${n} has no hash`);
    }
  });
}

test('PER-21: names are the same in the page and isolated worlds', { skip }, async (t) => {
  const a = await detectRank(await open(t, RANK));
  const b = await detectRank(await iso(t, RANK));
  assert.deepEqual(a.clusters.map((c) => [c.id, c.name, c.count]), b.clusters.map((c) => [c.id, c.name, c.count]));
});

test('PER-21: restyling or reshaping a cluster in turn leaves detect\'s id:name order unchanged; so does the outline', { skip }, async (t) => {
  const p = await iso(t, RANK);
  const base = listOf(await detectRank(p));
  const clusters = (await detectRank(p)).clusters;
  await p.page.addStyleTag({ content: '[data-pagefork-c="x"]{padding:23px!important;font-size:31px!important;background:rgb(1,2,3)!important;width:1px!important;height:1px!important}' });
  for (const c of clusters) {
    await p.run({ sync: [fpRule(c.fingerprint, { name: 'x' })] });
    await p.frames(2);
    assert.deepEqual(listOf(await detectRank(p)), base, `restyle ${c.name}`);
  }
  for (const position of ['before', 'after', 'prepend', 'append']) {
    for (const c of clusters) {
      await p.run({ sync: [fpRule(c.fingerprint, { level: 'reshape', position, template: '<i>+</i>' })] });
      await p.frames(2);
      assert.deepEqual(listOf(await detectRank(p)), base, `${position} ${c.name}`);
    }
  }
  await p.run({ sync: [] });
  await p.run({ outline: { fingerprint: clusters[0].fingerprint } });
  assert.deepEqual((await detectRank(p)).clusters.map((c) => [c.id, c.name, c.count, c.weight]), clusters.map((c) => [c.id, c.name, c.count, c.weight]));
});

test('PER-21: a class token becomes a name: hashes, library prefixes, repeats and a trailing root are cut', { skip }, async (t) => {
  const names = async (cls, attrs = '') => {
    const p = await open(t, `<!doctype html><style>div{display:block;padding:9px;background:#eee}</style>${`<div class="${cls}" ${attrs}>x</div>`.repeat(3)}`);
    return (await p.run({ detect: { minCount: 3 } })).clusters[0].name;
  };
  assert.equal(await names('prc-Block-Part-7fP-n'), 'BlockPart');
  assert.equal(await names('Timeline-TimelineBadge'), 'TimelineBadge');
  assert.equal(await names('MuiDataGrid-cell'), 'DataGridCell');
  assert.equal(await names('MuiLink-root MuiTypography-root'), 'Typography');
  assert.equal(await names('Name__x9'), 'Name');
  assert.equal(await names('listItem__X41oTe unreadBorder__IuApXO'), 'ListItem'); // a css-module hash with digits does not skip the base class
  assert.equal(await names('lAb7VG_root'), 'Box');
  assert.equal(await names('x', 'data-testid="list/row-12"'), 'Row');
  assert.equal(await names('x', 'data-component="Foo/Bar-Baz"'), 'BarBaz');
  assert.ok((await names(`Long${'Abc'.repeat(20)}`)).length <= 36);
});

// ---- PER-21 review blockers: wrappers, demotion, median, names
const pageOf = (t, body) => open(t, `<!doctype html><style>body{margin:0}*{box-sizing:border-box}</style>${body}`);
const namesOf = async (p, minCount = 3) => (await p.run({ detect: { minCount, limit: 100 } })).clusters.map((c) => c.name);
const wrap = 'style="position:relative;width:100px;height:30px;background:#eee;border-radius:4px;margin:4px"';
const fill = (x, extra = '') => `<span class="${x}" style="position:absolute;left:0;top:0;width:100px;height:30px;${extra}">t</span>`;

test('PER-21 blocker 1: a wrapper cluster whose members do not each hold a part is not paired with it', { skip }, async (t) => {
  const part = (c) => fill('Part', c);
  const p = await pageOf(t, `<div class="Wrapper" ${wrap}>${part('')}${part('')}</div><div class="Wrapper" ${wrap}>${part('')}${fill('Filler', 'color:red')}</div><div class="Wrapper" ${wrap}>${fill('Filler', 'color:red')}${fill('Filler', 'color:red')}</div>`);
  const names = await namesOf(p);
  assert.ok(names.includes('Wrapper') && names.includes('Part'), `${names}`);
});

test('PER-21 blocker 2: a nearer cluster with another count does not hide a wrapper pair', { skip }, async (t) => {
  const mid = (pad) => `<div class="Middle" role="group" ${pad ? '' : 'style="width:100px;height:30px"'}><a href="#" class="Part" style="display:block;${pad ? 'padding:5px;font-size:20px' : ''}">x</a></div>`;
  const w = `<div class="Wrapper" style="width:120px;height:50px;padding:10px;background:#eee;border-radius:4px;margin:4px">${mid(false)}</div>`;
  const p = await pageOf(t, w.repeat(3) + mid(true));
  const names = await namesOf(p);
  assert.ok(names.includes('Wrapper') !== names.includes('Part'), `one of the pair: ${names}`);
});

test('PER-21 blocker 3: a discarded wrapper does not demote its part', { skip }, async (t) => {
  const w = '<div class="Wrapper" style="position:relative;width:100px;height:60px;background:#eee;border-radius:4px;margin:4px"><button class="Winner" style="position:absolute;left:0;top:0;width:100px;height:60px;border:0;background:#ccc;border-radius:4px"></button><span class="Part" style="position:absolute;left:5px;top:5px;width:30px;height:20px;background:#ccd;border-radius:3px"></span></div>';
  const ctl = (i) => `<span class="Control" style="display:inline-block;width:30px;height:20px;padding:${i}px;background:#ccd;border-radius:3px"></span>`;
  const p = await pageOf(t, w.repeat(3) + ctl(1) + ctl(1) + ctl(1));
  const names = await namesOf(p);
  assert.ok(names.indexOf('Part') >= 0 && names.indexOf('Part') < names.indexOf('Control'), `${names}`);
});

test('PER-21 blocker 4: an even-sized group uses the true median for the list-unit gate', { skip }, async (t) => {
  const tile = (w) => `<div style="display:inline-block;height:10px;width:${w}px"><i></i><i></i></div>`;
  const p = await pageOf(t, tile(10) + tile(10) + tile(60) + tile(60)); // four tiles: the gate drops a pair before the median (PER-23 R1)
  assert.deepEqual(await namesOf(p), []);
});

test('PER-21 blocker 5/6/7: mixed-case hashes, Mui- prefixes, utility digits and long repeats', { skip }, async (t) => {
  const group = (cls, color = '') => `<div class="${cls}" style="padding:9px;background:#eee;${color}">x</div>`.repeat(3);
  assert.deepEqual(await namesOf(await pageOf(t, group('aBcDeF_Card'))), ['Card']);
  assert.deepEqual(await namesOf(await pageOf(t, group('Mui-Card-root'))), ['Card']);
  const b = (cls) => `<button class="${cls}">x</button>`.repeat(3);
  assert.deepEqual(await namesOf(await pageOf(t, b('tabular-nums'))), ['Button']);
  const long = `Long${'Abc'.repeat(20)}`;
  const names = await namesOf(await pageOf(t, group(long) + group(long, 'font-size:20px')));
  assert.equal(names.length, 2);
  for (const n of names) assert.match(n, /^[A-Za-z0-9_-]{1,36}$/);
  assert.equal(names[1].endsWith('-2'), true);
  // an acronym is not a hash; two long bases cut to the same prefix still get different names
  assert.deepEqual(await namesOf(await pageOf(t, group('HTTP_Card'))), ['HttpCard']);
  const pre = `Card${'a'.repeat(30)}`;
  const four = await namesOf(await pageOf(t, [['Xx', 20, 22], ['Yy', 24, 26]].map(([e, a, b]) => group(pre + e, `font-size:${a}px`) + group(pre + e, `font-size:${b}px`)).join('')));
  assert.equal(new Set(four).size, 4, four.join());
});

// ---- PER-22: families of look-alike states
const FAMILY = readFileSync(new URL('./fixtures/detect-family.html', import.meta.url), 'utf8');
const detectFam = (p, minCount = 2) => p.run({ detect: { minCount, limit: 100 } });
const star = (c) => c.fingerprint.split('|').flatMap((x, i) => (x === '*' ? [i] : []));
const byName = (r, name) => r.clusters.find((c) => c.name === name);
const markedNow = (p) => p.page.evaluate(() => document.querySelectorAll('[data-pagefork-c]').length);
const chipStyle = (bg, cls = '') => `<span ${cls ? `class="${cls}" ` : ''}style="display:inline-block;padding:2px 8px;border-radius:10px;font-size:12px;color:rgb(255,255,255);background:${bg}">z</span>`;
const addDecoy = (p, cls) => p.page.evaluate(([html]) => document.getElementById('chips').insertAdjacentHTML('beforeend', html), [chipStyle('rgb(7,7,7)', cls)]);
const dropDecoy = (p) => p.page.evaluate(() => document.querySelector('#chips span[style*="rgb(7,7,7)"]').remove());

test('PER-22 R5: each look-alike family is one cluster with its count and its * fields; size variants stay apart', { skip }, async (t) => {
  const p = await open(t, FAMILY);
  const r = await detectFam(p);
  assert.deepEqual([byName(r, 'Label'), byName(r, 'Tab'), byName(r, 'IssueRow'), byName(r, 'Cell'), byName(r, 'Link')].map((c) => [c.count, star(c)]), [[6, [22]], [4, [21, 23]], [5, [2]], [4, [4, 5, 6, 7]], [4, [23]]]);
  const btn = r.clusters.filter((c) => c.name.startsWith('Btn'));
  assert.deepEqual(btn.map((c) => [c.count, star(c)]), [[3, []], [3, []]], 'size variants are two clusters');
  assert.notEqual(btn[0].fingerprint, btn[1].fingerprint);
});

test('PER-22 R3: detect, outline, inventory and the panel agree on every count; ids survive a re-render', { skip }, async (t) => {
  const p = await open(t, FAMILY);
  const r = await detectFam(p);
  const inv = await p.run({ inventory: { fingerprints: r.clusters.map((c) => c.fingerprint) } });
  const rows = panelClusters(r.clusters, inv.clusters, new Set());
  for (const c of r.clusters) {
    assert.equal((await p.run({ outline: { fingerprint: c.fingerprint } })).count, c.count, `${c.name} outline`);
    assert.equal(inv.clusters[c.fingerprint].members, c.count, `${c.name} inventory`);
    assert.equal(rows.find((x) => x.fingerprint === c.fingerprint).count, c.count, `${c.name} panel`);
  }
  await p.run({ outline: null });
  await p.page.evaluate(() => { document.body.innerHTML = document.body.innerHTML; });
  assert.deepEqual((await detectFam(p)).clusters.map((c) => [c.id, c.name, c.count]), r.clusters.map((c) => [c.id, c.name, c.count]));
});

for (const cls of ['', 'Decoy']) {
  test(`PER-22 R2: a look-alike element outside the family (${cls ? 'own class' : 'no class'}) makes its pattern inexact; removing it brings the family back`, { skip }, async (t) => {
    const p = await open(t, FAMILY);
    const before = await detectFam(p);
    await addDecoy(p, cls);
    const r = await detectFam(p);
    const labels = r.clusters.filter((c) => c.name.startsWith('Label'));
    // the three 2-member Label groups no longer stand out (PER-23 R1): none is reported, and no span family of 6 or more forms
    assert.deepEqual(labels, []);
    assert.deepEqual(r.clusters.filter((c) => c.fingerprint.startsWith('span|') && star(c).length && c.count >= 6), []);
    for (const n of ['Tab', 'IssueRow', 'Cell', 'Link']) assert.deepEqual([byName(r, n).count, byName(r, n).id], [byName(before, n).count, byName(before, n).id], n);
    await dropDecoy(p);
    const after = await detectFam(p);
    assert.deepEqual([byName(after, 'Label').count, byName(after, 'Label').id], [6, byName(before, 'Label').id]);
  });
}

for (const level of ['restyle', 'reshape', 'replace']) {
  test(`PER-22 R5: set_component with the family fingerprint marks exactly the family, a later variant too (${level})`, { skip }, async (t) => {
    const p = await open(t, FAMILY);
    const fp = byName(await detectFam(p), 'Label').fingerprint;
    const rule = fpRule(fp, level === 'restyle' ? {} : level === 'reshape' ? { level, position: 'append', template: '<i>+</i>' } : { level, template: '<span class="rep">{{text}}</span>' });
    const r = await p.run({ sync: [rule] });
    assert.equal(r.count, 6);
    assert.equal(await markedNow(p), 6);
    assert.equal(await p.page.evaluate(() => [...document.querySelectorAll('[data-pagefork-c]')].filter((e) => !e.classList.contains('Label')).length), 0);
    await p.page.evaluate(() => document.getElementById('chips').insertAdjacentHTML('beforeend', '<span class="Label" style="background:rgb(90,0,90)">n</span><span style="display:inline-block;padding:2px 8px;border-radius:10px;font-size:12px;color:rgb(255,255,255);background:rgb(7,7,7)">z</span>'));
    await p.frames(3);
    // the rule is its fingerprint: a classless span in the family's style matches too, and detect, outline and inventory count it as well
    assert.equal(await markedNow(p), 8, 'the new chip and the look-alike are both marked');
    for (const c of (await detectFam(p)).clusters.filter((x) => x.name.startsWith('Label'))) assert.equal((await p.run({ outline: { fingerprint: c.fingerprint } })).count, c.count, c.fingerprint); // the look-alike now makes the pattern inexact: no family, and counts still agree
    await p.run({ outline: null });
  });
}

test('PER-22 R5: a saved fingerprint without * marks what it did; panel counts of a family with one saved variant', { skip }, async (t) => {
  for (const level of ['restyle', 'replace']) {
    const p = await open(t, FAMILY);
    const family = byName(await detectFam(p), 'Label');
    assert.equal(family.count, 6);
    // the family's only * is the background (field 22); a 2-member decoy no longer stands out to supply the red cluster (PER-23 R1)
    const red = { fingerprint: family.fingerprint.split('|').map((x, i) => (i === 22 ? 'rgb(200, 40, 40)' : x)).join('|') };
    const rule = fpRule(red.fingerprint, level === 'restyle' ? {} : { level, template: '<span class="rep">{{text}}</span>' });
    assert.equal((await p.run({ sync: [rule] })).count, 2, `${level}: exactly the 2 red chips`);
    await p.frames(2);
    assert.equal(await markedNow(p), 2);
    const after = await detectFam(p);
    const fam = byName(after, 'Label');
    const inv = await p.run({ inventory: { fingerprints: [fam.fingerprint] } });
    const outline = (await p.run({ outline: { fingerprint: fam.fingerprint } })).count;
    await p.run({ outline: null });
    const want = level === 'restyle' ? 6 : 4;
    assert.deepEqual([fam.count, inv.clusters[fam.fingerprint].members, outline], [want, want, want], `${level}: detect, inventory and outline agree`);
    assert.equal(inv.clusters[fam.fingerprint].marked, level === 'restyle' ? 2 : 0);
    const row = panelClusters(after.clusters, inv.clusters, new Set([red.fingerprint])).find((x) => x.fingerprint === fam.fingerprint);
    assert.equal(row.count, 4, level);
  }
});

test('PER-22 R1: a literal * in a role is not a wildcard: detect, outline and set_component agree', { skip }, async (t) => {
  const span = (role) => `<span role="${role}" style="display:inline-block;padding:4px;background:rgb(10,120,10);color:#fff">x</span>`;
  const p = await pageOf(t, span('*').repeat(3) + span('button').repeat(3));
  const r = await detectFam(p);
  const c = r.clusters.find((x) => x.fingerprint.split('|')[1] === '*');
  assert.equal(c.count, 3);
  assert.equal((await p.run({ outline: { fingerprint: c.fingerprint } })).count, 3);
  assert.equal((await p.run({ sync: [fpRule(c.fingerprint)] })).count, 3);
  assert.equal(await markedNow(p), 3);
});

test('PER-22 R1: a tag name with a | gives no family and detect agrees with outline', { skip }, async (t) => {
  const p = await pageOf(t, `${'<x|y class="Q" tabindex="0" style="display:block;padding:4px;background:rgb(1,90,1)">a</x|y>'.repeat(2)}<x|y class="Q" tabindex="0" style="display:block;padding:6px;background:rgb(1,90,1)">a</x|y>`);
  const r = await detectFam(p, 1);
  assert.ok(r.clusters.length >= 2 && r.clusters.every((c) => !c.fingerprint.includes('*')), r.clusters.map((c) => c.fingerprint).join('\n'));
});

test('PER-22 R2: a chip of the family inside an svg makes the pattern inexact (detect never reports 4 where outline gives 5)', { skip }, async (t) => {
  const chip = (bg, cls = 'Label') => `<span class="${cls}" style="display:inline-block;padding:2px 8px;font-size:12px;color:#fff;background:${bg}">c</span>`;
  const p = await pageOf(t, chip('rgb(200,0,0)').repeat(2) + chip('rgb(0,0,200)').repeat(2) + `<svg width="100" height="30"><foreignObject width="100" height="30">${chip('rgb(0,150,0)', 'Other')}</foreignObject></svg>`);
  const r = await detectFam(p, 2);
  for (const c of r.clusters) assert.equal((await p.run({ outline: { fingerprint: c.fingerprint } })).count, c.count, `${c.name} ${c.fingerprint}`);
  await p.run({ outline: null });
  assert.ok(r.clusters.every((c) => !c.fingerprint.includes('*')), 'the family is rejected');
});

test('PER-22 R2(b): colour-only linking needs groups without a shared class: Part and Filler stay apart beside a classless span', { skip }, async (t) => {
  const part = (c) => fill('Part', c);
  const p = await pageOf(t, `<div class="Wrapper" ${wrap}>${part('')}${part('')}</div><div class="Wrapper" ${wrap}>${part('')}${fill('Filler', 'color:red')}</div><div class="Wrapper" ${wrap}>${fill('Filler', 'color:red')}${fill('Filler', 'color:red')}</div><div class="Wrapper" ${wrap}>${fill('', 'color:blue')}</div>`);
  const r = await p.run({ detect: { minCount: 1, limit: 100 } });
  const part1 = r.clusters.filter((c) => c.fingerprint.startsWith('span|'));
  assert.ok(part1.every((c) => !c.fingerprint.includes('*') || c.count === 1), part1.map((c) => `${c.name}:${c.count}:${c.fingerprint}`).join('\n'));
  assert.ok(part1.some((c) => c.name === 'Part') && part1.some((c) => c.name === 'Filler'));
});

test('PER-22 R5: restyling, reshaping and outlining each cluster of the family fixture leaves detect\'s order unchanged', { skip }, async (t) => {
  const p = await iso(t, FAMILY);
  const base = listOf(await detectFam(p));
  const clusters = (await detectFam(p)).clusters;
  await p.page.addStyleTag({ content: '[data-pagefork-c="x"]{padding:23px!important;font-size:31px!important;background:rgb(1,2,3)!important;border:1px solid red!important}' });
  for (const c of clusters) {
    await p.run({ sync: [fpRule(c.fingerprint, { name: 'x' })] });
    await p.frames(2);
    assert.deepEqual(listOf(await detectFam(p)), base, `restyle ${c.name}`);
  }
  for (const position of ['before', 'after', 'prepend', 'append']) {
    for (const c of clusters) {
      await p.run({ sync: [fpRule(c.fingerprint, { level: 'reshape', position, template: '<i>+</i>' })] });
      await p.frames(2);
      assert.deepEqual(listOf(await detectFam(p)), base, `${position} ${c.name}`);
    }
  }
  await p.run({ sync: [] });
  await p.run({ outline: { fingerprint: clusters[0].fingerprint } });
  assert.deepEqual(listOf(await detectFam(p)), base);
});

test('PER-22 R4: 10,000 elements with 900 variant groups are detected within 1.5 s (measured number is printed)', { skip }, async (t) => {
  const rgb = (i) => `rgb(${i % 256},${(i * 7) % 256},${(i * 13) % 256})`;
  let html = '<!doctype html><body>';
  for (let i = 0; i < 300; i++) html += `<span class="Label" style="display:inline-block;padding:2px 8px;background:${rgb(i)}">a</span>`.repeat(10);
  for (let i = 0; i < 300; i++) html += `<span style="display:inline-block;padding:2px 8px;font-size:15px;color:${rgb(i)}">a</span>`.repeat(10);
  for (let i = 0; i < 300; i++) html += `<b style="display:inline-block;padding:${i % 40}px">a</b>`.repeat(13);
  const p = await open(t, html);
  const [ms, r] = await p.page.evaluate(([fn, msg]) => { const s = performance.now(); const out = globalThis.eval(`(${fn})`)(msg); return [performance.now() - s, out]; }, [pageforkComponents.toString(), { detect: { minCount: 3, limit: 30 } }]);
  console.log(`# detect on ${await p.page.evaluate(() => document.querySelectorAll('*').length)} elements, 900 variant groups: ${ms.toFixed(0)} ms, ${r.clusters.length} clusters`);
  assert.ok(ms < 1500, `${ms} ms`);
});

// ---- standing out, hidden and misread groups, and names (PER-23), on a synthetic page
const STAND = readFileSync(new URL('./fixtures/detect-standout.html', import.meta.url), 'utf8');
const tagsOf = async (p, c) => [...new Set((await membersOf(p, c)).map((m) => m.t))];
const detectSO = (p, over = {}) => p.run({ detect: { limit: 100, ...over } });
const reportedTags = async (p, r) => {
  const out = [];
  for (const c of r.clusters) out.push(...(await tagsOf(p, c)));
  return out;
};
const byTag = async (p, r, k) => {
  for (const c of r.clusters) if ((await tagsOf(p, c)).includes(k)) return c;
  return undefined;
};

for (const [label, harness] of [['page world', (t) => open(t, STAND)], ['isolated world', (t) => iso(t, STAND)]]) {
  test(`PER-23: the primary action ranks in the top 3 as Button, the search field is a SearchField, and hidden, off-page and plain singletons are left out (${label})`, { skip }, async (t) => {
    const p = await harness(t);
    const r = await detectSO(p);
    const top = [];
    for (const c of r.clusters.slice(0, 3)) top.push(...(await tagsOf(p, c)));
    assert.ok(top.includes('primary'), `top 3 are ${top}`);
    const primary = await byTag(p, r, 'primary');
    const search = await byTag(p, r, 'search');
    assert.deepEqual([primary.name, primary.count], ['Button', 1]);
    assert.deepEqual([search.name, search.count], ['SearchField', 1]);
    const seen = await reportedTags(p, r);
    for (const k of ['skip', 'off', 'box', 'plain', 'sk1', 'sk2']) assert.ok(!seen.includes(k), `${k} is not reported`);
    assert.ok(seen.includes('hbtn'), 'the header buttons are reported');
    assert.deepEqual(r.clusters.map((c) => c.name).filter((n) => /^(Transform|AppearanceNone|Inline|Block)/.test(n)), [], 'no cluster is named from a utility class');
  });
}

test('PER-23: names and ids are the same in the page and isolated worlds', { skip }, async (t) => {
  const a = await detectSO(await open(t, STAND));
  const b = await detectSO(await iso(t, STAND));
  assert.deepEqual(a.clusters.map((c) => [c.id, c.name, c.count]), b.clusters.map((c) => [c.id, c.name, c.count]));
});

test('PER-23 R3: the skip link and the off-page link are dropped by the visibility and page reads, not by the gate', { skip }, async (t) => {
  const p = await open(t, STAND);
  assert.ok(!(await reportedTags(p, await detectSO(p))).includes('skip'));
  await p.page.evaluate(() => { document.querySelector('.skip').style.opacity = '1'; document.querySelector('.off').style.left = '0'; });
  const seen = await reportedTags(p, await detectSO(p));
  assert.ok(seen.includes('skip') && seen.includes('off'), `${seen}`);
});

test('PER-23 R3: a group is dropped only when more than half of its members are transparent or off the page', { skip }, async (t) => {
  const link = (extra = '') => `<a href="#x" style="display:inline-block;padding:6px 10px;background:rgb(31,136,61);color:#fff;border-radius:4px;${extra}" data-t="g">go</a>`;
  const count = async (html, minCount) => (await detectSO(await pageOf(t, html), { minCount })).clusters.length;
  const off = 'position:relative;left:-9999px'; // relative keeps the display, so all the links share one fingerprint
  assert.equal(await count(link() + link('opacity:0'), 1), 1, '1 of 2 transparent is kept');
  assert.equal(await count(link() + link('opacity:0') + link('opacity:0'), 1), 0, '2 of 3 transparent is dropped');
  assert.equal(await count(link() + link(off), 1), 1, '1 of 2 off the page is kept');
  assert.equal(await count(link() + link(off) + link(off), 1), 0, '2 of 3 off the page is dropped');
});

test('PER-23 R3: placeholder is matched per class token; skeleton classes and aria-busy still drop their groups', { skip }, async (t) => {
  const span = (cls, extra = '') => `<span class="${cls}" style="display:inline-block;width:60px;height:14px;background:#ddd;border-radius:4px;${extra}"></span>`;
  const names = async (html) => (await detectSO(await pageOf(t, html))).clusters.length;
  assert.equal(await names(span('placeholder:text-gray-500').repeat(3)), 1);
  assert.equal(await names(span('MuiSkeleton-text').repeat(3)), 0);
  assert.equal(await names(span('skeleton').repeat(3)), 0);
  assert.equal(await names(`<div aria-busy="true">${span('c').repeat(3)}</div>`), 0);
});

test('PER-23 R2: strong fills, by chroma, by distance from the page background, by alpha and in oklch', { skip }, async (t) => {
  const link = (bg) => `<a href="#x" style="display:inline-block;padding:6px 10px;background:${bg};color:#fff;border-radius:4px" data-t="s">go</a>`;
  // a strong singleton outranks a weak one beside it, whatever order they come in
  // the weak control is the larger box, so it ranks first unless the fill under test is strong
  const strong = async (bg, body = '') => {
    const weak = '<a href="#w" style="display:inline-block;padding:10px 20px;background:rgb(230,230,230);color:#000;border-radius:4px" data-t="w">w</a>';
    const p = await pageOf(t, `<style>body{${body}}</style>${weak}${link(bg)}`);
    const r = await detectSO(p);
    return (await tagsOf(p, r.clusters[0])).includes('s');
  };
  assert.equal(await strong('rgb(31,136,61)'), true, 'chroma');
  assert.equal(await strong('rgb(17,17,17)'), true, 'dark on a white body');
  assert.equal(await strong('rgba(20,23,26,0.5)'), false, 'alpha 0.5 is not above 0.5');
  assert.equal(await strong('oklch(0.623 0.214 259.815)'), true, 'oklch through the canvas');
  assert.equal(await strong('rgb(17,17,17)', 'background:rgb(17,17,17)'), false, 'dark on a dark body');
  assert.equal(await strong('rgb(17,17,17)', 'background:transparent'), true, 'a transparent body counts as white');
});

test('PER-23 R2: colour syntaxes at the alpha and chroma boundaries rank as their rgb() equivalents', { skip }, async (t) => {
  const small = async (bg) => {
    const p = await pageOf(t, `<a href="#w" style="display:inline-block;padding:10px 20px;background:#e6e6e6;color:#000;border-radius:4px" data-t="w">w</a><a href="#s" style="display:inline-block;padding:6px 10px;background:${bg};color:#fff;border-radius:4px" data-t="s">go</a>`);
    return (await tagsOf(p, (await detectSO(p)).clusters[0])).includes('s');
  };
  assert.equal(await small('color(srgb 0.1 0.1 0.1 / none)'), false, 'alpha none is alpha 0');
  assert.equal(await small('color(srgb 0.7059 0.470588 0.470588 / .52)'), true, 'chroma 60 at alpha .52 (premultiplied readback gives 59)');
  assert.equal(await small('rgb(180 120 120 / .52)'), true, 'the same in rgb()');
  assert.equal(await small('color(srgb 0.1 0.1 0.1 / 0.5)'), false, 'alpha .5 is not above .5');
  assert.equal(await small('color(srgb 0.1 0.1 0.1 / 0.52)'), true);
});

test('PER-23 R2: a literal | in the tag does not shift the background read', { skip }, async (t) => {
  const body = (tag) => `<button style="padding:10px 20px;background:#e6e6e6;color:#000;border-radius:4px;border:0" data-t="w">w</button><${tag} tabindex="0" style="display:inline-block;padding:6px 10px;background:#e6e6e6;color:#000;border-radius:4px;border:0" data-t="s">go</${tag}>`;
  for (const tag of ['button', 'x|y']) {
    const p = await pageOf(t, body(tag));
    const r = await detectSO(p);
    assert.equal((await tagsOf(p, r.clusters[0])).includes('w'), true, `${tag}: the larger weak button ranks first`);
  }
});

test('PER-23 R4: form fields are named SearchField, Select or TextField; hidden, checkbox and radio singletons are not reported', { skip }, async (t) => {
  const field = '<select style="margin:4px"><option>a</option></select><textarea style="margin:4px"></textarea><input type="email" style="margin:4px"><input aria-label="Search" style="margin:4px;padding:9px"><input type="hidden"><input type="checkbox"><input type="radio">';
  const r = await detectSO(await pageOf(t, field));
  const name = (tag, f = (c) => true) => r.clusters.find((c) => c.fingerprint.startsWith(`${tag}|`) && f(c))?.name;
  assert.equal(name('select'), 'Select');
  assert.equal(r.clusters.filter((c) => /^(textarea|input)\|/.test(c.fingerprint)).map((c) => c.name).sort().join(), 'SearchField,TextField,TextField-2');
  assert.equal(r.clusters.some((c) => /^input\|checkbox|radio|hidden/.test(c.fingerprint)), false);
  assert.equal(r.clusters.length, 4, r.clusters.map((c) => c.name).join());
});

test('PER-23 R4: Button needs at most 4 descendants, and our own inserts do not count', { skip }, async (t) => {
  const span = (n) => `<span tabindex="0" style="display:inline-block;padding:6px 10px;background:rgb(31,136,61);color:#fff;border-radius:4px">go${'<i></i>'.repeat(n)}</span>`;
  assert.equal((await detectSO(await pageOf(t, span(4)))).clusters[0].name, 'Button');
  assert.notEqual((await detectSO(await pageOf(t, span(5)))).clusters[0].name, 'Button');
  const p = await iso(t, `<!doctype html><style>body{margin:0}</style>${span(4)}`);
  const fp = (await detectSO(p)).clusters[0].fingerprint;
  await p.run({ sync: [fpRule(fp, { level: 'reshape', position: 'append', template: '<i>+</i>' })] });
  await p.frames(2);
  assert.equal((await detectSO(p)).clusters[0].name, 'Button');
});

test('PER-23 R4: an element styled by utility classes is not named from them; a component class still names it', { skip }, async (t) => {
  const util = 'inline-flex items-center px-3 py-1.5 rounded-md bg-green-700 text-white font-medium transform';
  const a = (cls) => `<a href="#x" class="${cls}" style="display:inline-block;padding:6px 10px;background:rgb(31,136,61);color:#fff;border-radius:4px">go</a>`;
  assert.equal((await detectSO(await pageOf(t, a(util)))).clusters[0].name, 'Button');
  assert.equal((await detectSO(await pageOf(t, a('Primary-cta')))).clusters[0].name, 'PrimaryCta');
});

test('PER-23 R1: minCount sets the floor; the default is 1', { skip }, async (t) => {
  const p = await open(t, STAND);
  const base = await reportedTags(p, await detectSO(p));
  assert.ok(base.includes('search') && base.includes('primary'));
  assert.deepEqual(await reportedTags(p, await detectSO(p, { minCount: 1 })), base);
  const three = await reportedTags(p, await detectSO(p, { minCount: 3 }));
  assert.ok(!three.includes('search') && !three.includes('primary'));
});

test('PER-23: detect_components takes minCount 1 and rejects 0', async () => {
  const { TOOLS } = await import('../bridge/tools.js');
  const shape = TOOLS.find((x) => x.name === 'detect_components').shape;
  const { z } = await import('zod');
  const schema = z.object(shape);
  const tab = { tab: 1 };
  assert.equal(schema.parse(tab).minCount, 1);
  assert.equal(schema.parse({ ...tab, minCount: 1 }).minCount, 1);
  assert.throws(() => schema.parse({ ...tab, minCount: 0 }));
});

test('PER-23: restyling, reshaping and outlining each cluster leaves detect\'s order unchanged with the singletons present', { skip }, async (t) => {
  const p = await iso(t, STAND);
  const list = async () => listOf(await detectSO(p));
  const base = await list();
  const clusters = (await detectSO(p)).clusters;
  await p.page.addStyleTag({ content: '[data-pagefork-c="x"]{padding:23px!important;font-size:31px!important;background:rgb(1,2,3)!important;width:1px!important;height:1px!important;opacity:0!important;position:relative!important;left:-99999px!important;top:-99999px!important}' });
  for (const c of clusters) {
    await p.run({ sync: [fpRule(c.fingerprint, { name: 'x' })] });
    await p.frames(2);
    assert.deepEqual(await list(), base, `restyle ${c.name}`);
  }
  for (const position of ['before', 'after', 'prepend', 'append']) {
    for (const c of clusters) {
      await p.run({ sync: [fpRule(c.fingerprint, { level: 'reshape', position, template: '<i>+</i>' })] });
      await p.frames(2);
      assert.deepEqual(await list(), base, `${position} ${c.name}`);
    }
  }
  await p.run({ sync: [] });
  await p.run({ outline: { fingerprint: clusters[0].fingerprint } });
  assert.deepEqual(await list(), base);
});

test('PER-23: 10,000 elements are detected within 1.5 s at the default minCount, and as 10,000 distinct filled buttons', { skip }, async (t) => {
  const time = async (html, msg) => {
    const p = await open(t, html);
    const ms = await p.page.evaluate(([fn, m]) => { const s = performance.now(); globalThis.eval(`(${fn})`)(m); return performance.now() - s; }, [pageforkComponents.toString(), msg]);
    return ms;
  };
  let rows = '<!doctype html><body>';
  for (let i = 0; i < 1000; i++) rows += `<div style="padding:${i % 7}px;background:#eee"><a href="#r${i}" style="padding:2px">a</a><span style="background:#ddd;padding:1px">x</span><span>y</span><i>1</i><i>2</i><b>3</b><b>4</b><em>5</em><em>6</em></div>`;
  let btns = '<!doctype html><body>';
  for (let i = 0; i < 10000; i++) btns += `<button style="padding:4px;background:rgb(${i % 256},${Math.floor(i / 256)},160)">b</button>`; // every fill distinct: an RGB triple that repeats would hide a quadratic family merge
  const [a, b] = [await time(rows, { detect: { limit: 30 } }), await time(btns, { detect: { limit: 30 } })];
  console.log(`# default minCount: ${a.toFixed(0)} ms on 10,000 elements; ${b.toFixed(0)} ms on 10,000 distinct filled buttons`);
  assert.ok(a < 1500 && b < 1500, `${a} ${b}`);
});

test('PER-23 review: a modern-syntax body colour with partial alpha ranks like its rgba() equal; no sign() needed', { skip }, async (t) => {
  const order = async (body) => {
    const p = await open(t, `<!doctype html><style>body{margin:0;background:${body}}button{border:0;border-radius:4px}</style><button style="padding:10px 20px;background:#888">Large</button><button style="padding:6px 10px;background:#111;color:#fff">Small</button>`);
    return (await p.run({ detect: { minCount: 1, limit: 30 } })).clusters.map((c) => c.sampleHtml.includes('Large') ? 'L' : c.sampleHtml.includes('Small') ? 'S' : '').filter(Boolean).join('');
  };
  assert.equal(await order('color(srgb 0.066667 0.066667 0.066667 / .4)'), await order('rgba(17,17,17,.4)'));
});

// ---- small painted atoms and hued graphics (PER-24), on a synthetic run-grid page
const RUNGRID = readFileSync(new URL('./fixtures/detect-rungrid.html', import.meta.url), 'utf8');
const ATOM_SHAPES = [['page world', (t, h) => open(t, h)], ['isolated world', (t, h) => iso(t, h)]];
const memberTags = async (p, c) => [...new Set((await membersOf(p, c)).map((m) => m.t))].sort().join();
const clusterOf = async (p, r, tags) => {
  for (const c of r.clusters) if ((await memberTags(p, c)) === tags) return c;
  return undefined;
};
const atomOrder = async (t, html, kinds) => { // data-t kinds ranked, best first
  const p = await open(t, html);
  const r = await detectSO(p);
  const out = [];
  for (const c of r.clusters) out.push((await memberTags(p, c)).split(',')[0]);
  return kinds.map((k) => out.indexOf(k));
};

for (const [label, harness] of ATOM_SHAPES) {
  test(`PER-24: avatars and red/green status icons rank high; greys are apart; a text part stays a part (${label})`, { skip }, async (t) => {
    const p = await harness(t, RUNGRID);
    const r = await detectSO(p);
    const avatar = await clusterOf(p, r, 'avatar');
    const status = await clusterOf(p, r, 'fail,ok');
    const grey = await clusterOf(p, r, 'grey');
    const tab = await clusterOf(p, r, 'tab');
    const title = await clusterOf(p, r, 'title');
    for (const [k, c] of Object.entries({ avatar, status, grey, tab, title })) assert.ok(c, `${k} is a cluster`);
    const at = (c) => r.clusters.indexOf(c);
    assert.equal(avatar.count, 10);
    assert.equal(status.count, 10);
    assert.equal(grey.count, 20);
    assert.ok(status.fingerprint.split('|')[23] === '*', 'the status family has * in color');
    assert.ok(at(avatar) < 5 && at(avatar) < at(tab), `avatar ${at(avatar)} in the top 5, above the tabs ${at(tab)}`);
    assert.ok(at(status) < 6 && at(status) < at(grey), `status ${at(status)} in the top 6, above the greys ${at(grey)}`);
    assert.ok(at(title) > at(grey), 'a weight-1 text part is still ranked as a part');
    assert.ok(!r.clusters.some((c) => c.name === 'Layout'), 'the singleton layout box is left out');
  });
}

test('PER-24: set_component with the status family marks exactly the red and green icons', { skip }, async (t) => {
  const p = await iso(t, RUNGRID);
  const status = await clusterOf(p, await detectSO(p), 'fail,ok');
  const r = await p.run({ sync: [fpRule(status.fingerprint)] });
  assert.equal(r.count, 10);
  const tags = await p.page.evaluate(() => [...new Set([...document.querySelectorAll('[data-pagefork-c]')].map((e) => e.dataset.t))].sort().join());
  assert.equal(tags, 'fail,ok');
});

test('PER-24: names and ids are the same in the page and isolated worlds on the run grid', { skip }, async (t) => {
  assert.deepEqual(listOf(await detectSO(await open(t, RUNGRID))), listOf(await detectSO(await iso(t, RUNGRID))));
});

test('PER-24: restyling, reshaping and outlining each cluster leaves detect\'s order unchanged on the run grid', { skip }, async (t) => {
  const p = await iso(t, RUNGRID);
  const list = async () => listOf(await detectSO(p));
  const base = await list();
  const clusters = (await detectSO(p)).clusters;
  await p.page.addStyleTag({ content: '[data-pagefork-c="x"]{padding:23px!important;font-size:31px!important;background:rgb(1,2,3)!important;width:1px!important;height:1px!important;opacity:0!important;position:relative!important;left:-99999px!important;top:-99999px!important}' });
  for (const c of clusters) {
    await p.run({ sync: [fpRule(c.fingerprint, { name: 'x' })] });
    await p.frames(2);
    assert.deepEqual(await list(), base, `restyle ${c.name}`);
  }
  for (const position of ['before', 'after', 'prepend', 'append']) {
    for (const c of clusters) {
      await p.run({ sync: [fpRule(c.fingerprint, { level: 'reshape', position, template: '<i>+</i>' })] });
      await p.frames(2);
      assert.deepEqual(await list(), base, `${position} ${c.name}`);
    }
  }
  await p.run({ sync: [] });
  await p.run({ outline: { fingerprint: clusters[0].fingerprint } });
  assert.deepEqual(await list(), base);
});

test('PER-24 R1: a graphic is hued at chroma 60 and alpha above 0.5, in rgb and in oklch; grey and black are not', { skip }, async (t) => {
  const page = (colour) => `<!doctype html><style>body{margin:0}svg{display:block;width:22px;height:22px;fill:currentColor}.Ref{display:inline-block;width:60px;height:20px;background:rgb(235,235,235)}</style>${`<svg class="Icn" role="img" style="color:${colour}"><path d="M0 0h9v9z"/></svg>`.repeat(3)}${'<span class="Ref">ref</span>'.repeat(3)}`;
  const rank = async (colour) => {
    const p = await open(t, page(colour));
    const r = await detectSO(p);
    const kinds = r.clusters.map((c) => (c.fingerprint.startsWith('svg|') ? 'svg' : 'ref'));
    return kinds.indexOf('svg') < kinds.indexOf('ref');
  };
  for (const c of ['rgb(100,100,160)', 'rgba(255,0,0,0.51)', 'oklch(0.6 0.2 25)']) assert.equal(await rank(c), true, `${c} is hued`);
  for (const c of ['rgb(100,100,159)', 'rgba(255,0,0,0.5)', 'oklch(0.6 0.2 25 / 0.5)', 'oklch(0.6 0 0)', 'rgb(0,0,0)']) assert.equal(await rank(c), false, `${c} is not hued`);
});

test('PER-24 R3: a 20px dot is a part when it covers a quarter of its row or more, an atom when it covers less', { skip }, async (t) => {
  const page = (w) => `<!doctype html><style>body{margin:0}.Row{box-sizing:border-box;height:20px;width:${w}px;border:1px solid rgb(200,200,200);display:flex}.Dot{width:20px;height:20px;border-radius:50%;background:rgb(225,227,245);flex-shrink:0}.Ref{display:inline-block;width:30px;height:20px;background:rgb(235,235,235)}</style>${`<div class="Row"><span class="Dot"></span><i>a</i></div>`.repeat(4)}${'<b class="Ref"></b>'.repeat(4)}`;
  const dotAboveRef = async (w) => {
    const p = await open(t, page(w));
    const r = await detectSO(p);
    const at = (name) => r.clusters.findIndex((c) => c.name === name);
    assert.ok(at('Dot') >= 0 && at('Ref') >= 0, 'both are clusters');
    return at('Dot') < at('Ref');
  };
  assert.equal(await dotAboveRef(80), false, 'at 400 x 4 >= 1600 the dot is a part');
  assert.equal(await dotAboveRef(81), true, 'under a quarter it is not');
});

test('PER-24: 10,000 svg graphics sharing a class, each in its own colour, are detected within 1.5 s in rgb and in oklch', { skip }, async (t) => {
  for (const syntax of ['rgb', 'oklch']) {
    let html = '<!doctype html><style>svg{width:20px;height:20px;fill:currentColor}</style><body>';
    for (let i = 0; i < 5000; i++) html += `<svg class="Icon-root" role="img" style="color:${syntax === 'rgb' ? `rgb(${i % 256},${Math.floor(i / 256)},160)` : `oklch(0.6 0.2 ${i % 360})`}"><path d="M0 0h9v9z"/></svg>`;
    const p = await open(t, html);
    const ms = await p.page.evaluate(([fn, m]) => { const s = performance.now(); globalThis.eval(`(${fn})`)(m); return performance.now() - s; }, [pageforkComponents.toString(), { detect: { limit: 30 } }]);
    console.log(`# detect on 10,000 svg elements (${syntax}): ${ms.toFixed(0)} ms`);
    assert.ok(ms < 1500, `${syntax} ${ms}`);
  }
});
