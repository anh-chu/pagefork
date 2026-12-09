// The design export's capture, in Chromium headless shell (never full Chrome): the real runtime (captureAfter, skip,
// captureBefore, captureEnd) and the real clipShot over a real CDP session. Browser: PAGEFORK_HEADLESS_SHELL, else
// the newest ~/.cache/ms-playwright/chromium_headless_shell-*.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { pageforkComponents } from '../extension/components.js';
import { clipShot } from '../extension/cdp.js';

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
let browser;
before(async () => {
  if (shell) browser = await chromium.launch({ executablePath: shell });
});
after(() => browser?.close());

const BODY = `<style>body{margin:0}.b{display:inline-block;width:80px;height:30px;background:rgb(255,0,0);border:0;padding:0}</style>
<div id="app"><button class="b">One</button> <button class="b">Two</button> <button class="b">Three</button></div>`;
const TPL = '<span style="display:inline-block;width:80px;height:30px;background:rgb(0,0,255)">{{text}}</span>';

async function open(t, body = BODY) {
  const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
  t.after(() => page.close());
  await page.setContent(`<!doctype html>${body}`);
  const cdp = await page.context().newCDPSession(page);
  const send = (m, p) => cdp.send(m, p);
  const run = (msg) => page.evaluate(pageforkComponents, msg);
  const frames = () => page.evaluate(async () => { for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r)); });
  // Everything the runtime may touch, normalised: attribute maps without the generation stamp, node order, replacement markup.
  const snap = () =>
    page.evaluate(() => {
      const attrs = (e) => JSON.stringify(Object.entries(Object.fromEntries([...e.attributes].filter((a) => a.name !== 'data-pagefork-rt').map((a) => [a.name, a.value]))).sort());
      return {
        nodes: [...document.querySelectorAll('*')].map((e) => `${e.localName}${attrs(e)}${e.hasAttribute('data-pagefork-r') || e.hasAttribute('data-pagefork-i') ? e.innerHTML : ''}`),
        sheets: [...document.styleSheets, ...document.adoptedStyleSheets].map((s) => [...s.cssRules].map((r) => r.cssText).join('')),
      };
    });
  const cycle = async (id) => {
    const a = await run({ captureAfter: { id } });
    const shotA = a.rect && (await clipShot(send, a.rect));
    await run({ skip: id });
    const b = await run({ captureBefore: true });
    const shotB = b.rect && (await clipShot(send, b.rect));
    await run({ skip: null });
    await run({ captureEnd: true });
    return { a, b, shotA, shotB };
  };
  const pixel = (b64) =>
    page.evaluate(async (d) => {
      const img = new Image();
      img.src = `data:image/png;base64,${d}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const x = c.getContext('2d');
      x.drawImage(img, 0, 0);
      return [...x.getImageData(img.width - 4, img.height - 4, 1, 1).data].slice(0, 3);
    }, b64);
  return { page, send, run, frames, snap, cycle, pixel };
}

const RULES = {
  restyle: { id: 'e1', name: 'btn', selector: '.b', level: 'restyle' },
  'reshape before': { id: 'e1', name: 'btn', selector: '.b', level: 'reshape', position: 'before', template: TPL },
  'reshape after': { id: 'e1', name: 'btn', selector: '.b', level: 'reshape', position: 'after', template: TPL },
  'reshape prepend': { id: 'e1', name: 'btn', selector: '.b', level: 'reshape', position: 'prepend', template: TPL },
  'reshape append': { id: 'e1', name: 'btn', selector: '.b', level: 'reshape', position: 'append', template: TPL },
  replace: { id: 'e1', name: 'btn', selector: '.b', level: 'replace', template: TPL },
};

for (const [label, rule] of Object.entries(RULES)) {
  test(`R4: capture leaves the page as it found it: ${label}`, { skip }, async (t) => {
    const p = await open(t);
    await p.run({ sync: [rule] });
    await p.frames();
    const before = await p.snap();
    const { a, b } = await p.cycle('e1');
    await p.frames();
    assert.deepEqual(await p.snap(), before);
    assert.equal(a.count, 3);
    assert.ok(b.original.includes('class="b"') && !/data-pagefork/.test(b.original));
  });
}

test('R4: a fingerprint rule', { skip }, async (t) => {
  const p = await open(t);
  const fp = (await p.run({ detect: { minCount: 3 } })).clusters[0].fingerprint;
  await p.run({ sync: [{ id: 'e1', name: 'btn', fingerprint: fp, level: 'replace', template: TPL }] });
  await p.frames();
  const before = await p.snap();
  await p.cycle('e1');
  await p.frames();
  assert.deepEqual(await p.snap(), before);
});

test('fingerprint membership is sticky across the hold (a sync-based hold would lose one)', { skip }, async (t) => {
  const p = await open(t);
  const fp = (await p.run({ detect: { minCount: 3 } })).clusters[0].fingerprint;
  await p.run({ sync: [{ id: 'e1', name: 'btn', fingerprint: fp, level: 'replace', template: TPL }] });
  await p.frames();
  await p.page.evaluate(() => (document.querySelector('.b').style.fontWeight = '700'));
  await p.frames();
  await p.cycle('e1');
  await p.frames();
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('[data-pagefork-r]').length), 3);
});

test('pixels: after is the replacement (blue), before the original (red); samples are clean', { skip }, async (t) => {
  const p = await open(t);
  await p.run({ sync: [RULES.replace] });
  await p.frames();
  const { a, b, shotA, shotB } = await p.cycle('e1');
  assert.deepEqual(await p.pixel(shotA), [0, 0, 255]);
  assert.deepEqual(await p.pixel(shotB), [255, 0, 0]);
  assert.match(a.rendered, /^<span/);
  assert.doesNotMatch(a.rendered, /data-pagefork-/);
  assert.match(a.rendered, /^<span/);
  assert.equal(a.view.dpr, await p.page.evaluate(() => devicePixelRatio));
  assert.deepEqual([a.view.x, a.view.y], await p.page.evaluate(() => [scrollX, scrollY]));
  assert.doesNotMatch(b.original, /data-pagefork|style=""/);
});

test('an instance below the fold and in a nested scroller is captured, and every scroll position comes back', { skip }, async (t) => {
  const p = await open(t, `<style>body{margin:0}.b{display:block;width:80px;height:30px;background:rgb(255,0,0);border:0}#sc{height:100px;overflow:auto}</style>
    <div style="height:3000px"></div><div id="sc"><div style="height:400px"></div><button class="b">Deep</button><div style="height:400px"></div></div><div style="height:200px"></div>`);
  await p.run({ sync: [RULES.replace] });
  await p.frames();
  const read = () => p.page.evaluate(() => [scrollX, scrollY, document.getElementById('sc').scrollTop]);
  const was = await read();
  const { shotA, shotB } = await p.cycle('e1');
  assert.deepEqual(await read(), was);
  assert.deepEqual(await p.pixel(shotA), [0, 0, 255]);
  assert.deepEqual(await p.pixel(shotB), [255, 0, 0]);
});

test('the only rule plus a side panel outline: no stop, outline kept', { skip }, async (t) => {
  const p = await open(t);
  await p.run({ sync: [RULES.restyle] });
  await p.run({ outline: { ids: ['e1'] } });
  await p.frames();
  await p.cycle('e1');
  await p.frames();
  assert.deepEqual(await p.page.evaluate(() => [Boolean(globalThis.__pageforkComponents), [...(globalThis.__pageforkComponents?.outlineIds ?? [])], document.querySelectorAll('[data-pagefork-o]').length]), [true, ['e1'], 3]);
});

test('a skip nobody ends expires on its own after 10 s', { skip }, async (t) => {
  const p = await open(t);
  await p.run({ sync: [RULES.replace] });
  await p.frames();
  await p.run({ skip: 'e1' });
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('[data-pagefork-r]').length), 0);
  await p.page.waitForFunction(() => document.querySelectorAll('[data-pagefork-r]').length === 3, null, { timeout: 12000 });
});

test('captureAfter on an unknown rule, and captureBefore after the instance left, answer without throwing', { skip }, async (t) => {
  const p = await open(t);
  await p.run({ sync: [RULES.restyle] });
  assert.deepEqual(await p.run({ captureAfter: { id: 'nope' } }), { count: 0 });
  await p.run({ captureAfter: { id: 'e1' } });
  await p.page.evaluate(() => document.getElementById('app').replaceChildren());
  assert.deepEqual(await p.run({ captureBefore: true }), { lost: true });
  await p.run({ captureEnd: true });
});

test('R4: live state inside a marked insert survives the capture (same node, details still open)', { skip }, async (t) => {
  const p = await open(t);
  const rule = { ...RULES['reshape after'], template: '<details><summary>More</summary>Content</details>' };
  await p.run({ sync: [rule] });
  await p.frames();
  await p.page.evaluate(() => {
    for (const d of document.querySelectorAll('details[data-pagefork-i]')) {
      d.open = true;
      d.__mine = true;
    }
  });
  await p.cycle('e1');
  await p.frames();
  assert.deepEqual(await p.page.evaluate(() => [...document.querySelectorAll('details[data-pagefork-i]')].map((d) => [d.open, d.__mine === true])), [[true, true], [true, true], [true, true]]);
});

test('an instance in the window but clipped by an overflow ancestor is scrolled into view, and the scroller comes back', { skip }, async (t) => {
  const p = await open(t, `<style>body{margin:0}.b{display:block;width:80px;height:30px;background:rgb(255,0,0);border:0}#sc{height:60px;overflow:auto}</style>
    <div id="sc"><div style="height:120px"></div><button class="b">Hidden</button><div style="height:300px"></div></div>`);
  await p.run({ sync: [RULES.restyle] });
  await p.frames();
  const { shotA, shotB } = await p.cycle('e1');
  assert.equal(await p.page.evaluate(() => document.getElementById('sc').scrollTop), 0);
  assert.deepEqual(await p.pixel(shotA), [255, 0, 0]);
  assert.deepEqual(await p.pixel(shotB), [255, 0, 0]);
});

// ---- representative sample (PER-18): captureAfter picks through the same helper detect uses
const EXEC = readFileSync(new URL('./fixtures/exec-grid.html', import.meta.url), 'utf8');
const rectOf = (page, sel) => page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }, sel);
const same = (a, b) => ['x', 'y', 'width', 'height'].every((k) => Math.abs(a[k] - b[k]) < 1);

test('R3: with a rule covering the sidebar and the grid avatars, captureAfter samples a grid avatar and the cycle leaves the page alone', { skip }, async (t) => {
  const p = await open(t, EXEC);
  await p.run({ sync: [{ id: 'e1', name: 'av', selector: '.MuiAvatar-root', level: 'restyle' }] });
  await p.frames();
  const before = await p.snap();
  const { a, b } = await p.cycle('e1');
  assert.equal(a.count, 6);
  assert.ok(same(a.rect, await rectOf(p.page, 'main .MuiAvatar-root')), JSON.stringify(a.rect));
  assert.ok(b.original.includes('MuiAvatar-root') && !b.original.includes('side-avatar'));
  await p.frames();
  assert.deepEqual(await p.snap(), before);
});

test('R1: captureAfter picks by shown, main, text, sized svg, viewport, then document order', { skip }, async (t) => {
  const m = (body = 'x', tag = 'div') => `<${tag} class="m">${body}</${tag}>`;
  const pick = async (inner, rule = {}) => {
    const p = await open(t, `<style>body{margin:0}.m{display:block;height:20px;width:40px}svg{width:8px;height:8px}</style>${inner}`);
    await p.run({ sync: [{ id: 'e1', name: 'm', selector: '.m', level: 'restyle', ...rule }] });
    await p.frames();
    const a = await p.run({ captureAfter: { id: 'e1' } });
    await p.run({ captureEnd: true });
    return Math.round(a.rect.y / 20); // the member's index when they are stacked
  };
  assert.equal(await pick(`${m()}<main>${m()}</main>${m()}`), 1, 'main beats an earlier plain div');
  for (const open of ['<nav>', '<aside>', '<header>', '<footer>', '<div role="navigation">', '<div role="banner">', '<div role="contentinfo">', '<div role="complementary">']) {
    const close = open.startsWith('<div') ? '</div>' : open.replace('<', '</');
    assert.equal(await pick(`${open}${m()}${close}${m()}${m()}`), 1, `plain beats ${open}`);
  }
  assert.equal(await pick(`<nav>${m()}${m()}</nav>`), 0, 'all in landmarks: document order');
  assert.equal(await pick(`${m('')}${m('<svg viewBox="0 0 1 1"></svg>')}${m('<b>t</b>')}`), 2, 'text beats an earlier sized svg beats an earlier empty one');
  assert.equal(await pick(`${m('')}${m('<svg style="width:0;height:0" viewBox="0 0 1 1"></svg>')}${m('<svg viewBox="0 0 1 1"></svg>')}`), 2, 'a zero-size svg counts as empty');
  assert.equal(await pick(`${m(' ')}${m('​‌‍⁠')}${m('<i> </i>')}${m('real')}`), 3, 'nbsp and zero-width characters are not text');
  assert.equal(await pick(`${m()}${m()}${m()}`), 0, 'ties: document order');
  assert.equal(await pick(`${m()}${m()}`, { selector: '.nothing-else, .m' }), 0);
  // (a): a restyle rule hides the main instance (which has text); the shown sidebar one is picked. All hidden: the first, no throw.
  const hidden = async (css) => {
    const p = await open(t, `<style>body{margin:0}.m{display:block;height:20px;width:40px}${css}</style><div class="side">${m()}</div><main>${m('t')}</main>`);
    await p.run({ sync: [{ id: 'e1', name: 'm', selector: '.m', level: 'restyle' }] });
    await p.frames();
    const r = await p.run({ captureAfter: { id: 'e1' } });
    return [r.count, r.rect && Math.round(r.rect.y / 20)];
  };
  assert.deepEqual(await hidden('main [data-pagefork-c]{display:none}'), [2, 0], 'the shown sidebar instance beats the hidden main one');
  assert.equal((await hidden('[data-pagefork-c]{display:none}'))[0], 2, 'every instance hidden: still a result');
});

test('R1(d): a below-fold member loses to an in-view one; same pick across runs and the scroll comes back', { skip }, async (t) => {
  const p = await open(t, `<style>body{margin:0;height:2000px}.m{position:absolute;left:0;height:20px;width:40px}</style><div class="m" style="top:900px">a</div><div class="m" style="top:100px">b</div>`);
  await p.run({ sync: [{ id: 'e1', name: 'm', selector: '.m', level: 'restyle' }] });
  await p.frames();
  const y0 = await p.page.evaluate(() => scrollY);
  const first = await p.run({ captureAfter: { id: 'e1' } });
  await p.run({ captureEnd: true });
  const second = await p.run({ captureAfter: { id: 'e1' } });
  await p.run({ captureEnd: true });
  assert.equal(Math.round(first.rect.y), 100);
  assert.deepEqual(first.rect, second.rect);
  assert.equal(await p.page.evaluate(() => scrollY), y0);
});
