// The side panel page in Chromium headless shell (never full Chrome), chrome.* stubbed at the boundary. The extension's
// own files are served by route, so the real sidepanel.html, sidepanel.js and lib/ run. Screenshots go to test/artifacts/.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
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
const ART = new URL('./artifacts/', import.meta.url).pathname;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const WIDE = 'W'.repeat(40);
const FP = 'button|button|span,|inline-block|8px|16px|8px|16px|4px|4px|4px|4px|1px|1px|1px|1px|solid|solid|solid|solid|14px|600|rgb(0, 0, 255)|rgb(255, 255, 255)';

let browser;
before(async () => {
  mkdirSync(ART, { recursive: true });
  if (shell) browser = await chromium.launch({ executablePath: shell });
});
after(() => browser?.close());

const edit = (id, name, over = {}) => ({ id, kind: 'component', pattern: 'https://a.com/*', payload: { name, match: { selector: 'x' }, level: 'restyle', css: 'c', ...over } });
const inv = (sets, counts = {}, clusters = {}) => ({ access: true, sets, runtime: { counts, clusters } });
const cluster = (id, name, count, fingerprint = `${name}|${FP}`) => ({ id, name, count, fingerprint });

const SCENARIOS = {
  rows: () => ({
    inv: inv(
      [{ name: 'Calm', enabled: true, edits: [edit('e1', 'Card', { level: 'replace', template: '<i/>', variant: 'compact', variants: { compact: {}, roomy: {} } }), edit('e2', 'Badge')] }, { name: 'Bold', enabled: false, edits: [edit('e3', 'Card')] }],
      { e1: 6, e2: 4 },
      { [`Row|${FP}`]: { members: 7, marked: 0 }, [`Nav|${FP}`]: { members: 2, marked: 0 } },
    ),
    cache: { documentId: 'doc1', clusters: [cluster('k1', 'Row', 7), cluster('k2', 'Nav', 2)] },
  }),
  base: () => ({ inv: inv([{ name: 'Calm', enabled: true, edits: [edit('e1', 'Card', { variants: { a: {}, b: {} } })] }], { e1: 2 }) }),
  empty: () => ({ inv: inv([]) }),
  many: () => ({ inv: inv([{ name: 'Calm', enabled: true, edits: Array.from({ length: 200 }, (_, i) => edit(`e${i}`, `Component-${i}`)) }], Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`e${i}`, i]))) }),
  long: () => ({
    inv: inv([{ name: WIDE, enabled: true, edits: [edit('e1', WIDE, { level: 'replace', template: '<i/>' })] }], { e1: 12 }, { [`${WIDE}|${FP}`]: { members: 3, marked: 0 } }),
    cache: { documentId: 'doc1', clusters: [cluster('k1', WIDE, 3)] },
  }),
  noaccess: () => ({ url: 'https://a.com/', access: false, inv: { access: false } }),
  blocked: () => ({ url: 'chrome://settings', access: false }),
};

async function open(t, scenario, { width = 320, scheme = 'light' } = {}) {
  const cfg = { url: 'https://a.com/', access: true, ...SCENARIOS[scenario]() };
  const page = await browser.newPage({ viewport: { width, height: 640 }, colorScheme: scheme });
  t.after(() => page.close());
  await page.route('http://panel.test/**', (r) => {
    const file = new URL(r.request().url()).pathname;
    const path = join(EXT, file);
    if (!existsSync(path)) return r.fulfill({ status: 404, body: '' });
    return r.fulfill({ contentType: TYPES[extname(path)] ?? 'text/plain', body: readFileSync(path) });
  });
  await page.addInitScript((c) => {
    const ev = () => {
      const l = [];
      return { addListener: (f) => l.push(f), fire: (...a) => l.forEach((f) => f(...a)) };
    };
    const log = { posts: [], messages: [], requests: [], writes: [], copied: [] };
    window.__log = log;
    window.__tab = { id: 1, url: c.url, windowId: 1 };
    window.__cfg = c;
    window.chrome = {
      windows: { getCurrent: async () => ({ id: 1 }) },
      tabs: { query: async () => [window.__tab], onActivated: ev(), onUpdated: ev() },
      runtime: {
        connect: () => ({ postMessage: (m) => log.posts.push(m), onDisconnect: ev(), onMessage: ev() }),
        sendMessage: async (m) => {
          log.messages.push(m);
          if (m.type === 'detect' && window.__gate) await window.__gate; // a slow scan, released by the test
          const r = { state: { connected: false, access: window.__cfg.access }, inventory: window.__cfg.inv, detect: { clusters: window.__cfg.detected ?? [] } }[m.type];
          return { ok: true, result: r ?? {} };
        },
      },
      storage: { session: { get: async (k) => (window.__cfg.cache && k === 'detect:1' ? { [k]: window.__cfg.cache } : {}), set: async (o) => { if (window.__writeGate && Object.keys(o).some((k) => k.startsWith('detect:'))) await window.__writeGate; log.writes.push(o); } }, onChanged: ev() },
      permissions: { contains: async () => window.__cfg.access, request: async (o) => (log.requests.push(o), true), onAdded: ev(), onRemoved: ev() },
      webNavigation: { onCommitted: ev(), getFrame: async ({ tabId }) => ({ documentId: window.__docs?.[tabId] ?? 'doc1' }) },
    };
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (s) => void log.copied.push(s) } });
  }, cfg);
  await page.goto('http://panel.test/sidepanel.html');
  await page.waitForTimeout(250);
  return {
    page,
    log: () => page.evaluate(() => window.__log),
    settle: () => page.waitForTimeout(400),
    shot: (name) => page.screenshot({ path: join(ART, `panel-${name}-${width}-${scheme}.png`) }),
  };
}
const visibleButtons = (page) => page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().width > 0 && getComputedStyle(b).visibility !== 'hidden').map((b) => b.textContent.trim()));

for (const scenario of Object.keys(SCENARIOS)) {
  for (const width of [320, 600]) {
    for (const scheme of ['light', 'dark']) {
      test(`panel R6: ${scenario} at ${width}px ${scheme} does not scroll sideways; screenshot saved`, { skip }, async (t) => {
        const p = await open(t, scenario, { width, scheme });
        assert.ok(await p.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `scrollWidth ${await p.page.evaluate(() => document.documentElement.scrollWidth)} > ${width}`);
        assert.ok(await p.page.evaluate(() => document.body.scrollWidth <= innerWidth));
        await p.shot(scenario);
        if (scenario === 'rows') {
          await p.page.click('.item:first-child');
          await p.shot('component');
          await p.page.click('button[aria-label="Back"]');
          await p.page.click('.item:last-child');
          await p.shot('cluster');
        }
      });
    }
  }
}

test('panel R6: 0 components and no detection shows only Find components, no coverage and no rows', { skip }, async (t) => {
  const p = await open(t, 'empty');
  assert.deepEqual(await visibleButtons(p.page), ['Find components']);
  assert.equal(await p.page.locator('#coverage').isVisible(), false);
  assert.equal(await p.page.locator('.item').count(), 0);
});

test('panel R6: 200 components scroll in the list; the header stays put and Find components stays in view', { skip }, async (t) => {
  const p = await open(t, 'many');
  const m = () => p.page.evaluate(() => ({ head: document.getElementById('head').getBoundingClientRect().top, find: document.getElementById('find').getBoundingClientRect().bottom, list: [document.getElementById('list').scrollHeight, document.getElementById('list').clientHeight] }));
  const before = await m();
  assert.ok(before.list[0] > before.list[1], 'the list scrolls');
  await p.page.evaluate(() => (document.getElementById('list').scrollTop = 1e6));
  const after = await m();
  assert.equal(after.head, before.head);
  assert.ok(after.find <= 640, 'Find components in the viewport');
  assert.equal(await p.page.evaluate(() => document.documentElement.scrollHeight <= innerHeight), true, 'the page itself does not scroll');
});

test('panel R6: 40-character names truncate with the full name in title; the count stays visible at 320px', { skip }, async (t) => {
  const p = await open(t, 'long', { width: 320 });
  const r = await p.page.evaluate(() => {
    const row = document.querySelector('.item .name');
    const count = document.querySelector('.item .count').getBoundingClientRect();
    const sel = document.getElementById('setPicker').getBoundingClientRect();
    return { clipped: row.scrollWidth > row.clientWidth, title: row.title, countRight: count.right, countWidth: count.width, selRight: sel.right, switchLeft: document.getElementById('setSwitch').getBoundingClientRect().left, pickerTitle: document.getElementById('setPicker').title };
  });
  assert.equal(r.title, WIDE);
  assert.ok(r.clipped, 'the name is truncated');
  assert.ok(r.countRight <= 320 && r.countWidth > 0);
  assert.ok(r.selRight <= r.switchLeft && r.switchLeft + 36 <= 320, 'the set picker and its switch fit');
  assert.equal(r.pickerTitle, WIDE);
});

test('panel R6: no site access shows the grant text and both buttons; Only this site requests that origin', { skip }, async (t) => {
  const p = await open(t, 'noaccess');
  assert.match(await p.page.locator('#noticeText').innerText(), /^Pagefork needs access to edit a\.com/);
  assert.deepEqual(await visibleButtons(p.page), ['Allow on all sites', 'Only this site']);
  await p.page.click('text=Only this site');
  assert.deepEqual((await p.log()).requests, [{ origins: ['https://a.com/*'] }]);
});

test("panel R6: chrome:// shows that Pagefork can't run there, and no buttons, list or Find", { skip }, async (t) => {
  const p = await open(t, 'blocked');
  assert.equal(await p.page.locator('#noticeText').innerText(), "Chrome doesn't let extensions change this kind of page.");
  assert.deepEqual(await visibleButtons(p.page), []);
  assert.equal((await p.log()).messages.length, 0, 'nothing is asked of the extension for a page it cannot touch');
});

test('panel R6: with the bridge disconnected the inventory still renders and shows no error', { skip }, async (t) => {
  const p = await open(t, 'rows');
  assert.deepEqual((await (await p.page.evaluate(() => chrome.runtime.sendMessage({ type: 'state' })))).result.connected, false);
  assert.equal(await p.page.locator('.item').count(), 4); // two components in Calm, two detected clusters
  assert.equal(await p.page.locator('#error').isVisible(), false);
});

test('panel R1: rows post the outline; Before and After post the hold; Back posts outline null; the variant select uses useVariant', { skip }, async (t) => {
  const p = await open(t, 'rows');
  await p.page.click('.item:first-child');
  await p.page.click('text=Before');
  await p.page.click('text=After');
  await p.page.selectOption('select[aria-label="Variant"]', 'roomy');
  await p.page.click('button[aria-label="Back"]');
  const { posts, messages } = await p.log();
  // the click's hover and focus outline the row first; the selection keeps it
  assert.deepEqual(posts.filter((m) => m.hold !== undefined || m.outline !== undefined), [{ outline: { ids: ['e1'] } }, { outline: { ids: ['e1'] } }, { outline: { ids: ['e1'] } }, { hold: ['e1'] }, { hold: null }, { outline: null }]);
  assert.deepEqual(messages.find((m) => m.type === 'useVariant'), { type: 'useVariant', set: 'Calm', name: 'Card', variant: 'roomy', tabId: 1, url: 'https://a.com/' });
});

test('panel: pointing at a row outlines it on the page and leaving clears it; component rows by rule ids, found rows by fingerprint', { skip }, async (t) => {
  const p = await open(t, 'rows');
  await p.page.hover('.item:has-text("Badge")');
  await p.page.hover('.item:has-text("Row")');
  await p.page.mouse.move(0, 0);
  const { posts } = await p.log();
  assert.deepEqual(posts.filter((m) => m.outline !== undefined), [{ outline: { ids: ['e2'] } }, { outline: null }, { outline: { fingerprint: `Row|${FP}` } }, { outline: null }]);
});

test('panel R1: Find components detects and caches the clusters for this document; a cluster row shows the fingerprint and Copy copies it', { skip }, async (t) => {
  const p = await open(t, 'rows');
  await p.page.evaluate(() => (window.__cfg.detected = [{ id: 'k1', name: 'Row', count: 7, fingerprint: 'row|fp', selector: null, sampleHtml: '<b/>', rect: {} }]));
  await p.page.click('#find');
  await p.settle();
  const log = await p.log();
  assert.ok(log.messages.some((m) => m.type === 'detect'));
  assert.deepEqual(log.writes.at(-1), { 'detect:1': { documentId: 'doc1', clusters: [{ id: 'k1', name: 'Row', count: 7, fingerprint: 'row|fp' }] } });
  await p.page.evaluate(() => window.__cfg.inv.runtime.clusters['row|fp'] = { members: 7, marked: 0 });
  await p.page.click('#find');
  await p.settle();
  await p.page.click('.item:has-text("Row")');
  assert.equal(await p.page.locator('.fp').innerText(), 'row|fp');
  await p.page.click('button[aria-label="Copy fingerprint"]');
  assert.deepEqual((await p.log()).copied, ['row|fp']);
  assert.equal(await p.page.locator('.seg').count(), 0, 'a cluster has no Before/After');
});

test('panel R1: follows the active tab, the edit store and navigation', { skip }, async (t) => {
  const p = await open(t, 'rows');
  const fire = (expr) => p.page.evaluate(expr);
  await fire(() => { window.__tab = { id: 2, url: 'https://a.com/other', windowId: 1 }; chrome.tabs.onActivated.fire({ tabId: 2, windowId: 2 }); });
  await p.settle();
  assert.deepEqual((await p.log()).posts.filter((m) => m.tab), [{ tab: { tabId: 1, url: 'https://a.com/' } }], 'another window is ignored');
  await fire(() => chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 }));
  await p.settle();
  const log = await p.log();
  assert.deepEqual(log.posts.filter((m) => m.tab).at(-1), { tab: { tabId: 2, url: 'https://a.com/other' } });
  assert.equal(log.messages.at(-1).tabId, 2, 'tab 2 inventory requested');
  const n = (await p.log()).messages.filter((m) => m.type === 'inventory').length;
  await fire(() => chrome.storage.onChanged.fire({ sets: {} }, 'local'));
  await p.settle();
  assert.equal((await p.log()).messages.filter((m) => m.type === 'inventory').length, n + 1);
  // select, Before, then a main-frame commit: back to After with nothing selected
  await p.page.click('.item:first-child');
  await p.page.click('text=Before');
  await fire(() => chrome.webNavigation.onCommitted.fire({ tabId: 2, frameId: 0 }));
  await p.settle();
  assert.equal(await p.page.locator('.seg').isVisible(), false);
  assert.ok(await p.page.locator('#list').isVisible());
});

test('an iframe commit (frameId != 0) does not reset the selection or view; the main frame does', { skip }, async (t) => {
  const p = await open(t, 'rows');
  const fire = (expr) => p.page.evaluate(expr);
  await p.page.click('.item:first-child');
  await p.page.click('text=Before');
  await fire(() => chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 3 }));
  await p.settle();
  assert.equal(await p.page.locator('.seg').isVisible(), true, 'still in the detail view after an iframe commit');
  await fire(() => chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0 }));
  await p.settle();
  assert.equal(await p.page.locator('.seg').isVisible(), false, 'the main frame commit does reset it');
});

test('panel R6: rows, the detail view and the coverage block carry no accent borders (left width equals right width)', { skip }, async (t) => {
  const p = await open(t, 'rows');
  const widths = () => p.page.evaluate(() => ['.item', '#coverage'].map((s) => { const cs = getComputedStyle(document.querySelector(s)); return [cs.borderLeftWidth, cs.borderRightWidth]; }));
  for (const [l, r] of await widths()) assert.equal(l, r);
  await p.page.hover('.item:first-child');
  await p.page.click('.item:first-child');
  const sel = await p.page.evaluate(() => { const cs = getComputedStyle(document.querySelector('#detail')); return [cs.borderLeftWidth, cs.borderRightWidth]; });
  assert.equal(sel[0], sel[1]);
});

// ---- popup: Open side panel
async function popup(t, { url, sets = [], versions = [] }) {
  const page = await browser.newPage({ viewport: { width: 320, height: 500 } });
  t.after(() => page.close());
  await page.route('http://panel.test/**', (r) => {
    const path = join(EXT, new URL(r.request().url()).pathname);
    return existsSync(path) ? r.fulfill({ contentType: TYPES[extname(path)] ?? 'text/plain', body: readFileSync(path) }) : r.fulfill({ status: 404, body: '' });
  });
  await page.addInitScript((c) => {
    const ev = () => ({ addListener() {}, fire() {} });
    window.__opens = [];
    window.__sent = [];
    window.chrome = {
      tabs: { query: async () => [{ id: 1, url: c.url, windowId: 7 }], create() {} },
      runtime: { sendMessage: async (m) => (window.__sent.push(m), { ok: true, result: m.type === 'versions' ? c.versions : m.type === 'restoreVersion' ? { needReload: 0 } : { url: c.url, sets: c.sets, live: 0, access: c.sets.length > 0, connected: false } }), getURL: (x) => x, openOptionsPage() {} },
      permissions: { onAdded: ev(), onRemoved: ev(), request: async () => true },
      sidePanel: { open: (o) => (window.__opens.push(o), new Promise(() => {})) },
    };
  }, { url, sets, versions });
  await page.goto('http://panel.test/popup.html');
  await page.waitForTimeout(250);
  return page;
}

test('popup: Open side panel calls chrome.sidePanel.open({ windowId }) inside the click, before anything is awaited', { skip }, async (t) => {
  const page = await popup(t, { url: 'https://a.com/' });
  const opens = await page.evaluate(() => { document.getElementById('openPanel').click(); return window.__opens; });
  assert.deepEqual(opens, [{ windowId: 7 }]);
});

test('popup: Open side panel is present on a chrome:// tab, and the footer is still 28px with Export all shown', { skip }, async (t) => {
  const sets = ['a', 'b'].map((name) => ({ name, enabled: true, edits: [{ id: 'e', kind: 'css', payload: { css: 'x' } }] }));
  const page = await popup(t, { url: 'https://a.com/', sets });
  assert.equal(await page.locator('#exportAll').isVisible(), true);
  assert.equal(await page.evaluate(() => Math.round(document.querySelector('footer').getBoundingClientRect().height)), 28);
  const blocked = await popup(t, { url: 'chrome://settings' });
  assert.equal(await blocked.locator('#openPanel').isVisible(), true);
});

test('panel blocker 5: a component on its base configuration shows no variant as active, and choosing the first variant sends useVariant', { skip }, async (t) => {
  const p = await open(t, 'base');
  await p.page.click('.item:first-child');
  const sel = p.page.locator('select[aria-label="Variant"]');
  assert.notEqual(await sel.evaluate((s) => s.selectedOptions[0].textContent), 'a', 'a is not shown as active');
  await sel.focus();
  await p.page.keyboard.press('Home');
  await p.settle();
  assert.deepEqual((await p.log()).messages.filter((m) => m.type === 'useVariant').map((m) => m.variant), ['a']);
});

const gatedScan = async (t) => {
  const p = await open(t, 'rows');
  await p.page.evaluate(() => {
    window.__cfg.detected = [{ id: 'k9', name: 'Slow', count: 3, fingerprint: 'slow|fp', selector: null, sampleHtml: '', rect: {} }];
    window.__gate = new Promise((r) => (window.__release = r));
  });
  await p.page.click('#find');
  await p.settle();
  return p;
};
const detectWrites = async (p) => (await p.log()).writes.filter((w) => Object.keys(w).some((k) => k.startsWith('detect:')));

test('panel blocker 1: a scan still running when the tab switches never writes into the other tab\'s cache', { skip }, async (t) => {
  const p = await gatedScan(t);
  await p.page.evaluate(() => { window.__docs = { 2: 'doc2' }; window.__tab = { id: 2, url: 'https://a.com/two', windowId: 1 }; chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 }); });
  await p.settle();
  await p.page.evaluate(() => window.__release());
  await p.settle();
  for (const w of await detectWrites(p)) assert.deepEqual(Object.keys(w), ['detect:1'], 'only tab 1\'s own cache');
  assert.ok(!(await detectWrites(p)).some((w) => w['detect:1']?.documentId === 'doc2'), 'tab 1\'s result is not labelled with another document');
});

test('panel blocker 1: a same-tab navigation during a scan discards the old page\'s result', { skip }, async (t) => {
  const p = await gatedScan(t);
  await p.page.evaluate(() => { window.__docs = { 1: 'doc2' }; chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0 }); });
  await p.settle();
  await p.page.evaluate(() => window.__release());
  await p.settle();
  assert.deepEqual(await detectWrites(p), []);
  assert.equal(await p.page.locator('.item:has-text("Slow")').count(), 0);
});

test('panel re-review 1: a same-tab navigation while the scan result is being cached keeps the old page\'s clusters out of the view', { skip }, async (t) => {
  const p = await open(t, 'rows');
  await p.page.evaluate(() => {
    window.__cfg.detected = [{ id: 'k9', name: 'Slow', count: 3, fingerprint: 'slow|fp', selector: null, sampleHtml: '', rect: {} }];
    window.__writeGate = new Promise((r) => (window.__releaseWrite = r));
  });
  await p.page.click('#find');
  await p.settle();
  await p.page.evaluate(() => { window.__docs = { 1: 'doc2' }; chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0 }); });
  await p.settle();
  await p.page.evaluate(() => window.__releaseWrite());
  await p.settle();
  assert.equal(await p.page.locator('.item:has-text("Slow")').count(), 0);
});

test('popup: a set\'s History lists its versions newest first; Restore takes two clicks and sends restoreVersion for that set', { skip }, async (t) => {
  const sets = [{ name: 'a', enabled: true, edits: [{ id: 'e', kind: 'css', payload: { css: 'x' } }] }];
  const versions = [{ v: 1, at: '2026-12-17T07:00:00Z', label: 'Added css edit', edits: 1 }, { v: 2, at: '2026-12-17T07:05:00Z', label: 'Saved in editor', edits: 2 }];
  const page = await popup(t, { url: 'https://a.com/', sets, versions });
  assert.equal(await page.locator('.history').isVisible(), false);
  await page.locator('.set summary button', { hasText: 'History' }).click();
  const rows = await page.locator('.history li').allInnerTexts();
  assert.match(rows[0], /v2[\s\S]*Saved in editor[\s\S]*Current/i);
  assert.match(rows[1], /v1[\s\S]*Added css edit[\s\S]*Restore/i);
  assert.equal(await page.locator('.history li button:disabled').count(), 1);
  await page.locator('.history li').nth(1).locator('button').click();
  assert.equal((await page.evaluate(() => window.__sent)).filter((m) => m.type === 'restoreVersion').length, 0, 'first click only arms');
  await page.locator('.history li').nth(1).locator('button').click();
  await page.waitForTimeout(200);
  assert.deepEqual((await page.evaluate(() => window.__sent)).filter((m) => m.type === 'restoreVersion').map(({ set, v }) => [set, v]), [['a', 1]]);
});

test('popup: History of a set with one version says there is nothing earlier', { skip }, async (t) => {
  const sets = [{ name: 'a', enabled: true, edits: [{ id: 'e', kind: 'css', payload: { css: 'x' } }] }];
  const page = await popup(t, { url: 'https://a.com/', sets, versions: [{ v: 1, at: '2026-12-17T07:00:00Z', label: 'Added css edit', edits: 1 }] });
  await page.locator('.set summary button', { hasText: 'History' }).click();
  assert.match(await page.locator('.history').innerText(), /No earlier versions/);
});
