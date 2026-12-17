import { delayFor, nextAttempt } from './lib/backoff.js';
import { createEditStore, KINDS } from './edits.js';
import { createSessions } from './cdp.js';
import { createCommands } from './commands.js';
import { pageforkComponents } from './components.js';
import { createMarks, IDLE_COLOR } from './marks.js';
import { urlMatches } from './lib/match.js';
import { originPattern } from './lib/access.js';
import { createVisibleShot, cropPng } from './lib/shot.js';

const KA_MS = 20000;
const STALE_MS = 50000;
const ALARM = 'pagefork-ensure-connected';

// ---- command wiring (chrome.* only at this boundary)
const WAKE_MS = 5000;
const OPEN_MS = 10000;
const SETTLE_MS = 2000; // second html pass after load, for late hydration
const sessions = createSessions(chrome.debugger);
const store = createEditStore(chrome.storage.local);
const tabs = {
  list: async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url ?? '', title: t.title ?? '' })),
  reload: (tabId) => chrome.tabs.reload(tabId),
  // Resolves with the tab id once it has loaded (at most OPEN_MS). The listener goes in before the navigation starts,
  // so a fast load is not missed.
  open: async (tabId, url) => {
    let done;
    let want = tabId;
    const loaded = new Promise((resolve) => (done = resolve));
    const onUpdated = (id, info) => id === want && info.status === 'complete' && done();
    const timer = setTimeout(done, OPEN_MS);
    chrome.tabs.onUpdated.addListener(onUpdated);
    try {
      if (tabId === undefined) {
        const t = await chrome.tabs.create({ url });
        want = t.id;
        if ((await chrome.tabs.get(t.id)).status === 'complete') done();
      } else {
        await chrome.tabs.update(tabId, { url });
      }
      await loaded;
      return want;
    } finally {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    }
  },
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
  active: async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0],
  matching: async (pattern) => (await chrome.tabs.query({})).filter((t) => urlMatches(pattern, t.url ?? '')),
};
// `target` adds {documentIds} or {frameIds} to aim at an iframe; without it the call is exactly the top-frame one.
const css = {
  insert: (tabId, text, target) => chrome.scripting.insertCSS({ target: { tabId, ...target }, css: text }),
  remove: (tabId, text, target) => chrome.scripting.removeCSS({ target: { tabId, ...target }, css: text }),
};
// iframes: webNavigation lists them; a marker in one document's main world lets CDP find the same frame (cdp.js).
const frames = {
  all: async (tabId) => (await chrome.webNavigation.getAllFrames({ tabId })) ?? [],
  get: (tabId, frameId) => chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null),
  mark: (tabId, documentId, token) =>
    chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] },
      world: 'MAIN',
      injectImmediately: true,
      args: [token],
      func: (t) => {
        Object.defineProperty(globalThis, Symbol.for('pagefork.frame'), { value: t, configurable: true });
      },
    }),
  unmark: (tabId, documentId, token) =>
    chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] },
      world: 'MAIN',
      args: [token],
      func: (t) => {
        if (globalThis[Symbol.for('pagefork.frame')] === t) delete globalThis[Symbol.for('pagefork.frame')];
      },
    }),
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
// A screenshot without the debugger (another extension or DevTools holds it): the visible area of the tab.
const visible = {
  shot: createVisibleShot({
    permissions: chrome.permissions,
    tabs: chrome.tabs,
    windows: chrome.windows,
    // two animation frames, so the last DOM change (a skipped replacement) is painted before the capture
    frame: (tabId) => chrome.scripting.executeScript({ target: { tabId }, func: () => new Promise((r) => { setTimeout(r, 500); requestAnimationFrame(() => requestAnimationFrame(r)); }) }),
    crop: cropPng,
  }),
};
const { commands, panel, onCommitted, onDomReady, onLoaded, onFrameCommitted, onFrameReady, onFrameLoaded, pageState } = createCommands({ store, tabs, css, runtime, sessions, visible, marks, page, access, frames });
const quiet = (p) => p.catch((err) => console.warn('badge', err.message));

// Listeners are registered at top level so a navigation wakes a suspended service worker.
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0) return void onFrameCommitted(d.tabId, d.frameId, d.url, d.documentId);
  onCommitted(d.tabId, d.url, d.documentId);
  quiet(marks.reset(d.tabId, d.url));
  for (const p of panels) if (p.tabId === d.tabId) Object.assign(p, { held: null, outline: null, url: d.url }); // the old document took its outline and hold with it
  persistPanels();
});
chrome.webNavigation.onDOMContentLoaded.addListener((d) => (d.frameId === 0 ? onDomReady(d.tabId, d.url, d.documentId) : onFrameReady(d.tabId, d.frameId, d.url, d.documentId)));
chrome.webNavigation.onCompleted.addListener((d) => {
  if (d.frameId !== 0) {
    onFrameLoaded(d.tabId, d.frameId, d.url, d.documentId);
    return void setTimeout(() => onFrameLoaded(d.tabId, d.frameId, d.url, d.documentId), SETTLE_MS);
  }
  onLoaded(d.tabId, d.url, d.documentId);
  setTimeout(() => onLoaded(d.tabId, d.url, d.documentId), SETTLE_MS);
});
chrome.debugger.onEvent.addListener((src, method, params) => sessions.onEvent(src, method, params));
chrome.debugger.onDetach.addListener((src) => src.sessionId === undefined && sessions.forget(src.tabId)); // a child (iframe) session detaching is not the tab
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
    versions: () => commands.list_versions({ name: msg.set }),
    restoreVersion: () => commands.restore_version({ name: msg.set, v: msg.v }),
    saveSet: () => commands.save_set({ name: msg.set, overview: msg.overview, edits: msg.edits, seen: msg.seen }),
    // side panel
    inventory: () => panel.inventory(msg.tabId, msg.url, msg.fingerprints ?? []),
    detect: () => commands.detect_components({ tabId: msg.tabId }),
    useVariant: () => commands.use_variant({ set: msg.set, name: msg.name, variant: msg.variant }),
  }[msg.type];
  if (!run) return false;
  run().then((result) => reply({ ok: true, result }), (err) => reply({ ok: false, error: err.message }));
  return true; // reply is async
});
chrome.action.setBadgeBackgroundColor({ color: IDLE_COLOR });

// ---- side panel: one port per open panel. The port carries what the panel changed on a page (the Before hold and the
// selection outline) so closing the panel, or the worker restarting, puts the page back. It needs no bridge.
const NAME = /^[A-Za-z0-9_-]{1,40}$/;
const outlineCss = (t) => {
  const sel = t.fingerprint !== undefined || t.ids ? '[data-pagefork-o]' : `[data-pagefork-c="${t.name}"]:not([data-pagefork-hidden]),[data-pagefork-r="${t.name}"]`;
  return `${sel}{outline:2px solid #ff2d75!important;outline-offset:2px!important}`;
};
const IDS = (ids) => Array.isArray(ids) && ids.length > 0 && ids.every((i) => typeof i === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(i));
const validOutline = (t) => t.fingerprint !== undefined || (t.ids !== undefined ? IDS(t.ids) : NAME.test(t.name ?? ''));
const panels = new Set(); // { tabId, url, held: [editId] | null, outline: { name } | { fingerprint } | null }
const persistPanels = () =>
  chrome.storage.session
    .set({ panelState: Object.fromEntries([...panels].filter((p) => p.tabId !== undefined && (p.held || p.outline)).map((p) => [p.tabId, { url: p.held ? p.holdUrl ?? p.url : p.url, held: p.held, outline: p.outline }])) })
    .catch((err) => console.warn('panel state', err.message));
// Back to what the page shows without the panel: outline off, held edits restored.
async function releasePanel(p) {
  const { tabId, url, held, outline } = p;
  p.held = p.outline = null;
  if (outline) {
    if (validOutline(outline)) await css.remove(tabId, outlineCss(outline)).catch((err) => console.warn('removeCSS', err.message));
    await panel.outline(tabId, null);
  }
  if (held) await panel.restore(tabId, url, held).catch((err) => console.warn('panel restore', err.message));
}
// Any port that existed before this worker started is dead: undo what it left on pages.
const panelsReady = chrome.storage.session
  .get('panelState')
  .then(async ({ panelState = {} }) => {
    for (const [tabId, s] of Object.entries(panelState)) await releasePanel({ tabId: Number(tabId), ...s });
    await chrome.storage.session.set({ panelState: {} });
  })
  .catch((err) => console.warn('panel recovery', err.message));
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'panel') return;
  const p = { held: null, outline: null };
  panels.add(p);
  let turn = panelsReady; // messages from one panel run in order, after recovery
  port.onMessage.addListener((msg) => {
    turn = turn.then(async () => {
      try {
        if (msg.ping) return;
        if (msg.tab) {
          await releasePanel(p);
          Object.assign(p, { tabId: msg.tab.tabId, url: msg.tab.url });
        } else if (p.tabId === undefined) return;
        if (msg.url !== undefined && !msg.tab) p.url = msg.url; // same document, new address (history API)
        if (msg.hold !== undefined) {
          if (msg.hold) {
            await panel.hold(p.tabId, p.url, msg.hold);
            p.held = msg.hold;
            p.holdUrl = p.url;
          } else {
            await panel.restore(p.tabId, p.url, p.held);
            p.held = null;
          }
        }
        if (msg.outline !== undefined) {
          const prev = p.outline;
          p.outline = null;
          if (prev) await css.remove(p.tabId, outlineCss(prev)).catch((err) => console.warn('removeCSS', err.message));
          const t = msg.outline;
          if (t && validOutline(t)) {
            p.outline = t.fingerprint !== undefined ? { fingerprint: t.fingerprint } : t.ids ? { ids: t.ids } : { name: t.name };
            await css.insert(p.tabId, outlineCss(p.outline)).catch((err) => console.warn('insertCSS', err.message));
            await panel.outline(p.tabId, p.outline);
          } else await panel.outline(p.tabId, null);
        }
      } catch (err) {
        console.warn('panel', err.message);
      }
      persistPanels();
    });
  });
  port.onDisconnect.addListener(() => {
    panels.delete(p);
    turn = turn.then(() => releasePanel(p)).then(persistPanels);
  });
});

// Access just granted (the prompt may have closed the popup): reload open tabs that have saved edits, so they apply now.
chrome.permissions.onAdded.addListener(async ({ origins = [] }) => {
  if (!origins.length) return;
  for (const t of await chrome.tabs.query({})) {
    if (!(await access.has(t.url ?? ''))) continue;
    if ((await store.matching(t.url, KINDS, { frames: true })).length) chrome.tabs.reload(t.id);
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
