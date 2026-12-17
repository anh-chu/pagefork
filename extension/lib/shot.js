// Screenshot without the debugger: chrome.tabs.captureVisibleTab, for a tab whose debugger another extension or
// DevTools holds. It needs <all_urls> access (it grabs the whole window) and the tab visible in its window. No
// top-level chrome use; the chrome.* parts are injected by background.js. A background tab is briefly made the
// window's active tab for the capture, then the previous one is restored.
export const ALL_SITES_MSG = "a screenshot without the debugger needs Pagefork's access to all sites (Pagefork icon > Allow on all sites)";
export const VISIBLE_MSG = 'the window must not be minimized for a screenshot without the debugger';
export const OUTSIDE_MSG = 'instance is outside the visible area';
const MAX_BOX = 4000; // css px, as clipShot

// rect: document css px {x, y, width, height}; view: {x, y, dpr} scroll and devicePixelRatio. -> image px
// {sx, sy, sw, sh}, cut to img {width, height} when given (cropPng cuts to the real bitmap).
export function clipBox(rect, view, img) {
  const w = Math.min(rect.width, MAX_BOX);
  const h = Math.min(rect.height, MAX_BOX);
  let x0 = Math.round((rect.x - view.x) * view.dpr);
  let y0 = Math.round((rect.y - view.y) * view.dpr);
  let x1 = x0 + Math.round(w * view.dpr);
  let y1 = y0 + Math.round(h * view.dpr);
  if (img) {
    x0 = Math.max(0, x0);
    y0 = Math.max(0, y0);
    x1 = Math.min(img.width, x1);
    y1 = Math.min(img.height, y1);
    if (x1 <= x0 || y1 <= y0) throw new Error(OUTSIDE_MSG);
  }
  return { sx: x0, sy: y0, sw: x1 - x0, sh: y1 - y0 };
}

// permissions {contains}, tabs {get, query, update, captureVisibleTab}, windows {get}, frame(tabId): resolves once the page has painted,
// crop(dataUrl, box) -> base64 png. Returns shot(tabId, {format, quality, clip: {rect, view}}) -> base64.
export function createVisibleShot({ permissions, tabs, windows, frame, crop, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), minGapMs = 600 }) {
  let last = -Infinity; // captureVisibleTab allows 2 calls per second
  return async function shot(tabId, { format = 'jpeg', quality = 70, clip } = {}) {
    if (!(await permissions.contains({ origins: ['<all_urls>'] }))) throw new Error(ALL_SITES_MSG);
    const tab = await tabs.get(tabId);
    if ((await windows.get(tab.windowId)).state === 'minimized') throw new Error(VISIBLE_MSG);
    // A background tab is shown for the capture and the window's own tab put back after.
    const shown = tab.active ? null : (await tabs.query({ windowId: tab.windowId, active: true }))[0];
    if (shown) await tabs.update(tabId, { active: true });
    let dataUrl;
    try {
      await frame(tabId);
      const wait = minGapMs - (now() - last);
      if (wait > 0) await sleep(wait);
      last = now();
      dataUrl = await tabs.captureVisibleTab(tab.windowId, { format, ...(format === 'jpeg' && { quality }) });
    } finally {
      if (shown) await tabs.update(shown.id, { active: true }).catch(() => {});
    }
    if (!clip) return dataUrl.slice(dataUrl.indexOf(',') + 1);
    return crop(dataUrl, clipBox(clip.rect, clip.view));
  };
}

// dataUrl + box in image px -> base64 png. Self-contained (the test runs it in a page by toString).
export async function cropPng(dataUrl, { sx, sy, sw, sh }) {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const x0 = Math.max(0, sx);
  const y0 = Math.max(0, sy);
  const w = Math.min(bmp.width, sx + sw) - x0;
  const h = Math.min(bmp.height, sy + sh) - y0;
  if (w <= 0 || h <= 0) throw new Error('instance is outside the visible area');
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(bmp, x0, y0, w, h, 0, 0, w, h);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
