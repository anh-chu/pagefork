import { clipShot, getHtml, runJs, screenshot, setHtml, withConsole, FRAME_GONE_MSG, RUN_JS_TIMEOUT_MS } from './cdp.js';
import { framesFor } from './lib/frames.js';

import { DEFAULT_SET, KINDS } from './edits.js';
import { urlMatches } from './lib/match.js';
import { checkPayload, componentConfig } from './lib/bundle.js';
import { noAccessMessage, originPattern } from './lib/access.js';
import { tokensCss } from './lib/tokens.js';

// deps: store (edits.js), tabs {list, reload, wake(tabId), matching(pattern)}, css {insert, remove}(tabId, text, target?) with target {documentIds}|{frameIds} for iframes, sessions {send(tabId), frame(tabId, mark)},
// frames {all(tabId), get(tabId, frameId), mark(tabId, documentId, token), unmark(tabId, documentId)} (webNavigation + a main-world marker),
// visible {shot(tabId, {format, quality, clip})} (lib/shot.js: a screenshot without the debugger), marks (marks.js) {touch, refresh, live}, page {stamp(tabId, names)}, access {has(url)}, runtime {run(tabId, msg)} (components.js), warn
const needsDebugger = (e) => e.kind === 'html' || e.kind === 'js'; // css and component edits apply without one
const hasCss = (e) => e.kind === 'css' || e.kind === 'component' || e.kind === 'tokens';
const isComponent = (e) => e.kind === 'component';
// Components carry variants: what the page gets is the effective config (the base with the variant in use laid over it).
const isTokens = (e) => e.kind === 'tokens';
const cssOf = (e) => (isComponent(e) ? componentConfig(e.payload).css : isTokens(e) ? tokensCss(e.payload.tokens, e.set) : e.payload.css);
// What the in-page runtime needs of a config (defined fields only).
const liveOf = (c) => Object.fromEntries(['name', 'selector', 'fingerprint', 'level', 'template', 'position'].map((k) => [k, c[k]]).filter(([, v]) => v !== undefined));
const ruleOf = (e) => ({ id: e.id, ...liveOf(componentConfig(e.payload)) });
const configs = (p) => [componentConfig(p), ...Object.keys(p.variants ?? {}).map((v) => componentConfig(p, v))];

export function createCommands({ store, tabs, css, runtime, sessions, visible, marks, page, access, frames, warn = console.warn }) {
  // Site access is optional: a command on a page Pagefork may not touch fails with what to tell the user.
  const needAccess = async (tabId) => {
    const url = await tabs.url(tabId);
    if (!(await access.has(url))) throw new Error(noAccessMessage(url));
  };
  // Set awareness: the page always knows which sets are on, as <html data-pagefork-sets="a b"> plus a `pagefork:sets`
  // event on window whenever that changes, so one set's css or js can adapt to another's.
  const setsOn = async (url) => [...new Set((await store.matching(url, KINDS, { frames: true })).map((e) => e.set))];
  const stampPage = async (tabId, url) => page.stamp(tabId, await setsOn(url)).catch((err) => warn('stamp', err.message));

  // One variant switch at a time end to end: two overlapping switches must not interleave their css swaps (the store
  // write alone is serialised), or a tab can keep both variants' sheets.
  let variantTurn = Promise.resolve();

  // The side panel's Before view: edit ids held out of one tab (css and runtime rules), this tab only. Every path that
  // inserts a component sheet or syncs the runtime goes through put / syncComponents, so none of them undoes the hold.
  const held = new Map(); // tabId -> Set<editId>
  const heldAt = new Map(); // tabId -> the address the hold began at: the page's sheets and rules are those of its load, not of a later history.pushState
  const isHeld = (tabId, e) => Boolean(held.get(tabId)?.has(e.id));
  const put = (tabId, e) => (isHeld(tabId, e) ? Promise.resolve() : css.insert(tabId, cssOf(e)));

  // Tokens sheets in creation order: later wins per name, as in a reload's replay. Called wherever a tokens sheet is added to a
  // tab, so the live cascade does not depend on the order the changes arrived in. Before the DOM-ready replay reaches an edit its
  // sheet is not on the page yet, and the replay will insert it.
  const retoken = async (tabId, url) => {
    if (!url) return;
    const nav = navs.get(tabId);
    const sheets = (await store.matching(url, ['tokens'])).filter((e) => !nav || nav.replayed || nav.done.has(e.id));
    for (const e of sheets) await css.remove(tabId, cssOf(e)).catch((err) => warn('removeCSS', err.message));
    for (const e of sheets) await css.insert(tabId, cssOf(e)).catch((err) => warn('insertCSS', err.message));
  };

  // Hand the tab's component rules to the in-page runtime (replaces what it had). Skipped on pages without site access.
  const syncComponents = async (tabId, url, { skipEmpty = false } = {}) => {
    if (!(await access.has(url ?? ''))) return;
    const rules = (await store.matching(url, ['component'])).filter((e) => !isHeld(tabId, e)).map(ruleOf);
    if (skipEmpty && !rules.length) return;
    await runtime.run(tabId, { sync: rules }).catch((err) => warn('components', err.message));
  };

  // A tab Chrome discarded (Memory Saver) has no page: CDP calls hang until it is reloaded.
  const withSend = async (tabId, fn) => {
    await needAccess(tabId);
    await tabs.wake(tabId);
    return fn(await sessions.send(tabId));
  };
  // ---- iframes. A frame call names {frameId, documentId, url} (the bridge picked it from webNavigation). Chrome gives no
  // way to ask "is this document still the one I started on" from inside CDP: an evaluate in a frame that navigated
  // away can resolve undefined, so the document id is compared again after the call.
  const GONE = /No document with id|No frame with id|Execution context was destroyed|Cannot find context with specified id|No session with given id|Frame with ID \d+ was removed|Inspected target navigated or closed/i;
  const navigatedErr = (f) => new Error(`Frame ${f.url} navigated during the call; the result was discarded`);
  // One frame call at a time per tab: the auto-attach switch-off/on that finds child sessions must not detach sessions
  // another call on the same tab is still using. Other tabs are not held up. A bridge call carries the time budget the
  // bridge has left (budgetMs, relative; the bridge reports a timeout when it is spent), counted from its arrival here. At its
  // turn a call with nothing left is not started (running it would mutate a page after the reported failure), and one with
  // some left runs with its script timeout capped to it. Replay calls carry no budget and wait as long as it takes.
  const BUDGET_MARGIN_MS = 100;
  const frameTurns = new Map(); // tabId -> tail of that tab's queue
  const inFrame = (tabId, f, fn, { budgetMs, receivedAt = Date.now() } = {}) => {
    const run = (frameTurns.get(tabId) ?? Promise.resolve()).then(async () => {
      // Checked at the head of the queue and again just before the page code starts (marking and attaching can be slow too).
      const left = () => {
        if (budgetMs === undefined) return undefined;
        const ms = budgetMs - (Date.now() - receivedAt) - BUDGET_MARGIN_MS;
        if (ms <= 0) throw new Error('The bridge\'s deadline for this call has passed; the call was not started. Try again');
        return ms;
      };
      left();
      const token = `pf${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
      let ctx;
      let marked = false;
      try {
        await frames.mark(tabId, f.documentId, token);
        marked = true;
        ctx = await sessions.frame(tabId, token);
        const result = await fn(ctx.send, ctx.contextId, { timeoutMs: left() });
        const now = await frames.get(tabId, f.frameId);
        if (!now || now.documentId !== f.documentId) throw navigatedErr(f);
        return result;
      } catch (e) {
        if (e.message === navigatedErr(f).message) throw e;
        // A failure is the page's own error unless the frame moved on: look at the document before deciding.
        const now = await frames.get(tabId, f.frameId).catch(() => null);
        if (!now || now.documentId !== f.documentId || GONE.test(e.message) || e.message === FRAME_GONE_MSG) throw navigatedErr(f);
        throw e;
      } finally {
        if (marked) await frames.unmark(tabId, f.documentId, token).catch(() => {});
        await ctx?.done?.();
      }
    });
    const tail = run.catch(() => {});
    frameTurns.set(tabId, tail);
    tail.then(() => frameTurns.get(tabId) === tail && frameTurns.delete(tabId));
    return run;
  };
  const noFrameAccess = (url) => {
    const o = originPattern(url);
    return o
      ? `Pagefork doesn't have access to the iframe's site (${new URL(url).hostname}). Ask the user to allow all sites in the Pagefork settings page (the popup only grants the tab's own site), then try again.`
      : `Pagefork can't edit this kind of iframe (${url.slice(0, 80)}). Chrome doesn't let extensions change it.`;
  };
  const frameOf = (a) => ({ frameId: a.frameId, documentId: a.documentId, url: a.frameUrl });
  const withFrame = async (a, fn) => {
    const receivedAt = Date.now();
    await needAccess(a.tabId);
    if (!(await access.has(a.frameUrl))) throw new Error(noFrameAccess(a.frameUrl));
    await tabs.wake(a.tabId);
    return inFrame(a.tabId, frameOf(a), fn, { budgetMs: a.budgetMs, receivedAt });
  };
  // css of frame edits into (insert) or out of (remove) every iframe of the tab they cover.
  const frameCss = async (tabId, edits, op) => {
    const list = edits.filter((e) => e.kind === 'css');
    if (!list.length) return;
    const all = await frames.all(tabId).catch(() => []);
    for (const e of list) {
      for (const f of framesFor(all, e.frame)) {
        if (!(await access.has(f.url))) continue;
        await css[op](tabId, e.payload.css, { frameIds: [f.frameId] }).catch((err) => warn(`${op}CSS`, err.message));
      }
    }
  };

  // Saving into a set switches that set on (no reload: the edit is already live). Unsaved css/html edits only mark the tab.
  const remember = async (a, kind, payload) => {
    if (!a.persist) {
      if (kind !== 'js') await marks.touch(a.tabId);
      return {};
    }
    const othersBefore = await openTabsEdits(a.tabId); // before the save, so the other tabs see the new edit as added
    const e = await store.add({ pattern: a.pattern, kind, payload, set: a.set, note: a.note, frame: a.frame });
    // The caller already applied it to this document: replay must not insert it again, and a restore must treat it as on the page.
    if (a.url && !e.frame && urlMatches(e.pattern, a.url)) navs.get(a.tabId)?.done.add(e.id);
    // A frame edit just applied in that iframe's document must not be replayed into it again by a replay still under way.
    const rec = e.frame && frameNavs.get(frameKey(a.tabId, a.frameId));
    if (rec && rec.documentId === a.documentId) rec.done.add(e.id);
    // Saving switches the set on, as before. A pattern that does not cover this tab is saved for later; only when
    // the set has no edits for this tab at all is there nothing to switch here (store.toggle would throw).
    const forTab = a.url && (urlMatches(e.pattern, a.url) || (await store.page(a.url)).some((s) => s.name === e.set));
    if (forTab) await switchSets(a.tabId, a.url, e.set, true, { reload: false, except: e.id, othersBefore });
    await marks.refresh(a.tabId, a.url);
    return { editId: e.id, pattern: e.pattern, set: e.set };
  };

  // css comes and goes in place; html/js edits (and unsaved live edits) can only be undone or redone by a reload.
  // `except` is an edit the caller just applied itself, so its css is not inserted again.
  async function switchSets(tabId, url, name, on, { reload, except, othersBefore: seen }) {
    const before = await store.matching(url, KINDS);
    const frameBefore = await store.frameEdits(url);
    const othersBefore = seen ?? (await openTabsEdits(tabId));
    await store.toggle(url, name, on);
    const after = await store.matching(url, KINDS);
    const frameAfter = await store.frameEdits(url);
    const gone = before.filter((e) => !after.some((x) => x.id === e.id));
    const added = after.filter((e) => !before.some((x) => x.id === e.id));
    const frameGone = frameBefore.filter((e) => !frameAfter.some((x) => x.id === e.id));
    const frameAdded = frameAfter.filter((e) => !frameBefore.some((x) => x.id === e.id));
    const changed = [...gone, ...added];
    for (const e of gone.filter(hasCss)) await css.remove(tabId, cssOf(e)).catch((err) => warn('removeCSS', err.message));
    await frameCss(tabId, frameGone, 'remove');
    await componentsElsewhere(tabId, othersBefore);
    if (!reload) {
      // Saving a component into a switched-off set brings the set's older component css back too; the sheets go in
      // again in creation order. (Plain css edits in that set keep today's behaviour.)
      const fresh = added.filter(isComponent);
      const redo = fresh.length > 1 ? fresh : fresh.filter((e) => e.id !== except);
      for (const e of redo.filter((x) => x.id === except)) await css.remove(tabId, cssOf(e)).catch((err) => warn('removeCSS', err.message));
      for (const e of redo) await put(tabId, e).catch((err) => warn('insertCSS', err.message));
      if (added.some(isTokens)) await retoken(tabId, url);
      await stampPage(tabId, url);
      if (after.some(isComponent) || changed.some(isComponent)) await syncComponents(tabId, url);
      return { reloaded: false };
    }
    if (changed.some(needsDebugger) || [...frameGone, ...frameAdded].some(needsDebugger) || (await marks.live(tabId))) {
      await tabs.reload(tabId);
      return { reloaded: true };
    }
    for (const e of added.filter(hasCss)) await put(tabId, e).catch((err) => warn('insertCSS', err.message));
    await frameCss(tabId, frameAdded, 'insert');
    if (added.some(isTokens)) await retoken(tabId, url);
    await stampPage(tabId, url);
    if (changed.some(isComponent)) await syncComponents(tabId, url);
    await marks.refresh(tabId, url);
    return { reloaded: false };
  }

  // Sets are global, so switching one changes every open tab, not only the one the command came from. Each other
  // tab's component and tokens edits are read before and after; what differs goes in or out of that tab at once.
  async function openTabsEdits(except) {
    const m = new Map();
    for (const t of await tabs.list()) {
      if (t.id === except || !(await access.has(t.url ?? ''))) continue;
      m.set(t.id, { url: t.url, edits: await store.matching(t.url, ['component', 'tokens']) });
    }
    return m;
  }
  async function componentsElsewhere(tabId, before) {
    for (const [id, { url, edits }] of await openTabsEdits(tabId)) {
      const was = before.get(id)?.edits ?? [];
      const gone = was.filter((e) => !edits.some((x) => x.id === e.id));
      const added = edits.filter((e) => !was.some((x) => x.id === e.id));
      if (!gone.length && !added.length) continue;
      for (const e of gone) await css.remove(id, cssOf(e)).catch((err) => warn('removeCSS', err.message));
      for (const e of added.filter(isComponent)) await put(id, e).catch((err) => warn('insertCSS', err.message));
      if (added.some(isTokens)) await retoken(id, url);
      await stampPage(id, url);
      if ([...gone, ...added].some(isComponent)) await syncComponents(id, url);
    }
  }

  async function switchVariant({ name, variant, set = 'default' }) {
    const { before, after, on } = await store.useVariant(set, name, variant);
    if (!on) return { on: false, tabs: 0 };
    const tabsDone = new Set();
    for (const t of await tabs.list()) {
      if (!(await access.has(t.url ?? ''))) continue;
      const changed = after.filter((e) => urlMatches(e.pattern, t.url));
      if (!changed.length) continue;
      // Re-insert from the first changed sheet on, in creation order, so the cascade equals a reload's replay.
      const sheets = (await store.matching(t.url, KINDS)).filter(hasCss);
      const from = sheets.findIndex((e) => changed.some((c) => c.id === e.id));
      const old = (e) => before.find((b) => b.id === e.id) ?? e;
      const redo = sheets.slice(from);
      for (const e of redo) await css.remove(t.id, cssOf(old(e))).catch((err) => warn('removeCSS', err.message));
      for (const e of redo) await put(t.id, e).catch((err) => warn('insertCSS', err.message));
      await syncComponents(t.id, t.url);
      tabsDone.add(t.id);
    }
    return { on: true, tabs: tabsDone.size };
  }

  // After edits are deleted: take their css out of open tabs and recount those tabs' badges.
  async function dropCss(edits) {
    const touched = new Map();
    const withComponents = new Set();
    for (const e of edits) {
      for (const t of await tabs.matching(e.pattern)) {
        touched.set(t.id, t.url);
        if (isComponent(e)) withComponents.add(t.id);
        if (e.frame) await frameCss(t.id, [e], 'remove');
        else if (hasCss(e)) await css.remove(t.id, cssOf(e)).catch((err) => warn('removeCSS', err.message));
      }
    }
    for (const [id, url] of touched) {
      await stampPage(id, url);
      if (withComponents.has(id)) await syncComponents(id, url);
      await marks.refresh(id, url).catch((err) => warn('badge', err.message));
    }
  }

  const commands = {
    list_tabs: () => tabs.list(),
    reload_tab: async ({ tabId }) => void (await tabs.reload(tabId)),
    // The iframes of a tab, for the bridge to pick one by URL.
    frames: ({ tabId }) => frames.all(tabId),
    open_tab: ({ tabId, url }) => tabs.open(tabId, url),
    get_html: ({ tabId, selector, ...f }) =>
      f.frameId === undefined ? withSend(tabId, (send) => getHtml(send, selector)) : withFrame({ tabId, ...f }, (send, contextId) => getHtml(send, selector, { contextId })),
    screenshot: async ({ tabId, fullPage, selector }) => {
      await needAccess(tabId);
      await tabs.wake(tabId);
      let send;
      try {
        send = await sessions.send(tabId);
      } catch (attachErr) {
        if (selector) throw new Error(`an element screenshot needs the debugger (${attachErr.message})`);
        try {
          const data = await visible.shot(tabId, { format: 'jpeg', quality: 70 });
          return { data, method: 'captureVisibleTab', ...(fullPage && { note: 'visible area only; full page needs the debugger' }) };
        } catch (shotErr) {
          throw new Error(`${shotErr.message} (debugger: ${attachErr.message})`);
        }
      }
      return { data: await screenshot(send, { fullPage, selector }), method: 'debugger' };
    },
    run_js: async (a) => {
      // Console capture hooks the top page, so it applies to top-frame calls only.
      let r;
      let lines = [];
      if (a.frameId === undefined) ({ result: r, lines } = await withSend(a.tabId, (send) => withConsole(send, () => runJs(send, a.code))));
      else r = await withFrame(a, (send, contextId, { timeoutMs }) => runJs(send, a.code, { contextId, ...(timeoutMs !== undefined && { timeoutMs: Math.min(timeoutMs, RUN_JS_TIMEOUT_MS) }) }));
      return { ...r, ...(lines.length && { console: lines }), ...(await remember(a, 'js', { code: a.code })) };
    },
    set_html: async (a) => {
      if (a.frameId === undefined) await withSend(a.tabId, (send) => setHtml(send, a.selector, a.html, a.mode));
      else await withFrame(a, (send, contextId) => setHtml(send, a.selector, a.html, a.mode, { contextId }));
      return remember(a, 'html', { selector: a.selector, html: a.html, mode: a.mode });
    },
    // Marks every element the selector (or fingerprint) matches (and keeps marking re-rendered ones) so css can style them as a component.
    // Levels reshape and replace also insert or render the template; replace is refused on form controls.
    set_component: async (a) => {
      if ((a.selector === undefined) === (a.fingerprint === undefined)) throw new Error('set_component needs exactly one of selector or fingerprint');
      await needAccess(a.tabId);
      await tabs.wake(a.tabId);
      const payload = {
        name: a.name,
        match: a.fingerprint !== undefined ? { fingerprint: a.fingerprint } : { selector: a.selector },
        level: a.level ?? 'restyle',
        css: a.css,
        ...(a.template !== undefined && { template: a.template }),
        ...(a.position !== undefined && { position: a.position }),
        ...(a.variants !== undefined && { variants: a.variants }),
        ...(a.variant !== undefined && { variant: a.variant }),
      };
      const bad = checkPayload('component', payload);
      if (bad) throw new Error(`Invalid component: ${bad}`);
      const all = configs(payload);
      const templates = all.filter((c) => c.level !== 'restyle').map((c) => c.template);
      const check = await runtime.run(a.tabId, { ...(a.fingerprint !== undefined ? { checkFingerprint: a.fingerprint } : { check: a.selector }), ...(templates.length && { templates }) });
      if (check?.error) throw new Error(`Invalid selector ${a.selector}: ${check.error}`);
      if (check?.templateError) throw new Error(`Invalid template: ${check.templateError}`);
      if (all.some((c) => c.level === 'replace') && check?.forms > 0) {
        throw new Error(
          `Refused: level replace can't be used on form controls: ${check.forms} of ${check.count} matches are or contain input, select, textarea, [contenteditable] or a form-associated custom element. Use reshape or restyle.`,
        );
      }
      const effective = componentConfig(payload);
      // Saved for pages this tab is not on (explicit pattern): nothing is applied here, so nothing is half-applied.
      if (a.persist && a.url && !urlMatches(a.pattern, a.url)) return { applied: false, ...(await remember(a, 'component', payload)) };
      await css.insert(a.tabId, effective.css);
      if (!a.persist) await runtime.run(a.tabId, { live: liveOf(effective) });
      return { matched: check?.count ?? 0, ...(await remember(a, 'component', payload)) };
    },
    // Design tokens: CSS custom properties on <html>, gated on the set (see tokensCss). Inserted like css: no debugger.
    set_tokens: async (a) => {
      const tokens = a.tokens;
      const bad = checkPayload('tokens', { tokens });
      if (bad) throw new Error(`Invalid tokens: ${bad}`);
      await needAccess(a.tabId);
      await tabs.wake(a.tabId);
      if (!a.persist) {
        await css.insert(a.tabId, tokensCss(tokens, null));
        return remember(a, 'tokens', { tokens });
      }
      // Saved for pages this tab is not on (explicit pattern): nothing is applied here.
      if (a.url && !urlMatches(a.pattern, a.url)) return { applied: false, ...(await remember(a, 'tokens', { tokens })) };
      await css.insert(a.tabId, tokensCss(tokens, a.set ?? DEFAULT_SET));
      const r = await remember(a, 'tokens', { tokens });
      await retoken(a.tabId, a.url);
      return r;
    },
    // Groups the page's visible elements into likely components by structural fingerprint. Runs in the page, no debugger.
    detect_components: async ({ tabId, minCount, limit }) => {
      await needAccess(tabId);
      await tabs.wake(tabId);
      const r = await runtime.run(tabId, { detect: { minCount, limit } });
      if (!r?.clusters) throw new Error('Detection returned nothing: the page did not answer');
      return r;
    },
    // Switch the variant in use; every open tab the edit covers changes at once, no reload.
    use_variant: (a) => {
      const run = variantTurn.then(() => switchVariant(a));
      variantTurn = run.catch(() => {});
      return run;
    },
    add_css: async (a) => {
      await needAccess(a.tabId);
      if (a.frameId !== undefined && !(await access.has(a.frameUrl))) throw new Error(noFrameAccess(a.frameUrl));
      await tabs.wake(a.tabId);
      if (a.frameId === undefined) await css.insert(a.tabId, a.css);
      else await css.insert(a.tabId, a.css, { documentIds: [a.documentId] });
      return remember(a, 'css', { css: a.css });
    },
    // ---- design system export: read-only on the store, the css and the page's saved state.
    active_tab: async () => {
      const t = await tabs.active();
      if (!t) throw new Error('No active tab');
      return { id: t.id, url: t.url ?? '' };
    },
    // The set's component and tokens edits in creation order.
    design_set: async ({ set }) => {
      const all = await store.list();
      if (!all.some((e) => e.set === set)) throw new Error(`No set named "${set}"`);
      const edits = all
        .filter((e) => e.set === set && (isComponent(e) || isTokens(e)))
        .sort((x, y) => x.seq - y.seq)
        .map(({ id, seq, pattern, kind, payload, note }) => ({ id, seq, pattern, kind, payload, ...(note && { note }) }));
      if (!edits.length) throw new Error(`Set "${set}" has no component or tokens edits`);
      const info = (await store.sets())[set] ?? {};
      return { name: set, overview: info.overview, enabled: info.enabled !== false, edits };
    },
    // Samples of one component on one tab: after (as shown), then before (held out at runtime only), always restored.
    capture_component: async ({ tabId, id }) => {
      const url = await tabs.url(tabId);
      await needAccess(tabId);
      await tabs.wake(tabId);
      const edit = (await store.list()).find((e) => e.id === id && isComponent(e));
      if (!edit) throw new Error(`No component edit with id ${id}`);
      if ((await store.sets())[edit.set]?.enabled === false) return { present: false, reason: 'its set is off' };
      if (!urlMatches(edit.pattern, url)) return { present: false, reason: 'its pattern does not cover the captured page' };
      if (held.get(tabId)?.has(id)) return { present: false, held: true };
      const errors = [];
      let send = null;
      let attachMsg = '';
      try {
        send = await sessions.send(tabId);
      } catch (err) {
        attachMsg = err.message;
      }
      const out = { present: false };
      // The debugger when it is free, else the visible area of the tab.
      const shot = async (rect, view) => {
        if (!rect) return undefined;
        if (!rect.width || !rect.height) return void errors.push('instance has no box');
        try {
          const img = send ? await clipShot(send, rect) : await visible.shot(tabId, { format: 'png', clip: { rect, view } });
          out.method = send ? 'debugger' : 'captureVisibleTab';
          return img;
        } catch (err) {
          errors.push(`screenshot: ${err.message}${send ? '' : ` (debugger: ${attachMsg})`}`);
          return undefined;
        }
      };
      const a = await runtime.run(tabId, { captureAfter: { id } });
      if (!a?.count) {
        await runtime.run(tabId, { captureEnd: true }).catch(() => {});
        return { present: false, count: 0, reason: '0 instances on the captured page' };
      }
      Object.assign(out, { present: true, count: a.count, rendered: a.rendered, errors });
      try {
        out.after = await shot(a.rect, a.view);
        await runtime.run(tabId, { skip: id });
        const b = await runtime.run(tabId, { captureBefore: true });
        if (b?.lost) errors.push('instance left the page during capture');
        else if (b) {
          out.original = b.original;
          out.before = await shot(b.rect, b.view);
        }
      } catch (err) {
        errors.push(`capture: ${err.message}`);
      } finally {
        await runtime.run(tabId, { skip: null }).catch((err) => void errors.push(`restore: ${err.message}`));
        await runtime.run(tabId, { captureEnd: true }).catch((err) => void errors.push(`restore scroll: ${err.message}`));
      }
      return out;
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
      const reload = Boolean(wasOn && tabId && url && gone.some((e) => needsDebugger(e) && urlMatches(e.pattern, url)));
      if (reload) await tabs.reload(tabId);
      return { removed: gone.length, reloaded: reload };
    },
    // Imported sets apply from each matching page's next load; badges update now.
    import_sets: async ({ text }) => {
      const imported = await store.importSets(text);
      for (const t of await tabs.list()) await marks.refresh(t.id, t.url).catch((err) => warn('badge', err.message));
      return imported;
    },
    // From the set editor. Old css leaves open tabs; if the set is on, new css goes in at once. Changed html/js
    // shows from the next load: the result counts the open tabs that need a reload, none are reloaded here.
    save_set: async ({ name, overview, edits, seen, label }) => {
      const { before, after, on } = await store.saveSet(name, { overview, edits, seen, label });
      const key = (e) => JSON.stringify([e.pattern, e.kind, e.payload, e.frame]);
      const gone = before.filter((e) => !after.some((x) => key(x) === key(e)));
      const added = after.filter((e) => !before.some((x) => key(x) === key(e)));
      await dropCss(gone);
      const stale = new Set();
      const touched = new Map();
      const withComponents = new Set();
      const withTokens = new Set();
      if (on) {
        for (const e of gone.filter(needsDebugger)) for (const t of await tabs.matching(e.pattern)) stale.add(t.id);
        for (const e of added) {
          for (const t of await tabs.matching(e.pattern)) {
            if (!(await access.has(t.url ?? ''))) continue;
            touched.set(t.id, t.url);
            if (needsDebugger(e)) stale.add(t.id);
            else if (e.frame) await frameCss(t.id, [e], 'insert');
            else if (isTokens(e)) withTokens.add(t.id);
            else await put(t.id, e).catch((err) => warn('insertCSS', err.message));
            if (isComponent(e)) withComponents.add(t.id);
          }
        }
      }
      for (const [id, url] of touched) {
        if (withTokens.has(id)) await retoken(id, url);
        await stampPage(id, url);
        if (withComponents.has(id)) await syncComponents(id, url);
        await marks.refresh(id, url).catch((err) => warn('badge', err.message));
      }
      return { needReload: stale.size };
    },
    list_versions: async ({ name }) => (await store.versions(name)).map(({ edits, ...v }) => ({ ...v, edits: edits.length })),
    // Puts a set back as it was: through save_set, so open tabs follow and the restore is itself a new version.
    restore_version: async ({ name, v }) => {
      const ver = (await store.versions(name)).find((x) => x.v === v);
      if (!ver) throw new Error(`No version ${v} of set "${name}"`);
      const seen = (await store.list()).filter((e) => e.set === name).map((e) => e.id);
      // Ids dropped: saveSet gives fresh seqs in order, so the cascade and run order match the version.
      const edits = ver.edits.map(({ id, ...e }) => e);
      return commands.save_set({ name, overview: ver.overview, edits, seen, label: `Restored v${v}` });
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

  // The side panel's operations. Not in `commands`: the bridge can dispatch those, and these belong to the panel.
  const panel = {
    // Before: take these component edits out of this tab only (css and runtime rules). The store, other tabs and the
    // sets' on/off stay as they are. A new hold first restores the previous one.
    async hold(tabId, url, ids) {
      if (!(await access.has(url ?? ''))) return;
      if (held.has(tabId)) await panel.restore(tabId, url);
      const set = new Set(ids);
      held.set(tabId, set);
      heldAt.set(tabId, url);
      for (const e of await store.matching(url, ['component'])) if (set.has(e.id)) await css.remove(tabId, cssOf(e)).catch((err) => warn('removeCSS', err.message));
      await syncComponents(tabId, url);
    },
    // After: the held sheets go back in creation order from the first held one on, so the cascade equals a reload's replay.
    // `again` names the ids to put back when the hold itself is gone (the worker restarted and the panel's saved state says what was held).
    async restore(tabId, now, again) {
      const ids = held.get(tabId) ?? (again && new Set(again));
      if (!ids) return;
      const url = heldAt.get(tabId) ?? now;
      held.delete(tabId);
      heldAt.delete(tabId);
      // Before the DOM-ready replay reaches an edit its sheet is not on the page yet, and the replay will insert it.
      const nav = navs.get(tabId);
      const onPage = (e) => !nav || nav.replayed || nav.done.has(e.id);
      const sheets = (await store.matching(url, KINDS)).filter(hasCss);
      const from = sheets.findIndex((e) => ids.has(e.id));
      if (from >= 0) {
        const redo = sheets.slice(from).filter(onPage);
        for (const e of redo) await css.remove(tabId, cssOf(e)).catch((err) => warn('removeCSS', err.message));
        for (const e of redo) await css.insert(tabId, cssOf(e)).catch((err) => warn('insertCSS', err.message));
      }
      await syncComponents(tabId, url);
    },
    // What the panel lists: this page's sets with their component edits, and the runtime's live counts.
    async inventory(tabId, url, fingerprints) {
      if (!(await access.has(url ?? ''))) return { access: false };
      const sets = (await store.page(url)).map((s) => ({ ...s, edits: s.edits.filter(isComponent) })).filter((s) => s.edits.length);
      const runtimeReply = await runtime.run(tabId, { inventory: { fingerprints } }).catch((err) => (warn('inventory', err.message), undefined));
      return { access: true, sets, runtime: runtimeReply ?? { counts: {}, clusters: {} } };
    },
    outline: (tabId, target) => runtime.run(tabId, { outline: target, scroll: true }).catch((err) => warn('outline', err.message)),
  };

  const applyEdit = (send, e, contextId) =>
    e.kind === 'js' ? runJs(send, e.payload.code, { contextId }) : setHtml(send, e.payload.selector, e.payload.html, e.payload.mode, { contextId });

  // Frame edits replay per iframe document, in a map of their own: a subframe's commit must never replace or cancel the
  // top document's record in `navs`. ponytail: every html/js edit in a frame finds its CDP session again (a few round
  // trips each); batching consecutive ones would be faster.
  const frameNavs = new Map(); // `${tabId}:${frameId}` -> {url, documentId, top, done}
  const frameKey = (tabId, frameId) => `${tabId}:${frameId}`;
  const FRAME_KINDS = ['css', 'html', 'js'];
  const frameLive = (key, rec) => frameNavs.get(key) === rec;
  const topUrlOf = async (tabId) => navs.get(tabId)?.url ?? (await tabs.url(tabId).catch(() => ''));
  const frameCssNow = (tabId, rec, e) => css.insert(tabId, e.payload.css, { documentIds: [rec.documentId] });

  // One record per committed document in a tab; a newer commit replaces it, which cancels pending replay for the old document.
  const navs = new Map();
  const live = (tabId, nav) => navs.get(tabId) === nav;

  async function replayFrameRest(tabId, frameId, key, rec) {
    await rec.early;
    const edits = (await store.matchingFrame(rec.top, rec.url, FRAME_KINDS)).filter((e) => !rec.done.has(e.id));
    for (const e of edits) {
      if (!frameLive(key, rec)) return;
      rec.done.add(e.id);
      const run = e.kind === 'css' ? frameCssNow(tabId, rec, e) : inFrame(tabId, { frameId, documentId: rec.documentId, url: rec.url }, (send, contextId) => applyEdit(send, e, contextId));
      await run.catch((err) => warn(`edit ${e.id} in frame ${frameId}`, err.message));
    }
  }

  return {
    commands,
    panel,
    // For the popup: the sets on this page, and how many unsaved edits it has.
    pageState: async (tabId, url) => ({ url, sets: await store.page(url), live: await marks.live(tabId), access: await access.has(url) }),
    // webNavigation.onCommitted: only the leading run of CSS edits goes in now (as early as the API allows;
    // R4 gives way on first paint). Everything after the first html/js edit waits so replay keeps creation order.
    // onDomReady waits on nav.early, so the two phases never overlap.
    async onCommitted(tabId, url, documentId) {
      held.delete(tabId); // a new document replays everything: the hold ends with navigation
      heldAt.delete(tabId);
      for (const k of frameNavs.keys()) if (k.startsWith(`${tabId}:`)) frameNavs.delete(k); // the old document's iframes went with it
      const nav = { url, documentId, done: new Set() };
      navs.set(tabId, nav);
      if (!(await access.has(url))) {
        nav.blocked = true; // no site access: replay nothing on this document
        return;
      }
      nav.early = (async () => {
        await stampPage(tabId, url); // as early as possible, so css keyed on data-pagefork-sets matches from the first paint
        for (const e of await store.matching(url, KINDS)) {
          if (!hasCss(e) || !live(tabId, nav)) break;
          nav.done.add(e.id);
          await put(tabId, e).catch((err) => warn(`edit ${e.id}`, err.message));
        }
        if (live(tabId, nav)) await syncComponents(tabId, url, { skipEmpty: true }); // no debugger: the marks come from a content script
      })();
      await nav.early;
    },
    // An iframe's document committed (any depth, also one added after the page loaded): its leading css goes in now.
    async onFrameCommitted(tabId, frameId, url, documentId) {
      const key = frameKey(tabId, frameId);
      const rec = { url, documentId, done: new Set(), top: await topUrlOf(tabId) };
      frameNavs.set(key, rec);
      if (!(await access.has(url)) || !(await access.has(rec.top))) {
        rec.blocked = true; // no access to the iframe's site or to the tab's: replay nothing in it
        return;
      }
      rec.early = (async () => {
        for (const e of await store.matchingFrame(rec.top, url, FRAME_KINDS)) {
          if (e.kind !== 'css' || !frameLive(key, rec)) break;
          rec.done.add(e.id);
          await frameCssNow(tabId, rec, e).catch((err) => warn(`edit ${e.id} in frame ${frameId}`, err.message));
        }
      })();
      await rec.early;
    },
    // The iframe's DOM is parsed: the remaining edits in creation order.
    async onFrameReady(tabId, frameId, url, documentId) {
      const key = frameKey(tabId, frameId);
      let rec = frameNavs.get(key);
      if (rec && (rec.url !== url || (rec.documentId && documentId && rec.documentId !== documentId))) return; // stale document
      if (!rec) {
        // worker woke after the commit
        const top = await topUrlOf(tabId);
        frameNavs.set(key, (rec = { url, documentId, done: new Set(), top, blocked: !((await access.has(url)) && (await access.has(top))) }));
      }
      if (rec.blocked) return;
      rec.ready = replayFrameRest(tabId, frameId, key, rec);
      await rec.ready;
    },
    // The iframe finished loading: its html edits again (hydration), as for the top frame.
    async onFrameLoaded(tabId, frameId, url, documentId) {
      const key = frameKey(tabId, frameId);
      const rec = frameNavs.get(key);
      if (!rec || rec.blocked || rec.url !== url || (rec.documentId && documentId && rec.documentId !== documentId)) return;
      await rec.ready;
      const edits = await store.matchingFrame(rec.top, url, ['html']);
      for (const e of edits) {
        if (!frameLive(key, rec)) return;
        await inFrame(tabId, { frameId, documentId: rec.documentId, url }, (send, contextId) => applyEdit(send, e, contextId)).catch((err) => warn(`edit ${e.id} in frame ${frameId}`, err.message));
      }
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
      nav.replayed = true;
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

    // Again, now the DOM is parsed: html/js edits below can rely on the marks being there.
    if (live(tabId, nav)) await syncComponents(tabId, url, { skipEmpty: true });
    const edits = (await store.matching(url, KINDS)).filter((e) => !nav.done.has(e.id));
    if (!edits.length || !live(tabId, nav)) return;
    let send;
    if (edits.some(needsDebugger)) {
      try {
        send = await sessions.send(tabId);
      } catch (err) {
        warn('attach failed; skipping html/js edits', err.message); // css needs no debugger, so it still applies
      }
    }
    for (const e of edits) {
      if (!live(tabId, nav)) return;
      if (needsDebugger(e) && !send) continue;
      nav.done.add(e.id); // from here a restore may put this edit's css back itself
      const run = hasCss(e) ? put(tabId, e) : applyEdit(send, e);
      await run.catch((err) => warn(`edit ${e.id}`, err.message));
    }
  }
}
