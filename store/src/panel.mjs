// Renders the component side panel with sample data into this folder. Needs a Chromium executable.
// Usage: node panel.mjs <chromium-or-headless-shell-path>
import { chromium } from 'playwright-core';
import fs from 'node:fs';
const here = (f) => new URL(f, import.meta.url).pathname;
const ext = new URL('../../extension/', import.meta.url).pathname;
const fp = (n) => `fp-${n}`;
const edit = (id, name, level, extra = {}) => ({ id, kind: 'component', payload: { name, level, css: '', match: { selector: `.${name}`, fingerprint: fp(name) }, ...extra } });
const inventory = {
  access: true,
  sets: [
    { name: 'cards', enabled: true, edits: [
      edit('e1', 'story-card', 'restyle', { variant: 'compact', variants: { compact: {}, roomy: {} } }),
      edit('e2', 'vote-button', 'replace', { template: '<button></button>' }),
      edit('e3', 'points-badge', 'reshape', { template: '<span></span>', position: 'append' }),
      edit('e4', 'site-tag', 'restyle'),
    ] },
    { name: 'focus', enabled: false, edits: [edit('e5', 'score-filter', 'reshape', { template: '<div></div>', position: 'before' })] },
  ],
  runtime: {
    counts: { e1: 30, e2: 30, e3: 30, e4: 26 },
    clusters: { [fp('story-card')]: { members: 30, marked: 30 }, [fp('nav-link')]: { members: 7, marked: 0 }, [fp('comment-link')]: { members: 30, marked: 0 }, [fp('footer-link')]: { members: 9, marked: 0 } },
  },
};
const detect = { documentId: 'doc1', clusters: [
  { id: 'c1', name: 'story-card', count: 30, fingerprint: fp('story-card') },
  { id: 'c2', name: 'comment-link', count: 30, fingerprint: fp('comment-link') },
  { id: 'c3', name: 'footer-link', count: 9, fingerprint: fp('footer-link') },
  { id: 'c4', name: 'nav-link', count: 7, fingerprint: fp('nav-link') },
] };
const stub = ({ inventory, detect }) => {
  const ev = { addListener() {} };
  const port = { postMessage() {}, onDisconnect: ev };
  window.chrome = {
    windows: { getCurrent: async () => ({ id: 1 }) },
    tabs: { query: async () => [{ id: 7, url: 'https://news.ycombinator.com/' }], onActivated: ev, onUpdated: ev },
    runtime: { connect: () => port, sendMessage: async (m) => ({ ok: true, result: m.type === 'inventory' ? inventory : null }) },
    storage: { session: { get: async () => ({ 'detect:7': detect }), set: async () => {} }, onChanged: ev },
    webNavigation: { getFrame: async () => ({ documentId: 'doc1' }), onCommitted: ev },
    permissions: { contains: async () => true, onAdded: ev, onRemoved: ev, request: async () => true },
  };
};
const b = await chromium.launch({ executablePath: process.argv[2] });
for (const scheme of ['dark']) {
  const p = await b.newPage({ viewport: { width: 360, height: 680 }, deviceScaleFactor: 2, colorScheme: scheme });
  await p.route('http://ext.test/**', (r) => {
    const f = ext + new URL(r.request().url()).pathname.slice(1);
    const type = f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : f.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
    r.fulfill({ body: fs.readFileSync(f), contentType: type });
  });
  await p.addInitScript(stub, { inventory, detect });
  await p.goto('http://ext.test/sidepanel.html');
  await p.waitForTimeout(600);
  await p.screenshot({ path: here(`panel-hn-${scheme}.png`) });
  await p.close();
}
await b.close();
