import fs from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { truncateHtml, HELLO_TIMEOUT_MS } from '../bridge/daemon.js';
import { startDaemon, fakeExtension, NO_REPLY, TOKEN, until, sleep } from './helpers/fake-extension.js';

function rawClient(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`);
  ws.on('error', () => {});
  return { ws, closed: new Promise((r) => ws.once('close', (code) => r(code))), open: new Promise((r) => ws.once('open', r)) };
}

async function withDaemon(opts, fn) {
  const d = await startDaemon(opts);
  try {
    await fn(d);
  } finally {
    await d.daemon.stop();
  }
}

test('hello timeout default is 5s; no hello -> close 4401', async () => {
  assert.equal(HELLO_TIMEOUT_MS, 5000);
  await withDaemon({ helloMs: 150 }, async (d) => {
    const c = rawClient(d.port);
    assert.equal(await c.closed, 4401);
  });
});

test('wrong, empty, short and long tokens -> 4401; correct accepted', async () => {
  await withDaemon({}, async (d) => {
    for (const token of ['nope', '', TOKEN.slice(0, -1), TOKEN + 'x', 'x'.repeat(10000)]) {
      const ext = fakeExtension({ port: d.port, token });
      assert.equal(await ext.closedP, 4401, `token ${token.slice(0, 12)}`);
    }
    const ok = fakeExtension({ port: d.port });
    await ok.ready;
    assert.equal((await d.rpc('list_tabs')).isError, false);
    ok.stop();
  });
});

test('non-string token and non-JSON hello -> 4401', async () => {
  await withDaemon({}, async (d) => {
    const a = rawClient(d.port);
    await a.open;
    a.ws.send(JSON.stringify({ type: 'hello', token: 123 }));
    assert.equal(await a.closed, 4401);
    const b = rawClient(d.port);
    await b.open;
    b.ws.send('not json');
    assert.equal(await b.closed, 4401);
  });
});

test('second valid connection replaces the first (4000)', async () => {
  await withDaemon({}, async (d) => {
    const first = fakeExtension({ port: d.port, handler: () => 'first' });
    await first.ready;
    const second = fakeExtension({ port: d.port, handler: () => 'second' });
    await second.ready;
    assert.equal(await first.closedP, 4000);
    assert.equal(JSON.parse((await d.rpc('list_tabs')).text), 'second');
    second.stop();
  });
});

test('/rpc with no extension answers not-connected in <100ms', async () => {
  await withDaemon({}, async (d) => {
    const t0 = Date.now();
    const r = await d.rpc('list_tabs');
    assert.ok(Date.now() - t0 < 100);
    assert.equal(r.isError, true);
    assert.match(r.text, /Extension not connected \(last seen never\)/);
  });
});

test('silent extension -> timeout error; late reply is ignored', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  await withDaemon({ timeoutMs: 300 }, async (d) => {
    const ext = fakeExtension({ port: d.port, handler: async () => (await gate, [{ id: 1, url: 'u', title: 't' }]) });
    await ext.ready;
    const t0 = Date.now();
    const r = await d.rpc('list_tabs');
    const dt = Date.now() - t0;
    assert.equal(r.isError, true);
    assert.match(r.text, /Timed out after 300ms waiting for extension on list_tabs/);
    assert.ok(dt >= 280 && dt < 600, `took ${dt}`);
    release(); // late reply arrives now
    await sleep(100);
    const next = await d.rpc('list_tabs'); // gate is open now: a fresh call works, the late reply caused no crash
    assert.equal(next.isError, false);
    ext.stop();
  });
});

test('socket closing with 3 calls in flight rejects all 3 at once', async () => {
  await withDaemon({ timeoutMs: 5000 }, async (d) => {
    const ext = fakeExtension({ port: d.port, handler: () => NO_REPLY });
    await ext.ready;
    const calls = [d.rpc('list_tabs'), d.rpc('list_edits'), d.rpc('list_tabs')];
    await sleep(100);
    const t0 = Date.now();
    ext.ws.terminate();
    const results = await Promise.all(calls);
    assert.ok(Date.now() - t0 < 500);
    for (const r of results) assert.deepEqual([r.isError, r.text], [true, 'Extension disconnected']);
  });
});

test('liveness: unanswered pings -> terminated within 2 intervals, then not connected', async () => {
  await withDaemon({ pingMs: 100 }, async (d) => {
    const ext = fakeExtension({ port: d.port, autoPong: false });
    await ext.ready;
    const t0 = Date.now();
    await ext.closedP;
    assert.ok(Date.now() - t0 <= 400, `closed after ${Date.now() - t0}`);
    assert.match((await d.rpc('list_tabs')).text, /not connected/);
  });
});

test('liveness: a client that answers pings stays connected', async () => {
  await withDaemon({ pingMs: 50 }, async (d) => {
    const ext = fakeExtension({ port: d.port });
    await ext.ready;
    await sleep(300);
    assert.equal((await d.rpc('list_tabs')).isError, false);
    ext.stop();
  });
});

test('keepalive message is acked', async () => {
  await withDaemon({}, async (d) => {
    const ext = fakeExtension({ port: d.port });
    await ext.ready;
    ext.ws.send(JSON.stringify({ type: 'ka' }));
    assert.ok(await until(() => ext.received.some((m) => m.type === 'ka-ack')));
    ext.stop();
  });
});

test('truncation boundaries', () => {
  assert.equal(truncateHtml('a'.repeat(99999)).length, 99999);
  assert.equal(truncateHtml('a'.repeat(100000)).length, 100000);
  const over = truncateHtml('a'.repeat(100001));
  assert.ok(over.startsWith('a'.repeat(100000) + '\n<!-- pagefork:truncated'));
  assert.match(over, /showed 100000 of 100001 chars/);
  assert.match(truncateHtml('a'.repeat(1024 * 1024)), /of 1048576 chars/);
  const pair = 'a'.repeat(99999) + '\u{1F600}' + 'b'.repeat(10);
  const cut = truncateHtml(pair);
  assert.ok(cut.startsWith('a'.repeat(99999) + '\n<!--'));
  assert.match(cut, /showed 99999 of/);
});

test('get_html truncates through /rpc and run_js maps results', async () => {
  const replies = { get_html: 'x'.repeat(150), run_js: { value: { a: 1 } } };
  await withDaemon({ htmlLimit: 100 }, async (d) => {
    const ext = fakeExtension({
      port: d.port,
      handler: (cmd) => (cmd === 'list_tabs' ? [{ id: 5, url: 'https://a.com/p?x=1', title: 'A' }] : replies[cmd]),
    });
    await ext.ready;
    const h = await d.rpc('get_html', { tab: 'a.com' });
    assert.match(h.text, /showed 100 of 150/);
    assert.deepEqual(JSON.parse((await d.rpc('run_js', { tab: 5, code: '1' })).text), { a: 1 });
    ext.stop();
  });
});

test('persist defaults pattern to origin+path of the target tab', async () => {
  await withDaemon({}, async (d) => {
    const seen = [];
    const ext = fakeExtension({
      port: d.port,
      handler: (cmd, args) => {
        if (cmd === 'list_tabs') return [{ id: 5, url: 'https://a.com/p/q?x=1#h', title: 'A' }];
        seen.push([cmd, args]);
        if (cmd === 'use_set') return { reloaded: true };
        if (cmd === 'export_sets') return { format: 'live-edit-bridge/sets', version: 1, exportedAt: '2026-12-02T00:00:00Z', sets: args.names.map((name) => ({ name, edits: [{}, {}] })) };
        if (cmd === 'import_sets') return [{ from: 'A', name: 'A (2)', kinds: { css: 1, html: 0, js: 2 }, sites: [] }];
        if (cmd === 'delete_set') return { removed: 3, reloaded: Boolean(args.tabId) };
        if (cmd === 'list_sets') return [{ name: 'A', enabled: true, edits: [] }, { name: 'B', enabled: false, edits: [] }];
        return { editId: 'e1', pattern: args.pattern, set: args.set ?? 'default', matched: 3 };
      },
    });
    await ext.ready;
    const r = await d.rpc('add_css', { tab: 5, css: 'a{}', persist: true });
    assert.match(r.text, /persisted as e1 in set "default" \(pattern https:\/\/a\.com\/p\/q\)/);
    assert.equal(seen[0][1].pattern, 'https://a.com/p/q');
    await d.rpc('add_css', { tab: 5, css: 'a{}' });
    assert.equal(seen[1][1].persist, false);
    assert.equal(seen[1][1].pattern, undefined);
    await d.rpc('set_html', { tab: 5, selector: 'h1', html: '<h1></h1>', persist: true, set: 'B', note: 'new title' });
    assert.deepEqual([seen[2][1].set, seen[2][1].note, seen[2][1].url], ['B', 'new title', 'https://a.com/p/q?x=1#h']);
    const sc = await d.rpc('set_component', { tab: 5, name: 'btn', selector: '#app > button', css: '[data-pagefork-c="btn"]{color:red}', persist: true });
    assert.match(sc.text, /^Matched 3 element\(s\)\. OK, persisted as e1 in set "default"/);
    assert.equal(seen[3][0], 'set_component');
    assert.deepEqual([seen[3][1].tabId, seen[3][1].name, seen[3][1].selector, seen[3][1].pattern, seen[3][1].url], [5, 'btn', '#app > button', 'https://a.com/p/q', 'https://a.com/p/q?x=1#h']);
    seen.splice(3, 1);
    assert.match((await d.rpc('use_set', { tab: 5, set: 'B' })).text, /^Set "B" on for https:\/\/a\.com\/p\/q\?x=1#h \(reloaded\)$/);
    assert.deepEqual([seen[3][1].set, seen[3][1].on], ['B', true]);
    assert.equal(seen[3][1].url, 'https://a.com/p/q?x=1#h');
    assert.match((await d.rpc('use_set', { tab: 5, on: false })).text, /^All sets off/);
    const exp = (await d.rpc('export_sets', { sets: ['A', 'B'] })).text;
    assert.match(exp, /^Exported 2 set\(s\), 4 edit\(s\) to .*live-edit-A-B-2026-12-02\.json$/);
    const file = exp.split(' to ')[1];
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).sets.length, 2);
    const imp = (await d.rpc('import_sets', { path: file })).text;
    assert.match(imp, /A \(2\) \(renamed from A\): 1 css, 2 js/);
    assert.equal(JSON.parse(seen.at(-1)[1].text).sets[0].name, 'A', 'the file text goes to the extension as is');
    assert.equal((await d.rpc('import_sets', { path: '/nope.json' })).isError, true);
    assert.equal((await d.rpc('delete_set', { set: 'B' })).text, 'Deleted set "B" (3 edit(s))');
    assert.equal((await d.rpc('delete_set', { set: 'B', tab: 5 })).text, 'Deleted set "B" (3 edit(s)); reloaded https://a.com/p/q?x=1#h');
    const listed = JSON.parse((await d.rpc('list_sets', { tab: 5 })).text);
    assert.deepEqual([listed.url, listed.on, listed.sets.length], ['https://a.com/p/q?x=1#h', ['A'], 2]);
    assert.match((await d.rpc('describe_set', { set: 'B', overview: 'New title.' })).text, /Overview saved for set "B"/);
    assert.deepEqual(seen.at(-1), ['describe_set', { set: 'B', overview: 'New title.' }]);
    ext.stop();
  });
});

test('page error reply surfaces as isError; invalid args and unknown tool are errors', async () => {
  await withDaemon({}, async (d) => {
    const ext = fakeExtension({
      port: d.port,
      handler: (cmd) => {
        if (cmd === 'list_tabs') return [{ id: 5, url: 'https://a.com/', title: 'A' }];
        throw new Error('Error: boom');
      },
    });
    await ext.ready;
    const r = await d.rpc('run_js', { tab: 5, code: 'throw 1' });
    assert.deepEqual([r.isError, r.text], [true, 'Error: boom']);
    assert.equal((await d.rpc('run_js', { tab: 5 })).isError, true);
    assert.match((await d.rpc('nope')).text, /Unknown tool/);
    ext.stop();
  });
});

test('rpc rejects browser-style requests (Origin header or non-JSON content type)', async () => {
  await withDaemon({}, async (d) => {
    const url = `http://127.0.0.1:${d.rpcPort}/rpc`;
    const body = JSON.stringify({ tool: 'list_edits', args: {} });
    assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.test' }, body })).status, 404);
    assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body })).status, 404);
  });
});

test('set_component forwards level, template, position, variants and variant; use_variant reports the tabs updated or the set being off', async () => {
  await withDaemon({}, async (d) => {
    const seen = [];
    const ext = fakeExtension({
      port: d.port,
      handler: (cmd, args) => {
        if (cmd === 'list_tabs') return [{ id: 5, url: 'https://a.com/p', title: 'A' }];
        seen.push([cmd, args]);
        if (cmd === 'use_variant') return args.set === 'off' ? { on: false, tabs: 0 } : { on: true, tabs: 2 };
        return { matched: 1 };
      },
    });
    await ext.ready;
    const variants = { compact: { css: 'a{}', template: '<b/>' } };
    await d.rpc('set_component', { tab: 5, name: 'btn', selector: 'b', css: 'x{}', level: 'reshape', template: '<i/>', position: 'after', variants, variant: 'compact' });
    const a = seen[0][1];
    assert.deepEqual([a.level, a.template, a.position, a.variants, a.variant], ['reshape', '<i/>', 'after', variants, 'compact']);
    assert.equal((await d.rpc('use_variant', { name: 'btn', variant: 'compact' })).text, 'Component btn in set "default" now uses variant "compact" (2 open tab(s) updated)');
    assert.deepEqual(seen[1], ['use_variant', { name: 'btn', variant: 'compact', set: 'default' }]);
    assert.equal((await d.rpc('use_variant', { name: 'btn', variant: 'compact', set: 'off' })).text, 'Component btn in set "off" now uses variant "compact"; the set is off, it applies when it is switched on');
    assert.equal((await d.rpc('set_component', { tab: 5, name: 'btn', selector: 'b', css: 'x{}', variants: { a: { color: 'red' } } })).isError, true);
    ext.stop();
  });
});

test('detect_components forwards minCount and limit and returns the extension\'s clusters as JSON; set_component forwards a fingerprint', async () => {
  await withDaemon({}, async (d) => {
    const seen = [];
    const ext = fakeExtension({
      port: d.port,
      handler: (cmd, args) => {
        if (cmd === 'list_tabs') return [{ id: 5, url: 'https://a.com/p', title: 'A' }];
        seen.push([cmd, args]);
        return cmd === 'detect_components' ? { clusters: [{ id: 'x', count: 4 }] } : { matched: 4 };
      },
    });
    await ext.ready;
    const r = await d.rpc('detect_components', { tab: 5 });
    assert.deepEqual(seen[0], ['detect_components', { tabId: 5, minCount: 3, limit: 30 }]);
    assert.deepEqual(JSON.parse(r.text), { clusters: [{ id: 'x', count: 4 }] });
    await d.rpc('detect_components', { tab: 5, minCount: 2, limit: 5 });
    assert.deepEqual(seen[1][1], { tabId: 5, minCount: 2, limit: 5 });
    assert.equal((await d.rpc('detect_components', { tab: 5, minCount: 1 })).isError, true);
    await d.rpc('set_component', { tab: 5, name: 'btn', fingerprint: 'button|x', css: 'x{}' });
    assert.deepEqual([seen.at(-1)[1].fingerprint, seen.at(-1)[1].selector], ['button|x', undefined]);
    ext.stop();
  });
});
