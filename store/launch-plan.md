# Pagefork launch plan

## Name
**Pagefork**: free on the Chrome Web Store, npm (`pagefork`) and GitHub (no user or org) as of 2 Dec 2026, from web and registry checks. Not checked: an exact search inside the Web Store, and trademarks (USPTO, EUIPO, WIPO, software classes). Runners-up: Overpage (GitHub org squatted but empty), Liveskin (sounds close to SiteSkin and WebSkins). Ruled out: PagePatch (taken by "Page Patch"), Veneer (npm taken), Protopatch, Mockwire, Tweakset.

Positioning: no tool found does persistent, switchable, shareable edits on any live site, driven by your own coding agent, local only. Nearest: Customaise (AI userscripts over MCP, but cloud and paid), Tweeks (its own AI, collects data), Browser MCP, Chrome DevTools MCP and Playwright MCP (edits are lost on reload), Stagewise and Vibe Annotations (they edit your source code, not live sites).

## Blockers before submitting
Done in the repo (2 Dec 2026): npm-ready package `pagefork` (`npx pagefork` prints setup and creates a 0600 token; `pagefork mcp` is the MCP server and starts the bridge), MIT licence, user-facing README, `mcpName: io.github.anh-chu/pagefork`, internals renamed (`PAGEFORK_*` env with `LEB_*` fallback, `data-pagefork-sets`, `pagefork:sets`, `pagefork/sets` files; old files still import), optional site access asked at first use, bridge on localhost by default. Tested: 97/97 on Node 22 and 24; packed tarball installed into a clean folder, `npx pagefork mcp` served 16 tools and auto-started the bridge.

Still to do (Anh, or with Anh's go-ahead):
1. Create the public repo `github.com/anh-chu/pagefork` and push. Optional: enable GitHub Pages for the privacy policy.
2. `npm publish` (logged in as `anh-chu`). Check `npm view pagefork` first.
3. Chrome Web Store developer account: $5, 2-Step Verification, contact email, non-trader declaration.
4. Trademark search for "Pagefork".
5. Zip `extension/` and submit with `store/listing.md`; deferred publishing.
6. MCP Registry: `mcp-publisher init` (validate the generated server.json against `mcpName`), then `mcp-publisher login github` and `publish`.

## Fastest approval
- The remote-code policy allows running code through the `chrome.debugger` API (Runtime.evaluate). That is the only path Pagefork uses. There is no eval, `new Function` or injected script anywhere; `grep` on 2 Dec 2026 found none. Precedents on the store with the same pattern: Microsoft's Playwright Extension (debugger, `<all_urls>`), Playwriter, BrowserTools MCP.
- Expect a longer review: `debugger` and `<all_urls>` both trigger extra checks, and new developers get more scrutiny. Typical is a few days, up to a few weeks. Contact support after 3 weeks.
- `debugger` cannot be made optional. Host access is optional (done): nothing at install, then all sites or one site from the popup at first use, like BrowserTools.
- The bridge now binds to localhost by default, and LAN access is opt-in. This addresses the review flag for plain `ws://` sent over a network.
- Fill in **every** privacy field from `store/listing.md`: single purpose, a justification for each permission, remote code = yes with the explanation, website content disclosed.
- Give reviewers the **Test instructions** from `store/listing.md`. They can't run an AI agent, and "doesn't work" (code Yellow Magnesium) is the commonest rejection for bridge-style extensions.
- Ship unminified source; it already is.
- Submit with deferred publishing, then publish when the launch posts are ready. Unlisted gives a private link but is (probably) not reviewed any faster.

## Where to list (after the store and npm are live)
| Order | Channel | How | Why |
|---|---|---|---|
| 1 | Chrome Web Store | Dashboard | Longest review, so submit on day 0 |
| 2 | npm + public GitHub | Publish | Everything else depends on these |
| 3 | Official MCP Registry | `mcp-publisher publish` (needs `mcpName` in package.json and a `server.json`) | Instant; other directories import from it |
| 4 | Glama | Auto-indexed from GitHub; claim it | Needed for the main awesome list; weekly newsletter |
| 5 | punkpeye/awesome-mcp-servers | PR with a Glama badge | The biggest list |
| 6 | cursor.directory, mcp.so, Cline marketplace (400×400 logo: `store/images/logo-400.png`) | Forms and issues | Installs from inside the tools |
| 7 | Claude Code plugin marketplace | Own `.claude-plugin/marketplace.json` plus Anthropic's submit form | Claude Code users |
| 8 | Smithery | `.mcpb` bundle | Built-in install flow |
| 9 | Show HN | Weekday morning, US time | "Local, no cloud, open source" suits HN well |
| 10 | r/ClaudeAI, r/cursor, then r/webdev (Showoff Saturday), r/SideProject, r/mcp | Posts spread over days | Core audience |
| 11 | Product Hunt, 1–2 weeks after HN; DevHunt, Peerlist, Uneed the same week | Launch pages | Reuse the store images |
| 12 | Console.dev, JavaScript Weekly / Frontend Focus, TLDR, the PulseMCP and Glama newsletters; AlternativeTo listing | Pitches | Link the HN thread |

Assets still to make: a 20–30 s GIF or video for the README, Product Hunt and HN; a README with copy-paste setup for each client; an example set file to share.
