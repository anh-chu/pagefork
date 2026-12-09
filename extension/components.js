// Component runtime: marks every element a rule's selector matches with data-pagefork-c="<name>" and keeps
// the marks through framework re-renders. Plain ES module, no chrome.* calls. chrome.scripting serialises this
// ONE function by toString into the page's isolated world, so it must not reference anything outside itself.
// Messages: { check: selector } -> { count } | { error }; { sync: [{ id, name, selector }] } replaces the saved
// rules (unsaved live ones stay); { live: { name, selector } } adds an unsaved rule. Each returns { count }.
export function pageforkComponents(msg) {
  const ATTR = 'data-pagefork-c';
  if (msg.check !== undefined) {
    try {
      return { count: document.querySelectorAll(msg.check).length };
    } catch (err) {
      return { error: err.message };
    }
  }
  const S = (globalThis.__pageforkComponents ??= { saved: [], live: [], n: 0, observer: null, raf: 0, timer: 0, passes: 0 });

  const cancel = () => {
    if (S.raf) cancelAnimationFrame(S.raf);
    if (S.timer) clearTimeout(S.timer);
    S.raf = S.timer = 0;
  };
  // One full rescan: the wanted marks are exactly what the rules match now.
  // ponytail: one name per element, so when two rules match the same element the later rule wins; a full
  // rescan per frame is fine to a few thousand matches, past that switch to scanning only mutated subtrees.
  const pass = () => {
    cancel();
    const want = new Map();
    for (const r of [...S.saved, ...S.live]) {
      let found;
      try {
        found = document.querySelectorAll(r.selector); // a bad selector (imported, edited) must not stop the others
      } catch {
        continue;
      }
      for (const el of found) want.set(el, r.name);
    }
    for (const el of document.querySelectorAll(`[${ATTR}]`)) if (!want.has(el)) el.removeAttribute(ATTR);
    for (const [el, name] of want) if (el.getAttribute(ATTR) !== name) el.setAttribute(ATTR, name);
    // Our own writes are dropped here. A record that is anything else was made by the page while we wrote (a custom
    // element reacting to the mark, say) and needs another pass; so does a mark the page stripped in that same task.
    const ours = (r) => r.type === 'attributes' && r.attributeName === ATTR && r.target.getAttribute(ATTR) === (want.get(r.target) ?? null);
    const foreign = S.observer ? S.observer.takeRecords().some((r) => !ours(r)) : false;
    S.passes += 1;
    if (foreign) schedule();
    return want.size;
  };
  // At most one pass per frame; the timer covers hidden tabs, where requestAnimationFrame pauses.
  const schedule = () => {
    if (S.raf || S.timer) return;
    S.raf = requestAnimationFrame(pass);
    S.timer = setTimeout(pass, 200);
  };

  if (msg.sync) S.saved = msg.sync;
  if (msg.live) S.live.push({ id: `live:${(S.n += 1)}`, name: msg.live.name, selector: msg.live.selector });
  if (!S.saved.length && !S.live.length) {
    pass(); // no rules left: take every mark off and go away
    cancel();
    S.observer?.disconnect();
    delete globalThis.__pageforkComponents;
    return { count: 0 };
  }
  if (!S.observer) {
    S.observer = new MutationObserver(schedule);
    S.observer.observe(document, { subtree: true, childList: true, attributes: true });
  }
  return { count: pass() };
}
