// Opt-in live check of iframe editing against a real Chrome with the unpacked extension loaded.
// Same gate as e2e.mjs: LEB_E2E_APPROVED=1 LEB_E2E_CHROME=/path/to/chrome node test/e2e/iframe.e2e.mjs
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createDaemon } from '../../bridge/daemon.js';
import { startFixtureServer } from './fixtures/server.mjs';

if (process.env.LEB_E2E_APPROVED !== '1' || !process.env.LEB_E2E_CHROME) {
  console.error('Refusing to run: set LEB_E2E_APPROVED=1 and LEB_E2E_CHROME=<chrome binary>.');
  process.exit(2);
}

const TOKEN = 'e2e-token';
// The browser's permission prompt cannot be answered headlessly, so load a temp copy of the extension with all-sites
// access granted up front (cross-origin frames need it). Only the manifest differs.
const EXT = fs.mkdtempSync(path.join(os.tmpdir(), 'leb-ext-'));
fs.cpSync(path.resolve('extension'), EXT, { recursive: true });
const mf = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
mf.host_permissions = [...(mf.host_permissions ?? []), ...(mf.optional_host_permissions ?? [])];
delete mf.optional_host_permissions;
fs.writeFileSync(path.join(EXT, 'manifest.json'), JSON.stringify(mf, null, 2));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const until = async (fn, ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return true; return false; };

const extPort = await freePort();
const rpcPort = await freePort();
const daemon = createDaemon({ token: TOKEN, host: '127.0.0.1', port: extPort, rpcPort });
const rpc = async (tool, args = {}) => (await fetch(`http://127.0.0.1:${rpcPort}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool, args }) })).json();
const ok = async (tool, args) => { const r = await rpc(tool, args); assert.equal(r.isError, false, `${tool}: ${r.text}`); return r.text; };
const log = (m) => console.log('  ok', m);

const { server: fx, port: fxPort } = await startFixtureServer();
const base = `http://127.0.0.1:${fxPort}`;
const CROSS = `http://localhost:${fxPort}/framed*`;
const SAME = `http://127.0.0.1:${fxPort}/framed*`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'leb-e2e-iframe-'));
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.LEB_E2E_CHROME,
  headless: false,
  args: ['--headless=new', `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`],
});
const color = (fr, sel) => fr.evaluate((s) => getComputedStyle(document.querySelector(s)).color, sel);
const frameBy = (page, re) => page.frames().find((f) => re.test(f.url()));
try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  await sw.evaluate((o) => chrome.storage.local.set(o), { bridgeUrl: `ws://127.0.0.1:${extPort}/ext`, token: TOKEN });
  await daemon.start();
  assert.ok(await until(async () => (await sw.evaluate(() => chrome.action.getBadgeText({}))) === 'ON', 35000), 'badge ON');

  const page = await ctx.newPage();
  await page.goto(`${base}/host`);
  const cross = frameBy(page, /localhost/);
  const same = frameBy(page, /framed\?same/);
  assert.ok(cross && same, 'both iframes loaded');
  const T = `${base}/host`;
  const targets = (await (await ctx.newCDPSession(page)).send('Target.getTargets')).targetInfos;
  assert.ok(targets.some((t) => t.type === 'iframe' && /^http:\/\/localhost/.test(t.url)), 'the cross-origin iframe is its own process (OOPIF)');
  assert.ok(!targets.some((t) => t.type === 'iframe' && /framed\?same/.test(t.url)), 'the same-origin iframe shares the page process');

  // R2: run_js / get_html target one frame; cross-origin (OOPIF) and same-process
  assert.equal(JSON.parse(await ok('run_js', { tab: T, code: 'document.title', frame: CROSS })), 'Framed'); log('run_js in cross-origin iframe');
  assert.equal(JSON.parse(await ok('run_js', { tab: T, code: 'location.search', frame: SAME })), '?same'); log('run_js in same-origin iframe');
  assert.equal(JSON.parse(await ok('run_js', { tab: T, code: 'document.title' })), 'Host'); log('no frame argument still hits the top page');
  assert.match(await ok('get_html', { tab: T, frame: CROSS }), /<h1 id="h">Framed<\/h1>/); log('get_html in cross-origin iframe');
  const none = await rpc('run_js', { tab: T, code: '1', frame: 'http://nope.test/*' });
  assert.ok(none.isError && /No frame in this tab matches/.test(none.text)); log('zero matches is a clear error');
  const many = await rpc('run_js', { tab: T, code: '1', frame: `http://*:${fxPort}/framed*` });
  assert.ok(many.isError && /2 frames match/.test(many.text)); log('several matches is a clear error');

  // R1: add_css / set_html in a frame leave the top alone
  await ok('add_css', { tab: T, css: '#h { color: rgb(255, 0, 0) !important; }', frame: CROSS });
  assert.equal(await color(cross, '#h'), 'rgb(255, 0, 0)');
  assert.notEqual(await color(page.mainFrame(), '#h'), 'rgb(255, 0, 0)'); log('add_css in cross-origin iframe only');
  await ok('set_html', { tab: T, selector: '#h', html: '<h1 id="h">Edited</h1>', mode: 'outer', frame: CROSS });
  assert.equal(await cross.textContent('#h'), 'Edited');
  assert.equal(await page.mainFrame().textContent('#h'), 'Host'); log('set_html in cross-origin iframe only');
  await ok('set_html', { tab: T, selector: '#h', html: '<h1 id="h">SameEdited</h1>', mode: 'outer', frame: SAME });
  assert.equal(await same.textContent('#h'), 'SameEdited');
  assert.equal(await page.mainFrame().textContent('#h'), 'Host'); log('set_html in same-origin iframe only');

  // R3: persisted frame edits reapply on reload, and on an iframe added after load
  await ok('clear_edits', { pattern: '*' });
  await ok('add_css', { tab: T, css: '#h { color: rgb(0, 128, 0) !important; }', frame: CROSS, persist: true });
  await ok('add_css', { tab: T, css: '#h { color: rgb(0, 0, 255) !important; }', frame: SAME, persist: true });
  await ok('reload_tab', { tab: T });
  assert.ok(await until(async () => {
    const c = frameBy(page, /localhost/), s = frameBy(page, /framed\?same/);
    return c && s && (await color(c, '#h').catch(() => '')) === 'rgb(0, 128, 0)' && (await color(s, '#h').catch(() => '')) === 'rgb(0, 0, 255)';
  }, 8000), 'persisted frame css reapplied after reload'); log('persisted frame edits reapply after reload');
  assert.notEqual(await color(page.mainFrame(), '#h'), 'rgb(0, 128, 0)');
  await page.evaluate((p) => { const f = document.createElement('iframe'); f.id = 'late'; f.src = `http://localhost:${p}/framed?late`; document.body.append(f); }, fxPort);
  assert.ok(await until(async () => {
    const l = frameBy(page, /framed\?late/);
    return l && (await color(l, '#h').catch(() => '')) === 'rgb(0, 128, 0)';
  }, 8000), 'edit applied to an iframe added after load'); log('persisted edit reaches an iframe added after load');

  // R4: top page persisted edit without frame still works
  await ok('add_css', { tab: T, css: '#h { color: rgb(255, 0, 255) !important; }', persist: true });
  assert.equal(await color(page.mainFrame(), '#h'), 'rgb(255, 0, 255)'); log('top-frame edit unchanged');
  console.log('iframe e2e: all checks passed');
} finally {
  await ctx.close().catch(() => {});
  await daemon.stop().catch(() => {});
  fx.close();
}
