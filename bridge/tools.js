import { z } from 'zod';
import { FRAME_PATTERN_ERROR, MAX_FRAME_PATTERN } from '../extension/lib/bundle.js';

const tab = z.union([z.number().int(), z.string().min(1)]).describe('tabId, or URL substring / glob (* wildcard); must match exactly one tab');
const persist = z.boolean().default(false).describe('also store the edit and reapply it on every matching navigation');
const persistNoop = z.boolean().default(false).describe('accepted for uniformity; has no effect on this tool');
const pattern = z.string().min(1).optional().describe('URL glob for a persisted edit (* wildcard, e.g. https://*.example.com/* for every subdomain); default is the tab origin + path');
const set = z.string().min(1).max(40).optional().describe('named set for a persisted edit (default "default"); saving into a set switches it on');
const frame = z.string().min(1, FRAME_PATTERN_ERROR).max(MAX_FRAME_PATTERN, FRAME_PATTERN_ERROR).optional().describe('URL glob (* wildcard) of one iframe in the tab, cross-origin or not; default is the page itself. Needs exactly one matching iframe. A persisted edit with frame applies to every iframe matching it on pages matching pattern; cross-origin iframes need Pagefork on all sites');
const componentFields = z.strictObject({
  css: z.string().min(1).max(200000).optional(),
  template: z.string().min(1).max(200000).optional(),
  level: z.enum(['restyle', 'reshape', 'replace']).optional(),
  position: z.enum(['before', 'after', 'prepend', 'append']).optional(),
});
const shot = z.boolean().default(false).describe('also return a screenshot of the edited area');
const note = z.string().min(1).max(200).optional().describe('one line saying what this persisted edit does, shown in the extension popup');

export const INSTRUCTIONS =
  'Persisted edits belong to named sets, which the user switches on and off independently in the extension popup. ' +
  'Give every persisted edit a short `note`, put alternative designs for the same page in different sets, ' +
  'and after changing a set call describe_set with a 1-3 sentence overview of what the set changes, written for the user. ' +
  'Sets can be on together. Use list_sets to see which are on, use_set to switch them. Make a set aware of others when they clash: ' +
  'the page always has <html data-pagefork-sets="name1 name2"> listing the sets that are on (also with no bridge connection), ' +
  'so css can use html[data-pagefork-sets~="compact"] .x {...}, and js can read document.documentElement.dataset.pageforkSets ' +
  'and listen for window "pagefork:sets" events (event.detail.on is the list), which fire whenever sets switch without a reload. ' +
  'Several agents can share the browser: the first one to change a tab owns it until idle for 5 minutes (others get an error); open_tab without tab gives you a tab of your own.';

export const TOOLS = [
  { name: 'list_tabs', description: 'List open Chrome tabs (id, url, title).', shape: {} },
  {
    name: 'get_html',
    description: 'Get outerHTML of the document, or of every element matching a CSS selector. Long output is truncated with a marker.',
    shape: { tab, selector: z.string().min(1).optional().describe('CSS selector; default whole document'), frame },
  },
  {
    name: 'set_html',
    description: 'Replace an element (outer) or its children (inner). The selector must match exactly one element.',
    shape: { tab, selector: z.string().min(1), html: z.string(), mode: z.enum(['outer', 'inner']).default('outer'), shot, persist, pattern, set, note, frame },
  },
  {
    name: 'set_component',
    description:
      'Mark every element matching selector (or fingerprint, from detect_components; give exactly one of the two) with data-pagefork-c="<name>" and keep marking re-rendered and newly added ones, with no debugger. Write css against [data-pagefork-c="<name>"]; it applies to all matches (a fingerprint with * fields marks every look-alike state of a family). 0 matches is fine (they may appear later). ' +
      'level (default restyle) goes further. reshape inserts the template at position (before, after, prepend, append) relative to each match; the original is never moved. ' +
      'replace renders the template once per match right after the original and hides the original; clicks and Enter/Space on the replacement are forwarded to it, and its text, disabled and aria-* are mirrored. ' +
      'Template: one root element, inert (script, on* attributes and javascript: URLs are stripped), with slots {{text}}, {{attr:name}}, <pagefork-slot name="children"> and <pagefork-slot selector="...">. ' +
      'Inserts carry data-pagefork-i="<name>" and replacements data-pagefork-r="<name>". replace is refused when a match is or contains input, select, textarea, [contenteditable] or a form-associated custom element (reshape and restyle are fine). ' +
      'variants: {name: {css?, template?, level?, position?}} override the base fields; variant picks the one in use, and use_variant switches it live. ' +
      'A selector that counts siblings (:last-child, :nth-*, +, ~) can stop matching once a sibling is inserted: anchor it on the parent instead.',
    shape: {
      tab,
      name: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).describe('component name: 1-40 letters, digits, - or _'),
      selector: z.string().min(1).max(1000).optional().describe('CSS selector for the instances; prefer structure over hashed class names. Give exactly one of selector or fingerprint'),
      fingerprint: z.string().min(1).max(10000).optional().describe('the fingerprint of a detect_components cluster; use instead of selector. It may hold * fields for a family of look-alike states: every one is marked, so css written for the component reaches all of them; to target one, use a narrower selector inside [data-pagefork-c="<name>"] or a rule of its own'),
      css: z.string().min(1).max(200000).describe('css written against [data-pagefork-c="<name>"]'),
      level: z.enum(['restyle', 'reshape', 'replace']).default('restyle'),
      template: z.string().min(1).max(200000).optional().describe('markup with one root element; required for reshape and replace'),
      position: z.enum(['before', 'after', 'prepend', 'append']).optional().describe('required for reshape'),
      variants: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,40}$/), componentFields).optional().describe('named overrides of css, template, level and position'),
      variant: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional().describe('the variant in use; a key of variants'),
      shot,
      persist,
      pattern,
      set,
      note,
    },
  },
  {
    name: 'set_tokens',
    description:
      'Design tokens: set CSS custom properties on <html>, e.g. {"--brand": "#0af"}, so component css can use var(--brand). Applies live with no debugger. ' +
      'Names are -- then 1-60 letters, digits, - or _. Values are non-empty and must not contain ; { } < a line break, a backslash or a comment, nor unbalanced ( ) [ ] or an unclosed string; a bad one is an error and nothing is stored. ' +
      'A saved call is gated on html[data-pagefork-sets~="<set>"], so the tokens apply exactly while the set is on (a set name with whitespace is not gated; it still comes and goes with the set). Every declaration carries !important so a page\'s own :root{--x} cannot win. ' +
      'Several tokens edits in a set merge; the later one wins per name. An unsaved call does not override a name saved in a set that is on. The tokens go to export_design_system.',
    shape: { tab, tokens: z.record(z.string(), z.string()).describe('{"--name": "value"}'), persist, pattern, set, note },
  },
  {
    name: 'export_design_system',
    description:
      'Write a handoff folder for a coding agent from one set: README.md (instructions), tokens.json (W3C design tokens), and components/<name>/ with spec.md, original.html, new.html, new.css, before.png and after.png for every component edit in the set. ' +
      'Samples come from the capture tab (tab, default the active tab); a component not on that page gets no samples and says so. The page is left as found; nothing is stored. The same data gives byte-identical text files. ' +
      'dir must be empty or absent unless overwrite is true; overwrite replaces only the files this tool writes and deletes nothing. Needs the extension connected; the pngs show Chrome\'s debugger infobar briefly.',
    shape: {
      set: z.string().min(1).max(40),
      dir: z.string().min(1).describe('folder to write on the bridge machine (made if absent)'),
      tab: tab.optional().describe('tab to capture samples from; default the active tab'),
      overwrite: z.boolean().default(false),
      persist: persistNoop,
    },
  },
  {
    name: 'detect_components',
    description:
      'Group the visible elements of the page into likely components by structural fingerprint (tag, role, child tag shape, key computed styles; never class names or text), with no debugger. ' +
      'Best first: by visual weight (background, border, radius, shadow, outline, own text), repeated list units (rows, cards: members sharing a parent, with structure inside), size and count, with strong filled actions and form fields ranked higher; a part that sits 1:1 inside another reported cluster ranks lower, unless it is a small painted atom (weight 2+ or a hued graphic, under a quarter of the area of the cluster it sits in); svg graphics in a hued colour rank higher. ' +
      'Left out: weightless wrappers (no role, not interactive) unless they are list units, groups of mostly 1-2px elements, groups under 3 that do not stand out, groups mostly opacity 0 or off the page, loading placeholders (a class token naming skeleton, shimmer, placeholder or loading, so a placeholder: utility variant does not count; aria-busy), bare text, one of each pair of same-box wrappers, and anything inside an svg. ' +
      'Each cluster has id (stable across re-renders), a name (from a shared data-component or data-testid, else a stable component class with hashes and utility classes cut, else SearchField, TextField or Select for a form field, Button for a filled clickable element, else the ARIA role, else the tag; utility-styled elements are not named from their classes), count, weight, fingerprint, a selector that matches exactly its members (or null; it may use stable class names and be scoped to a stable ancestor, id or landmark), sampleHtml and a representative member\'s rect (shown, in main, with text, in view first). A cluster may be a family of look-alike states (colours, weight, border or padding, optional children): its fingerprint then holds * in the fields where they differ, and count and id cover the whole family. Pass a fingerprint to set_component to mark exactly the members.',
    shape: {
      tab,
      minCount: z.number().int().min(1).default(1).describe('fewest instances for a cluster to be reported; a group of fewer than 3 is reported only when it stands out (a filled or bordered control, or a form field)'),
      limit: z.number().int().min(1).max(100).default(30).describe('most clusters returned'),
    },
  },
  {
    name: 'use_variant',
    description: 'Switch which variant of a persisted component is in use. Applies live in every open tab the edit covers, with no reload, and is saved.',
    shape: {
      name: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).describe('component name'),
      variant: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).describe('a key of the component\'s variants'),
      set: set.describe('the set the component is in (default "default")'),
      persist: persistNoop,
    },
  },
  { name: 'add_css', description: 'Inject CSS into the page (works under strict CSP).', shape: { tab, css: z.string().min(1), shot, persist, pattern, set, note, frame } },
  {
    name: 'run_js',
    description: 'Evaluate JavaScript in the page main world via the debugger. Returns the JSON result (plus any console output it made), or the page error message.',
    shape: { tab, code: z.string().min(1), persist, pattern, set, note, frame },
  },
  { name: 'list_edits', description: 'List persisted edits and the sets they belong to (with overviews and on/off state).', shape: {} },
  {
    name: 'describe_set',
    description: 'Write the overview the extension popup shows for a set: 1-3 plain sentences on what it changes.',
    shape: { set: z.string().min(1).max(40), overview: z.string().min(1).max(1000), persist: persistNoop },
  },
  {
    name: 'delete_set',
    description: 'Delete a set and all its edits. Its css leaves open tabs at once; if tab is given and the set had html/js edits there, that tab reloads.',
    shape: { set: z.string().min(1).max(40), tab: tab.optional(), persist: persistNoop },
  },
  {
    name: 'list_versions',
    description: 'List a set\'s saved versions, newest last: every change to a set is recorded (the last 20 are kept) with a label, time and edit count.',
    shape: { set: z.string().min(1).max(40), persist: persistNoop },
  },
  {
    name: 'restore_version',
    description: 'Put a set back as it was in a version from list_versions (its edits and overview). Open tabs follow now except html/js, which need a reload. The restore is saved as a new version, so it can be undone.',
    shape: { set: z.string().min(1).max(40), version: z.number().int().min(1), persist: persistNoop },
  },
  {
    name: 'export_sets',
    description: 'Export sets (with their edits, notes and overviews) as a shareable JSON file on the bridge machine. The extension popup and settings page can export and import the same files.',
    shape: { sets: z.array(z.string().min(1).max(40)).min(1).describe('set names to put in the file'), persist: persistNoop },
  },
  {
    name: 'import_sets',
    description: 'Import a sets file from the bridge machine into the browser. Sets come in switched on; a name already in use gets a suffix; existing edits are never touched. Imported JS runs in pages, so only import files the user trusts.',
    shape: { path: z.string().min(1).describe('path to a file made by export_sets or the extension'), persist: persistNoop },
  },
  {
    name: 'list_sets',
    description: 'The sets of persisted edits that apply to a tab, each with on/off, overview and edits. The page sees the ones that are on as <html data-pagefork-sets="...">.',
    shape: { tab },
  },
  {
    name: 'use_set',
    description: 'Switch a set of persisted edits on or off for a page; several sets can be on at once. Omit set to switch every set on the page (off remembers which were on; on brings those back). Reloads the tab when html/js edits change.',
    shape: {
      tab,
      set: z.string().min(1).max(40).optional().describe('omit for every set on this page'),
      on: z.boolean().default(true),
      persist: persistNoop,
    },
  },
  { name: 'remove_edit', description: 'Remove a persisted edit by id (CSS is removed from open tabs immediately).', shape: { id: z.string().min(1), persist: persistNoop } },
  { name: 'clear_edits', description: 'Remove persisted edits whose pattern equals or glob-matches the given pattern; * removes all.', shape: { pattern: z.string().min(1), persist: persistNoop } },
  {
    name: 'screenshot',
    description: 'Capture the tab as a JPEG you can see (works on background tabs while the debugger is free). If another extension or DevTools holds the debugger, falls back to the visible area of the tab (a background tab is briefly brought to the front, then the previous tab is restored; the window must not be minimized) and needs Pagefork on all sites. The result says which method was used. Also saved to a file whose path is returned.',
    shape: { tab, fullPage: z.boolean().default(false).describe('the whole scrollable page (height capped) instead of the viewport'), selector: z.string().min(1).optional().describe('CSS selector: capture only its first match (needs the debugger)') },
  },
  { name: 'reload_tab', description: 'Reload a tab.', shape: { tab, persist: persistNoop } },
  { name: 'open_tab', description: 'Open an http(s) URL in a new tab, or in tab if given (e.g. a New Tab page). Waits for load.', shape: { url: z.string().url(), tab: tab.optional(), persist: persistNoop } },
];
