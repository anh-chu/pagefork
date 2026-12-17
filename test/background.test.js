import { test } from 'node:test';
import assert from 'node:assert/strict';

// Real extension/background.js with chrome.* and WebSocket faked at the boundary.
class FakeWS {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static all = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeWS.all.push(this);
  }
  send(d) {
    this.sent.push(JSON.parse(d));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  recv(o) {
    this.onmessage?.({ data: JSON.stringify(o) });
  }
}
const ev = () => {
  const l = [];
  return { addListener: (f) => l.push(f), removeListener: (f) => l.splice(l.indexOf(f), 1), fire: (...a) => l.map((f) => f(...a)), l };
};

// The worker's timers must not keep the test process alive.
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...a) => realSetInterval(...a).unref();

async function boot({ edits, session = {}, noBridge = false, tabUrl } = {}) {
  FakeWS.all = [];
  const badges = [];
  const held = []; // storage reads parked until the test releases them
  const events = { onStartup: ev() };
  const css = []; // ['insert' | 'remove', tabId, text]
  const targets = []; // the whole target of each insertCSS
  const sessionData = structuredClone(session);
  globalThis.WebSocket = FakeWS;
  globalThis.chrome = {
    runtime: { onStartup: events.onStartup, onInstalled: ev(), onMessage: ev(), onConnect: ev(), openOptionsPage() {} },
    permissions: { contains: async () => true, onAdded: ev() },
    storage: {
      local: {
        // only the connection config read is held; edit-store reads answer at once
        get: (keys) => (keys.includes('bridgeUrl') ? (noBridge ? Promise.resolve({}) : new Promise((r) => held.push(() => r({ bridgeUrl: 'ws://bridge/ext', token: 't' })))) : Promise.resolve(edits ? { edits, seq: edits.length } : {})),
        set: async () => {},
      },
      session: { get: async (k) => Object.fromEntries([].concat(k).filter((x) => x in sessionData).map((x) => [x, structuredClone(sessionData[x])])), set: async (o) => void Object.assign(sessionData, structuredClone(o)) },
      onChanged: ev(),
    },
    action: { setBadgeText: ({ text }) => badges.push(text), setBadgeBackgroundColor() {} },
    alarms: { create() {}, onAlarm: ev() },
    tabs: { query: async () => [{ id: 1, url: 'https://a.com/', title: 'A' }], get: async (id) => ({ id, ...(tabUrl && { url: tabUrl }) }), reload() {}, onRemoved: ev(), onUpdated: ev() },
    webNavigation: { onCommitted: ev(), onDOMContentLoaded: ev(), onCompleted: ev() },
    debugger: { onDetach: ev(), attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}), onEvent: ev() },
    scripting: {
      insertCSS: async ({ target, css: text }) => (targets.push(target), void css.push(['insert', target.tabId, text])),
      removeCSS: async ({ target, css: text }) => void css.push(['remove', target.tabId, text]),
      executeScript: async ({ args }) => [{ result: args?.[0]?.detect ? { clusters: [] } : args?.[0]?.inventory ? { counts: {}, clusters: {} } : { count: 0 } }],
    },
  };
  await import(`../extension/background.js?${Math.random()}`);
  return { badges, held, events, css, targets, sessionData };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

test('module startup plus onStartup while the storage read is held: one socket, ON, list_tabs answered', async () => {
  const { badges, held, events } = await boot();
  events.onStartup.fire(); // second trigger while the first storage read is pending
  assert.equal(held.length, 2);
  held.forEach((release) => release());
  await tick();
  assert.equal(FakeWS.all.length, 1, 'exactly one socket');
  const [sock] = FakeWS.all;
  sock.open();
  sock.recv({ type: 'hello-ok' });
  sock.recv({ id: 1, cmd: 'list_tabs', args: {} });
  await tick();
  assert.equal(badges.at(-1), 'ON');
  assert.deepEqual(sock.sent.find((m) => m.id === 1), { id: 1, ok: true, result: [{ id: 1, url: 'https://a.com/', title: 'A' }] });
});

test('a connect waiting on storage when the socket is dropped does not open a socket', async () => {
  const { held, events } = await boot();
  chrome.storage.onChanged.fire({ token: {} }, 'local'); // reconnectNow: drop + new connect
  assert.equal(held.length, 2);
  held.forEach((release) => release());
  await tick();
  assert.equal(FakeWS.all.length, 1);
});

test('run_js on a discarded tab reloads it and evaluates once it has loaded', async () => {
  const { held } = await boot();
  held.forEach((release) => release());
  await tick();
  const [sock] = FakeWS.all;
  sock.open();
  sock.recv({ type: 'hello-ok' });
  const calls = [];
  chrome.tabs.get = async (id) => ({ id, url: 'https://a.com/', discarded: true });
  chrome.tabs.reload = (id) => calls.push(['reload', id]);
  chrome.debugger.sendCommand = async (_t, method) => (calls.push([method]), { result: { type: 'number', value: 2 } });
  sock.recv({ id: 7, cmd: 'run_js', args: { tabId: 1, code: '1+1' } });
  await tick();
  assert.deepEqual(calls, [['reload', 1]], 'no CDP call before the page has loaded');
  chrome.tabs.onUpdated.fire(1, { status: 'loading' });
  chrome.tabs.onUpdated.fire(1, { status: 'complete' });
  await tick();
  assert.deepEqual(calls, [['reload', 1], ['Runtime.evaluate'], ['Runtime.evaluate'], ['Runtime.evaluate'], ['Runtime.evaluate']], 'the first attach probes once, then the console hook goes in, the code runs and the hook comes out');
  assert.deepEqual(sock.sent.find((m) => m.id === 7), { id: 7, ok: true, result: { value: 2 } });
  assert.equal(chrome.tabs.onUpdated.l.length, 0, 'listener removed');
});

test('popup asks for page state: sets for the URL, unsaved count and connection', async () => {
  const { held } = await boot();
  held.forEach((release) => release());
  await tick();
  FakeWS.all[0].open();
  const answer = await new Promise((reply) => {
    const async = chrome.runtime.onMessage.fire({ type: 'state', tabId: 1, url: 'https://a.com/' }, {}, reply)[0];
    assert.equal(async, true);
  });
  assert.deepEqual(answer, { ok: true, result: { url: 'https://a.com/', sets: [], live: 0, access: true, connected: true } });
  assert.equal(chrome.runtime.onMessage.fire({ type: 'nope' }, {}, () => {})[0], false);
});

// ---- side panel
const URL_A = 'https://a.com/';
const BTN_CSS = '[data-pagefork-c="btn"]{color:red}';
const comp = (id) => ({ id, seq: 1, pattern: 'https://a.com/*', kind: 'component', set: 'default', payload: { name: 'btn', match: { selector: 'button' }, level: 'restyle', css: BTN_CSS, variants: { v2: { css: 'v2{}' } } } });
const OUTLINE = '[data-pagefork-c="btn"]:not([data-pagefork-hidden]),[data-pagefork-r="btn"]{outline:2px solid #ff2d75!important;outline-offset:2px!important}';
const port = () => ({ onMessage: ev(), onDisconnect: ev(), name: 'panel', postMessage() {} });
const say = async (p, msg) => (p.onMessage.fire(msg), tick());

test('panel port: Before and the outline are undone when the port closes, and the saved state is cleared', async () => {
  const { css, sessionData } = await boot({ edits: [comp('e1')], noBridge: true, tabUrl: URL_A });
  await tick();
  const p = port();
  chrome.runtime.onConnect.fire(p);
  await say(p, { tab: { tabId: 1, url: URL_A } });
  await say(p, { hold: ['e1'] });
  assert.deepEqual(css.at(-1), ['remove', 1, BTN_CSS]);
  await say(p, { outline: { name: 'btn' } });
  assert.deepEqual(css.at(-1), ['insert', 1, OUTLINE]);
  assert.deepEqual(sessionData.panelState, { 1: { url: URL_A, held: ['e1'], outline: { name: 'btn' } } });
  css.length = 0;
  p.onDisconnect.fire();
  await tick();
  assert.deepEqual(css[0], ['remove', 1, OUTLINE]);
  assert.ok(css.some((c) => c[0] === 'insert' && c[2] === BTN_CSS), 'e1 restored');
  assert.deepEqual(sessionData.panelState, {});
});

test('panel recovery: a worker that starts with a saved panel state removes the outline, restores e1 and clears the state', async () => {
  const { css, sessionData } = await boot({ edits: [comp('e1')], noBridge: true, tabUrl: URL_A, session: { panelState: { 1: { url: URL_A, held: ['e1'], outline: { name: 'btn' } } } } });
  await tick();
  assert.ok(css.some((c) => c[0] === 'remove' && c[2] === OUTLINE));
  assert.ok(css.some((c) => c[0] === 'insert' && c[2] === BTN_CSS));
  assert.deepEqual(sessionData.panelState, {});
});

test('panel with the bridge off: inventory, detect, useVariant and use all answer ok', async () => {
  await boot({ edits: [comp('e1')], noBridge: true, tabUrl: URL_A });
  await tick();
  const ask = (msg) => new Promise((reply) => chrome.runtime.onMessage.fire({ tabId: 1, url: URL_A, ...msg }, {}, reply));
  for (const msg of [{ type: 'inventory', fingerprints: [] }, { type: 'detect' }, { type: 'useVariant', set: 'default', name: 'btn', variant: 'v2' }, { type: 'use', set: 'default', on: true }]) {
    const r = await ask(msg);
    assert.equal(r.ok, true, `${msg.type}: ${r.error}`);
  }
});

test('panel blocker 2/3: an outline by rule ids inserts the marker css and is removed on close; the saved state keeps the address the hold began at', async () => {
  const { css, sessionData } = await boot({ edits: [comp('e1')], noBridge: true, tabUrl: URL_A });
  await tick();
  const p = port();
  chrome.runtime.onConnect.fire(p);
  await say(p, { tab: { tabId: 1, url: URL_A } });
  await say(p, { hold: ['e1'] });
  await say(p, { url: 'https://a.com/b' }); // history.pushState
  await say(p, { outline: { ids: ['e1'] } });
  const IDS_CSS = '[data-pagefork-o]{outline:2px solid #ff2d75!important;outline-offset:2px!important}';
  assert.deepEqual(css.at(-1), ['insert', 1, IDS_CSS]);
  assert.deepEqual(sessionData.panelState, { 1: { url: URL_A, held: ['e1'], outline: { ids: ['e1'] } } });
  css.length = 0;
  p.onDisconnect.fire();
  await tick();
  assert.deepEqual(css[0], ['remove', 1, IDS_CSS]);
  assert.ok(css.some((c) => c[0] === 'insert' && c[2] === BTN_CSS), 'e1 restored although the panel last knew another address');
});

test('iframe events: a subframe commit, DOMContentLoaded and completion go to the frame handlers and never reset the tab; the top frame keeps its own path', async () => {
  const edits = [
    { id: 'e1', seq: 1, pattern: 'https://a.com/*', frame: 'https://pay.test/*', kind: 'css', payload: { css: 'f{}' }, set: 'default' },
    { id: 'e2', seq: 2, pattern: 'https://a.com/*', kind: 'css', payload: { css: 't{}' }, set: 'default' },
  ];
  const { held, css, targets, badges } = await boot({ edits, tabUrl: 'https://a.com/' });
  held.forEach((release) => release());
  await tick();
  chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, url: 'https://a.com/', documentId: 'D0' });
  await tick();
  assert.deepEqual(css, [['insert', 1, 't{}']], 'the top commit inserts only the top edit');
  assert.deepEqual(targets, [{ tabId: 1 }], 'css without a target is {tabId} exactly');
  css.length = targets.length = 0;
  const badgeCount = badges.length;
  chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 3, url: 'https://pay.test/card', documentId: 'D3' });
  chrome.webNavigation.onDOMContentLoaded.fire({ tabId: 1, frameId: 3, url: 'https://pay.test/card', documentId: 'D3' });
  chrome.webNavigation.onCompleted.fire({ tabId: 1, frameId: 3, url: 'https://pay.test/card', documentId: 'D3' });
  await tick();
  assert.deepEqual(css, [['insert', 1, 'f{}']], 'only the frame edit, once');
  assert.deepEqual(targets, [{ tabId: 1, documentIds: ['D3'] }]);
  assert.equal(badges.length, badgeCount, 'a subframe commit does not reset the tab badge');
});

test('debugger.onEvent is registered at top level', async () => {
  await boot({ edits: [], tabUrl: 'https://a.com/' });
  assert.equal(chrome.debugger.onEvent.l.length, 1);
});

test('open_tab navigates the tab and answers once it has loaded; the listener is gone after', async () => {
  const { held } = await boot();
  held.forEach((release) => release());
  await tick();
  const [sock] = FakeWS.all;
  sock.open();
  sock.recv({ type: 'hello-ok' });
  const calls = [];
  chrome.tabs.update = async (id, p) => (calls.push(['update', id, p.url, chrome.tabs.onUpdated.l.length]), { id });
  sock.recv({ id: 9, cmd: 'open_tab', args: { tabId: 3, url: 'https://b.com/' } });
  await tick();
  assert.deepEqual(calls, [['update', 3, 'https://b.com/', 1]], 'listener registered before the navigation starts');
  assert.equal(sock.sent.find((m) => m.id === 9), undefined, 'no answer before the load completes');
  chrome.tabs.onUpdated.fire(4, { status: 'complete' });
  await tick();
  assert.equal(sock.sent.find((m) => m.id === 9), undefined, 'another tab loading does not count');
  chrome.tabs.onUpdated.fire(3, { status: 'complete' });
  await tick();
  assert.deepEqual(sock.sent.find((m) => m.id === 9), { id: 9, ok: true, result: 3 });
  assert.equal(chrome.tabs.onUpdated.l.length, 0);
});
