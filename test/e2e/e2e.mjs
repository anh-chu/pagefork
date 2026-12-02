// Opt-in end-to-end run against a real Chrome with the unpacked extension loaded.
// NOT part of `npm test`. Needs a browser that can load extensions (Chrome for Testing with
// --headless=new), which the machine rule only allows with the owner's OK:
//   LEB_E2E_APPROVED=1 LEB_E2E_CHROME=/path/to/chrome npm run e2e
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createDaemon } from '../../bridge/daemon.js';
import { startFixtureServer } from './fixtures/server.mjs';

if (process.env.LEB_E2E_APPROVED !== '1' || !process.env.LEB_E2E_CHROME) {
  console.error('Refusing to run: set LEB_E2E_APPROVED=1 and LEB_E2E_CHROME=<chrome binary> (see header).');
  process.exit(2);
}

const TOKEN = 'e2e-token';
const EXT = path.resolve('extension');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const until = async (fn, ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return true; return false; };

const extPort = await freePort();
const rpcPort = await freePort();
const mk = (extra = {}) => createDaemon({ token: TOKEN, host: '127.0.0.1', port: extPort, rpcPort, ...extra });
let daemon;
const rpc = async (tool, args = {}) => (await fetch(`http://127.0.0.1:${rpcPort}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool, args }) })).json();
const ok = async (tool, args) => { const r = await rpc(tool, args); assert.equal(r.isError, false, `${tool}: ${r.text}`); return r.text; };

const { server: fx, port: fxPort } = await startFixtureServer();
const base = `http://127.0.0.1:${fxPort}`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'leb-e2e-'));
const launch = () => chromium.launchPersistentContext(profile, {
  executablePath: process.env.LEB_E2E_CHROME,
  headless: false,
  args: ['--headless=new', `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`],
});
const worker = async (ctx) => ctx.serviceWorkers()[0] ?? ctx.waitForEvent('serviceworker');
const badge = async (ctx) => (await worker(ctx)).evaluate(() => chrome.action.getBadgeText({}));
const configure = async (ctx, token) => (await worker(ctx)).evaluate((o) => chrome.storage.local.set(o), { bridgeUrl: `ws://127.0.0.1:${extPort}/ext`, token });

let ctx;
try {
  // recovery: browser starts before the daemon (bridge down at startup)
  ctx = await launch();
  await configure(ctx, TOKEN);
  await sleep(1500);
  assert.notEqual(await badge(ctx), 'ON');
  daemon = mk();
  await daemon.start();
  assert.ok(await until(async () => (await badge(ctx)) === 'ON', 35000), 'badge ON after daemon start');

  // wrong token -> AUTH, fixed -> ON
  await configure(ctx, 'wrong');
  assert.ok(await until(async () => (await badge(ctx)) === 'AUTH', 5000));
  await configure(ctx, TOKEN);
  assert.ok(await until(async () => (await badge(ctx)) === 'ON', 5000));

  // strict-CSP live edits
  const page = await ctx.newPage();
  await page.goto(`${base}/page`);
  const T = `${base}/page`;
  assert.equal(JSON.parse(await ok('run_js', { tab: T, code: 'document.title' })), 'Fixture');
  const boom = await rpc('run_js', { tab: T, code: 'throw new Error("boom")' });
  assert.ok(boom.isError && /boom/.test(boom.text));
  const spin = await rpc('run_js', { tab: T, code: 'while(true){}' });
  assert.ok(spin.isError && /terminated|Timed out/.test(spin.text));
  assert.equal(JSON.parse(await ok('run_js', { tab: T, code: '1+1' })), 2, 'tab responsive after runaway script');
  await ok('set_html', { tab: T, selector: '#box', html: '<b id="n">in</b>', mode: 'inner' });
  await ok('set_html', { tab: T, selector: '#h', html: '<h1 id="h">Edited</h1>', mode: 'outer' });
  assert.equal(await page.textContent('#h'), 'Edited');
  await ok('add_css', { tab: T, css: '#h { color: rgb(255, 0, 0) !important; }' });
  assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('h')).color), 'rgb(255, 0, 0)');
  assert.match(await ok('get_html', { tab: T }), /^<html/);

  // persistence: creation order across reload, non-matching path, remove, browser restart
  await ok('clear_edits', { pattern: '*' });
  const css = await ok('add_css', { tab: T, css: '#h { color: rgb(0, 128, 0) !important; }', persist: true });
  await ok('set_html', { tab: T, selector: '#h', html: '<h1 id="h">Persisted</h1>', mode: 'outer', persist: true });
  await ok('run_js', { tab: T, code: 'window.__order.push("js"); 1', persist: true });
  await ok('reload_tab', { tab: T });
  assert.ok(await until(() => page.evaluate(() => document.getElementById('h')?.textContent === 'Persisted' && window.__order?.includes('js')), 5000), 'edits reapplied');
  assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('h')).color), 'rgb(0, 128, 0)');
  await page.goto(`${base}/other`);
  await sleep(1000);
  assert.equal(await page.textContent('#h'), 'Other');
  await page.goto(T);
  const id = css.match(/e\d+/)[0];
  await ok('remove_edit', { id });
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.getElementById('h')).color), 'rgb(0, 128, 0)');
  await page.close();
  await ctx.close();
  ctx = await launch();
  await configure(ctx, TOKEN);
  assert.ok(await until(async () => (await badge(ctx)) === 'ON', 35000));
  assert.equal(JSON.parse(await ok('list_edits')).length, 2, 'edits survive browser restart');

  // bridge restart mid-session
  await daemon.stop();
  daemon = mk();
  await daemon.start();
  assert.ok(await until(async () => (await badge(ctx)) === 'ON', 35000), 'reconnect after daemon restart');
  await ok('list_tabs');

  // service worker stopped: alarm reconnects within 35s
  const cdp = await ctx.newCDPSession(await ctx.newPage());
  await cdp.send('ServiceWorker.enable');
  const reg = await (await worker(ctx)).evaluate(() => self.registration.scope);
  await cdp.send('ServiceWorker.stopAllWorkers');
  assert.ok(await until(async () => !(await rpc('list_tabs')).isError, 35000), 'alarm reconnected service worker (scope ' + reg + ')');
  console.log('e2e: all checks passed');
} finally {
  await ctx?.close().catch(() => {});
  await daemon?.stop().catch(() => {});
  fx.close();
}
