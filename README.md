# Pagefork

Let your AI coding agent edit any website live in your own Chrome. Save the changes as sets you switch on and off, share them as files, and keep everything on your machine.

**[Get Pagefork on the Chrome Web Store](https://chromewebstore.google.com/detail/jhhbblcfpgbfnlloaajepdmdfnkkdokk)** · [Download the extension zip](https://github.com/anh-chu/pagefork/releases/latest/download/pagefork-extension.zip) to load unpacked · `npx pagefork`

[![pagefork MCP server](https://glama.ai/mcp/servers/anh-chu/pagefork/badges/score.svg)](https://glama.ai/mcp/servers/anh-chu/pagefork)

![Pagefork: your AI agent edits any website, live](https://raw.githubusercontent.com/anh-chu/pagefork/main/store/images/screenshot-1-hero.png)

- **Edit any page** — HTML, CSS and JavaScript, from Claude Code, Cursor, Codex or any MCP client.
- **Changes stick** — saved edits come back on every reload, even when your agent isn't running.
- **Redesign by component** — your agent finds the page's components; restyle, reshape or replace every instance at once, with variants and design tokens. The side panel shows what's covered and flips any component between before and after. Export the result as a handoff folder for a coding agent.
- **Change sets** — group edits, switch each set on or off from the toolbar, several at once. Your agent writes an overview for each set.
- **Edit by hand** — open any set in the built-in editor to change its code, notes and the pages it applies to (`https://*.example.com/*` covers every subdomain).
- **Share** — export a set as a file; teammates preview the pages it touches before importing.
- **Screenshots** — your agent can look at the page to check its work.
- **Free and local** — no cloud, no account, no analytics. Open source (MIT).

![Redesign by component: the side panel lists the page's components and how much of it is redesigned](https://raw.githubusercontent.com/anh-chu/pagefork/main/store/images/screenshot-2-components.png)

## Quick start

1. Install the [Pagefork extension from the Chrome Web Store](https://chromewebstore.google.com/detail/jhhbblcfpgbfnlloaajepdmdfnkkdokk). Or load it unpacked: [download the zip](https://github.com/anh-chu/pagefork/releases/latest/download/pagefork-extension.zip) from the latest release, unzip it, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the folder.
2. Run `npx pagefork`. It creates your token and prints what to paste into the extension's Settings and how to add Pagefork to your agent:

   ```
   claude mcp add pagefork -- npx -y pagefork mcp
   ```

   Cursor (`~/.cursor/mcp.json`):

   ```json
   { "mcpServers": { "pagefork": { "command": "npx", "args": ["-y", "pagefork", "mcp"] } } }
   ```

   Codex (`~/.codex/config.toml`):

   ```toml
   [mcp_servers.pagefork]
   command = "npx"
   args = ["-y", "pagefork", "mcp"]
   ```

3. Click the Pagefork icon on a page and allow access (all sites, or just that one).
4. Ask your agent: *"Make this page dark, and add a button that copies the title."*

The bridge starts by itself when your agent first uses Pagefork. Needs Node 22 or newer.

## How it works

```
your agent ──stdio──> pagefork mcp ──HTTP 127.0.0.1:8788──> pagefork bridge <──ws://localhost:8787── Chrome extension
```

- The bridge holds the extension's WebSocket (`:8787/ext`) and a loopback-only RPC port (`127.0.0.1:8788`). `pagefork mcp` starts it if it isn't running.
- Page work goes through `chrome.debugger`, so edits work under strict CSP and Trusted Types. While your agent works on a tab, Chrome shows its "started debugging this browser" bar.
- Saved edits live in the extension's storage and are reapplied on each page load, with or without the bridge.

**Chrome on another computer.** The bridge listens on localhost only. To accept Chrome from your local network, set `PAGEFORK_HOST=0.0.0.0` (in your agent's MCP config, e.g. `claude mcp add pagefork -e PAGEFORK_HOST=0.0.0.0 -- npx -y pagefork mcp`) and use `ws://<this-computer-ip>:8787/ext` in the extension. The connection is plain `ws://`: use it on networks you trust, and don't forward the port on your router.

**Several browsers.** A bridge serves one browser at a time. Give each other browser its own bridge with its own ports and data folder, and add it to your agent under its own name, so the agent picks a browser by tool name:

```
claude mcp add pagefork-mac -e PAGEFORK_PORT=8797 -e PAGEFORK_RPC_PORT=8798 -e PAGEFORK_DIR=$HOME/.pagefork-mac -e PAGEFORK_HOST=0.0.0.0 -- npx -y pagefork mcp
PAGEFORK_DIR=$HOME/.pagefork-mac npx pagefork token
```

In that browser's extension, use `ws://<this-computer-ip>:8797/ext` and the token the second command prints.

## Privacy and permissions

Pagefork sends page content (HTML, screenshots, script results) only to the bridge you run, and stores your sets in your browser. It has no server and collects nothing. See [store/privacy-policy.md](store/privacy-policy.md).

| Permission | Why |
|---|---|
| `debugger` | Apply HTML/JS edits and take screenshots in the tab your agent works on |
| `scripting` | Insert and remove saved CSS; tell the page which sets are on |
| `storage` | Keep your sets and the bridge address on your device |
| `tabs`, `webNavigation` | Let your agent pick a tab; reapply saved edits as pages load |
| `alarms` | Keep the connection to your bridge alive |
| `sidePanel` | Show this page's components in Chrome's side panel |
| Site access (optional) | Asked for at first use, for all sites or one site at a time |

## For agents: change sets

Persisted edits belong to named sets (`set`, default `default`), each with a one-line `note`. `describe_set` writes the overview the popup shows. `list_sets` and `use_set` read and switch sets; several can be on at once.

Set awareness: the page always carries `<html data-pagefork-sets="compact toolkit">` with the sets that are on (written by the extension, so it works without the bridge), and `window` gets a `pagefork:sets` event (`event.detail.on`) whenever sets switch without a reload. A set's CSS can key on `html[data-pagefork-sets~="compact"]`; its JS can read `document.documentElement.dataset.pageforkSets` or listen for the event.

Versions: every change to a set is recorded (the last 20 are kept, with a label and time). The popup (a set's History link) and the set editor list them with a Restore button; `list_versions` shows them to agents; `restore_version` puts the set back as it was, edits and overview, and is saved as a new version so it can be undone.

Sharing: sets export to a JSON file (`pagefork/sets`, version 1) from the popup, the settings page or `export_sets`, and import from the settings page or `import_sets`. Import previews the pages affected and the number of JS edits, adds the sets switched on, renames a taken name, and never changes existing edits.

### Tools

`list_tabs` (marks tabs another agent session owns), `get_html`, `set_html`, `add_css`, `detect_components` (groups the page's visible elements into likely components by structural fingerprint, no debugger), `set_component` (marks every element matching a selector, or a `fingerprint` from `detect_components`, with `data-pagefork-c`, keeps them marked through re-renders, no debugger; level `restyle`, `reshape` inserts a template next to each match, `replace` renders it in place of each match; named `variants`), `use_variant` (switch a component's variant live), `set_tokens` (design tokens as CSS custom properties, gated on the set), `export_design_system` (writes a handoff folder for a coding agent: tokens.json, per-component specs, html, css, before/after pngs), `run_js` (returns console output too), `screenshot` (optionally of one `selector`; `set_html`, `add_css` and `set_component` take `shot: true` to return one with the edit), `reload_tab`, `open_tab` (navigate a tab, such as a New Tab page, to an http(s) URL, or open a new tab), `list_edits`, `remove_edit`, `clear_edits`, `describe_set`, `list_sets`, `use_set`, `list_versions`, `restore_version`, `delete_set`, `export_sets`, `import_sets`.

- `tab` is a tabId, a URL substring, or a glob with `*`. Zero or several matches return an error listing candidates.
- Several agents can share one browser. The first agent session to change a tab (`set_html`, `set_component`, `set_tokens`, `add_css`, `run_js`, `reload_tab`, `open_tab` on a tab) owns it until it has been idle for 5 minutes; others can still read it, but their changes are refused. `open_tab` without `tab` opens a tab of your own. Sets are shared by all sessions.
- `set_html`, `add_css` and `run_js` take `persist` (default false), an optional `pattern` (URL glob; default: the tab's origin + path), `set` and `note`. Saved edits replay in creation order: CSS saved before any HTML/JS edit goes in at commit, the rest at DOMContentLoaded, and HTML edits again after load (for pages that hydrate).
- `get_html`, `run_js`, `set_html` and `add_css` take an optional `frame`: a URL glob of one iframe in the tab, cross-origin or not, nested or added after load. Zero or several matching iframes return an error that lists them. With `persist`, `pattern` stays the URL of the top page and `frame` is stored with the edit; it reapplies in every iframe matching `frame` each time one loads, and sets with such edits export as file version 2 (sets without them stay version 1). Without `frame` everything works on the top page exactly as before. Cross-origin iframes need Pagefork on all sites (allow it on the settings page; the popup grants only the tab's own site), and `run_js`, `get_html` and `set_html` in an iframe need Chrome 125 or later, which the extension now requires.
- A pattern without `?` also matches URLs with a query string. The hash is ignored.
- `*` matches anything. In the host of a pattern with a path (`https://*.example.com/*`) it stays inside the host, so it matches `docs.example.com` but not `example.com`.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `PAGEFORK_HOST` | `127.0.0.1` | Bridge address for the extension; `0.0.0.0` accepts Chrome from your network |
| `PAGEFORK_PORT` | `8787` | Extension WebSocket port |
| `PAGEFORK_RPC_PORT` | `8788` | Loopback RPC port between `pagefork mcp` and the bridge |
| `PAGEFORK_DIR` | `~/.pagefork` | Token, bridge log, screenshots (`shots/`), exports (`exports/`) |
| `PAGEFORK_TOKEN` | from `PAGEFORK_DIR/token` | Override the token |
| `PAGEFORK_TIMEOUT_MS` | `15000` | Per-command timeout |

The older `LEB_*` names still work.

## Development

- `npm test`: unit and integration tests (127.0.0.1 only, ephemeral ports, no browser).
- `npm run e2e`: opt-in end-to-end run against a real Chrome with the extension. It refuses to start unless `LEB_E2E_APPROVED=1` and `LEB_E2E_CHROME=<path>` are set; it needs a browser that can load extensions (Chrome for Testing with `--headless=new`; the headless shell cannot).
- `npx pagefork start` runs the bridge in the foreground.
- Store listing, images and launch plan: [store/](store/).

## License

MIT
