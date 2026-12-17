// Screenshot without the debugger: the fake chrome API, the clip maths, the throttle, and the crop in a real page.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { ALL_SITES_MSG, VISIBLE_MSG, OUTSIDE_MSG, clipBox, createVisibleShot, cropPng } from '../extension/lib/shot.js';

function rig({ all = true, active = true, state = 'normal', clock = { t: 1000 } } = {}) {
  const log = [];
  const capFail = { on: false };
  const slept = [];
  const visible = createVisibleShot({
    permissions: { contains: async (q) => (log.push(['contains', q]), all) },
    tabs: {
      get: async (id) => ({ id, active, windowId: 9 }),
      query: async (q) => (log.push(['query', q]), [{ id: 77 }]),
      update: async (id, p) => void log.push(['update', id, p]),
      captureVisibleTab: async (w, o) => (capFail.on ? Promise.reject(new Error('boom')) : (log.push(['capture', w, o, clock.t]), 'data:image/jpeg;base64,QUJD')),
    },
    windows: { get: async () => ({ state }) },
    frame: async (id) => void log.push(['frame', id]),
    crop: async (url, box) => `crop:${JSON.stringify(box)}`,
    now: () => clock.t,
    sleep: async (ms) => { slept.push(ms); clock.t += ms; },
  });
  return { visible, log, slept, clock, capFail };
}

test('needs all-sites access and a visible tab, with the exact messages', async () => {
  await assert.rejects(rig({ all: false }).visible(1), (e) => e.message === ALL_SITES_MSG);
  await assert.rejects(rig({ state: 'minimized' }).visible(1), (e) => e.message === VISIBLE_MSG);
  assert.equal(VISIBLE_MSG, 'the window must not be minimized for a screenshot without the debugger');
});

test('a background tab is shown for the capture and the window\'s tab restored, even when the capture fails', async () => {
  const r = rig({ active: false });
  assert.equal(await r.visible(4), 'QUJD');
  assert.deepEqual(r.log.filter((l) => ['update', 'capture'].includes(l[0])).map((l) => l.slice(0, 3)), [['update', 4, { active: true }], ['capture', 9, { format: 'jpeg', quality: 70 }], ['update', 77, { active: true }]]);
  const f = rig({ active: false });
  f.capFail.on = true;
  await assert.rejects(f.visible(4), /boom/);
  assert.deepEqual(f.log.filter((l) => l[0] === 'update').map((l) => l[1]), [4, 77]);
  const a = rig();
  await a.visible(4);
  assert.ok(!a.log.some((l) => l[0] === 'update' || l[0] === 'query'));
});

test('captures the tab\'s window with the format; frame is awaited first; no clip returns the base64', async () => {
  const r = rig();
  assert.equal(await r.visible(4, { format: 'jpeg', quality: 70 }), 'QUJD');
  assert.deepEqual(r.log.map((l) => l[0]), ['contains', 'frame', 'capture']);
  assert.deepEqual(r.log[0][1], { origins: ['<all_urls>'] });
  assert.deepEqual(r.log[2].slice(1, 3), [9, { format: 'jpeg', quality: 70 }]);
});

test('clip maths at dpr 1 and 2, cut to the image, capped at 4000 css px, off-screen throws', () => {
  const rect = { x: 100, y: 1300, width: 80, height: 30 };
  assert.deepEqual(clipBox(rect, { x: 0, y: 1200, dpr: 1 }), { sx: 100, sy: 100, sw: 80, sh: 30 });
  assert.deepEqual(clipBox(rect, { x: 0, y: 1200, dpr: 2 }), { sx: 200, sy: 200, sw: 160, sh: 60 });
  assert.deepEqual(clipBox(rect, { x: 0, y: 1200, dpr: 1 }, { width: 150, height: 120 }), { sx: 100, sy: 100, sw: 50, sh: 20 }, 'cut at the right and bottom edges');
  assert.throws(() => clipBox({ x: 500, y: 500, width: 10, height: 10 }, { x: 0, y: 0, dpr: 1 }, { width: 100, height: 100 }), new RegExp(OUTSIDE_MSG));
  assert.throws(() => clipBox({ x: 0, y: 0, width: 10, height: 10 }, { x: 50, y: 50, dpr: 1 }, { width: 100, height: 100 }), new RegExp(OUTSIDE_MSG));
  assert.equal(clipBox({ x: 0, y: 0, width: 5000, height: 10 }, { x: 0, y: 0, dpr: 1 }).sw, 4000);
});

test('clipped capture crops with the box from rect and view', async () => {
  const r = rig();
  const out = await r.visible(1, { format: 'png', clip: { rect: { x: 100, y: 1300, width: 80, height: 30 }, view: { x: 0, y: 1200, dpr: 2 } } });
  assert.equal(out, 'crop:{"sx":200,"sy":200,"sw":160,"sh":60}');
});

test('throttle: at most 2 captures per second; frame precedes every capture', async () => {
  const r = rig();
  await r.visible(1);
  r.clock.t += 100;
  await r.visible(1);
  const caps = r.log.filter((l) => l[0] === 'capture');
  assert.equal(caps.length, 2);
  assert.ok(caps[1][3] - caps[0][3] >= 600, `gap ${caps[1][3] - caps[0][3]}`);
  assert.deepEqual(r.slept, [500]);
  assert.deepEqual(r.log.map((l) => l[0]).filter((k) => k !== 'contains'), ['frame', 'capture', 'frame', 'capture']);
});

// ---- cropPng in a real page (Chromium headless shell, never full Chrome)
function findShell() {
  if (process.env.PAGEFORK_HEADLESS_SHELL) return process.env.PAGEFORK_HEADLESS_SHELL;
  const root = join(process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright'));
  if (!existsSync(root)) return null;
  for (const d of readdirSync(root).filter((x) => x.startsWith('chromium_headless_shell-')).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))) {
    for (const sub of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell']) if (existsSync(join(root, d, sub))) return join(root, d, sub);
  }
  return null;
}
const shell = findShell();
const skip = shell ? false : 'no Chromium headless shell found: set PAGEFORK_HEADLESS_SHELL';
let browser;
before(async () => { if (shell) browser = await chromium.launch({ executablePath: shell }); });
after(() => browser?.close());

test('cropPng: the right half of a 4x2 red/blue image comes out 2x2 and blue', { skip }, async () => {
  const page = await browser.newPage();
  try {
    const r = await page.evaluate(async ([fn]) => {
      const c = document.createElement('canvas');
      c.width = 4; c.height = 2;
      const g = c.getContext('2d');
      g.fillStyle = 'rgb(255,0,0)'; g.fillRect(0, 0, 2, 2);
      g.fillStyle = 'rgb(0,0,255)'; g.fillRect(2, 0, 2, 2);
      const crop = globalThis.eval(`(${fn})`);
      const b64 = await crop(c.toDataURL('image/png'), { sx: 2, sy: 0, sw: 2, sh: 2 });
      const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const o = new OffscreenCanvas(bmp.width, bmp.height);
      const og = o.getContext('2d');
      og.drawImage(bmp, 0, 0);
      return [bmp.width, bmp.height, [...og.getImageData(0, 0, bmp.width, bmp.height).data]];
    }, [cropPng.toString()]);
    assert.deepEqual([r[0], r[1]], [2, 2]);
    for (let i = 0; i < 16; i += 4) assert.deepEqual(r[2].slice(i, i + 4), [0, 0, 255, 255]);
  } finally {
    await page.close();
  }
});
