// Component runtime: marks every element a rule's selector matches with data-pagefork-c="<name>" and keeps the
// marks through framework re-renders. Rules of level reshape insert the rule's template next to (or into) each
// match; level replace renders it as a new element right after the match and hides the match. Plain ES module, no
// chrome.* calls. chrome.scripting serialises this ONE function by toString into the page's isolated world, so it
// must not reference anything outside itself.
// Messages: { check: selector, templates?: [string] } -> { count, forms } | { error } | { templateError };
// { checkFingerprint: f, templates? } -> the same, counting the elements whose fingerprint is f;
// { detect: { minCount, limit } } -> { clusters: [{ id, name, count, weight, fingerprint, selector, sampleHtml, rect }] }, best first: repeated units a designer sees (rows, cards) before small parts; a group of one or two is reported only when it stands out (a filled or bordered control, a form field); transparent, off-page, hidden, loading and bare-text groups and same-box wrappers are left out (selector may be scoped to a stable ancestor, id or landmark; sampleHtml and rect are a representative member's: shown, in main, with text, in view first); Hued svg graphics (status icons) rank higher and small painted atoms inside rows are not parts.
// { inventory: { fingerprints } } -> { counts: { [ruleId]: n }, clusters: { [f]: { members, marked } } } (read only);
// { outline: { fingerprint } | { ids } | { name } | null, scroll? } -> { count } (marks a cluster's members, or the instances of the rules with those ids, with data-pagefork-o; a name needs no write);
// { captureAfter: { id } } -> { count, rect, rendered } | { count: 0 } (read only, apart from scrolling the instance into view; the design export's "after");
// { skip: id | null } holds one rule's marks, inserts and replacements out of the page for at most 10 s (runtime only: sheets, S.saved and fingerprint
// membership stay as they are), { captureBefore: true } -> { rect, original } | { lost: true } (the held-out original), { captureEnd: true } restores the scroll positions;
// { sync: [rule] } replaces the saved rules (unsaved live ones stay); { live: rule } adds an unsaved rule.
// rule = { id, name, selector | fingerprint, level?, template?, position? }. sync and live return { count, skipped }.
// A fingerprint is built from the tag, the ARIA role, the child tag shape to depth 2 and a few computed styles; never
// from text, ids, classes or data-*. Detection and matching use the same function, so they always agree.
export function pageforkComponents(msg) {
  const MARK = 'data-pagefork-c'; // on matched originals
  const REP = 'data-pagefork-r'; // root of a replacement (value: component name)
  const INS = 'data-pagefork-i'; // root of a reshape insert
  const KEY = 'data-pagefork-k'; // render key: what the node was rendered from
  const RID = 'data-pagefork-rid'; // id of the rule a replacement or insert was rendered for
  const HID = 'data-pagefork-hidden'; // on hidden originals; value: the inline display it had before
  const OUT = 'data-pagefork-o'; // on the members of a detected cluster the side panel outlines (css keyed on it is the panel's)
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

  // ---- fingerprints: one definition for detection and matching. No world state.
  const PROPS = [
    'display', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
    'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius',
    'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
    'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
    'font-size', 'font-weight', 'background-color', 'color',
  ];
  const ROLE = { button: 'button', nav: 'navigation', ul: 'list', ol: 'list', li: 'listitem', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading', main: 'main', header: 'banner', footer: 'contentinfo', img: 'img', table: 'table', form: 'form' };
  const roleOf = (el) => el.getAttribute('role')?.trim() || (el.localName === 'a' && el.hasAttribute('href') ? 'link' : Object.hasOwn(ROLE, el.localName) ? ROLE[el.localName] : '');
  // Child tags down to depth d, skipping our own inserts (a reshape prepend/append puts them inside the original).
  const shape = (el, d) => {
    if (!d) return '';
    let s = '';
    for (const c of el.children) {
      if (c.matches(OURS)) continue;
      const k = shape(c, d - 1);
      s += `${c.localName}${k ? `(${k})` : ''},`;
    }
    return s;
  };
  const tagOf = (f) => f.slice(0, f.indexOf('|'));
  // A family fingerprint holds * in the variable fields of a 24-field fingerprint (shape, paddings, borders, weight, colours); anything else compares exactly.
  const VAR = new Set([2, 4, 5, 6, 7, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23]);
  const fpParts = new Map();
  const fpIs = (f, v) => {
    if (f === v) return true;
    if (v === null || !f.includes('*')) return false;
    if (!fpParts.has(f)) fpParts.set(f, f.split('|'));
    const a = fpParts.get(f);
    const b = v.split('|');
    return a.length === 24 && b.length === 24 && a.every((x, i) => x === b[i] || (x === '*' && VAR.has(i)));
  };
  const rk = (r) => `${r.id}\u0001${r.fingerprint}`; // fingerprint membership is per rule: a new rule never inherits another's members
  // null for an element that is not visible or has no size.
  const fpRaw = (el) => {
    if (!el.checkVisibility({ visibilityProperty: true })) return null;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const cs = getComputedStyle(el);
    return [el.localName, roleOf(el), shape(el, 2), ...PROPS.map((p) => cs.getPropertyValue(p))].join('|');
  };
  // Fingerprints of els as the elements are by nature: our own marks (and the css keyed on them) and the display:none
  // on hidden originals change computed styles, so both are taken away for the read and put back. Page transitions
  // would otherwise still be running towards the styled value, so they are switched off for the read too.
  // ponytail: the page's own MutationObservers see this churn; it costs one read per pass over the unmatched
  // same-tag elements (1.6-1.8 s with 10,000 of them). Upgrade path: cache per element, re-read only mutated subtrees.
  // With weigh (detect) it also keeps each fingerprinted element's box in out.rect, taken in the same bare state, so
  // detect's size checks don't see our component css or the panel's outline.
  const readFingerprints = (els, weigh) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('*,*::before,*::after{transition:none!important;animation:none!important}');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    const marks = [...document.querySelectorAll(`[${MARK}]`)].map((e) => [e, e.getAttribute(MARK)]);
    for (const [e] of marks) e.removeAttribute(MARK);
    // detect also reads each cluster's visual weight: the panel's outline css must not add to it either
    const outs = weigh ? [...document.querySelectorAll(`[${OUT}]`)] : [];
    for (const e of outs) e.removeAttribute(OUT);
    const hid = [...document.querySelectorAll(`[${HID}]`)].map((e) => [e, e.style.getPropertyValue('display'), e.style.getPropertyPriority('display')]);
    for (const [e] of hid) {
      const prior = e.getAttribute(HID);
      const m = /^(.*?)\s*!(important)\s*$/.exec(prior);
      if (!prior) e.style.removeProperty('display');
      else e.style.setProperty('display', m ? m[1] : prior, m ? 'important' : '');
    }
    const out = new Map();
    out.info = new Map();
    out.rect = new Map();
    out.clear = new Set();
    try {
      for (const el of els) {
        const f = fpRaw(el);
        out.set(el, f);
        if (weigh && f !== null) {
          out.rect.set(el, el.getBoundingClientRect());
          if (!el.checkVisibility({ opacityProperty: true })) out.clear.add(el); // opacity is read bare too: a restyle rule may fade a member
          if (!out.info.has(f)) out.info.set(f, weigh(el));
        }
      }
    } finally {
      for (const e of outs) e.setAttribute(OUT, '');
      for (const [e, v, p] of hid) (v ? e.style.setProperty('display', v, p) : e.style.removeProperty('display'));
      for (const [e, v] of marks) e.setAttribute(MARK, v);
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== sheet);
    }
    return out;
  };
  // What the page shows now (a restyle rule may hide an element): fingerprints are read with our marks off, so this is checked after.
  const shownNow = (e) => {
    const r = e.getBoundingClientRect();
    return e.checkVisibility({ visibilityProperty: true }) && r.width > 0 && r.height > 0;
  };
  // The representative instance of a list (lower key wins, ties keep document order): shown now, then inside main
  // (only when some instance is) / not inside a landmark / inside one, then has text / only a sized img or svg / neither, then in the viewport.
  const sampleOf = (els) => {
    const MAIN = 'main,[role=main]';
    const LAND = 'nav,aside,header,footer,[role=navigation],[role=banner],[role=contentinfo],[role=complementary]';
    const anyMain = els.some((e) => e.closest(MAIN));
    const sized = (e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    let best = null;
    let bestKey = Infinity;
    for (const e of els) {
      const r = e.getBoundingClientRect();
      const a = shownNow(e) ? 0 : 1;
      const b = anyMain && e.closest(MAIN) ? 0 : e.closest(LAND) ? 2 : 1;
      const c = /[^\s\u200b-\u200d\u2060]/.test(e.textContent) ? 0 : [...e.querySelectorAll('img,svg')].some(sized) ? 1 : 2;
      const d = r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight ? 0 : 1;
      const key = a * 1000 + b * 100 + c * 10 + d;
      if (key < bestKey) [best, bestKey] = [e, key];
      if (key === 0) break;
    }
    return best;
  };
  const withTag = (tag) => [...document.getElementsByTagName(tag)].filter((e) => !e.closest(OURS));
  const byFingerprint = (f) => {
    const read = readFingerprints(withTag(tagOf(f)).filter((e) => !e.hasAttribute(HID))); // a hidden original belongs to its replacement's rule
    return [...read].filter(([e, v]) => fpIs(f, v) && shownNow(e)).map(([e]) => e);
  };
  // Takes back the records our own churn queued, unless the page made one as well (then a pass is due).
  const settleChurn = () => {
    const S = globalThis.__pageforkComponents;
    const recs = S?.observer?.takeRecords() ?? [];
    const page = recs.some((r) => !(r.type === 'attributes' && (r.attributeName === MARK || r.attributeName === OUT || (r.attributeName === 'style' && r.target.hasAttribute(HID)))));
    if (page) S.schedule?.();
  };

  if (msg.detect !== undefined) {
    const { minCount = 1, limit = 30 } = msg.detect;
    if (!document.body) return { clusters: [] };
    // Elements inside an <svg> are never members (the <svg> itself may be).
    const els = [...document.body.querySelectorAll('*')].filter((e) => !e.closest(OURS) && !e.closest(`[${HID}]`) && !e.parentElement?.closest('svg'));
    // Visual weight: one point each for a background, a border, a radius, a shadow, an outline and own text.
    const weigh = (el) => {
      const cs = getComputedStyle(el);
      const sides = ['top', 'right', 'bottom', 'left'];
      const bg = cs.backgroundColor;
      let weight = 0;
      if ((bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') || cs.backgroundImage !== 'none') weight += 1;
      if (sides.some((s) => parseFloat(cs.getPropertyValue(`border-${s}-width`)) > 0 && !/^(none|hidden)$/.test(cs.getPropertyValue(`border-${s}-style`)))) weight += 1;
      if (['top-left', 'top-right', 'bottom-right', 'bottom-left'].some((c) => parseFloat(cs.getPropertyValue(`border-${c}-radius`)) > 0)) weight += 1;
      if (cs.boxShadow !== 'none') weight += 1;
      if (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) weight += 1;
      if ([...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) weight += 1;
      const interactive = el.matches('a[href],button,input,select,textarea,summary,[contenteditable]:not([contenteditable="false"]),[tabindex]:not([tabindex^="-"])');
      return { weight, interactive };
    };
    const read = readFingerprints(els, weigh);
    // Fingerprints are read with our marks off; what the page shows now (a restyle rule may hide a member) decides what is reported.
    for (const [e, f] of read) {
      if (f !== null && !shownNow(e)) read.set(e, null);
    }
    // A class token worth naming or selecting by: not generated by a css-in-js library or a bundler.
    const stableToken = (t) => {
      if (t.length < 3 || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(t)) return false;
      if (/^(css|sc|jsx|emotion|styled|svelte|astro|tw)-/i.test(t) || /^[a-z]{1,2}-[a-z0-9]{4,}$/i.test(t)) return false;
      if ((t.match(/\d/g) ?? []).length * 2 >= t.length) return false;
      if (t.split(/[-_]/).some((p) => p.length >= 5 && (p.match(/[A-Za-z]\d|\d[A-Za-z]/g) ?? []).length >= 2)) return false;
      if (/^[A-Za-z]{5,8}$/.test(t) && (t.slice(1).match(/[A-Z]/g) ?? []).length >= 2) return false;
      return true;
    };
    const groups = new Map();
    for (const [e, f] of read) {
      if (f === null) continue;
      if (!groups.has(f)) groups.set(f, []);
      groups.get(f).push(e);
    }
    let canvas = null;
    const parse = (c) => {
      const m = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(c);
      if (m) return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
      const am = /\s*\/\s*([^\s)]+)\s*\)$/.exec(c);
      const a = !am ? 1 : am[1] === 'none' ? 0 : am[1].endsWith('%') ? parseFloat(am[1]) / 100 : parseFloat(am[1]);
      canvas ??= new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = '#000';
      canvas.fillStyle = am ? `${c.slice(0, am.index)})` : c;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data;
      return [r, g, b, Number.isFinite(a) ? a : 1];
    };
    const hued = (c) => {
      const [r, g, b, a] = parse(c);
      return a > 0.5 && Math.max(r, g, b) - Math.min(r, g, b) >= 60;
    };
    // Families: groups that differ only in variable fields (colour, weight, border, padding, optional children) are one
    // cluster when their members share a stable class, or (no class) differ only in colour; the fingerprint holds * where they differ.
    // It is accepted only when exact: no other shown element matches it, so detect's count is what set_component marks.
    {
      const lists = new Map();
      for (const f of groups.keys()) {
        const p = f.split('|');
        if (p.length !== 24) continue;
        const key = p.map((x, i) => (VAR.has(i) ? '' : x)).join('|');
        if (!lists.has(key)) lists.set(key, []);
        lists.get(key).push(f);
      }
      let skipped = null; // shown elements detect does not read (inside an <svg>), per tag
      const unread = (tag) => {
        skipped ??= new Map();
        if (!skipped.has(tag)) {
          const rest = withTag(tag).filter((e) => !read.has(e) && !e.hasAttribute(HID));
          skipped.set(tag, [...readFingerprints(rest)].filter(([e, v]) => v !== null && shownNow(e)).map(([, v]) => v));
        }
        return skipped.get(tag);
      };
      for (const fs of lists.values()) {
        if (fs.length < 2) continue;
        const up = new Map(fs.map((f) => [f, f]));
        const find = (f) => {
          let r = f;
          while (up.get(r) !== r) r = up.get(r);
          for (let x = f; x !== r; ) { // path compression: 10,000 chained fills must not cost n^2
            const next = up.get(x);
            up.set(x, r);
            x = next;
          }
          return r;
        };
        const link = (a, b) => up.set(find(a), find(b));
        const byClass = new Map();
        const byColour = new Map();
        for (const f of fs) {
          let cls = null;
          for (const e of groups.get(f)) {
            const own = new Set([...e.classList].filter((t) => stableToken(t.split('__')[0]) && !/^(is-|has-)|--/.test(t)));
            cls = cls ? new Set([...cls].filter((t) => own.has(t))) : own;
            if (!cls.size) break;
          }
          const hk = tagOf(f) === 'svg' ? `|${hued(f.split('|').at(-1))}` : ''; // red and green graphics are a family; grey ones of the same classes are another
          for (const t0 of cls) {
            const t = t0 + hk;
            byClass.has(t) ? link(byClass.get(t), f) : byClass.set(t, f);
          }
          if (!cls.size) {
            const k = f.split('|').map((x, i) => (i === 22 || i === 23 ? '' : x)).join('|');
            byColour.has(k) ? link(byColour.get(k), f) : byColour.set(k, f);
          }
        }
        const comps = new Map();
        for (const f of fs) {
          const r = find(f);
          if (!comps.has(r)) comps.set(r, []);
          comps.get(r).push(f);
        }
        for (const fam of comps.values()) {
          if (fam.length < 2) continue;
          const parts = fam.map((f) => f.split('|'));
          const pat = parts[0].map((x, i) => (parts.every((p) => p[i] === x) ? x : '*')).join('|');
          if (fs.some((f) => !fam.includes(f) && fpIs(pat, f))) continue;
          if (unread(tagOf(pat)).some((v) => fpIs(pat, v))) continue;
          const union = new Set(fam.flatMap((f) => groups.get(f)));
          read.info.set(pat, { weight: Math.max(...fam.map((f) => read.info.get(f).weight)), interactive: fam.some((f) => read.info.get(f).interactive) });
          for (const f of fam) groups.delete(f);
          groups.set(pat, [...read.keys()].filter((e) => union.has(e)));
        }
      }
    }
    settleChurn();
    // What is reported, best first. A group is left out when most members are 2px or less on a side (screen-reader
    // text), when a member is a loading placeholder, or when it is bare text. Kept: weight, interactive, a role, or a
    // list unit (members sharing a parent, structure inside, median area of 400px² or more).
    const SKELETON = /skeleton|shimmer|placeholder|loading/i;
    // A strong fill: opaque and saturated, or far from the page background. rgb() is parsed exactly; other colour
    // syntaxes (oklch, lab, color()) take alpha from their "/ a" part and their 8-bit rgb from a canvas with that part
    // removed, so the readback is opaque (no premultiplied alpha) and needs no newer css than the colour itself.
    let page = null;
    const strong = (bg) => {
      const [r, g, b, a] = parse(bg);
      if (!(a > 0.5)) return false;
      if (!page) {
        const p = parse(getComputedStyle(document.body).backgroundColor);
        page = p[3] === 0 ? [255, 255, 255] : p;
      }
      const lum = (x, y, z) => (0.2126 * x + 0.7152 * y + 0.0722 * z) / 255;
      return Math.max(r, g, b) - Math.min(r, g, b) >= 60 || Math.abs(lum(r, g, b) - lum(...page)) >= 0.5;
    };
    // background-color is the second field from the end: a literal | in the tag, role or child tags shifts the fields before it
    const info = new Map();
    for (const [f, m] of groups) {
      if (m.length < minCount) continue;
      const { weight, interactive } = read.info.get(f);
      const rects = m.map((e) => read.rect.get(e));
      if (rects.filter((r) => r.width <= 2 || r.height <= 2).length * 2 > m.length) continue;
      if (rects.filter((r) => r.right + scrollX <= 0 || r.bottom + scrollY <= 0).length * 2 > m.length) continue; // off the page (skip links)
      if (m.filter((e) => read.clear.has(e)).length * 2 > m.length) continue; // transparent
      // a class token names a placeholder (skeleton, MuiSkeleton-text); a utility variant (placeholder:text-gray) does not
      if (m.some((e) => [...e.classList].some((t) => !t.includes(':') && SKELETON.test(t)) || e.closest('[aria-busy="true"]'))) continue;
      const role = roleOf(m[0]);
      const kids = [...m[0].querySelectorAll('*')].filter((e) => !e.closest(OURS)).length;
      const shared = new Map();
      for (const e of m) shared.set(e.parentElement, (shared.get(e.parentElement) ?? 0) + 1);
      const areas = rects.map((r) => r.width * r.height).sort((x, y) => x - y);
      const mid = areas.length >> 1;
      const area = areas.length % 2 ? areas[mid] : (areas[mid - 1] + areas[mid]) / 2; // the median, not the upper middle
      const unit = [...shared.values()].some((n) => n >= 2) && kids >= 2 && area >= 400;
      if (!(weight > 0 || interactive || role || unit)) continue;
      if (weight <= 1 && !kids && !interactive && !role && !m[0].classList.length) continue;
      // Fewer than 3 must stand out: a painted control (filled or bordered and clickable) or a form field.
      const field = m[0].matches('input:not([type=hidden]):not([type=checkbox]):not([type=radio]),select,textarea');
      if (m.length < 3 && !((interactive && weight >= 2) || field)) continue;
      info.set(f, { m, weight, interactive, unit, area, field, hued: tagOf(f) === 'svg' && hued(read.get(m[0]).split('|').at(-1)), primary: interactive && strong(read.get(m[0]).split('|').at(-2)) });
    }
    // Wrappers: when every member of W holds a member of P, in equal numbers, and W's first member has P's box or
    // reaches it through only-children, one of the pair is reported (the inner one when it carries more, else the
    // outer). Any other 1:1 containment in the nearest reported cluster of equal size makes P a part of it, which ranks lower.
    const owner = new Map();
    for (const [f, v] of info) for (const e of v.m) owner.set(e, f);
    const sameBox = (a, b) => {
      const x = read.rect.get(a);
      const y = read.rect.get(b);
      return Math.abs(x.x - y.x) <= 1 && Math.abs(x.y - y.y) <= 1 && Math.abs(x.width - y.width) <= 1 && Math.abs(x.height - y.height) <= 1;
    };
    const onlyChild = (from, to) => {
      for (let x = from; x; ) {
        if (x === to) return true;
        const kids = [...x.children].filter((c) => !c.matches(OURS));
        x = kids.length === 1 ? kids[0] : null;
      }
      return false;
    };
    // The clusters, other than f, with as many members as p that have a member above p's first member.
    const holders = (f, p) => {
      const gs = new Set();
      for (let a = p.m[0].parentElement; a && a !== document.body; a = a.parentElement) {
        const g = owner.get(a);
        if (g !== undefined && g !== f && info.get(g).m.length === p.m.length) gs.add(g);
      }
      return gs;
    };
    // Every member of outer holds a member of p, no member twice; with tight, at p's box or through only-children.
    const nested = (outer, p, tight) => {
      const used = new Set();
      for (const w of outer.m) {
        const hit = p.m.find((e) => !used.has(e) && e !== w && w.contains(e) && (!tight || sameBox(w, e) || onlyChild(w, e)));
        if (!hit) return false;
        used.add(hit);
      }
      return true;
    };
    const dropped = new Set();
    for (const [f, p] of info) {
      for (const g of holders(f, p)) {
        const outer = info.get(g);
        if (nested(outer, p, true)) dropped.add(p.weight > outer.weight || (p.weight === outer.weight && p.interactive && !outer.interactive) ? g : f);
      }
    }
    // ponytail: pairing and demotion look only at clusters of equal count above a part's first member, so nested wrappers
    // of one kind (a wrapper inside a wrapper) or a demotion behind a discarded wrapper can be misjudged. Upgrade path:
    // match members one to one across every ancestor cluster.
    const partOf = new Set();
    for (const [f, p] of info) {
      const [g] = holders(f, p); // the nearest cluster of the same size; a discarded one demotes nothing
      // a small painted atom (weight 2+ or a hued graphic, under a quarter of its holder) in a big unit is its own component
      if (g !== undefined && !dropped.has(g) && ((p.weight < 2 && !p.hued) || p.area * 4 >= info.get(g).area) && nested(info.get(g), p, false)) partOf.add(f);
    }
    const score = (f, v) => v.weight + (v.unit ? 2 : 0) + Math.max(0, Math.min(4, Math.log10(Math.max(1, v.area)) - 1.5)) + Math.min(1.5, Math.log10(v.m.length)) - (partOf.has(f) ? 1.5 : 0) + (v.primary ? 2 : 0) + (v.field ? 1.5 : 0) + (v.hued ? 3 : 0) - (v.m.length < 3 && !v.primary && !v.field ? 2 : 0);
    const big = [...info]
      .filter(([f]) => !dropped.has(f))
      .map(([f, v]) => [f, v.m, score(f, v)])
      .sort((a, b) => b[2] - a[2] || b[1].length - a[1].length)
      .slice(0, limit);
    const taken = new Set();
    const hits = new Map(); // querySelectorAll by selector for this detect: scope strings recur across clusters
    const exact = (sel, members) => {
      let hit;
      try {
        if (!hits.has(sel)) hits.set(sel, [...document.querySelectorAll(sel)]);
        hit = hits.get(sel); // unfiltered: a selector that also reaches our replacements or hidden originals is not exact
      } catch {
        return false;
      }
      return hit.length === members.length && hit.every((e) => members.includes(e));
    };
    // `<scope> <tag.class>` or `<scope> <tag>`: the scope is the nearest common ancestor of the members or one of its
    // ancestors (the common ancestor and up to 6 above it, nearest first) with a stable id, a stable class token or a landmark tag. A candidate is dropped
    // for good once an ancestor holds a non-member of it (every scope above holds it too). Existing exact tries come first.
    // ponytail: worst case about +0.5 s at limit 100 on pages of 9k elements; cache scope candidates per ancestor to lift it.
    const scoped = (members, classes, tag) => {
      let a = members[0].parentElement;
      while (a && !members.every((m) => a.contains(m))) a = a.parentElement;
      let cands = [...classes, tag];
      for (let i = 0; a && i <= 6 && cands.length; i++, a = a.parentElement) {
        cands = cands.filter((c) => {
          try {
            return a.querySelectorAll(c).length === members.length;
          } catch {
            return false;
          }
        });
        const scopes = [
          ...(a.id && stableToken(a.id) ? [`#${CSS.escape(a.id)}`] : []),
          ...[...a.classList].filter(stableToken).map((t) => `.${CSS.escape(t)}`),
          ...(['main', 'nav', 'aside'].includes(a.localName) ? [a.localName] : []),
          ...(a.getAttribute('role') === 'main' ? ['[role="main"]'] : []),
        ];
        for (const sc of scopes) for (const c of cands) if (exact(`${sc} ${c}`, members)) return `${sc} ${c}`;
      }
      return null;
    };
    const upper = (w) => w.charAt(0).toUpperCase() + w.slice(1);
    const words = (t) => t.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean);
    const pascal = (ws) => ws.map((w) => upper(w.toLowerCase())).join('');
    // Utility and state classes (Tailwind-like, layout helpers, modifiers) say nothing about what a component is.
    const UTILITY = /[:[\]/!.]|^-?(text|bg|p[xytrbl]?|m[xytrbl]?|w|h|min|max|size|flex|grid|inline|block|hidden|rounded|shadow|border|font|leading|tracking|items|justify|content|self|place|gap|space|cursor|transition|duration|ease|whitespace|truncate|overflow|relative|absolute|fixed|sticky|static|top|left|right|bottom|inset|z|opacity|outline|ring|line-clamp|aspect|object|shrink|grow|basis|order|col|row|underline|uppercase|lowercase|capitalize|italic|select|pointer|sr|not|group|peer|wrap|break|align|list|d|float|clearfix|transform)(-|$)|^(is-|has-)|--|^(tabular|lining|oldstyle|proportional|normal)-nums|^slashed-zero|^(diagonal|stacked)-fractions|^ordinal$/i;
    // A class token as a name: a bundler's hash is cut (name__hash, prc-Block-Part-7fP-n, lAb7VG_root), a library prefix
    // dropped, and a part named after its block kept as the part (Timeline-TimelineBadge -> TimelineBadge).
    const fromToken = (t) => {
      let segs = t.split('__')[0].replace(/^(Mui|Kui|Joy)(?=[A-Z])/, '').split(/[-_]/).filter(Boolean);
      while (segs.length && (/\d/.test(segs[0]) || segs[0].length <= 2)) segs.shift();
      while (segs.length > 1 && /^[A-Za-z]{4,8}$/.test(segs[0]) && (segs[0].slice(1).match(/[A-Z]/g) ?? []).length >= 2 && /[a-z]/.test(segs[0].slice(1))) segs.shift(); // a mixed-case hash (aBcDeF), not an acronym (HTTP)
      if (segs.length > 1 && /^(Mui|Kui|Joy)$/.test(segs[0])) segs.shift();
      const cut = segs.findIndex((w) => /\d/.test(w));
      if (cut >= 0) segs = segs.slice(0, cut);
      if (segs.length > 1 && /^(prc|components)$/i.test(segs[0])) segs.shift();
      if (segs.length > 1 && segs[1].startsWith(segs[0])) segs.shift();
      if (segs.at(-1) === 'root') segs.pop();
      return pascal(segs.flatMap(words));
    };
    const TAGS = { a: 'Link', li: 'ListItem', tr: 'Row', td: 'Cell', th: 'HeaderCell', img: 'Image', p: 'Paragraph', span: 'Text', div: 'Box', ul: 'List', ol: 'List', button: 'Button', svg: 'Icon', pre: 'CodeBlock', textarea: 'TextArea', h1: 'Heading', h2: 'Heading', h3: 'Heading', h4: 'Heading', h5: 'Heading', h6: 'Heading' };
    // The name a designer would use: a shared data-* component name, else a shared stable class, else the role or the tag.
    const nameOf = (first, members, v) => {
      for (const a of ['data-component', 'data-testid', 'data-test-id', 'data-qa', 'data-agent-content']) {
        const v = first.getAttribute(a);
        if (!v || !members.every((m) => m.getAttribute(a) === v)) continue;
        const n = pascal(words(v.split(/[/:]/).filter(Boolean).at(-1) ?? '').filter((w) => !/\d/.test(w)));
        if (n) return n;
      }
      // an element styled mostly by utility classes (Tailwind) has no component class to name it by
      const all = [...first.classList];
      const utilityStyled = all.length >= 5 && all.filter((t) => UTILITY.test(t) || /^[a-z]+(-[a-z0-9]+){1,2}$/.test(t)).length * 3 >= all.length * 2;
      const shared = utilityStyled ? [] : all.filter((t) => members.every((m) => m.classList.contains(t)) && stableToken(t.split('__')[0]) && !UTILITY.test(t)); // name__hash: the hash is cut, so only the name must be stable
      for (const t of [...shared.filter((c) => c.endsWith('-root')).slice(-1), ...shared]) {
        const n = fromToken(t);
        if (n) return n;
      }
      if (v.field) return /search/i.test(`${first.getAttribute('type')} ${first.getAttribute('aria-label')} ${first.getAttribute('placeholder')}`) ? 'SearchField' : first.localName === 'select' ? 'Select' : 'TextField';
      // a filled or bordered clickable thing is a button whatever its tag (our own inserts don't count)
      if (v.interactive && v.weight >= 2 && /^(a|div|span)$/.test(first.localName) && [...first.querySelectorAll('*')].filter((e) => !e.closest(OURS)).length <= 4) return 'Button';
      const role = first.getAttribute('role')?.trim();
      return role ? pascal(words(role)) : TAGS[first.localName] ?? pascal(words(first.localName));
    };
    const clusters = big.map(([f, members]) => {
      const first = members[0];
      const common = [...first.classList].filter((t) => stableToken(t) && members.every((m) => m.classList.contains(t)));
      const pick = common.findLast((t) => t.endsWith('-root')) ?? common.reduce((best, t) => (t.length > (best?.length ?? 0) ? t : best), undefined);
      const role = roleOf(first);
      const base = (nameOf(first, members, info.get(f)) || (role ? upper(role) : upper(first.localName))).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 36) || 'Component';
      // -2, -3 for a repeat; a base cut to fit its suffix can meet another name, so the first free one is taken
      let n = 1;
      let name = base;
      while (taken.has(name)) name = `${base.slice(0, 36 - String(++n).length - 1)}-${n}`;
      taken.add(name);
      // A tag path (tag names only, never classes or ids) that matches the members and nothing else, if there is one.
      const explicit = first.getAttribute('role')?.trim();
      const last = [first.localName, ...(explicit ? [`${first.localName}[role="${explicit.replace(/["\\]/g, '\\$&')}"]`] : [])];
      const path = [first.parentElement, first.parentElement?.parentElement].map((e) => e?.localName);
      const byClass = [...(pick ? [pick] : []), ...common.filter((t) => t !== pick)].map((t) => `${first.localName}.${CSS.escape(t)}`);
      const tries = [...byClass, ...last, ...last.map((l) => `${path[0]}>${l}`), ...last.map((l) => `${path[1]}>${path[0]}>${l}`)].filter((s) => !s.startsWith('undefined') && !s.includes('>undefined'));
      const sample = sampleOf(members);
      const rect = sample.getBoundingClientRect();
      return {
        id: hash([f]).toString(36),
        name,
        count: members.length,
        weight: read.info.get(f).weight,
        fingerprint: f,
        selector: tries.find((s) => exact(s, members)) ?? scoped(members, byClass, first.localName),
        sampleHtml: sample.outerHTML.slice(0, 2000),
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      };
    });
    return { clusters };
  }

  if (msg.checkFingerprint !== undefined) {
    for (const t of msg.templates ?? []) {
      const p = parseTemplate(t);
      if (p.error) return { templateError: p.error };
    }
    const found = byFingerprint(msg.checkFingerprint);
    let forms = 0;
    for (const el of found) if (isForm(el)) forms += 1;
    return { count: found.length, forms };
  }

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

  // Side panel reads. Both go before the world state below, so neither creates it, a pass or an observer.
  if (msg.inventory !== undefined) {
    const out = {};
    const tags = new Map();
    for (const f of msg.inventory.fingerprints ?? []) tags.set(tagOf(f), [...(tags.get(tagOf(f)) ?? []), f]);
    for (const [tag, fs] of tags) {
      const cands = withTag(tag).filter((e) => !e.hasAttribute(HID));
      const had = new Map(cands.map((e) => [e, e.hasAttribute(MARK)]));
      const read = readFingerprints(cands);
      for (const f of fs) {
        const members = [...read].filter(([e, v]) => fpIs(f, v) && shownNow(e)).map(([e]) => e);
        out[f] = { members: members.length, marked: members.filter((e) => had.get(e)).length };
      }
    }
    settleChurn();
    return { counts: globalThis.__pageforkComponents?.counts ?? {}, clusters: out };
  }

  // The instances of exactly these rules (a name can be shared by rules of other sets): their replacements, and the
  // originals of restyle/reshape rules that are not hidden.
  const ruleInstances = (ids, owner) => [...document.querySelectorAll(`[${REP}][${RID}],[${MARK}]:not([${HID}])`)].filter((e) => (e.hasAttribute(REP) ? ids.has(e.getAttribute(RID)) : ids.has(String(owner?.get(e)))));
  if (msg.outline !== undefined) {
    const o = msg.outline;
    const G = globalThis.__pageforkComponents;
    if (G) G.outlineIds = Array.isArray(o?.ids) ? new Set(o.ids.map(String)) : null; // kept on nodes later passes render
    for (const e of document.querySelectorAll(`[${OUT}]`)) e.removeAttribute(OUT);
    let count = 0;
    let first = null;
    if (o?.fingerprint !== undefined) {
      const found = byFingerprint(o.fingerprint);
      for (const e of found) e.setAttribute(OUT, '');
      count = found.length;
      first = found[0] ?? null;
    } else if (Array.isArray(o?.ids)) {
      const found = ruleInstances(new Set(o.ids.map(String)), globalThis.__pageforkComponents?.owner);
      for (const e of found) e.setAttribute(OUT, '');
      count = found.length;
      first = found.find(shownNow) ?? found[0] ?? null;
    } else if (o && /^[A-Za-z0-9_-]{1,40}$/.test(o.name ?? '')) {
      // The replacement, or the original of a restyle/reshape; a hidden original is not what the page shows.
      const found = [...document.querySelectorAll(`[${REP}="${o.name}"],[${MARK}="${o.name}"]:not([${HID}])`)];
      count = found.length;
      first = found.find(shownNow) ?? found[0] ?? null;
    }
    settleChurn();
    if (msg.scroll && first) first.scrollIntoView({ block: 'center' });
    return { count };
  }

  // ---- design export captures. State lives on __pageforkCapture, never on __pageforkComponents, which stop() can delete.
  const clean = (n) => {
    for (const x of [n, ...n.querySelectorAll('*')]) {
      for (const a of [...x.attributes]) if (a.name.startsWith('data-pagefork-')) x.removeAttribute(a.name);
      if (x.getAttribute('style') === '') x.removeAttribute('style');
    }
    return n;
  };
  // Cut to 20000 UTF-16 units without splitting a surrogate pair.
  const cut = (h) => {
    if (h.length <= 20000) return h;
    const last = h.charCodeAt(19999);
    return h.slice(0, last >= 0xd800 && last <= 0xdbff ? 19999 : 20000);
  };
  const docRect = (els) => {
    const rs = els.map((e) => e.getBoundingClientRect());
    const x = Math.min(...rs.map((r) => r.left));
    const y = Math.min(...rs.map((r) => r.top));
    return { x: x + scrollX, y: y + scrollY, width: Math.max(...rs.map((r) => r.right)) - x, height: Math.max(...rs.map((r) => r.bottom)) - y };
  };
  // Scroll positions are recorded once, before the first scroll, for the window and every ancestor of the instance.
  // Visible means inside the window and inside the padding box of every ancestor that clips (overflow other than visible).
  const clipped = (e) => {
    const r = e.getBoundingClientRect();
    if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) return true;
    for (let a = e.parentElement; a; a = a.parentElement) {
      const st = getComputedStyle(a);
      if (st.overflowX === 'visible' && st.overflowY === 'visible') continue;
      const b = a.getBoundingClientRect();
      const l = b.left + a.clientLeft;
      const t = b.top + a.clientTop;
      if (r.left < l || r.top < t || r.right > l + a.clientWidth || r.bottom > t + a.clientHeight) return true;
    }
    return false;
  };
  const reveal = (C, els) => {
    if (!els.some(clipped)) return;
    if (!C.scroll) {
      C.scroll = [[null, scrollX, scrollY]];
      for (let a = els[0].parentElement; a; a = a.parentElement) C.scroll.push([a, a.scrollLeft, a.scrollTop]);
    }
    els[0].scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  };
  if (msg.captureAfter !== undefined) {
    const G = globalThis.__pageforkComponents;
    const id = String(msg.captureAfter.id);
    const count = G?.counts?.[id] ?? 0;
    if (!count) return { count: 0 };
    const C = (globalThis.__pageforkCapture ??= { orig: null, scroll: null });
    const found = ruleInstances(new Set([id]), G.owner);
    const inst = sampleOf(found);
    if (!inst) return { count: 0 };
    const orig = inst.hasAttribute(REP) ? inst.previousElementSibling : inst;
    let node = null;
    if (inst.hasAttribute(REP)) node = inst;
    else {
      const ins = [...document.querySelectorAll(`[${INS}][${RID}="${CSS.escape(id)}"]`)];
      node = ins.find((n) => G.by.get(n) === orig) ?? ins[0] ?? null;
    }
    C.orig = orig;
    const els = inst.hasAttribute(REP) ? [inst] : node ? [orig, node] : [orig];
    reveal(C, els);
    return { count, rect: docRect(els), view: { x: scrollX, y: scrollY, dpr: devicePixelRatio }, rendered: node ? clean(node.cloneNode(true)).outerHTML : null };
  }
  if (msg.captureBefore !== undefined) {
    const C = globalThis.__pageforkCapture;
    const orig = C?.orig;
    if (!orig?.isConnected) return { lost: true };
    reveal(C, [orig]);
    const c = orig.cloneNode(true);
    for (const n of c.querySelectorAll(`[${REP}],[${INS}]`)) n.remove();
    for (const x of [c, ...c.querySelectorAll('*')]) {
      for (const a of [...x.attributes]) if (a.name.startsWith('data-pagefork-')) x.removeAttribute(a.name);
      if (x.getAttribute('style') === '') x.removeAttribute('style');
    }
    return { rect: docRect([orig]), view: { x: scrollX, y: scrollY, dpr: devicePixelRatio }, original: cut(c.outerHTML) };
  }
  if (msg.captureEnd !== undefined) {
    const C = globalThis.__pageforkCapture;
    for (const [el, x, y] of C?.scroll ?? []) (el ?? window).scrollTo({ left: x, top: y, behavior: 'instant' });
    delete globalThis.__pageforkCapture;
    return { ok: true };
  }

  const S = (globalThis.__pageforkComponents ??= { saved: [], live: [], n: 0, observer: null, raf: 0, timer: 0, passes: 0, gen: 0, tpl: new Map(), ls: [], skipped: 0, by: new WeakMap(), hid: new Set(), fpm: new Map(), fpKey: '', skip: null, skipUntil: 0, skipTimer: 0, schedule: null, counts: {}, owner: new WeakMap() });
  S.gen = performance.timeOrigin + performance.now();
  const stamp = () => document.documentElement?.setAttribute(RT, String(S.gen));

  const cancel = () => {
    if (S.raf) cancelAnimationFrame(S.raf);
    if (S.timer) clearTimeout(S.timer);
    S.raf = S.timer = 0;
  };
  const stop = () => {
    cancel();
    clearTimeout(S.skipTimer);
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
    if (r.id !== undefined) root.setAttribute(RID, r.id);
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
    if (S.stash?.length && (S.skip === null || Date.now() >= S.skipUntil)) {
      for (const { n, parent, next } of S.stash.reverse()) if (parent.isConnected && !n.isConnected) parent.insertBefore(n, next?.parentNode === parent ? next : null);
      S.stash = null;
    }
    // One rule can be held out (the export's Before): runtime only, so S.saved, the sheets and S.fpm stay as they are.
    const rules = [...S.saved, ...S.live].filter((r) => r.id !== S.skip || Date.now() >= S.skipUntil);
    // Fingerprint rules: elements that matched before stay matched without a read; only new or re-rendered ones are read.
    // ponytail: membership is sticky, so an element whose real style changes (hover, focus, an animation) stays matched
    // until it is replaced, and the page cannot flash a replaced original back. Upgrade path: re-read on class/style mutations.
    const heldBack = [];
    let unmatched = 0;
    const fpRules = rules.filter((r) => r.fingerprint !== undefined);
    const fps = [...new Set(fpRules.map(rk))];
    const fpOf = new Map(fpRules.map((r) => [rk(r), r.fingerprint]));
    const fpFound = new Map(fps.map((k) => [k, []]));
    if (fps.length) {
      const tags = new Set(fpRules.map((r) => tagOf(r.fingerprint)));
      const cands = [...tags].flatMap(withTag);
      const known = (el) => fps.some((f) => S.fpm.get(f)?.has(el));
      // An original hidden by another rule is that rule's: it is not taken over unless this fingerprint's own rule holds it
      // (known, or paired with a replacement of that rule's name, as after a newer world took over).
      const ids = new Set(fpRules.map((r) => String(r.id)));
      const theirs = (el) => el.hasAttribute(HID) && !known(el) && !ids.has(el.nextElementSibling?.getAttribute(RID));
      for (const el of cands) if (theirs(el)) heldBack.push(el);
      const fresh = cands.filter((el) => !known(el) && !theirs(el));
      if (fresh.length) {
        for (const [el, v] of readFingerprints(fresh)) {
          const keys = v === null || (!el.hasAttribute(HID) && !shownNow(el)) ? [] : fps.filter((k) => fpIs(fpOf.get(k), v));
          if (!keys.length) {
            unmatched += 1;
            continue;
          }
          for (const k of keys) {
            if (!S.fpm.has(k)) S.fpm.set(k, new WeakSet());
            S.fpm.get(k).add(el);
          }
        }
      }
      for (const el of cands) for (const k of fps) if (el.localName === tagOf(fpOf.get(k)) && S.fpm.get(k)?.has(el)) fpFound.get(k).push(el);
    }
    for (const r of rules) {
      const level = r.level ?? 'restyle';
      let t = null;
      if (level !== 'restyle') {
        t = template(r.template ?? '');
        if (t.error) continue; // the rule is skipped and its originals stay untouched
      }
      let found;
      try {
        found = r.fingerprint !== undefined ? fpFound.get(rk(r)) : document.querySelectorAll(r.selector); // a bad selector (imported, edited) must not stop the others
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
    S.counts = {};
    for (const r of want.values()) S.counts[r.id] = (S.counts[r.id] ?? 0) + 1;
    for (const [el, r] of want) (S.owner ??= new WeakMap()).set(el, r.id); // which rule an original belongs to, for the panel's outline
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
    let removed = false;
    for (const n of document.querySelectorAll(OURS)) if (!kept.has(n)) {
      // The held rule's own nodes are set aside whole, not thrown away: they go back in place when the hold ends, state and all.
      if (S.skip !== null && n.getAttribute(RID) === S.skip && n.parentNode) (S.stash ??= []).push({ n, parent: n.parentNode, next: n.nextSibling });
      n.remove();
      removed = true;
    }
    for (const el of document.querySelectorAll(`[${HID}]`)) if (!hidden.has(el)) unhideEl(el);
    let outOn = null;
    if (S.outlineIds) {
      const on = (outOn = new Set(ruleInstances(S.outlineIds, S.owner)));
      for (const e of document.querySelectorAll(`[${OUT}]`)) if (!on.has(e)) e.removeAttribute(OUT);
      for (const e of on) if (!e.hasAttribute(OUT)) e.setAttribute(OUT, '');
    }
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
      if (r.attributeName === OUT) return Boolean(outOn) && t.hasAttribute(OUT) === outOn.has(t);
      if (r.attributeName === MARK) return t.getAttribute(MARK) === (want.get(t)?.name ?? null);
      if (r.attributeName === HID) return t.hasAttribute(HID) === hidden.has(t);
      if (r.attributeName === 'style') return hidden.has(t) && isHidden(t);
      if (r.attributeName === RT) return t === html && t.getAttribute(RT) === String(S.gen);
      return false;
    };
    // A fresh element read while a stale replacement sat beside it (a :last-child rule, say) may have been misread, and one
    // held back for another rule's hiding may have been released above: read them once more. Bounded: the next pass has neither.
    const again = (removed && unmatched > 0) || heldBack.some((e) => !e.hasAttribute(HID));
    const foreign = S.observer ? S.observer.takeRecords().some((r) => !ours(r)) : false;
    S.passes += 1;
    S.skipped = skipped;
    if (foreign || again) schedule();
    return want.size;
  };
  // At most one pass per frame; the timer covers hidden tabs, where requestAnimationFrame pauses.
  const schedule = () => {
    if (S.raf || S.timer) return;
    S.raf = requestAnimationFrame(pass);
    S.timer = setTimeout(pass, 200);
  };

  S.schedule = schedule;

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

  if (msg.skip !== undefined) {
    clearTimeout(S.skipTimer);
    S.skip = msg.skip === null ? null : String(msg.skip);
    S.skipUntil = S.skip === null ? 0 : Date.now() + 10000;
    if (S.skip !== null) S.skipTimer = setTimeout(schedule, 10050); // a dead worker cannot leave the page held
  }
  if (msg.sync) S.saved = msg.sync;
  if (msg.live) S.live.push({ id: `live:${(S.n += 1)}`, ...msg.live });
  const fpKey = JSON.stringify([...S.saved, ...S.live].map((r) => [r.id, r.fingerprint ?? null]));
  if (fpKey !== S.fpKey) {
    S.fpKey = fpKey; // the rule list changed: a fingerprint no rule wants any more is forgotten; the others keep their members
    const wanted = new Set([...S.saved, ...S.live].filter((r) => r.fingerprint !== undefined).map(rk));
    for (const f of S.fpm.keys()) if (!wanted.has(f)) S.fpm.delete(f);
  }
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
