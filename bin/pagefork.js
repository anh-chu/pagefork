#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureToken, settings } from '../bridge/config.js';

const HELP = `Pagefork: let your AI coding agent edit any website live in Chrome.

Usage: npx pagefork [command]

  setup   (default) create your token and print how to connect the extension and your agent
  mcp     MCP server for your agent (stdio); starts the bridge if it isn't running
  start   run the bridge in the foreground
  token   print your token

Settings (environment): PAGEFORK_HOST (default 127.0.0.1; 0.0.0.0 lets Chrome on another
computer connect), PAGEFORK_PORT (8787), PAGEFORK_RPC_PORT (8788), PAGEFORK_DIR (~/.pagefork).`;

function setup() {
  const s = settings();
  const token = ensureToken(s);
  const lan = s.host === '0.0.0.0';
  const url = `ws://${lan ? '<this-computer-ip>' : 'localhost'}:${s.port}/ext`;
  const unpacked = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
  console.log(`Pagefork setup

1. Install the Pagefork extension: https://chromewebstore.google.com/detail/jhhbblcfpgbfnlloaajepdmdfnkkdokk
   (or load it unpacked from ${unpacked} via chrome://extensions, Developer mode, Load unpacked).

2. In the extension's Settings, enter:
     Bridge URL  ${url}
     Token       ${token}
${lan ? '' : `   Chrome on another computer? Set PAGEFORK_HOST=0.0.0.0 for the bridge (also in your agent's
   MCP config) and use ws://<this-computer-ip>:${s.port}/ext instead.
`}
3. Add Pagefork to your agent:
     Claude Code   claude mcp add pagefork -- npx -y pagefork mcp
     Cursor        add to ~/.cursor/mcp.json:
                   { "mcpServers": { "pagefork": { "command": "npx", "args": ["-y", "pagefork", "mcp"] } } }
     Codex         add to ~/.codex/config.toml:
                   [mcp_servers.pagefork]
                   command = "npx"
                   args = ["-y", "pagefork", "mcp"]
     Any other MCP client: run "npx -y pagefork mcp" over stdio.

The bridge starts by itself the first time your agent uses Pagefork.
Then open a page in Chrome and ask your agent to change it.`);
}

const cmd = process.argv[2] ?? 'setup';
if (cmd === 'setup') setup();
else if (cmd === 'mcp') await import('../bridge/mcp-stdio.js');
else if (cmd === 'start') (await import('../bridge/daemon.js')).runDaemon();
else if (cmd === 'token') console.log(ensureToken(settings()));
else if (cmd === '-h' || cmd === '--help' || cmd === 'help') console.log(HELP);
else {
  console.error(`Unknown command "${cmd}".\n\n${HELP}`);
  process.exit(2);
}
