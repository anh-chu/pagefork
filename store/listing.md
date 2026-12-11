# Chrome Web Store listing: Pagefork

## Store listing tab

**Title** (manifest `name`, 40/75): Pagefork — AI live edits for any website

**Summary** (manifest `description`, 128/132):
Let your AI coding agent edit any website live in Chrome. Save edits as change sets you toggle and share. Local, free, open source.

**Category:** Developer Tools. **Language:** English.

**Detailed description:**

Pagefork lets the AI coding agent you already use (Claude Code, Cursor, Codex, or any MCP client) edit the website in front of you, live, in your own Chrome. Ask for a new layout, a restyled header, a hidden sidebar, or a small feature, and watch the page change.

It is made for prototyping on real sites: try a design idea or a new design system on the live page before writing a line of production code, show a teammate what you mean, or tidy up a site you use every day.

What you can do
• Edit HTML, CSS and JavaScript on any page, from your agent
• Redesign by component: your agent finds the page's components (cards, buttons, badges) and restyles, reshapes or replaces every instance at once
• Try variants of a component and switch between them live; set design tokens as CSS variables
• Open the side panel to see each component, how much of the page is redesigned, and flip any component between before and after
• Hand the result to a coding agent as files: tokens, a spec per component, HTML, CSS and before/after images
• Keep the changes: saved edits come back every time the page loads, even when your agent isn't running
• Group edits into change sets and switch each one on or off from the toolbar; several can be on at once
• Read what each set does: your agent writes a short overview for every set
• See at a glance which pages are changed: the toolbar badge counts the edits on the current page
• Share a set as a file; teammates preview the pages it touches before they import it
• Let your agent take screenshots of the page so it can check its own work
• Delete a set at any time

Free, local, no account
Pagefork talks only to a small bridge program that you run on your own computer (or on your home network if you choose). There is no Pagefork server, no cloud, no sign-up and no analytics. Your saved changes stay in your browser. The extension and the bridge are open source.

How it works
1. Install the extension.
2. Run the bridge: `npx pagefork` (it prints the address and token to paste into the extension's settings).
3. Add the bridge to your agent as an MCP server (one command, shown by the bridge).
4. Click the Pagefork icon on a page and allow access, for all sites or just that one.
5. Ask your agent to change the page you're on.

Good to know
• While your agent works on a tab, Chrome shows its standard "started debugging this browser" bar. That is how Pagefork applies edits.
• Imported sets can contain JavaScript. Pagefork shows how many JavaScript edits a file contains before you import it. Import only files from people you trust.

Pagefork is not affiliated with Anthropic, OpenAI, Anysphere or Google.

**Images** (in `store/images/`):
- Icon: `extension/icons/icon-128.png` (96 px artwork, 16 px transparent padding)
- Screenshots 1280×800: `screenshot-1-hero.png`, `screenshot-2-components.png`, `screenshot-3-change-sets.png`, `screenshot-4-share.png`, `screenshot-5-local.png`
- Small promo tile 440×280: `promo-small-440x280.png`
- Marquee 1400×560: `promo-marquee-1400x560.png`
- Directory logo 400×400: `logo-400.png`

**Official URL / homepage:** https://github.com/anh-chu/pagefork

## Privacy practices tab

**Single purpose:**
Lets the user's own AI coding agent, connected through a bridge the user runs locally, live-edit the HTML, CSS and JavaScript of web pages in the user's browser for prototyping, and keep those edits as named sets the user can switch on and off.

**Permission justifications:**
- `debugger`: Applies HTML and JavaScript edits and takes screenshots of the tab the user's agent is working on (Chrome DevTools Protocol: Runtime.evaluate, DOM.setOuterHTML, Page.captureScreenshot). This is the only way the extension runs code in a page.
- `scripting`: Inserts and removes the CSS of saved edits, and writes the names of active change sets onto the page (`data-pagefork-sets` attribute) with a fixed function bundled in the extension.
- `storage`: Keeps the user's saved edits, change sets and the bridge address and token on the device (`chrome.storage.local`), and the per-tab badge count (`chrome.storage.session`).
- `tabs`: Lists open tabs so the agent can pick the one to edit, reloads a tab when the user switches html/js changes off, and updates the per-tab badge.
- `webNavigation`: Reapplies saved edits at the right moments of each page load (commit, DOMContentLoaded, load).
- `sidePanel`: Shows the components of the current page in Chrome's side panel, where the user can see how much of the page is redesigned and compare each component before and after.
- `alarms`: Wakes the service worker every 30 seconds to keep the connection to the local bridge alive and reconnect after sleep.
- Optional host permission `<all_urls>` (`optional_host_permissions`; nothing is granted at install): When the user first uses Pagefork on a page, the popup asks for access to all sites or to that one site. Saved edits only reapply on sites the user has allowed. The user can remove access in Settings.

**Are you using remote code?** Yes.
JavaScript edits come from the user's own AI agent through a bridge the user runs on their own machine or network (default `ws://localhost:8787`). They run only through the `chrome.debugger` API (Runtime.evaluate), which the MV3 policy lists as a permitted API for this. Saved JavaScript edits are stored as data and replayed the same way. The extension never uses eval, `new Function` or injected script tags, and contacts no server operated by the developer.

**Data usage (what to tick):**
- Website content: yes. Page HTML, screenshots and script results are sent only to the bridge the user runs, so their agent can see the page. Nothing is sent to the developer.
- Everything else: no.
- Certify: not sold to third parties; not used for purposes unrelated to the single purpose; not used for creditworthiness or lending.

**Privacy policy URL:** https://github.com/anh-chu/pagefork/blob/main/store/privacy-policy.md (or a GitHub Pages copy).

## Distribution
- Visibility: Public (or Unlisted first for a private test link). Regions: all.
- Pricing: free. No in-app purchases.
- Trader status: non-trader if published by an individual as a free open-source project (your legal call).

## Test instructions for the reviewer (Test instructions tab)

The extension needs its local bridge; without it the popup shows "Not connected" and pages are unchanged. To test without an AI agent:

1. With Node 22+: `PAGEFORK_TOKEN=review-token npx -y pagefork start` (listens on ws://localhost:8787 and http://127.0.0.1:8788). Or from source: `git clone https://github.com/anh-chu/pagefork && cd pagefork && npm install && PAGEFORK_TOKEN=review-token npm run daemon`.
2. In the extension's Settings (opens on install): Bridge URL `ws://localhost:8787/ext`, Token `review-token`, Save. Under Site access, click "Allow on all sites" (or allow example.com from the toolbar popup).
3. Open https://example.com, then run:
   `curl -s -X POST http://127.0.0.1:8788/rpc -H 'content-type: application/json' -d '{"tool":"add_css","args":{"tab":"example.com","css":"h1{color:#ff2d75}","persist":true,"set":"demo","note":"Pink heading"}}'`
   The heading turns pink; the badge shows ✎1; reload keeps it; the popup lists set "demo" with a switch.
4. `curl -s -X POST http://127.0.0.1:8788/rpc -H 'content-type: application/json' -d '{"tool":"run_js","args":{"tab":"example.com","code":"document.title"}}'` returns the page title (Chrome shows its debugging bar).
