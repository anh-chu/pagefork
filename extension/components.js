// Component runtime: marks every element a rule's selector matches with data-pagefork-c="<name>" and keeps the
// marks through framework re-renders. Rules of level reshape insert the rule's template next to (or into) each
// match; level replace renders it as a new element right after the match and hides the match. Plain ES module, no
// chrome.* calls. chrome.scripting serialises this ONE function by toString into the page's isolated world, so it
// must not reference anything outside itself.
// Messages: { check: selector, templates?: [string] } -> { count, forms } | { error } | { templateError };
// { sync: [rule] } replaces the saved rules (unsaved live ones stay); { live: rule } adds an unsaved rule.
// rule = { id, name, selector, level?, template?, position? }. sync and live return { count, skipped }.
export function pageforkComponents(msg) {
  const MARK = 'data-pagefork-c'; // on matched originals
  const REP = 'data-pagefork-r'; // root of a replacement (value: component name)
  const INS = 'data-pagefork-i'; // root of a reshape insert
  const KEY = 'data-pagefork-k'; // render key: what the node was rendered from
  const HID = 'data-pagefork-hidden'; // on hidden originals; value: the inline display it had before
  const RT = 'data-pagefork-rt'; // on <html>: generation of the newest runtime world
  const OURS = `[${REP}],[${INS}],[${KEY}]`; // KEY outlives a page stripping the root marker, so a stripped node is still ours
  const FORM = 'input,select,textarea,[contenteditable]';
  const URL_ATTRS = ['href', 'src', 'action', 'formaction', 'xlink:href', 'data'];

  // A template is inert markup with exactly one root element. Parsed once per string.
  const parseTemplate = (src) => {
    try {
      const t = document.createElement('template');
      t.innerHTML = src;
      const nodes = [...t.content.childNodes];
      const roots = nodes.filter((n) => n.nodeType === 1);
      if (roots.length !== 1 || nodes.some((n) => (n.nodeType === 3 && n.data.trim()) || (n.nodeType !== 1 && n.nodeType !== 3 && n.nodeType !== 8))) return { error: 'a template needs exactly one root element' };
      if (roots[0].localName === 'pagefork-slot') return { error: 'a template root cannot be a pagefork-slot' };
      if (roots[0].localName === 'script') return { error: 'a template root cannot be a script' };
      return { root: roots[0], attrs: [...src.matchAll(/\{\{attr:([^}]+)\}\}/g)].map((m) => m[1]), hasSlot: Boolean(roots[0].querySelector('pagefork-slot')) };
    } catch (err) {
      // ponytail: pages that enforce Trusted Types may refuse template.innerHTML even in an extension world; the rule
      // is then skipped with this error. Upgrade path: build the nodes with createElement from a small tag parser.
      return { error: `the template cannot be parsed on this page: ${err.message}` };
    }
  };
  // A form control must not be replaced: a re-render would lose what the user typed. Form-associated custom elements
  // cannot be told from plain ones by the registry in an isolated world (customElements is null there), but only
  // they match :enabled/:disabled; an undefined hyphenated element may still upgrade into one, so it counts too.
  // Our own inserts (a reshape append puts them inside the original) are not the page's form controls.
  const inner = (el, sel) => {
    for (const n of el.querySelectorAll(sel)) if (!n.closest(OURS)) return true;
    return false;
  };
  const isForm = (el) => {
    if (el.matches(FORM) || inner(el, `${FORM},:not(:defined)`) || el.matches(':not(:defined)')) return true;
    const hyphen = (n) => n.localName.includes('-') && n.matches(':enabled,:disabled');
    if (hyphen(el)) return true;
    for (const d of el.querySelectorAll('*')) if (!d.closest(OURS) && hyphen(d)) return true;
    return false;
  };

  if (msg.check !== undefined) {
    let found;
    try {
      found = document.querySelectorAll(msg.check);
    } catch (err) {
      return { error: err.message };
    }
    for (const t of msg.templates ?? []) {
      const p = parseTemplate(t);
      if (p.error) return { templateError: p.error };
    }
    let forms = 0;
    for (const el of found) if (isForm(el)) forms += 1;
    return { count: found.length, forms };
  }

  const S = (globalThis.__pageforkComponents ??= { saved: [], live: [], n: 0, observer: null, raf: 0, timer: 0, passes: 0, gen: 0, tpl: new Map(), ls: [], skipped: 0, by: new WeakMap(), hid: new Set() });
  S.gen = performance.timeOrigin + performance.now();
  const stamp = () => document.documentElement?.setAttribute(RT, String(S.gen));

  const cancel = () => {
    if (S.raf) cancelAnimationFrame(S.raf);
    if (S.timer) clearTimeout(S.timer);
    S.raf = S.timer = 0;
  };
  const stop = () => {
    cancel();
    S.observer?.disconnect();
    S.observer = null;
    for (const [type, fn] of S.ls) document.removeEventListener(type, fn, true);
    S.ls = [];
    if (globalThis.__pageforkComponents === S) delete globalThis.__pageforkComponents;
  };

  const template = (src) => {
    let t = S.tpl.get(src);
    if (!t) {
      t = parseTemplate(src);
      if (t.root) t.base = hash([src]);
      S.tpl.set(src, t);
    }
    return t;
  };
  // FNV-1a over UTF-16 code units; a part boundary is mixed in so ['ab','c'] and ['a','bc'] differ.
  function hash(parts, h = 2166136261) {
    for (const s of parts) {
      for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
      h = Math.imul(h ^ 255, 16777619);
    }
    return h >>> 0;
  }
  const disabled = (el) => el.hasAttribute('disabled') || el.matches(':disabled');
  // The original without our own inserts (a reshape append/prepend puts them inside it).
  const own = (el, r) => {
    if ((r.position !== 'prepend' && r.position !== 'append') || !el.querySelector(OURS)) return el;
    const c = el.cloneNode(true);
    for (const n of c.querySelectorAll(OURS)) n.remove();
    return c;
  };
  const keyOf = (el, r, t) => {
    const src = own(el, r);
    const parts = [src.textContent.trim(), disabled(el) ? '1' : '0'];
    for (const a of el.attributes) if (a.name.startsWith('aria-')) parts.push(`${a.name}=${a.value}`);
    for (const n of t.attrs) parts.push(`${n}=${el.getAttribute(n) ?? '\u0000'}`);
    if (t.hasSlot) parts.push(src.innerHTML);
    return hash(parts, hash([r.level, r.position ?? ''], t.base)).toString(36);
  };

  const isJsUrl = (v) => {
    try {
      return new URL(v, document.baseURI).protocol === 'javascript:'; // the parser strips C0/space and tab/newline like the browser
    } catch {
      return false;
    }
  };
  // root is an element or a template's content fragment; querySelectorAll skips template content, so it is walked too.
  const sanitize = (root) => {
    for (const n of root.nodeType === 1 ? [root, ...root.querySelectorAll('*')] : root.querySelectorAll('*')) {
      if (n.localName === 'script') {
        n.remove();
        continue;
      }
      for (const a of [...n.attributes]) {
        const name = a.name.toLowerCase();
        if (name.startsWith('on') || name === 'srcdoc' || (URL_ATTRS.includes(name) && isJsUrl(a.value))) n.removeAttribute(a.name);
      }
      if (n.localName === 'template' && n.content) sanitize(n.content); // an SVG <template> has no content fragment
    }
  };
  const fill = (str, el, src) => str.replace(/\{\{(text|attr:[^}]+)\}\}/g, (_, k) => (k === 'text' ? src.textContent.trim() : (el.getAttribute(k.slice(5)) ?? '')));
  // Slot values are text or clones, never parsed HTML.
  const render = (el, r, t) => {
    const root = document.importNode(t.root, true);
    const src = own(el, r);
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.data.includes('{{')) n.data = fill(n.data, el, src);
    for (const n of [root, ...root.querySelectorAll('*')]) for (const a of n.attributes) if (a.value.includes('{{')) n.setAttribute(a.name, fill(a.value, el, src));
    for (const slot of [...root.querySelectorAll('pagefork-slot')]) {
      if (slot.hasAttribute('selector')) {
        let hit = null;
        try {
          hit = src.querySelector(slot.getAttribute('selector'));
        } catch {} // a bad slot selector gives nothing
        slot.replaceWith(...(hit ? [hit.cloneNode(true)] : []));
      } else if (slot.getAttribute('name') === 'children') slot.replaceWith(...[...src.childNodes].map((c) => c.cloneNode(true)));
      else slot.remove();
    }
    sanitize(root);
    if (r.level === 'replace') {
      for (const a of el.attributes) if (a.name.startsWith('aria-')) root.setAttribute(a.name, a.value);
      if (disabled(el)) {
        if ('disabled' in root) root.disabled = true;
        else root.setAttribute('aria-disabled', 'true');
      }
    }
    root.setAttribute(r.level === 'replace' ? REP : INS, r.name);
    return root;
  };

  const place = (el, pos) => (pos === 'before' ? el.previousElementSibling : pos === 'prepend' ? el.firstElementChild : pos === 'append' ? el.lastElementChild : el.nextElementSibling);
  const insert = (el, pos, node) => (pos === 'before' ? el.before(node) : pos === 'prepend' ? el.prepend(node) : pos === 'append' ? el.append(node) : el.after(node));
  const isHidden = (el) => el.style.getPropertyValue('display') === 'none' && el.style.getPropertyPriority('display') === 'important';
  const hideEl = (el) => {
    S.hid.add(el);
    if (!el.hasAttribute(HID)) {
      const v = el.style.getPropertyValue('display');
      const p = el.style.getPropertyPriority('display');
      el.setAttribute(HID, v === 'none' && p ? '' : v ? `${v}${p ? ` !${p}` : ''}` : '');
    }
    if (!isHidden(el)) el.style.setProperty('display', 'none', 'important'); // CSSOM: works under a strict style-src
  };
  const unhideEl = (el) => {
    const prior = el.getAttribute(HID);
    if (isHidden(el)) {
      const m = /^(.*?)\s*!(important)\s*$/.exec(prior);
      if (!prior) el.style.removeProperty('display');
      else el.style.setProperty('display', m ? m[1] : prior, m ? 'important' : '');
    }
    el.removeAttribute(HID);
  };

  // One full rescan: the wanted marks, inserts and replacements are exactly what the rules say now.
  // ponytail: one rule per element (the later rule wins); a full rescan per frame is fine to about 1000 replaced
  // instances (10 re-renders of 1000 measured at ~1.2 s), past that scan only mutated subtrees. A selector that counts
  // siblings (:last-child, :nth-*, +, ~) can stop matching once we insert a sibling: anchor it on the parent instead.
  const pass = () => {
    cancel();
    const html = document.documentElement;
    if (html && Number(html.getAttribute(RT)) > S.gen) return stop(); // a newer world took over: no more DOM writes
    if (html && !html.hasAttribute(RT)) stamp();
    const want = new Map();
    let skipped = 0;
    for (const r of [...S.saved, ...S.live]) {
      const level = r.level ?? 'restyle';
      let t = null;
      if (level !== 'restyle') {
        t = template(r.template ?? '');
        if (t.error) continue; // the rule is skipped and its originals stay untouched
      }
      let found;
      try {
        found = document.querySelectorAll(r.selector); // a bad selector (imported, edited) must not stop the others
      } catch {
        continue;
      }
      for (const el of found) {
        if (el.closest(OURS)) continue;
        if (level === 'replace' && isForm(el)) {
          skipped += 1;
          continue;
        }
        want.set(el, { ...r, level, t });
      }
    }
    for (const el of document.querySelectorAll(`[${MARK}]`)) if (!want.has(el)) el.removeAttribute(MARK);
    const kept = new Set();
    const hidden = new Set();
    for (const [el, r] of want) {
      if (el.getAttribute(MARK) !== r.name) el.setAttribute(MARK, r.name);
      if (r.level === 'restyle') continue;
      const key = keyOf(el, r, r.t);
      const pos = r.level === 'replace' ? 'after' : r.position;
      const at = place(el, pos);
      // A neighbour is this original's own node if we rendered it for it, or if we rendered it for an original that has
      // left the page (a re-render): two adjacent originals never share one insert.
      const owner = at && S.by.get(at);
      const mine = at && !kept.has(at) && at.hasAttribute(KEY) && (at.getAttribute(REP) ?? at.getAttribute(INS) ?? r.name) === r.name && (owner === el || !owner?.isConnected); // a page-stripped root marker leaves the node ours
      if (mine && at.getAttribute(KEY) === key && at.hasAttribute(r.level === 'replace' ? REP : INS)) {
        S.by.set(at, el); // adopted from a re-rendered original: it is this one's now, so a neighbour can't claim it
        kept.add(at);
      }
      else {
        const node = render(el, r, r.t);
        node.setAttribute(KEY, key);
        S.by.set(node, el);
        const focused = mine && at.contains(document.activeElement);
        if (mine) at.replaceWith(node);
        else insert(el, pos, node);
        if (focused) node.focus?.({ preventScroll: true });
        kept.add(node);
      }
      if (r.level === 'replace') {
        hideEl(el);
        hidden.add(el);
      }
    }
    for (const n of document.querySelectorAll(OURS)) if (!kept.has(n)) n.remove();
    for (const el of document.querySelectorAll(`[${HID}]`)) if (!hidden.has(el)) unhideEl(el);
    // An original the page detached is out of the document sweep above but stays ours to unhide when it comes back.
    for (const el of S.hid) {
      if (hidden.has(el)) continue;
      if (el.hasAttribute(HID)) unhideEl(el);
      S.hid.delete(el);
    }
    // Our own writes are dropped here. A record that is anything else was made by the page while we wrote (a custom
    // element reacting to the mark, say) and needs another pass; so does a mark the page stripped in that same task.
    const ours = (r) => {
      const t = r.target;
      if (r.type === 'attributes' && (r.attributeName === REP || r.attributeName === INS)) return kept.has(t) && (t.hasAttribute(REP) || t.hasAttribute(INS));
      if ((t.nodeType === 3 ? t.parentNode : t)?.closest?.(OURS)) return true;
      if (r.type === 'childList') return [...r.addedNodes, ...r.removedNodes].every((n) => n.nodeType === 1 && (n.hasAttribute(REP) || n.hasAttribute(INS)));
      if (r.type !== 'attributes') return false;
      if (r.attributeName === MARK) return t.getAttribute(MARK) === (want.get(t)?.name ?? null);
      if (r.attributeName === HID) return t.hasAttribute(HID) === hidden.has(t);
      if (r.attributeName === 'style') return hidden.has(t) && isHidden(t);
      if (r.attributeName === RT) return t === html && t.getAttribute(RT) === String(S.gen);
      return false;
    };
    const foreign = S.observer ? S.observer.takeRecords().some((r) => !ours(r)) : false;
    S.passes += 1;
    S.skipped = skipped;
    if (foreign) schedule();
    return want.size;
  };
  // At most one pass per frame; the timer covers hidden tabs, where requestAnimationFrame pauses.
  const schedule = () => {
    if (S.raf || S.timer) return;
    S.raf = requestAnimationFrame(pass);
    S.timer = setTimeout(pass, 200);
  };

  // Clicks and Enter/Space on a replacement go to its hidden original, so the page's own handlers run exactly once.
  // The keys are handled here (default prevented) because native keyboard activation of the replacement would click
  // the replacement, not the original.
  const forward = (ev) => {
    const rep = ev.target instanceof Element ? ev.target.closest(`[${REP}]`) : null;
    const orig = rep?.previousElementSibling;
    if (!orig?.hasAttribute(HID)) return;
    if (ev.type === 'keyup') return ev.key === ' ' ? ev.preventDefault() : undefined;
    if (ev.type === 'keydown' && ev.key !== 'Enter' && ev.key !== ' ') return;
    if (ev.defaultPrevented) return; // another world's runtime already handled it
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.repeat || orig.matches(':disabled') || orig.getAttribute('aria-disabled') === 'true') return;
    orig.click();
  };

  if (msg.sync) S.saved = msg.sync;
  if (msg.live) S.live.push({ id: `live:${(S.n += 1)}`, ...msg.live });
  stamp();
  if (!S.saved.length && !S.live.length) {
    pass(); // no rules left: take every mark, insert and replacement away, and go
    stop();
    return { count: 0, skipped: 0 };
  }
  if (!S.observer) {
    S.observer = new MutationObserver(schedule);
    S.observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  }
  if (!S.ls.length) {
    for (const type of ['click', 'keydown', 'keyup']) {
      S.ls.push([type, forward]);
      document.addEventListener(type, forward, true);
    }
  }
  const count = pass();
  return { count, skipped: S.skipped };
}
