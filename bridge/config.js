import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// PAGEFORK_* settings; the older LEB_* names still work.
const get = (env, name) => env[`PAGEFORK_${name}`] ?? env[`LEB_${name}`];

export function settings(env = process.env) {
  const dir = get(env, 'DIR') ?? get(env, 'LOG_DIR') ?? path.join(os.homedir(), '.pagefork');
  return {
    host: get(env, 'HOST') ?? '127.0.0.1', // LAN is opt-in: PAGEFORK_HOST=0.0.0.0
    port: Number(get(env, 'PORT') ?? 8787),
    rpcPort: Number(get(env, 'RPC_PORT') ?? 8788),
    timeoutMs: Number(get(env, 'TIMEOUT_MS') ?? 15000),
    htmlLimit: Number(get(env, 'HTML_LIMIT') ?? 100000),
    dir,
    tokenFile: path.join(dir, 'token'),
    envToken: get(env, 'TOKEN'),
  };
}

export function readToken(s) {
  if (s.envToken) return s.envToken;
  try {
    return fs.readFileSync(s.tokenFile, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

// The token the extension pastes into its settings. Made once, kept in the data dir, readable only by you.
export function ensureToken(s) {
  const existing = readToken(s);
  if (existing) return existing;
  fs.mkdirSync(s.dir, { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(s.tokenFile, `${token}\n`, { mode: 0o600, flag: 'wx' });
  return token;
}
