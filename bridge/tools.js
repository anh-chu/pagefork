import { z } from 'zod';

const tab = z.union([z.number().int(), z.string().min(1)]).describe('tabId, or URL substring / glob (* wildcard); must match exactly one tab');
const persist = z.boolean().default(false).describe('also store the edit and reapply it on every matching navigation');
const persistNoop = z.boolean().default(false).describe('accepted for uniformity; has no effect on this tool');
const pattern = z.string().min(1).optional().describe('URL glob for a persisted edit (* wildcard, e.g. https://*.example.com/* for every subdomain); default is the tab origin + path');
const set = z.string().min(1).max(40).optional().describe('named set for a persisted edit (default "default"); saving into a set switches it on');
const note = z.string().min(1).max(200).optional().describe('one line saying what this persisted edit does, shown in the extension popup');

export const INSTRUCTIONS =
  'Persisted edits belong to named sets, which the user switches on and off independently in the extension popup. ' +
  'Give every persisted edit a short `note`, put alternative designs for the same page in different sets, ' +
  'and after changing a set call describe_set with a 1-3 sentence overview of what the set changes, written for the user. ' +
  'Sets can be on together. Use list_sets to see which are on, use_set to switch them. Make a set aware of others when they clash: ' +
  'the page always has <html data-pagefork-sets="name1 name2"> listing the sets that are on (also with no bridge connection), ' +
  'so css can use html[data-pagefork-sets~="compact"] .x {...}, and js can read document.documentElement.dataset.pageforkSets ' +
  'and listen for window "pagefork:sets" events (event.detail.on is the list), which fire whenever sets switch without a reload.';

export const TOOLS = [
  { name: 'list_tabs', description: 'List open Chrome tabs (id, url, title).', shape: {} },
  {
    name: 'get_html',
    description: 'Get outerHTML of the document, or of every element matching a CSS selector. Long output is truncated with a marker.',
    shape: { tab, selector: z.string().min(1).optional().describe('CSS selector; default whole document') },
  },
  {
    name: 'set_html',
    description: 'Replace an element (outer) or its children (inner). The selector must match exactly one element.',
    shape: { tab, selector: z.string().min(1), html: z.string(), mode: z.enum(['outer', 'inner']).default('outer'), persist, pattern, set, note },
  },
  {
    name: 'set_component',
    description:
      'Mark every element matching selector with data-pagefork-c="<name>" and keep marking re-rendered and newly added ones, with no debugger. Write css against [data-pagefork-c="<name>"]; it applies to all matches. 0 matches is fine (they may appear later).',
    shape: {
      tab,
      name: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).describe('component name: 1-40 letters, digits, - or _'),
      selector: z.string().min(1).max(1000).describe('CSS selector for the instances; prefer structure over hashed class names'),
      css: z.string().min(1).max(200000).describe('css written against [data-pagefork-c="<name>"]'),
      persist,
      pattern,
      set,
      note,
    },
  },
  { name: 'add_css', description: 'Inject CSS into the page (works under strict CSP).', shape: { tab, css: z.string().min(1), persist, pattern, set, note } },
  {
    name: 'run_js',
    description: 'Evaluate JavaScript in the page main world via the debugger. Returns the JSON result, or the page error message.',
    shape: { tab, code: z.string().min(1), persist, pattern, set, note },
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
    description: 'Capture the tab as a JPEG you can see (works on background tabs). Also saved to a file whose path is returned.',
    shape: { tab, fullPage: z.boolean().default(false).describe('the whole scrollable page (height capped) instead of the viewport') },
  },
  { name: 'reload_tab', description: 'Reload a tab.', shape: { tab, persist: persistNoop } },
];
