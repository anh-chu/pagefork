import { getHtml, runJs, screenshot, setHtml } from './cdp.js';

import { KINDS } from './edits.js';
import { urlMatches } from './lib/match.js';
import { noAccessMessage } from './lib/access.js';

// deps: store (edits.js), tabs {list, reload, wake(tabId), matching(pattern)}, css {insert, remove}, sessions {send(tabId)},
// marks (marks.js) {touch, refresh, live}, page {stamp(tabId, names)}, access {has(url)}, warn
export function createCommands({ store, tabs, css, sessions, marks, page, access, warn = console.warn }) {
  // Site access is optional: a command on a page Pagefork may not touch fails with what to tell the user.
  const needAccess = async (tabId) => {
    const url = await tabs.url(tabId);
    if (!(await access.has(url))) throw new Error(noAccessMessage(url));
  };
  // Set awareness: the page always knows which sets are on, as <html data-pagefork-sets="a b"> plus a `pagefork:sets`
  // event on window whenever that changes, so one set's css or js can adapt to another's.
  const setsOn = async (url) => [...new Set((await store.matching(url, KINDS)).map((e) => e.set))];
  const stampPage = async (tabId, url) => page.stamp(tabId, await setsOn(url)).catch((err) => warn('stamp', err.message));

  // A tab Chrome discarded (Memory Saver) has no page: CDP calls hang until it is reloaded.
  const withSend = async (tabId, fn) => {
    await needAccess(tabId);
    await tabs.wake(tabId);
    return fn(await sessions.send(tabId));
  };
  // Saving into a set switches that set on (no reload: the edit is already live). Unsaved css/html edits only mark the tab.
  const remember = async (a, kind, payload) => {
    if (!a.persist) {
      if (kind !== 'js') await marks.touch(a.tabId);
      return {};
    }
    const e = await store.add({ pattern: a.pattern, kind, payload, set: a.set, note: a.note });
    if (a.url) await switchSets(a.tabId, a.url, e.set, true, { reload: false });
    await marks.refresh(a.tabId, a.url);
    return { editId: e.id, pattern: e.pattern, set: e.set };
  };

  // css comes and goes in place; html/js edits (and unsaved live edits) can only be undone or redone by a reload.
  async function switchSets(tabId, url, name, on, { reload }) {
    const before = await store.matching(url, KINDS);
    await store.toggle(url, name, on);
    const after = await store.matching(url, KINDS);
    const gone = before.filter((e) => !after.some((x) => x.id === e.id));
    const added = after.filter((e) => !before.some((x) => x.id === e.id));
    for (const e of gone.filter((x) => x.kind === 'css')) await css.remove(tabId, e.payload.css).catch((err) => warn('removeCSS', err.message));
    if (!reload) {
      await stampPage(tabId, url);
      return { reloaded: false };
    }
    if ([...gone, ...added].some((e) => e.kind !== 'css') || (await marks.live(tabId))) {
      await tabs.reload(tabId);
      return { reloaded: true };
    }
    for (const e of added) await css.insert(tabId, e.payload.css).catch((err) => warn('insertCSS', err.message));
    await stampPage(tabId, url);
    await marks.refresh(tabId, url);
    return { reloaded: false };
  }

  // After edits are deleted: take their css out of open tabs and recount those tabs' badges.
  async function dropCss(edits) {
    const touched = new Map();
    for (const e of edits) {
      for (const t of await tabs.matching(e.pattern)) {
        touched.set(t.id, t.url);
        if (e.kind === 'css') await css.remove(t.id, e.payload.css).catch((err) => warn('removeCSS', err.message));
      }
    }
    for (const [id, url] of touched) {
      await stampPage(id, url);
      await marks.refresh(id, url).catch((err) => warn('badge', err.message));
    }
  }

  const commands = {
    list_tabs: () => tabs.list(),
    reload_tab: async ({ tabId }) => void (await tabs.reload(tabId)),
    get_html: ({ tabId, selector }) => withSend(tabId, (send) => getHtml(send, selector)),
    screenshot: ({ tabId, fullPage }) => withSend(tabId, (send) => screenshot(send, { fullPage })),
    run_js: async (a) => {
      const r = await withSend(a.tabId, (send) => runJs(send, a.code));
      return { ...r, ...(await remember(a, 'js', { code: a.code })) };
    },
    set_html: async (a) => {
      await withSend(a.tabId, (send) => setHtml(send, a.selector, a.html, a.mode));
      return remember(a, 'html', { selector: a.selector, html: a.html, mode: a.mode });
    },
    add_css: async (a) => {
      await needAccess(a.tabId);
      await tabs.wake(a.tabId);
      await css.insert(a.tabId, a.css);
      return remember(a, 'css', { css: a.css });
    },
    list_edits: async () => ({ edits: await store.list(), sets: await store.sets() }),
    describe_set: async ({ set, overview }) => void (await store.describe(set, overview)),
    use_set: ({ tabId, url, set, on = true }) => switchSets(tabId, url, set ?? null, on, { reload: true }),
    list_sets: async ({ url }) => store.page(url),
    export_sets: ({ names }) => store.exportSets(names),
    // css leaves open tabs at once; html/js can only leave by a reload, so the given tab reloads if it had them.
    delete_set: async ({ name, tabId, url }) => {
      const { gone, wasOn } = await store.deleteSet(name);
      await dropCss(gone);
      const reload = Boolean(wasOn && tabId && url && gone.some((e) => e.kind !== 'css' && urlMatches(e.pattern, url)));
      if (reload) await tabs.reload(tabId);
      return { removed: gone.length, reloaded: reload };
    },
    // Imported sets apply from each matching page's next load; badges update now.
    import_sets: async ({ text }) => {
      const imported = await store.importSets(text);
      for (const t of await tabs.list()) await marks.refresh(t.id, t.url).catch((err) => warn('badge', err.message));
      return imported;
    },
    // From the set editor. Old css leaves open tabs; if the set is on, new css goes in at once and tabs whose
    // html/js edits changed reload.
    save_set: async ({ name, overview, edits }) => {
      const { before, after, on } = await store.saveSet(name, { overview, edits });
      const key = (e) => JSON.stringify([e.pattern, e.kind, e.payload]);
      const gone = before.filter((e) => !after.some((x) => key(x) === key(e)));
      const added = after.filter((e) => !before.some((x) => key(x) === key(e)));
      await dropCss(gone);
      const reload = new Set();
      const touched = new Map();
      if (on) {
        for (const e of gone.filter((x) => x.kind !== 'css')) for (const t of await tabs.matching(e.pattern)) reload.add(t.id);
        for (const e of added) {
          for (const t of await tabs.matching(e.pattern)) {
            if (!(await access.has(t.url ?? ''))) continue;
            touched.set(t.id, t.url);
            if (e.kind !== 'css') reload.add(t.id);
            else await css.insert(t.id, e.payload.css).catch((err) => warn('insertCSS', err.message));
          }
        }
      }
      for (const id of reload) await tabs.reload(id);
      for (const [id, url] of touched) {
        if (reload.has(id)) continue;
        await stampPage(id, url);
        await marks.refresh(id, url).catch((err) => warn('badge', err.message));
      }
      return { reloaded: reload.size };
    },
    remove_edit: async ({ id }) => {
      const e = await store.remove(id);
      if (!e) throw new Error(`No edit with id ${id}`);
      await dropCss([e]);
      return { removed: id };
    },
    clear_edits: async ({ pattern }) => {
      const gone = await store.clear(pattern);
      await dropCss(gone);
      return { removed: gone.map((e) => e.id) };
    },
  };

  const applyEdit = (send, e) =>
    e.kind === 'js' ? runJs(send, e.payload.code) : setHtml(send, e.payload.selector, e.payload.html, e.payload.mode);

  // One record per committed document in a tab; a newer commit replaces it, which cancels pending replay for the old document.
  const navs = new Map();
  const live = (tabId, nav) => navs.get(tabId) === nav;

  return {
    commands,
    // For the popup: the sets on this page, and how many unsaved edits it has.
    pageState: async (tabId, url) => ({ url, sets: await store.page(url), live: await marks.live(tabId), access: await access.has(url) }),
    // webNavigation.onCommitted: only the leading run of CSS edits goes in now (as early as the API allows;
    // R4 gives way on first paint). Everything after the first html/js edit waits so replay keeps creation order.
    // onDomReady waits on nav.early, so the two phases never overlap.
    async onCommitted(tabId, url, documentId) {
      const nav = { url, documentId, done: new Set() };
      navs.set(tabId, nav);
      if (!(await access.has(url))) {
        nav.blocked = true; // no site access: replay nothing on this document
        return;
      }
      nav.early = (async () => {
        await stampPage(tabId, url); // as early as possible, so css keyed on data-pagefork-sets matches from the first paint
        for (const e of await store.matching(url, ['css', 'html', 'js'])) {
          if (e.kind !== 'css' || !live(tabId, nav)) break;
          nav.done.add(e.id);
          await css.insert(tabId, e.payload.css).catch((err) => warn(`edit ${e.id}`, err.message));
        }
      })();
      await nav.early;
    },
    // webNavigation.onDOMContentLoaded: the remaining edits in creation order; a failing edit is skipped.
    // Abandoned as soon as the tab commits another document.
    async onDomReady(tabId, url, documentId) {
      let nav = navs.get(tabId);
      if (nav && (nav.url !== url || (nav.documentId && documentId && nav.documentId !== documentId))) return; // stale document
      if (!nav) navs.set(tabId, (nav = { url, documentId, done: new Set(), blocked: !(await access.has(url)) })); // worker woke after the commit
      if (nav.blocked) return;
      nav.ready = replayRest(tabId, url, nav);
      await nav.ready;
    },
    // webNavigation.onCompleted, and once more a moment later: html edits again, because a framework that
    // hydrates server HTML (React on GitHub) replaces what the DOMContentLoaded pass set.
    // ponytail: a re-render after the last pass still wins; persist JS for such content, or add a
    // MutationObserver guard if that turns out common.
    async onLoaded(tabId, url, documentId) {
      const nav = navs.get(tabId);
      if (!nav || nav.blocked || nav.url !== url || (nav.documentId && documentId && nav.documentId !== documentId)) return;
      await nav.ready;
      const edits = await store.matching(url, ['html']);
      if (!edits.length || !live(tabId, nav)) return;
      let send;
      try {
        send = await sessions.send(tabId);
      } catch (err) {
        return warn('attach failed; skipping html edits', err.message);
      }
      for (const e of edits) {
        if (!live(tabId, nav)) return;
        await applyEdit(send, e).catch((err) => warn(`edit ${e.id}`, err.message));
      }
    },
  };

  async function replayRest(tabId, url, nav) {
    await nav.early;
    if (live(tabId, nav)) await stampPage(tabId, url); // again: a commit-time stamp can land before <html> exists

    const edits = (await store.matching(url, ['css', 'html', 'js'])).filter((e) => !nav.done.has(e.id));
    if (!edits.length || !live(tabId, nav)) return;
    let send;
    if (edits.some((e) => e.kind !== 'css')) {
      try {
        send = await sessions.send(tabId);
      } catch (err) {
        warn('attach failed; skipping html/js edits', err.message); // css needs no debugger, so it still applies
      }
    }
    for (const e of edits) {
      if (!live(tabId, nav)) return;
      if (e.kind !== 'css' && !send) continue;
      const run = e.kind === 'css' ? css.insert(tabId, e.payload.css) : applyEdit(send, e);
      await run.catch((err) => warn(`edit ${e.id}`, err.message));
    }
  }
}
