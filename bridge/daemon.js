import http from 'node:http';
import crypto from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { TOOLS } from './tools.js';
import { resolveTab } from './targeting.js';
import { defaultPattern } from '../extension/lib/match.js';
import { ensureToken, settings } from './config.js';

export const HELLO_TIMEOUT_MS = 5000;
const MAX_BODY = 10 * 1024 * 1024;

export function truncateHtml(html, limit = 100000) {
  if (html.length <= limit) return html;
  let cut = limit;
  const last = html.charCodeAt(limit - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = limit - 1; // never split a surrogate pair
  return `${html.slice(0, cut)}\n<!-- pagefork:truncated: showed ${cut} of ${html.length} chars; pass a selector -->`;
}

function tokenOk(expected, given) {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createDaemon({
  token,
  host = '127.0.0.1', // LAN is opt-in: PAGEFORK_HOST=0.0.0.0
  rpcHost = '127.0.0.1',
  port = 8787,
  rpcPort = 8788,
  timeoutMs = 15000,
  pingMs = 20000,
  helloMs = HELLO_TIMEOUT_MS,
  htmlLimit = 100000,
  shotDir = path.join(os.homedir(), '.pagefork', 'shots'),
  exportDir = path.join(os.homedir(), '.pagefork', 'exports'),
  log = () => {},
} = {}) {
  if (!token) throw new Error('A token is required');

  let ext = null;
  let lastSeen = null;
  let nextId = 1;
  const pending = new Map();

  function rejectPending(ws, message) {
    for (const [id, p] of pending) {
      if (p.ws !== ws) continue;
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(new Error(message));
    }
  }

  function call(cmd, args = {}) {
    if (!ext) {
      return Promise.reject(
        new Error(`Extension not connected (last seen ${lastSeen ? new Date(lastSeen).toISOString() : 'never'}). Check the Chrome badge and the bridge URL.`),
      );
    }
    const ws = ext;
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for extension on ${cmd}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, ws });
      ws.send(JSON.stringify({ id, cmd, args }));
    });
  }

  const target = async (arg) => resolveTab(arg, await call('list_tabs'));
  const persisted = (a, tab) =>
    a.persist ? { persist: true, pattern: a.pattern ?? defaultPattern(tab.url), url: tab.url, set: a.set, note: a.note } : { persist: false };
  const saved = (r) => `OK, persisted as ${r.editId} in set "${r.set}" (pattern ${r.pattern})`;
  const json = (v) => JSON.stringify(v, null, 2);

  const handlers = {
    list_tabs: async () => json(await call('list_tabs')),
    get_html: async (a) => {
      const tab = await target(a.tab);
      return truncateHtml(await call('get_html', { tabId: tab.id, selector: a.selector }), htmlLimit);
    },
    set_html: async (a) => {
      const tab = await target(a.tab);
      const r = await call('set_html', { tabId: tab.id, selector: a.selector, html: a.html, mode: a.mode, ...persisted(a, tab) });
      return r.editId ? saved(r) : 'OK';
    },
    set_component: async (a) => {
      const tab = await target(a.tab);
      const r = await call('set_component', { tabId: tab.id, name: a.name, selector: a.selector, fingerprint: a.fingerprint, css: a.css, level: a.level, template: a.template, position: a.position, variants: a.variants, variant: a.variant, ...persisted(a, tab) });
      if (r.applied === false) return `Saved but not applied to this tab: its URL is outside the pattern. ${saved(r)}`;
      return `Matched ${r.matched} element(s)${r.editId ? `. ${saved(r)}` : ''}`;
    },
    detect_components: async (a) => {
      const tab = await target(a.tab);
      return json(await call('detect_components', { tabId: tab.id, minCount: a.minCount, limit: a.limit }));
    },
    use_variant: async (a) => {
      const set = a.set ?? 'default';
      const r = await call('use_variant', { name: a.name, variant: a.variant, set });
      const head = `Component ${a.name} in set "${set}" now uses variant "${a.variant}"`;
      return r.on ? `${head} (${r.tabs} open tab(s) updated)` : `${head}; the set is off, it applies when it is switched on`;
    },
    add_css: async (a) => {
      const tab = await target(a.tab);
      const r = await call('add_css', { tabId: tab.id, css: a.css, ...persisted(a, tab) });
      return r.editId ? saved(r) : 'OK';
    },
    run_js: async (a) => {
      const tab = await target(a.tab);
      const r = await call('run_js', { tabId: tab.id, code: a.code, ...persisted(a, tab) });
      const value = r.note === 'undefined' ? 'undefined' : r.note === 'unserializable' ? String(r.value) : JSON.stringify(r.value);
      return r.editId ? `${value}\n(${saved(r)})` : value;
    },
    list_edits: async () => json(await call('list_edits')),
    describe_set: async (a) => {
      await call('describe_set', { set: a.set, overview: a.overview });
      return `Overview saved for set "${a.set}"`;
    },
    delete_set: async (a) => {
      const tab = a.tab === undefined ? null : await target(a.tab);
      const r = await call('delete_set', { name: a.set, tabId: tab?.id, url: tab?.url });
      return `Deleted set "${a.set}" (${r.removed} edit(s))${r.reloaded ? `; reloaded ${tab.url}` : ''}`;
    },
    export_sets: async (a) => {
      const bundle = await call('export_sets', { names: a.sets });
      await mkdir(exportDir, { recursive: true });
      const slug = a.sets.join('-').replace(/[^\w-]+/g, '-').slice(0, 60);
      const file = path.join(exportDir, `live-edit-${slug}-${bundle.exportedAt.slice(0, 10)}.json`);
      await writeFile(file, JSON.stringify(bundle, null, 2));
      const n = bundle.sets.reduce((k, s) => k + s.edits.length, 0);
      return `Exported ${bundle.sets.length} set(s), ${n} edit(s) to ${file}`;
    },
    import_sets: async (a) => {
      const done = await call('import_sets', { text: await readFile(a.path, 'utf8') });
      const line = (d) => `${d.name}${d.name === d.from ? '' : ` (renamed from ${d.from})`}: ${Object.entries(d.kinds).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ')}`;
      return `Imported, switched on, applying from each page's next load:\n${done.map(line).join('\n')}`;
    },
    list_sets: async (a) => {
      const tab = await target(a.tab);
      const sets = await call('list_sets', { tabId: tab.id, url: tab.url });
      return json({ url: tab.url, on: sets.filter((s) => s.enabled).map((s) => s.name), sets });
    },
    use_set: async (a) => {
      const tab = await target(a.tab);
      const r = await call('use_set', { tabId: tab.id, url: tab.url, set: a.set, on: a.on });
      const what = a.set ? `Set "${a.set}"` : 'All sets';
      return `${what} ${a.on ? 'on' : 'off'} for ${tab.url}${r.reloaded ? ' (reloaded)' : ''}`;
    },
    remove_edit: async (a) => {
      await call('remove_edit', { id: a.id });
      return `Removed ${a.id}`;
    },
    clear_edits: async (a) => {
      const r = await call('clear_edits', { pattern: a.pattern });
      return `Removed ${r.removed.length} edit(s)${r.removed.length ? `: ${r.removed.join(', ')}` : ''}`;
    },
    screenshot: async (a) => {
      const tab = await target(a.tab);
      const data = await call('screenshot', { tabId: tab.id, fullPage: a.fullPage });
      await mkdir(shotDir, { recursive: true });
      const file = path.join(shotDir, `tab${tab.id}-${Date.now()}.jpg`);
      await writeFile(file, Buffer.from(data, 'base64'));
      return { text: `${tab.url}\nSaved ${file}`, image: { data, mimeType: 'image/jpeg' } };
    },
    reload_tab: async (a) => {
      const tab = await target(a.tab);
      await call('reload_tab', { tabId: tab.id });
      return `Reloading ${tab.id} ${tab.url}`;
    },
  };

  const schemas = Object.fromEntries(TOOLS.map((t) => [t.name, z.object(t.shape)]));

  async function runTool(tool, args) {
    const schema = schemas[tool];
    if (!schema) return { isError: true, text: `Unknown tool ${tool}` };
    const parsed = schema.safeParse(args ?? {});
    if (!parsed.success) return { isError: true, text: `Invalid arguments: ${parsed.error.message}` };
    try {
      const out = await handlers[tool](parsed.data); // a string, or {text, image}
      return typeof out === 'string' ? { isError: false, text: out } : { isError: false, ...out };
    } catch (e) {
      return { isError: true, text: e.message };
    }
  }

  // ---- extension-facing server
  const extServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, connected: !!ext }));
    } else {
      res.writeHead(404).end();
    }
  });
  const wss = new WebSocketServer({ server: extServer, path: '/ext' });

  wss.on('connection', (ws) => {
    let authed = false;
    ws.isAlive = true;
    const helloTimer = setTimeout(() => ws.close(4401, 'hello timeout'), helloMs);
    ws.on('pong', () => {
      ws.isAlive = true;
      if (authed) lastSeen = Date.now();
    });
    ws.on('message', (data) => {
      let msg = null;
      try {
        msg = JSON.parse(data.toString());
      } catch {}
      if (!authed) {
        if (msg?.type === 'hello' && tokenOk(token, msg.token)) {
          authed = true;
          clearTimeout(helloTimer);
          if (ext && ext !== ws) ext.close(4000, 'replaced');
          ext = ws;
          lastSeen = Date.now();
          ws.send(JSON.stringify({ type: 'hello-ok' }));
          log('extension connected');
        } else {
          ws.close(4401, 'unauthorized');
        }
        return;
      }
      lastSeen = Date.now();
      if (!msg) return;
      if (msg.type === 'ka') return void ws.send(JSON.stringify({ type: 'ka-ack' }));
      const p = msg.id !== undefined ? pending.get(msg.id) : null;
      if (!p || p.ws !== ws) return; // late reply after timeout: dropped
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error || 'Extension error'));
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (ext === ws) ext = null;
      rejectPending(ws, 'Extension disconnected');
    });
    ws.on('error', () => {});
  });

  // ---- loopback RPC server
  const rpcServer = http.createServer((req, res) => {
    const reply = (code, body) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.method === 'GET' && req.url === '/health') return reply(200, { ok: true, pid: process.pid, connected: !!ext });
    // Browsers on this machine must not be able to drive the tools: no Origin, JSON only (forces a preflight we never answer).
    if (req.method !== 'POST' || req.url !== '/rpc' || req.headers.origin || !String(req.headers['content-type']).startsWith('application/json')) {
      return reply(404, { isError: true, text: 'Not found' });
    }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on('end', async () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        return reply(400, { isError: true, text: 'Invalid JSON body' });
      }
      reply(200, await runTool(body.tool, body.args));
    });
  });

  let heartbeat = null;
  const listen = (server, p, h) =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(p, h, () => {
        server.off('error', reject);
        resolve(server.address().port);
      });
    });

  return {
    runTool,
    // rpc first: a second daemon loses on EADDRINUSE before touching the extension port
    async start() {
      const rpc = await listen(rpcServer, rpcPort, rpcHost);
      const extPort = await listen(extServer, port, host);
      heartbeat = setInterval(() => {
        for (const ws of wss.clients) {
          if (ws.isAlive === false) {
            ws.terminate();
            continue;
          }
          ws.isAlive = false;
          ws.ping();
        }
      }, pingMs);
      return { rpcPort: rpc, port: extPort };
    },
    async stop() {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(new Error('Extension disconnected'));
      }
      pending.clear();
      await Promise.all([new Promise((r) => rpcServer.close(r)), new Promise((r) => extServer.close(r))]);
      rpcServer.closeAllConnections?.();
    },
  };
}

// Run the bridge in the foreground with settings from the environment (see config.js).
export async function runDaemon(env = process.env) {
  const s = settings(env);
  const daemon = createDaemon({
    token: ensureToken(s),
    host: s.host,
    port: s.port,
    rpcPort: s.rpcPort,
    timeoutMs: s.timeoutMs,
    htmlLimit: s.htmlLimit,
    shotDir: path.join(s.dir, 'shots'),
    exportDir: path.join(s.dir, 'exports'),
    log: (m) => console.log(new Date().toISOString(), m),
  });
  try {
    const p = await daemon.start();
    console.log(new Date().toISOString(), `bridge up: extension ws://${s.host === '0.0.0.0' ? '<this-ip>' : 'localhost'}:${p.port}/ext, rpc 127.0.0.1:${p.rpcPort}`);
    return daemon;
  } catch (e) {
    if (e.code === 'EADDRINUSE' && e.port === s.rpcPort) {
      console.log('A Pagefork bridge is already running.');
      process.exit(0);
    }
    console.error(e.message);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runDaemon();
