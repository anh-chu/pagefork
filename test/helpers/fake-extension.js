import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createDaemon } from '../../bridge/daemon.js';

export const TOKEN = 'secret-token';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// Real daemon bound to 127.0.0.1 on ephemeral ports.
export async function startDaemon(opts = {}) {
  const daemon = createDaemon({ token: TOKEN, host: '127.0.0.1', port: 0, rpcPort: 0, shotDir: fs.mkdtempSync(path.join(os.tmpdir(), 'leb-shots-')), exportDir: fs.mkdtempSync(path.join(os.tmpdir(), 'leb-exports-')), ...opts });
  const ports = await daemon.start();
  const rpc = async (tool, args = {}) =>
    (await fetch(`http://127.0.0.1:${ports.rpcPort}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool, args }) })).json();
  return { daemon, ...ports, rpc };
}

// Stands in for the Chrome extension: a ws client speaking the daemon protocol.
// handler(cmd, args) returns a result, throws for an error reply, or returns NO_REPLY to stay silent.
export const NO_REPLY = Symbol('no reply');

export function fakeExtension({ port, token = TOKEN, hello = true, handler = () => ({}), autoPong = true, reconnect = false }) {
  const ext = { ws: null, closes: [], received: [], stopped: false };
  const closed = () => new Promise((r) => ext.ws.once('close', (code) => r(code)));
  function connect() {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`, { autoPong });
    ext.ws = ws;
    ext.opened = new Promise((r) => ws.once('open', r));
    ext.closedP = new Promise((r) => ws.once('close', r));
    ws.on('open', () => hello && ws.send(JSON.stringify({ type: 'hello', token })));
    ws.on('message', async (data) => {
      const msg = JSON.parse(data.toString());
      ext.received.push(msg);
      if (msg.type === 'hello-ok') ext.accepted?.();
      if (msg.id === undefined) return;
      try {
        const result = await handler(msg.cmd, msg.args);
        if (result !== NO_REPLY) ws.send(JSON.stringify({ id: msg.id, ok: true, result }));
      } catch (e) {
        ws.send(JSON.stringify({ id: msg.id, ok: false, error: e.message }));
      }
    });
    ws.on('close', (code) => {
      ext.closes.push(code);
      if (reconnect && !ext.stopped) setTimeout(connect, 50);
    });
    ws.on('error', () => {});
    ext.accepted = null;
    ext.ready = new Promise((r) => (ext.accepted = r));
  }
  connect();
  ext.closed = closed;
  ext.stop = () => {
    ext.stopped = true;
    ext.ws.terminate();
  };
  return ext;
}

export async function until(fn, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (await fn()) return true;
  return false;
}
