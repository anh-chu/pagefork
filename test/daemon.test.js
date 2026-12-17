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
        if (cmd === 'restore_version') return { needReload: args.v === 2 ? 1 : 0 };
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
    assert.equal((await d.rpc('restore_version', { set: 'B', version: 1 })).text, 'Set "B" restored to version 1');
    assert.equal((await d.rpc('restore_version', { set: 'B', version: 2 })).text, 'Set "B" restored to version 2; 1 open tab(s) need a reload for html/js changes');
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
    assert.deepEqual(seen[0], ['detect_components', { tabId: 5, minCount: 1, limit: 30 }]);
    assert.deepEqual(JSON.parse(r.text), { clusters: [{ id: 'x', count: 4 }] });
    await d.rpc('detect_components', { tab: 5, minCount: 2, limit: 5 });
    assert.deepEqual(seen[1][1], { tabId: 5, minCount: 2, limit: 5 });
    assert.equal((await d.rpc('detect_components', { tab: 5, minCount: 0 })).isError, true);
    await d.rpc('set_component', { tab: 5, name: 'btn', fingerprint: 'button|x', css: 'x{}' });
    assert.deepEqual([seen.at(-1)[1].fingerprint, seen.at(-1)[1].selector], ['button|x', undefined]);
    ext.stop();
  });
});

// ---- export_design_system
import os from 'node:os';
import path from 'node:path';

const DATA = {
  name: 'brand',
  overview: 'A calmer button.',
  enabled: true,
  edits: [
    { id: 'e1', seq: 1, pattern: 'https://a.com/*', kind: 'tokens', payload: { tokens: { '--brand': '#0af' } } },
    { id: 'e2', seq: 2, pattern: 'https://a.com/*', kind: 'component', payload: { name: 'Card', match: { selector: '.card' }, level: 'restyle', css: 'a{color:var(--brand)}' } },
    { id: 'e3', seq: 3, pattern: 'https://b.com/*', kind: 'component', payload: { name: 'card', match: { selector: '.c' }, level: 'restyle', css: 'b{}' } },
  ],
};
const PNG = Buffer.from('fake-png').toString('base64');
function exporter(over = {}) {
  const calls = [];
  const handler = (cmd, args) => {
    calls.push([cmd, args]);
    if (over[cmd]) return over[cmd](args);
    if (cmd === 'design_set') return DATA;
    if (cmd === 'list_tabs') return [{ id: 7, url: 'https://a.com/p', title: 't' }];
    if (cmd === 'active_tab') return { id: 7, url: 'https://a.com/p' };
    if (cmd === 'capture_component') return args.id === 'e2' ? { present: true, count: 2, rendered: null, original: '<div class="card"></div>', before: PNG, after: PNG, errors: [] } : { present: false, count: 0, reason: 'its pattern does not cover the captured page' };
    return {};
  };
  return { calls, handler };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'leb-exp-'));
const tree = (dir) => fs.readdirSync(dir, { recursive: true }).sort().map((f) => [f, fs.statSync(path.join(dir, f)).isFile() ? fs.readFileSync(path.join(dir, f)).toString('base64') : null]);

async function withExporter(over, fn, opts = {}) {
  await withDaemon(opts, async (d) => {
    const x = exporter(over);
    const ext = fakeExtension({ port: d.port, handler: x.handler });
    await ext.ready;
    try {
      await fn(d, x);
    } finally {
      ext.stop();
    }
  });
}

test('export: twice into two fresh dirs is byte-identical; every component gets a folder; active_tab vs tab', async () => {
  await withExporter({}, async (d, x) => {
    const a = tmp();
    const b = tmp();
    const r = await d.rpc('export_design_system', { set: 'brand', dir: path.join(a, 'out') });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /2 component\(s\), 1 token\(s\)/);
    assert.equal((await d.rpc('export_design_system', { set: 'brand', dir: path.join(b, 'out') })).isError, false);
    assert.deepEqual(tree(path.join(a, 'out')), tree(path.join(b, 'out')));
    const files = tree(path.join(a, 'out')).map(([f]) => f);
    assert.ok(['README.md', 'tokens.json', 'components/Card/spec.md', 'components/Card/before.png', 'components/card-2/spec.md', 'components/card-2/new.css'].every((f) => files.includes(f)), files.join());
    assert.ok(!files.includes('components/card-2/before.png'));
    assert.ok(x.calls.some(([c]) => c === 'active_tab') && !x.calls.some(([c]) => c === 'list_tabs'));
    x.calls.length = 0;
    await d.rpc('export_design_system', { set: 'brand', dir: path.join(a, 'again'), tab: 7 });
    assert.ok(x.calls.some(([c]) => c === 'list_tabs') && !x.calls.some(([c]) => c === 'active_tab'));
  });
});

test('export: a relative dir resolves against the working directory', async () => {
  await withExporter({}, async (d) => {
    const rel = path.join('test', 'artifacts', `rel-${process.pid}`);
    const r = await d.rpc('export_design_system', { set: 'brand', dir: rel });
    assert.ok(r.text.includes(path.resolve(rel)), r.text);
    fs.rmSync(rel, { recursive: true });
  });
});

test('export refusals write nothing', async () => {
  await withExporter({ design_set: (a) => (a.set === 'css-only' ? Promise.reject(new Error('Set "css-only" has no component or tokens edits')) : a.set === 'nope' ? Promise.reject(new Error('No set named "nope"')) : DATA) }, async (d) => {
    const full = tmp();
    fs.writeFileSync(path.join(full, 'keep.txt'), 'k');
    assert.match((await d.rpc('export_design_system', { set: 'brand', dir: full })).text, /not empty; pass overwrite/);
    assert.deepEqual(fs.readdirSync(full), ['keep.txt']);
    for (const [set, re] of [['css-only', /no component or tokens edits/], ['nope', /No set named/]]) {
      const dir = path.join(tmp(), 'x');
      const r = await d.rpc('export_design_system', { set, dir });
      assert.match(r.text, re);
      assert.equal(fs.existsSync(dir), false);
    }
    // overwrite: a symlinked components dir, and a folder where a file goes
    const outside = tmp();
    const s1 = tmp();
    fs.symlinkSync(outside, path.join(s1, 'components'));
    assert.match((await d.rpc('export_design_system', { set: 'brand', dir: s1, overwrite: true })).text, /symbolic link/);
    assert.deepEqual(fs.readdirSync(outside), []);
    const s2 = tmp();
    fs.mkdirSync(path.join(s2, 'components', 'Card', 'spec.md'), { recursive: true });
    assert.match((await d.rpc('export_design_system', { set: 'brand', dir: s2, overwrite: true })).text, /folder where a file is needed/);
    assert.equal(fs.existsSync(path.join(s2, 'README.md')), false);
  });
  await withDaemon({}, async (d) => {
    const dir = path.join(tmp(), 'x');
    assert.match((await d.rpc('export_design_system', { set: 'brand', dir })).text, /Extension not connected/);
    assert.equal(fs.existsSync(dir), false);
  });
});

test('export with overwrite replaces our files and deletes nothing else', async () => {
  await withExporter({}, async (d) => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'components', 'Old'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'components', 'Old', 'before.png'), 'stale');
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'k');
    fs.writeFileSync(path.join(dir, 'README.md'), 'old');
    assert.equal((await d.rpc('export_design_system', { set: 'brand', dir, overwrite: true })).isError, false);
    assert.equal(fs.readFileSync(path.join(dir, 'components', 'Old', 'before.png'), 'utf8'), 'stale');
    assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'k');
    assert.match(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), /Design system: brand/);
  });
});

test('export with overwrite never writes through a hard link to a file outside the export', async () => {
  const tokensOnly = { ...DATA, edits: [DATA.edits[0]] };
  await withExporter({ design_set: () => tokensOnly }, async (d) => {
    const dir = path.join(tmp(), 'export');
    fs.mkdirSync(dir);
    const sibling = path.join(path.dirname(dir), 'sibling.txt');
    fs.writeFileSync(sibling, 'keep');
    fs.linkSync(sibling, path.join(dir, 'README.md'));
    const r = await d.rpc('export_design_system', { set: 'brand', dir, overwrite: true });
    assert.equal(r.isError, false, r.text);
    assert.equal(fs.readFileSync(sibling, 'utf8'), 'keep');
    assert.match(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), /Design system: brand/);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['README.md', 'tokens.json']); // no temp file left behind
  });
});

test('export with overwrite is not blocked by an unrelated file named like the old staging file, and leaves it alone', async () => {
  const tokensOnly = { ...DATA, edits: [DATA.edits[0]] };
  await withExporter({ design_set: () => tokensOnly }, async (d) => {
    const dir = path.join(tmp(), 'export');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'README.md'), 'old');
    fs.writeFileSync(path.join(dir, 'README.md.pagefork-tmp'), 'mine');
    const r = await d.rpc('export_design_system', { set: 'brand', dir, overwrite: true });
    assert.equal(r.isError, false, r.text);
    assert.match(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), /Design system: brand/);
    assert.equal(fs.readFileSync(path.join(dir, 'README.md.pagefork-tmp'), 'utf8'), 'mine');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['README.md', 'README.md.pagefork-tmp', 'tokens.json']);
  });
});

test('export: capture failures still write the text files, name the failure, and go on to the next component', async () => {
  const cases = {
    'active_tab throws': { over: { active_tab: () => Promise.reject(new Error('No active tab')) }, re: /No active tab/ },
    'no access': { over: { capture_component: () => Promise.reject(new Error('Cannot access contents of the page')) }, re: /Cannot access contents of the page/ },
    'debugger busy': { over: { capture_component: () => Promise.reject(new Error('Another debugger is already attached')) }, re: /Another debugger is already attached/ },
    'no reply': { over: { capture_component: () => NO_REPLY }, re: /timed out/, opts: { captureMs: 150 } },
  };
  for (const [label, c] of Object.entries(cases)) {
    await withExporter(c.over, async (d, x) => {
      const dir = path.join(tmp(), 'out');
      const r = await d.rpc('export_design_system', { set: 'brand', dir });
      assert.equal(r.isError, false, label);
      assert.match(r.text, c.re, label);
      assert.match(r.text, /Capture problem/, label);
      assert.match(fs.readFileSync(path.join(dir, 'components', 'Card', 'spec.md'), 'utf8'), c.re, label);
      assert.ok(fs.existsSync(path.join(dir, 'tokens.json')), label);
      if (label !== 'active_tab throws') assert.equal(x.calls.filter(([cmd]) => cmd === 'capture_component').length, 2, label);
    }, c.opts);
  }
});

test('export: components past the capture budget get the budget note and the tool returns', async () => {
  const edits = Array.from({ length: 30 }, (_, i) => ({ id: `e${i + 1}`, seq: i + 1, pattern: 'https://a.com/*', kind: 'component', payload: { name: `c${i}`, match: { selector: '.x' }, level: 'restyle', css: 'a{}' } }));
  await withExporter({ design_set: () => ({ ...DATA, edits }), capture_component: async () => (await sleep(30), { present: false, count: 0, reason: 'x' }) }, async (d) => {
    const dir = path.join(tmp(), 'out');
    const r = await d.rpc('export_design_system', { set: 'brand', dir });
    assert.equal(r.isError, false);
    assert.match(fs.readFileSync(path.join(dir, 'components', 'c29', 'spec.md'), 'utf8'), /capture budget ran out/);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'components', 'c0', 'spec.md'), 'utf8'), /budget/);
  }, { captureBudgetMs: 300 });
});

test('set_tokens reaches the extension with the persisted fields', async () => {
  await withExporter({ list_tabs: () => [{ id: 7, url: 'https://a.com/p', title: 't' }], set_tokens: () => ({ editId: 'e1', pattern: 'https://a.com/p', set: 'brand' }) }, async (d, x) => {
    const r = await d.rpc('set_tokens', { tab: 7, tokens: { '--a': 'red' }, persist: true, set: 'brand' });
    assert.match(r.text, /Set 1 token\(s\)\. OK, persisted as e1/);
    assert.deepEqual(x.calls.find(([c]) => c === 'set_tokens')[1], { tabId: 7, tokens: { '--a': 'red' }, persist: true, pattern: 'https://a.com/p', url: 'https://a.com/p', set: 'brand' });
  });
});

test('export: the same capture failure twice for one component is listed once; the screenshot method is reported', async () => {
  await withExporter({ capture_component: (a) => (a.id === 'e2' ? { present: true, count: 2, rendered: null, original: '<div></div>', before: PNG, after: PNG, method: 'captureVisibleTab', errors: ['screenshot: gone', 'screenshot: gone'] } : { present: false, count: 0, reason: 'x' }) }, async (d) => {
    const r = await d.rpc('export_design_system', { set: 'brand', dir: path.join(tmp(), 'out') });
    assert.equal(r.text.split('Capture problem: Card: screenshot: gone').length - 1, 1, r.text);
    assert.match(r.text, /Screenshot method: captureVisibleTab/);
  });
});

test('screenshot: the text names the method and the note; the file holds the image bytes', async () => {
  await withExporter({ screenshot: () => ({ data: PNG, method: 'captureVisibleTab', note: 'visible area only; full page needs the debugger' }) }, async (d) => {
    const r = await d.rpc('screenshot', { tab: 7, fullPage: true });
    assert.ok(r.text.endsWith('method: captureVisibleTab (visible area only; full page needs the debugger)'), r.text);
    assert.equal(fs.readFileSync(r.text.split('Saved ')[1].split('\n')[0]).toString('base64'), PNG);
  });
});

// ---- iframe targeting (frame argument)
const FRAMES = [{ frameId: 0, url: 'https://a.com/p', documentId: 'D0' }, { frameId: 4, url: 'https://pay.test/card', documentId: 'D4' }, { frameId: 6, url: 'https://ads.test/1', documentId: 'D6' }, { frameId: 7, url: 'https://ads.test/2', documentId: 'D7' }];
const frameExt = (d, seen, { old = false } = {}) =>
  fakeExtension({
    port: d.port,
    handler: (cmd, args) => {
      if (cmd === 'list_tabs') return [{ id: 5, url: 'https://a.com/p?x=1', title: 'A' }];
      seen.push([cmd, args]);
      if (cmd === 'frames') {
        if (old) throw new Error('Unknown command frames');
        return FRAMES;
      }
      if (cmd === 'get_html') return '<html></html>';
      if (cmd === 'run_js') return { value: 1, editId: args.persist ? 'e1' : undefined, pattern: args.pattern, set: 'default' };
      return { editId: args.persist ? 'e1' : undefined, pattern: args.pattern, set: 'default' };
    },
  });

test('frame: the bridge picks the iframe and sends its ids; no frame argument sends args with no frame keys (R4)', async () => {
  await withDaemon({}, async (d) => {
    const seen = [];
    await frameExt(d, seen).ready;
    await d.rpc('run_js', { tab: 5, code: '1' });
    await d.rpc('get_html', { tab: 5 });
    await d.rpc('add_css', { tab: 5, css: 'a{}' });
    await d.rpc('set_html', { tab: 5, selector: 'h1', html: '<h1></h1>' });
    assert.ok(!seen.some(([cmd]) => cmd === 'frames'), 'no frames lookup without a frame argument');
    for (const [, args] of seen) assert.ok(!['frame', 'frameId', 'documentId', 'frameUrl'].some((k) => k in args), JSON.stringify(args));
    seen.length = 0;
    const r = await d.rpc('run_js', { tab: 5, code: '1', frame: 'https://pay.test/*' });
    assert.equal(r.isError, false);
    assert.deepEqual(seen.map(([c]) => c), ['frames', 'run_js']);
    const [, a] = seen[1];
    assert.deepEqual([a.frame, a.frameId, a.documentId, a.frameUrl, a.tabId], ['https://pay.test/*', 4, 'D4', 'https://pay.test/card', 5]);
    for (const tool of ['get_html', 'add_css', 'set_html']) {
      seen.length = 0;
      const x = await d.rpc(tool, { tab: 5, css: 'a{}', selector: 'p', html: '<p></p>', frame: 'https://pay.test/*' });
      assert.equal(x.isError, false, tool);
      assert.equal(seen[1][1].frameId, 4, tool);
    }
  });
});

test('frame: persisting stores the top page url as pattern and the glob as frame', async () => {
  await withDaemon({}, async (d) => {
    const seen = [];
    await frameExt(d, seen).ready;
    await d.rpc('add_css', { tab: 5, css: 'a{}', frame: 'https://pay.test/*', persist: true });
    const [, a] = seen.find(([c]) => c === 'add_css');
    assert.deepEqual([a.pattern, a.frame, a.persist, a.url], ['https://a.com/p', 'https://pay.test/*', true, 'https://a.com/p?x=1']);
  });
});

test('frame: zero and several matches are errors that say so; an old extension is told to update', async () => {
  await withDaemon({}, async (d) => {
    const seen = [];
    await frameExt(d, seen).ready;
    const none = await d.rpc('run_js', { tab: 5, code: '1', frame: 'https://nope.test/*' });
    assert.equal(none.isError, true);
    assert.match(none.text, /No frame in this tab matches "https:\/\/nope\.test\/\*"/);
    const many = await d.rpc('get_html', { tab: 5, frame: 'https://ads.test/*' });
    assert.equal(many.isError, true);
    assert.match(many.text, /^2 frames match/);
    assert.ok(!seen.some(([c]) => c === 'run_js' || c === 'get_html'), 'nothing was sent to the page');
  });
  await withDaemon({}, async (d) => {
    const seen = [];
    await frameExt(d, seen, { old: true }).ready;
    const r = await d.rpc('run_js', { tab: 5, code: '1', frame: 'https://pay.test/*' });
    assert.equal(r.isError, true);
    assert.match(r.text, /extension is too old for the frame argument/);
    assert.equal((await d.rpc('run_js', { tab: 5, code: '1' })).isError, false, 'the old extension still serves calls without frame');
  });
});

test('frame: a frame call carries the bridge deadline as budgetMs, other calls carry none (R4); a 8192-character frame is accepted, 8193 is rejected with a clear message', async () => {
  await withDaemon({ timeoutMs: 7000 }, async (d) => {
    const seen = [];
    await frameExt(d, seen).ready;
    await d.rpc('run_js', { tab: 5, code: '1' });
    await d.rpc('add_css', { tab: 5, css: 'a{}', persist: true });
    for (const [cmd, args] of seen) assert.ok(!('budgetMs' in args), `${cmd} without frame carries no budget`);
    seen.length = 0;
    await d.rpc('run_js', { tab: 5, code: '1', frame: 'https://pay.test/*' });
    assert.ok(!('budgetMs' in seen[0][1]), 'the frames lookup carries none');
    assert.equal(seen[1][1].budgetMs, 7000);
    const edge = `https://pay.test/${'x'.repeat(8192 - 17)}`;
    assert.equal(edge.length, 8192);
    seen.length = 0;
    const tooLong = await d.rpc('run_js', { tab: 5, code: '1', frame: edge + 'x' });
    assert.equal(tooLong.isError, true);
    assert.match(tooLong.text, /The frame pattern must be 1-8192 characters/);
    assert.equal(seen.length, 0, 'nothing reached the extension');
    seen.length = 0;
    FRAMES.push({ frameId: 9, url: edge, documentId: 'D9' });
    try {
      const ok = await d.rpc('add_css', { tab: 5, css: 'a{}', frame: edge, persist: true });
      assert.equal(ok.isError, false, ok.text);
    } finally {
      FRAMES.pop();
    }
    const [, sent] = seen.find(([c]) => c === 'add_css');
    assert.deepEqual([sent.frame.length, sent.frameId], [8192, 9], 'the 8192-character frame reached the extension');
  });
});

test('tab ownership: first change claims, others can read but not change, idle lease frees it, open_tab owns its new tab, no session is unchecked', async () => {
  await withDaemon({ ownTtlMs: 300 }, async (d) => {
    const ext = fakeExtension({
      port: d.port,
      handler: (cmd) => (cmd === 'list_tabs' ? [{ id: 5, url: 'https://a.com/', title: 'A' }, { id: 6, url: 'https://b.com/', title: 'B' }, { id: 9, url: 'https://c.com/', title: 'C' }] : cmd === 'open_tab' ? 9 : cmd === 'run_js' ? { value: 1 } : cmd === 'get_html' ? '<p>' : {}),
    });
    await ext.ready;
    const as = (session) => (tool, args = {}) =>
      fetch(`http://127.0.0.1:${d.rpcPort}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool, args, session }) }).then((r) => r.json());
    const [a, b] = [as('A'), as('B')];
    assert.equal((await a('run_js', { tab: 5, code: '1' })).isError, false);
    const denied = await b('run_js', { tab: 5, code: '1' });
    assert.equal(denied.isError, true);
    assert.match(denied.text, /^Tab 5 is in use by another session \(idle \d+s, freed after 0s idle\)\. .*open_tab without tab/);
    assert.equal((await b('get_html', { tab: 5 })).isError, false, 'reads are open');
    assert.equal((await b('run_js', { tab: 6, code: '1' })).isError, false, 'another tab is free');
    assert.equal((await d.rpc('run_js', { tab: 5, code: '1' })).isError, false, 'no session: not checked');
    const owners = (r) => Object.fromEntries(JSON.parse(r.text).map((t) => [t.id, t.owner]));
    assert.deepEqual(owners(await b('list_tabs')), { 5: 'other session', 6: 'you', 9: undefined });
    assert.deepEqual(owners(await d.rpc('list_tabs')), { 5: undefined, 6: undefined, 9: undefined });
    await sleep(350);
    assert.equal((await b('run_js', { tab: 5, code: '1' })).isError, false, 'idle lease expired');
    assert.equal((await a('run_js', { tab: 5, code: '1' })).isError, true, 'now B owns it');
    assert.equal((await a('open_tab', { url: 'https://c.com/' })).isError, false);
    assert.match((await b('open_tab', { tab: 9, url: 'https://c.com/x' })).text, /in use by another session/);
  });
});
