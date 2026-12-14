import { KINDS } from './edits.js';

export const EDIT_COLOR = '#ff2d75';
export const IDLE_COLOR = '#5f6368';

// Badge for one tab: ✎N when N saved edits apply or N unsaved css/html edits were made on this document.
export function badgeFor(n) {
  return n ? { text: `✎${n}`, color: EDIT_COLOR } : { text: null, color: IDLE_COLOR }; // null text: back to the global ON/OFF
}

// session: chrome.storage.session-like (survives worker suspension, not a browser restart).
// action: chrome.action. tabUrl(tabId) -> url.
export function createMarks({ session, store, action, tabUrl }) {
  let chain = Promise.resolve();
  const serial = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };
  const live = async (tabId) => ((await session.get('touched')).touched ?? {})[tabId] ?? 0;
  const bump = (tabId, fn) =>
    serial(async () => {
      const touched = (await session.get('touched')).touched ?? {};
      const n = fn(touched[tabId] ?? 0);
      if (n) touched[tabId] = n;
      else delete touched[tabId];
      await session.set({ touched });
    });

  async function refresh(tabId, url) {
    url ??= await tabUrl(tabId);
    const b = badgeFor((await store.matching(url, KINDS, { frames: true })).length + (await live(tabId)));
    await action.setBadgeText({ tabId, text: b.text });
    await action.setBadgeBackgroundColor({ tabId, color: b.color });
  }

  return {
    live,
    refresh,
    touch: async (tabId) => {
      await bump(tabId, (n) => n + 1);
      await refresh(tabId);
    },
    // a new document: unsaved edits are gone
    reset: async (tabId, url) => {
      await bump(tabId, () => 0);
      await refresh(tabId, url);
    },
    forget: (tabId) => bump(tabId, () => 0),
  };
}
