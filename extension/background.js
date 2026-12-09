import { delayFor, nextAttempt } from './lib/backoff.js';
import { createEditStore } from './edits.js';
import { createSessions } from './cdp.js';
import { createCommands } from './commands.js';
import { pageforkComponents } from './components.js';
import { createMarks, IDLE_COLOR } from './marks.js';
import { urlMatches } from './lib/match.js';
import { originPattern } from './lib/access.js';

const KA_MS = 20000;
const STALE_MS = 50000;
const ALARM = 'pagefork-ensure-connected';

// ---- command wiring (chrome.* only at this boundary)
const WAKE_MS = 5000;
const SETTLE_MS = 2000; // second html pass after load, for late hydration
const sessions = createSessions(chrome.debugger);
const store = createEditStore(chrome.storage.local);
const tabs = {
  list: async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url ?? '', title: t.title ?? '' })),
  reload: (tabId) => chrome.tabs.reload(tabId),
  url: async (tabId) => (await chrome.tabs.get(tabId)).url ?? '',
  // Reload a discarded tab and wait for it to load (at most WAKE_MS) so commands reach a live page.
  wake: async (tabId) => {
    if (!(await chrome.tabs.get(tabId)).discarded) return;
    await new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      };
      const onUpdated = (id, info) => id === tabId && info.status === 'complete' && finish();
      const timer = setTimeout(finish, WAKE_MS);
      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.reload(tabId);
    });
  },
  matching: async (pattern) => (await chrome.tabs.query({})).filter((t) => urlMatches(pattern, t.url ?? '')),
};
const css = {
  insert: (tabId, text) => chrome.scripting.insertCSS({ target: { tabId }, css: text }),
  remove: (tabId, text) => chrome.scripting.removeCSS({ target: { tabId }, css: text }),
};
const marks = createMarks({
  session: chrome.storage.session,
  store,
  action: chrome.action,
  tabUrl: async (tabId) => (await chrome.tabs.get(tabId)).url ?? '',
});
const page = {
  stamp: (tabId, names) =>
    chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      injectImmediately: true,
      args: [names],
      func: (on) => {
        const root = document.documentElement;
        if (!root) return;
        const value = on.join(' ');
        if (root.getAttribute('data-pagefork-sets') === value) return;
        root.setAttribute('data-pagefork-sets', value);
        window.dispatchEvent(new CustomEvent('pagefork:sets', { detail: { on } }));
      },
    }),
};
// The component runtime: a content script in the isolated world, injected by chrome.scripting (no debugger).
const runtime = {
  run: async (tabId, msg) =>
    (await chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true, func: pageforkComponents, args: [msg] }))[0]?.result,
};
// Site access is optional (granted from the popup or settings page), checked per page.
const access = {
  has: async (url) => {
    const o = originPattern(url);
    return Boolean(o) && chrome.permissions.contains({ origins: [o] });
  },
};
const { commands, onCommitted, onDomReady, onLoaded, pageState } = createCommands({ store, tabs, css, runtime, sessions, marks, page, access });
const quiet = (p) => p.catch((err) => console.warn('badge', err.message));

// Listeners are registered at top level so a navigation wakes a suspended service worker.
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0) return;
  onCommitted(d.tabId, d.url, d.documentId);
  quiet(marks.reset(d.tabId, d.url));
});
chrome.webNavigation.onDOMContentLoaded.addListener((d) => d.frameId === 0 && onDomReady(d.tabId, d.url, d.documentId));
chrome.webNavigation.onCompleted.addListener((d) => {
  if (d.frameId !== 0) return;
  onLoaded(d.tabId, d.url, d.documentId);
  setTimeout(() => onLoaded(d.tabId, d.url, d.documentId), SETTLE_MS);
});
chrome.debugger.onDetach.addListener((src) => sessions.forget(src.tabId));
chrome.tabs.onRemoved.addListener((tabId) => {
  sessions.forget(tabId);
  quiet(marks.forget(tabId));
});

// ---- popup
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  const run = {
    state: () => pageState(msg.tabId, msg.url).then((s) => ({ ...s, connected: ws?.readyState === WebSocket.OPEN })),
    use: () => commands.use_set({ tabId: msg.tabId, url: msg.url, set: msg.set, on: msg.on }),
    allSets: () => store.allSets(),
    delete: () => commands.delete_set({ name: msg.set, tabId: msg.tabId, url: msg.url }),
    export: () => commands.export_sets({ names: msg.names }),
    previewImport: () => store.previewImport(msg.text),
    import: () => commands.import_sets({ text: msg.text }),
    setEdits: async () => ({ edits: (await store.list()).filter((e) => e.set === msg.set).sort((a, b) => a.seq - b.seq), overview: (await store.sets())[msg.set]?.overview }),
    saveSet: () => commands.save_set({ name: msg.set, overview: msg.overview, edits: msg.edits, seen: msg.seen }),
  }[msg.type];
  if (!run) return false;
  run().then((result) => reply({ ok: true, result }), (err) => reply({ ok: false, error: err.message }));
  return true; // reply is async
});
chrome.action.setBadgeBackgroundColor({ color: IDLE_COLOR });

// Access just granted (the prompt may have closed the popup): reload open tabs that have saved edits, so they apply now.
chrome.permissions.onAdded.addListener(async ({ origins = [] }) => {
  if (!origins.length) return;
  for (const t of await chrome.tabs.query({})) {
    if (!(await access.has(t.url ?? ''))) continue;
    if ((await store.matching(t.url, ['css', 'html', 'js', 'component'])).length) chrome.tabs.reload(t.id);
  }
});
// First install: open settings, where the bridge address, token and site access are set up.
chrome.runtime.onInstalled.addListener(({ reason }) => reason === 'install' && chrome.runtime.openOptionsPage());

// ---- connection
let ws = null;
let timer = null;
let kaTimer = null;
let attempt = 0;
let openedAt = 0;
let lastRx = 0;
let slow = false;
let gen = 0; // bumped by drop(): a connect() that was waiting on storage when the socket was dropped must not open one

function badge(text) {
  chrome.action.setBadgeText({ text });
}

async function config() {
  const { bridgeUrl, token } = await chrome.storage.local.get(['bridgeUrl', 'token']);
  return { bridgeUrl, token };
}

function drop() {
  gen++;
  clearTimeout(timer);
  clearInterval(kaTimer);
  if (ws) {
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try {
      ws.close();
    } catch {}
    ws = null;
  }
}

function scheduleRetry() {
  clearTimeout(timer);
  timer = setTimeout(connect, delayFor(attempt, { slow }));
}

async function handle(msg) {
  const sock = ws;
  let reply;
  try {
    if (!commands[msg.cmd]) throw new Error(`Unknown command ${msg.cmd}`);
    reply = { id: msg.id, ok: true, result: (await commands[msg.cmd](msg.args ?? {})) ?? {} };
  } catch (e) {
    reply = { id: msg.id, ok: false, error: e.message };
  }
  if (sock === ws && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply));
}

async function connect() {
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  clearTimeout(timer);
  const g = gen;
  const { bridgeUrl, token } = await config();
  if (g !== gen || (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN))) return; // superseded or already connecting
  if (!bridgeUrl || !token) return badge('OFF');
  badge('…');
  let sock;
  try {
    sock = new WebSocket(bridgeUrl);
  } catch {
    badge('OFF');
    attempt = nextAttempt(attempt, 0);
    return scheduleRetry();
  }
  ws = sock;
  sock.onopen = () => {
    openedAt = Date.now();
    lastRx = openedAt;
    sock.send(JSON.stringify({ type: 'hello', token, version: 1 }));
    clearInterval(kaTimer);
    kaTimer = setInterval(keepalive, KA_MS);
  };
  sock.onmessage = (ev) => {
    if (ws !== sock) return;
    lastRx = Date.now();
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'hello-ok') {
      slow = false;
      badge('ON');
    } else if (msg.id !== undefined) {
      handle(msg);
    }
  };
  sock.onclose = (ev) => {
    if (ws !== sock) return;
    const held = openedAt ? Date.now() - openedAt : 0;
    openedAt = 0;
    drop();
    if (ev.code === 4401) {
      slow = true;
      badge('AUTH');
    } else if (ev.code === 4000) {
      slow = true; // another browser took over the bridge; do not fight for it
      badge('DUP');
    } else {
      badge('OFF');
    }
    attempt = nextAttempt(attempt, held);
    scheduleRetry();
  };
  sock.onerror = () => {};
}

// Sends traffic (keeps the MV3 worker alive) and notices a dead socket, e.g. after the PC slept.
function keepalive() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (Date.now() - lastRx > STALE_MS) {
    drop();
    badge('OFF');
    return void connect();
  }
  ws.send(JSON.stringify({ type: 'ka' }));
}

function ensureConnected() {
  if (ws?.readyState === WebSocket.OPEN) return keepalive();
  return connect();
}

function reconnectNow() {
  drop();
  attempt = 0;
  slow = false;
  connect();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.bridgeUrl || changes.token)) reconnectNow();
});
chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => a.name === ALARM && ensureConnected());
chrome.runtime.onStartup.addListener(ensureConnected);
chrome.runtime.onInstalled.addListener(ensureConnected);
ensureConnected();
