import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { INSTRUCTIONS, TOOLS } from './tools.js';
import { ensureToken, settings } from './config.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const s = settings();
const token = ensureToken(s); // first run: create it, so the bridge this shim starts and `pagefork setup` agree
const { rpcPort, timeoutMs } = s;
const base = `http://127.0.0.1:${rpcPort}`;
const logDir = s.dir;
const session = randomUUID(); // one per MCP client: the bridge keys tab ownership on it
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(tool, args) {
  const res = await fetch(`${base}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool, args, session }),
    signal: AbortSignal.timeout(tool === 'export_design_system' ? 600000 : 2 * timeoutMs + 5000), // the daemon times tab lookup and command separately; an export captures every component
  });
  return res.json();
}

function spawnDaemon() {
  mkdirSync(logDir, { recursive: true });
  const log = openSync(path.join(logDir, 'bridge.log'), 'a');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./daemon.js', import.meta.url))], {
    detached: true,
    stdio: ['ignore', log, log],
    env: { ...process.env, PAGEFORK_TOKEN: token },
  });
  child.unref();
}

async function waitForDaemon(ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    try {
      if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(500) })).ok) return true;
    } catch {}
  }
  return false;
}

async function forward(tool, args) {
  try {
    return await post(tool, args);
  } catch (e) {
    if (e.cause?.code !== 'ECONNREFUSED') return { isError: true, text: `Bridge call failed: ${e.message}` };
  }
  spawnDaemon();
  if (!(await waitForDaemon(3000))) {
    return { isError: true, text: `Pagefork bridge not reachable on 127.0.0.1:${rpcPort} (see ${path.join(logDir, 'bridge.log')})` };
  }
  try {
    return await post(tool, args);
  } catch (e) {
    return { isError: true, text: `Bridge call failed: ${e.message}` };
  }
}

const server = new McpServer({ name: 'pagefork', version }, { instructions: INSTRUCTIONS });
for (const t of TOOLS) {
  server.registerTool(t.name, { description: t.description, inputSchema: t.shape }, async (args) => {
    const r = await forward(t.name, args);
    const content = [{ type: 'text', text: r.text }];
    if (r.image) content.push({ type: 'image', data: r.image.data, mimeType: r.image.mimeType });
    return { content, isError: r.isError };
  });
}
await server.connect(new StdioServerTransport());
