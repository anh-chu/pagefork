// Renders extension/icons from icon.svg. Toolbar sizes (16/32/48) crop the store padding so the
// icon fills the toolbar slot like other extensions; 128 keeps the padding the Web Store asks for.
// Usage: node render-icons.mjs <chromium-headless-shell-path>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const svg = fs.readFileSync(path.join(here, 'icon.svg'), 'utf8');
const out = path.join(here, '..', '..', 'extension', 'icons');
const b = await chromium.launch({ executablePath: process.argv[2] });
const page = await b.newPage();
for (const size of [16, 32, 48, 128]) {
  const viewBox = size === 128 ? '0 0 128 128' : '16 16 96 96';
  const s = svg.replace(/viewBox="[^"]*" width="\d+" height="\d+"/, `viewBox="${viewBox}" width="${size}" height="${size}"`);
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block}</style>${s}`);
  await page.locator('svg').screenshot({ path: path.join(out, `icon-${size}.png`), omitBackground: true });
}
await b.close();
