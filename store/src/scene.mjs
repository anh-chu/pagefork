// Renders the Hacker News demo (before, modern, modern + focus) into this folder. Needs a Chromium executable.
// Usage: node scene.mjs <chromium-or-headless-shell-path>
import { chromium } from 'playwright-core';
import fs from 'node:fs';
const here = (f) => new URL(f, import.meta.url).pathname;
const b = await chromium.launch({ executablePath: process.argv[2] });
const p = await b.newPage({ viewport: { width: 1100, height: 690 }, deviceScaleFactor: 2 });
await p.goto('https://news.ycombinator.com/');
await p.screenshot({ path: here('hn-before.png') });
await p.addStyleTag({ content: fs.readFileSync(here('hn-modern.css'), 'utf8') });
await p.screenshot({ path: here('hn-modern.png') });
await p.evaluate(fs.readFileSync(here('hn-focus.js'), 'utf8'));
await p.waitForTimeout(200);
await p.screenshot({ path: here('hn-both.png') });
await b.close();
