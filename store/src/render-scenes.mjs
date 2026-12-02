// Renders the store screenshots, promo tiles and logo from scenes.html into ../images.
// Usage: node render-scenes.mjs <chromium-or-headless-shell-path>
import { chromium } from 'playwright-core';
const here = (f) => new URL(f, import.meta.url).pathname;
const jobs = [['s1', 1280, 800, 'screenshot-1-hero'], ['s2', 1280, 800, 'screenshot-2-before-after'], ['s3', 1280, 800, 'screenshot-3-change-sets'], ['s4', 1280, 800, 'screenshot-4-share'], ['s5', 1280, 800, 'screenshot-5-local'], ['tile', 440, 280, 'promo-small-440x280'], ['marquee', 1400, 560, 'promo-marquee-1400x560'], ['logo', 400, 400, 'logo-400']];
const b = await chromium.launch({ executablePath: process.argv[2] });
for (const [id, w, h, name] of jobs) {
  const p = await b.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  await p.goto(`file://${here('scenes.html')}#${id}`);
  await p.waitForTimeout(400);
  await p.screenshot({ path: here(`../images/${name}.png`), omitBackground: id === 'logo' });
  await p.close();
}
await b.close();
