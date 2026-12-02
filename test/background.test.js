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

async function boot() {
  FakeWS.all = [];
  const badges = [];
  const held = []; // storage reads parked until the test releases them
  const events = { onStartup: ev() };
  globalThis.WebSocket = FakeWS;
  globalThis.chrome = {
    runtime: { onStartup: events.onStartup, onInstalled: ev(), onMessage: ev(), openOptionsPage() {} },
    permissions: { contains: async () => true, onAdded: ev() },
    storage: {
      local: {
        // only the connection config read is held; edit-store reads answer at once
        get: (keys) => (keys.includes('bridgeUrl') ? new Promise((r) => held.push(() => r({ bridgeUrl: 'ws://bridge/ext', token: 't' }))) : Promise.resolve({})),
        set: async () => {},
      },
      session: { get: async () => ({}), set: async () => {} },
      onChanged: ev(),
    },
    action: { setBadgeText: ({ text }) => badges.push(text), setBadgeBackgroundColor() {} },
    alarms: { create() {}, onAlarm: ev() },
    tabs: { query: async () => [{ id: 1, url: 'https://a.com/', title: 'A' }], get: async (id) => ({ id }), reload() {}, onRemoved: ev(), onUpdated: ev() },
    webNavigation: { onCommitted: ev(), onDOMContentLoaded: ev(), onCompleted: ev() },
    debugger: { onDetach: ev(), attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}), onEvent: ev() },
    scripting: { insertCSS: async () => {}, removeCSS: async () => {} },
  };
  await import(`../extension/background.js?${Math.random()}`);
  return { badges, held, events };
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
  assert.deepEqual(calls, [['reload', 1], ['Runtime.evaluate']]);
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
