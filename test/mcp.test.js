import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startDaemon, fakeExtension, freePort, TOKEN, until, sleep } from './helpers/fake-extension.js';

const SHIM = new URL('../bridge/mcp-stdio.js', import.meta.url).pathname;
const tabs = [{ id: 5, url: 'https://a.com/p', title: 'A' }];
const handler = (cmd, args) => {
  if (cmd === 'list_tabs') return tabs;
  if (cmd === 'run_js') return { value: { a: 1 } };
  if (cmd === 'open_tab') return args.tabId ?? 9;
  if (cmd === 'add_css' || cmd === 'set_html' || cmd === 'set_component') return { matched: 1 };
  if (cmd === 'screenshot') return { data: Buffer.from('jpeg-bytes').toString('base64'), method: 'debugger' };
  throw new Error('Error: boom');
};

async function shim(env) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leb-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SHIM],
    env: { PATH: process.env.PATH, LEB_TOKEN: TOKEN, LEB_HOST: '127.0.0.1', LEB_LOG_DIR: logDir, ...env },
  });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  return client;
}

const text = (r) => r.content[0].text;

test('lists exactly the R2 tools plus screenshot and sets; the server tells the model to describe sets; mutating tools take persist:boolean', async () => {
  const d = await startDaemon();
  const client = await shim({ LEB_RPC_PORT: String(d.rpcPort) });
  try {
    const { tools } = await client.listTools();
    assert.match(client.getInstructions(), /describe_set/);
    assert.match(client.getInstructions(), /data-pagefork-sets/);
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ['add_css', 'clear_edits', 'delete_set', 'describe_set', 'detect_components', 'export_design_system', 'export_sets', 'get_html', 'import_sets', 'list_edits', 'list_sets', 'list_tabs', 'list_versions', 'open_tab', 'reload_tab', 'remove_edit', 'restore_version', 'run_js', 'screenshot', 'set_component', 'set_html', 'set_tokens', 'use_set', 'use_variant'],
    );
    const sc = tools.find((x) => x.name === 'set_component').inputSchema.properties;
    assert.deepEqual([sc.level.enum, sc.position.enum], [['restyle', 'reshape', 'replace'], ['before', 'after', 'prepend', 'append']]);
    assert.ok(sc.template && sc.variants && sc.variant);
    assert.deepEqual([sc.fingerprint.maxLength, sc.fingerprint.type], [10000, 'string']);
    assert.equal(tools.find((x) => x.name === 'set_component').inputSchema.required.includes('selector'), false);
    const dc = tools.find((x) => x.name === 'detect_components').inputSchema.properties;
    assert.deepEqual([dc.minCount.default, dc.limit.default], [1, 30]);
    assert.equal(dc.minCount.minimum, 1);
    const withFrame = tools.filter((x) => 'frame' in x.inputSchema.properties).map((x) => x.name).sort();
    assert.deepEqual(withFrame, ['add_css', 'get_html', 'run_js', 'set_html']);
    for (const n of withFrame) {
      const t = tools.find((x) => x.name === n);
      assert.equal(t.inputSchema.properties.frame.type, 'string', n);
      assert.equal((t.inputSchema.required ?? []).includes('frame'), false, `${n}: frame is optional`);
    }
    for (const name of ['set_html', 'set_component', 'set_tokens', 'add_css', 'run_js', 'remove_edit', 'clear_edits', 'reload_tab', 'open_tab', 'use_variant']) {
      const t = tools.find((x) => x.name === name);
      assert.equal(t.inputSchema.properties.persist.type, 'boolean', name);
    }
  } finally {
    await client.close();
    await d.daemon.stop();
  }
});

test('run_js round-trips; page error is isError with the message', async () => {
  const d = await startDaemon();
  const ext = fakeExtension({ port: d.port, handler });
  await ext.ready;
  const client = await shim({ LEB_RPC_PORT: String(d.rpcPort) });
  try {
    const ok = await client.callTool({ name: 'run_js', arguments: { tab: 5, code: '({a:1})' } });
    assert.deepEqual(JSON.parse(text(ok)), { a: 1 });
    assert.ok(!ok.isError);
    const bad = await client.callTool({ name: 'get_html', arguments: { tab: 5 } });
    assert.equal(bad.isError, true);
    assert.equal(text(bad), 'Error: boom');
    const shot = await client.callTool({ name: 'screenshot', arguments: { tab: 5 } });
    assert.ok(!shot.isError);
    assert.match(text(shot), /^https:\/\/a\.com\/p\nSaved .*tab5-\d+\.jpg\nmethod: debugger$/);
    assert.deepEqual(shot.content[1], { type: 'image', data: Buffer.from('jpeg-bytes').toString('base64'), mimeType: 'image/jpeg' });
    assert.equal(fs.readFileSync(text(shot).split('Saved ')[1].split('\n')[0], 'utf8'), 'jpeg-bytes');
    const none = await client.callTool({ name: 'list_tabs', arguments: {} });
    assert.equal(JSON.parse(text(none))[0].id, 5);
  } finally {
    ext.stop();
    await client.close();
    await d.daemon.stop();
  }
});

async function health(rpcPort) {
  try {
    return (await (await fetch(`http://127.0.0.1:${rpcPort}/health`, { signal: AbortSignal.timeout(300) })).json()).pid;
  } catch {
    return null;
  }
}

test('shim auto-spawns the daemon, recovers after it is killed, and races are harmless', async () => {
  const rpcPort = await freePort();
  const port = await freePort();
  const env = { LEB_RPC_PORT: String(rpcPort), LEB_PORT: String(port) };
  const ext = fakeExtension({ port, handler, reconnect: true });
  const killed = new Set();
  const killDaemon = async () => {
    const pid = await health(rpcPort);
    if (pid) {
      killed.add(pid);
      process.kill(pid);
      assert.ok(await until(async () => (await health(rpcPort)) === null), 'daemon exits');
    }
  };
  // two shims at once, daemon not running: both succeed
  const [a, b] = await Promise.all([shim(env), shim(env)]);
  try {
    assert.equal(await health(rpcPort), null);
    const t0 = Date.now();
    const [ra, rb] = await Promise.all([a.callTool({ name: 'list_tabs', arguments: {} }), b.callTool({ name: 'list_tabs', arguments: {} })]);
    // first call may land before the fake extension (re)connects: retry until it does
    assert.ok(Date.now() - t0 < 3500);
    for (const r of [ra, rb]) assert.ok(r.isError ? /not connected/.test(text(r)) : JSON.parse(text(r))[0].id === 5);
    assert.ok(await until(async () => !(await a.callTool({ name: 'list_tabs', arguments: {} })).isError, 3000), 'extension attached');

    // bridge restart mid-session: kill, next call re-spawns
    await killDaemon();
    const t1 = Date.now();
    let r = await a.callTool({ name: 'list_tabs', arguments: {} });
    assert.ok(Date.now() - t1 < 3500, 'respawn within 3s');
    assert.notEqual(await health(rpcPort), null, 'daemon respawned');
    if (r.isError) assert.match(text(r), /not connected/); // extension reconnects within ~50ms
    assert.ok(await until(async () => !(await a.callTool({ name: 'list_tabs', arguments: {} })).isError, 3000), 'extension reattached');
  } finally {
    ext.stop();
    await a.close();
    await b.close();
    await killDaemon();
  }
});

test('a bridge that cannot start (its port is taken) gives a clear error pointing at the log', async () => {
  const rpcPort = await freePort();
  const blocker = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => blocker.once('listening', r));
  const client = await shim({ LEB_RPC_PORT: String(rpcPort), LEB_PORT: String(blocker.address().port) });
  try {
    const r = await client.callTool({ name: 'list_tabs', arguments: {} });
    assert.equal(r.isError, true);
    assert.match(text(r), new RegExp(`Pagefork bridge not reachable on 127.0.0.1:${rpcPort} \\(see .*bridge\\.log\\)`));
  } finally {
    await client.close();
    blocker.close();
  }
});

test('the shim creates a token file on first run when none is configured', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-'));
  const transport = new StdioClientTransport({ command: process.execPath, args: [SHIM], env: { PATH: process.env.PATH, PAGEFORK_DIR: dir, PAGEFORK_RPC_PORT: String(await freePort()), PAGEFORK_PORT: String(await freePort()) } });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  try {
    const token = fs.readFileSync(path.join(dir, 'token'), 'utf8').trim();
    assert.match(token, /^[0-9a-f]{48}$/);
    assert.equal(fs.statSync(path.join(dir, 'token')).mode & 0o777, 0o600);
  } finally {
    await client.close(); // no tool was called, so no bridge was started
  }
});

test('a targeted call whose tab lookup and command each fit the timeout is not cut off by the shim', async () => {
  const T = 6000;
  const d = await startDaemon({ timeoutMs: T });
  const ext = fakeExtension({
    port: d.port,
    handler: async (cmd) => {
      if (cmd === 'list_tabs') {
        await sleep(5600);
        return tabs;
      }
      await sleep(5800);
      return '<html></html>';
    },
  });
  await ext.ready;
  const client = await shim({ LEB_RPC_PORT: String(d.rpcPort), LEB_TIMEOUT_MS: String(T) });
  try {
    const r = await client.callTool({ name: 'get_html', arguments: { tab: 5 } }, undefined, { timeout: 30000 });
    assert.ok(!r.isError, text(r));
    assert.equal(text(r), '<html></html>');
  } finally {
    ext.stop();
    await client.close();
    await d.daemon.stop();
  }
});

test('set_component css over the bundle limit is refused up front, so every saved edit can be exported and imported', async () => {
  const d = await startDaemon();
  const client = await shim({ LEB_RPC_PORT: String(d.rpcPort) });
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.find((x) => x.name === 'set_component').inputSchema.properties.css.maxLength, 200000);
  } finally {
    await client.close();
    await d.daemon.stop();
  }
});

test('open_tab navigates a given tab or opens a new one, http(s) only', async () => {
  const d = await startDaemon();
  const seen = [];
  const ext = fakeExtension({ port: d.port, handler: (cmd, args) => (seen.push([cmd, args]), handler(cmd, args)) });
  await ext.ready;
  const client = await shim({ LEB_RPC_PORT: String(d.rpcPort) });
  try {
    assert.match(text(await client.callTool({ name: 'open_tab', arguments: { tab: 5, url: 'https://b.com/' } })), /tab 5$/);
    assert.deepEqual(seen.at(-1), ['open_tab', { tabId: 5, url: 'https://b.com/' }]);
    assert.match(text(await client.callTool({ name: 'open_tab', arguments: { url: 'https://b.com/' } })), /tab 9$/);
    assert.equal(seen.at(-1)[1].tabId, undefined);
    assert.equal((await client.callTool({ name: 'open_tab', arguments: { url: 'javascript:alert(1)' } })).isError, true);
  } finally {
    ext.stop();
    await client.close();
    await d.daemon.stop();
  }
});

test('shot:true returns a screenshot with the edit (clipped for set_component, plain for add_css); selector and console pass through', async () => {
  const d = await startDaemon();
  const seen = [];
  const ext = fakeExtension({
    port: d.port,
    handler: (cmd, args) => {
      seen.push([cmd, args]);
      if (cmd === 'run_js') return { value: 1, console: ['log: a', 'warn: b'] };
      return handler(cmd, args);
    },
  });
  await ext.ready;
  const client = await shim({ LEB_RPC_PORT: String(d.rpcPort) });
  try {
    const css = await client.callTool({ name: 'add_css', arguments: { tab: 5, css: 'a{}', shot: true } });
    assert.match(text(css), /^OK\nhttps:\/\/a\.com\/p\nSaved /);
    assert.equal(css.content[1].type, 'image');
    assert.equal(seen.filter(([c]) => c === 'screenshot').at(-1)[1].selector, undefined);
    const comp = await client.callTool({ name: 'set_component', arguments: { tab: 5, name: 'x', selector: 'b', css: 'a{}', shot: true } });
    assert.equal(seen.filter(([c]) => c === 'screenshot').at(-1)[1].selector, '[data-pagefork-c="x"]:not([data-pagefork-hidden]),[data-pagefork-r="x"]');
    assert.match(text(comp), /^Matched 1 element\(s\)\nhttps/);
    const plain = await client.callTool({ name: 'add_css', arguments: { tab: 5, css: 'a{}' } });
    assert.equal(text(plain), 'OK');
    assert.equal(plain.content.length, 1);
    await client.callTool({ name: 'screenshot', arguments: { tab: 5, selector: '.c' } });
    assert.equal(seen.filter(([c]) => c === 'screenshot').at(-1)[1].selector, '.c');
    assert.equal(text(await client.callTool({ name: 'run_js', arguments: { tab: 5, code: '1' } })), '1\nconsole:\nlog: a\nwarn: b');
  } finally {
    ext.stop();
    await client.close();
    await d.daemon.stop();
  }
});

test('two MCP clients are two sessions: the second cannot change a tab the first changed, but can read it', async () => {
  const d = await startDaemon();
  const ext = fakeExtension({ port: d.port, handler });
  await ext.ready;
  const [a, b] = await Promise.all([shim({ LEB_RPC_PORT: String(d.rpcPort) }), shim({ LEB_RPC_PORT: String(d.rpcPort) })]);
  try {
    assert.ok(!(await a.callTool({ name: 'run_js', arguments: { tab: 5, code: '1' } })).isError);
    const denied = await b.callTool({ name: 'run_js', arguments: { tab: 5, code: '1' } });
    assert.equal(denied.isError, true);
    assert.match(text(denied), /in use by another session/);
    assert.ok(!(await b.callTool({ name: 'list_tabs', arguments: {} })).isError);
    assert.equal(JSON.parse(text(await b.callTool({ name: 'list_tabs', arguments: {} })))[0].owner, 'other session');
  } finally {
    ext.stop();
    await a.close();
    await b.close();
    await d.daemon.stop();
  }
});
