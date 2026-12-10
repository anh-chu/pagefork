import { BLOCKED_TEXT, accessText, cacheValid, clusters, componentSets, components, coverage, pageKind, savedFingerprints } from './lib/panel-view.js';
import { originPattern } from './lib/access.js';
import { icon } from './lib/icons.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, children = []) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children);
  return n;
};
const LEVEL = { replace: 'Replace', reshape: 'Reshape', restyle: 'Restyle' };
// One hue in steps: how far the redesign reaches, darkest first. Original is the empty track.
const COLORS = { replaced: 'var(--fg)', reshaped: 'color-mix(in srgb, var(--fg) 55%, transparent)', restyled: 'color-mix(in srgb, var(--fg) 28%, transparent)', original: 'var(--bg-3)' };
const GLYPH = { replace: 'replace', reshape: 'reshape', restyle: 'restyle' };
const findLabel = (busy) => [icon('scan'), busy ? 'Finding components…' : 'Find components'];

const win = await chrome.windows.getCurrent();
// tabId/url: the tab shown. detect: { documentId, clusters } for its current document, or null.
const state = { tabId: undefined, url: '', kind: 'ok', inv: null, detect: null, setName: null, sel: null, view: 'after', prev: {}, port: null };

// ---- port to the background: carries the Before hold and the outline, so closing the panel puts the page back.
function post(msg) {
  try {
    state.port?.postMessage(msg);
  } catch {}
}
function connect() {
  state.port = chrome.runtime.connect({ name: 'panel' });
  state.port.onDisconnect.addListener(() => {
    state.port = null;
    setTimeout(() => {
      connect();
      resync();
    }, 500);
  });
}
// What the background must know after (re)connecting: the tab, and the Before/outline this view is in.
function resync() {
  if (state.tabId === undefined) return;
  post({ tab: { tabId: state.tabId, url: state.url } });
  if (state.view === 'before' && state.sel?.type === 'c') post({ hold: state.sel.row.ids });
  if (state.sel) post({ outline: target(state.sel) });
}
connect();
setInterval(() => post({ ping: 1 }), 20000); // traffic on a port keeps the worker alive while the panel is open

async function send(msg) {
  const r = await chrome.runtime.sendMessage({ tabId: state.tabId, url: state.url, ...msg });
  if (!r?.ok) throw new Error(r?.error ?? 'No answer from the extension');
  return r.result;
}
const showError = (e) => {
  $('error').hidden = false;
  $('error').textContent = e.message;
};

const target = (sel) => (sel.type === 'c' ? { ids: sel.row.ids } : { fingerprint: sel.cluster.fingerprint });
const cacheKey = (tabId) => `detect:${tabId}`;
const documentOf = async (tabId) => (await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null))?.documentId;

// ---- data
let gen = 0;
async function refresh() {
  const mine = ++gen;
  try {
    const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
    if (mine !== gen) return;
    if (!tab) return;
    const switched = tab.id !== state.tabId;
    if (switched) {
      Object.assign(state, { tabId: tab.id, url: tab.url ?? '', inv: null, detect: null, sel: null, view: 'after', prev: {}, setName: null });
      post({ tab: { tabId: tab.id, url: state.url } });
      const entry = (await chrome.storage.session.get(cacheKey(tab.id)))[cacheKey(tab.id)];
      if (mine !== gen) return;
      state.detect = cacheValid(entry, await documentOf(tab.id)) ? entry : null;
    } else if ((tab.url ?? '') !== state.url) {
      state.url = tab.url ?? '';
      post({ url: state.url });
    }
    const site = originPattern(state.url);
    state.kind = pageKind(state.url, site ? await chrome.permissions.contains({ origins: [site] }) : false);
    state.inv = null;
    if (state.kind === 'ok') {
      const inv = await send({ type: 'inventory', fingerprints: (state.detect?.clusters ?? []).map((c) => c.fingerprint) });
      if (mine !== gen) return;
      if (inv.access) state.inv = inv;
      else state.kind = 'noAccess';
    }
    $('error').hidden = true;
    reconcile();
  } catch (e) {
    if (mine === gen) showError(e);
  }
  if (mine === gen) render();
}
let timer = 0;
const schedule = () => {
  clearTimeout(timer);
  timer = setTimeout(refresh, 150);
};

// Fresh data can remove what the view points at (a set switched off, a component deleted): leave that view.
function reconcile() {
  const rows = allRows();
  if (state.sel?.type === 'c') {
    const row = rows.find((r) => r.key === state.sel.row.key);
    if (row) state.sel.row = row;
    else back();
  }
  for (const r of rows) if (!(state.view === 'before' && state.sel?.row?.key === r.key)) state.prev[r.key] = r.count;
}
const heldIds = () => (state.view === 'before' && state.sel?.type === 'c' ? state.sel.row.ids : []);
const allRows = () => (state.inv ? components(state.inv.sets, state.inv.runtime.counts, state.prev, heldIds()) : []);
const stats = () => (state.detect ? state.inv?.runtime.clusters ?? null : null);

// ---- actions
function select(sel) {
  state.sel = sel;
  state.view = 'after';
  post({ outline: target(sel) });
  render();
}
function back() {
  if (state.view === 'before') post({ hold: null });
  state.sel = null;
  state.view = 'after';
  post({ outline: null });
}
function setView(view) {
  if (state.view === view) return;
  state.view = view;
  post({ hold: view === 'before' ? state.sel.row.ids : null });
  render();
}
async function find() {
  $('find').disabled = true;
  $('find').replaceChildren(...findLabel(true));
  try {
    // The result belongs to the tab and document the scan started on, whatever the panel shows when it returns.
    const { tabId } = state;
    const documentId = await documentOf(tabId);
    const { clusters: found } = await send({ type: 'detect', tabId });
    if ((await documentOf(tabId)) === documentId) {
      const entry = { documentId, clusters: found.map(({ id, name, count, fingerprint }) => ({ id, name, count, fingerprint })) };
      await chrome.storage.session.set({ [cacheKey(tabId)]: entry });
      // The tab may have navigated while the cache was written: only a result for the document it shows reaches the view.
      if (state.tabId === tabId && (await documentOf(tabId)) === documentId) state.detect = entry;
    }
    await refresh();
  } catch (e) {
    showError(e);
  }
  $('find').disabled = false;
  $('find').replaceChildren(...findLabel(false));
}
async function useSet(on) {
  try {
    await send({ type: 'use', set: state.setName, on });
  } catch (e) {
    showError(e);
  }
  schedule();
}
async function pickVariant(row, variant) {
  try {
    await send({ type: 'useVariant', set: row.set, name: row.name, variant });
  } catch (e) {
    showError(e);
  }
  schedule();
}

// ---- view
function render() {
  const ok = state.kind === 'ok' && state.inv;
  const blocked = state.kind === 'blocked';
  const noAccess = state.kind === 'noAccess';
  $('notice').hidden = !(blocked || noAccess);
  $('noticeIcon').replaceChildren(icon('lock'));
  if (blocked) $('noticeText').textContent = BLOCKED_TEXT;
  if (noAccess) {
    $('noticeText').textContent = accessText(state.url, false);
    const site = originPattern(state.url);
    $('allowAll').onclick = () => chrome.permissions.request({ origins: ['<all_urls>'] });
    $('allowSite').onclick = () => chrome.permissions.request({ origins: [site] });
  }
  $('grant').hidden = !noAccess;
  for (const id of ['head', 'coverage', 'list', 'empty', 'detail', 'foot']) $(id).hidden = true;
  if (!ok) return;

  const sets = componentSets(state.inv.sets);
  const rows = allRows();
  if (!sets.some((s) => s.name === state.setName)) state.setName = sets[0]?.name ?? null;
  const set = sets.find((s) => s.name === state.setName);
  $('head').hidden = !set;
  if (set) {
    $('setPicker').replaceChildren(...sets.map((s) => el('option', { value: s.name, textContent: s.name, selected: s.name === set.name })));
    $('setPicker').title = set.name;
    $('setPicker').onchange = () => {
      if (state.sel) back();
      state.setName = $('setPicker').value;
      render();
    };
    $('setSwitch').setAttribute('aria-checked', String(set.enabled));
    $('setSwitch').setAttribute('aria-label', `Set ${set.name}`);
    $('setSwitch').onclick = () => useSet(!set.enabled);
  }
  $('foot').hidden = false;
  $('find').onclick = find;
  if (!$('find').disabled) $('find').replaceChildren(...findLabel(false));

  if (state.sel) return renderDetail();

  const cov = coverage(rows, stats());
  $('coverage').hidden = !cov;
  if (cov) {
    $('percent').textContent = `${cov.percent}%`;
    $('bar').replaceChildren(...['replaced', 'reshaped', 'restyled'].filter((k) => cov[k]).map((k) => el('i', { style: `width:${(cov[k] / cov.total) * 100}%;background:${COLORS[k]}` })));
    // Only the kinds this page has, plus what is left as it was.
    const kinds = ['replaced', 'reshaped', 'restyled'].filter((k) => cov[k]).concat('original');
    $('legend').replaceChildren(...kinds.map((k) => el('span', {}, [el('i', { style: `background:${COLORS[k]}` }), `${k[0].toUpperCase()}${k.slice(1)}`, el('b', { textContent: String(cov[k]) })])));
  }
  const mine = rows.filter((r) => r.set === state.setName);
  const found = state.detect ? clusters(state.detect.clusters, stats(), savedFingerprints(state.inv.sets)) : [];
  $('list').hidden = !(mine.length || found.length);
  $('empty').hidden = !$('list').hidden;
  $('emptyIcon').replaceChildren(icon('detected'));
  const group = (label, items) => el('div', { className: 'group' }, [el('div', { className: 'label' }, [el('span', { textContent: label }), el('span', { textContent: String(items.length) })]), el('div', { className: 'items' }, items)]);
  $('list').replaceChildren(
    ...(mine.length ? [group('Components', mine.map((r) => item(r.name, [LEVEL[r.level], r.variant].filter(Boolean).join(' · '), r.count, { type: 'c', row: r }, r.enabled ? '' : ' off', GLYPH[r.level])))] : []),
    ...(found.length ? [group('Found on this page', found.map((c) => item(c.name, 'Not in a set', c.count, { type: 'k', cluster: c }, '', 'detected')))] : []),
  );
}

// Pointing at a row (or focusing it) outlines its instances on the page; leaving puts the outline away.
function item(name, sub, count, sel, cls = '', glyph = 'detected') {
  const show = () => post({ outline: target(sel) });
  const hide = () => state.sel || post({ outline: null });
  const b = el('button', { className: `item${cls}`, onclick: () => select(sel), onmouseenter: show, onmouseleave: hide, onfocus: show, onblur: hide, title: name }, [
    el('span', { className: `tile${glyph === 'detected' ? ' detected' : ''}` }, [icon(glyph)]),
    el('span', { className: 'main' }, [el('span', { className: 'name', textContent: name, title: name }), el('span', { className: 'sub', textContent: sub })]),
    el('span', { className: 'count', textContent: String(count) }),
  ]);
  b.setAttribute('role', 'listitem');
  return b;
}

function renderDetail() {
  const { sel } = state;
  const isC = sel.type === 'c';
  const name = isC ? sel.row.name : sel.cluster.name;
  const count = isC ? sel.row.count : sel.cluster.count;
  const backBtn = el('button', { className: 'icon-btn', title: 'Back', onclick: () => (back(), render()) }, [icon('back')]);
  backBtn.setAttribute('aria-label', 'Back');
  const nodes = [el('div', { className: 'dhead' }, [backBtn, el('h2', { textContent: name, title: name }), el('span', { className: 'count', textContent: String(count) })])];
  const props = [];
  if (isC) {
    const seg = el('div', { className: 'seg' }, ['before', 'after'].map((v) => {
      const b = el('button', { textContent: v === 'before' ? 'Before' : 'After', onclick: () => setView(v) });
      b.setAttribute('aria-pressed', String(state.view === v));
      return b;
    }));
    nodes.push(seg);
    if (sel.row.variants.length) {
      // On the base configuration no variant is active: show that, so the first variant is a change like any other.
      const base = sel.row.variants.includes(sel.row.variant) ? [] : [el('option', { value: '', textContent: 'Base', disabled: true, selected: true })];
      const picker = el('select', { title: sel.row.variant ?? '' }, [...base, ...sel.row.variants.map((v) => el('option', { value: v, textContent: v, selected: v === sel.row.variant }))]);
      picker.setAttribute('aria-label', 'Variant');
      picker.onchange = () => pickVariant(sel.row, picker.value);
      props.push(el('div', { className: 'field' }, [el('span', { textContent: 'Variant' }), picker]));
    }
    props.push(el('div', { className: 'field' }, [el('span', { textContent: 'Level' }), el('span', { textContent: LEVEL[sel.row.level] })]));
    props.push(el('div', { className: 'field' }, [el('span', { textContent: 'Set' }), el('span', { className: 'name', textContent: sel.row.set, title: sel.row.set })]));
  }
  props.push(el('div', { className: 'field' }, [el('span', { textContent: 'On this page' }), el('span', { textContent: String(count) })]));
  nodes.push(el('div', { className: 'props' }, props));
  if (!isC) {
    const copy = el('button', { className: 'icon-btn', title: 'Copy fingerprint' }, [icon('copy')]);
    copy.setAttribute('aria-label', 'Copy fingerprint');
    copy.onclick = async () => {
      await navigator.clipboard.writeText(sel.cluster.fingerprint);
      copy.replaceChildren(icon('check'));
      setTimeout(() => copy.replaceChildren(icon('copy')), 1500);
    };
    nodes.push(el('div', { className: 'fpbox' }, [el('span', { className: 'label', textContent: 'Fingerprint' }), el('code', { className: 'fp', textContent: sel.cluster.fingerprint, title: sel.cluster.fingerprint }), copy]));
  }
  $('detail').hidden = false;
  $('detail').replaceChildren(...nodes);
}

// ---- follow the tab, the edit store and site access
chrome.tabs.onActivated.addListener((a) => a.windowId === win.id && schedule());
chrome.tabs.onUpdated.addListener((id, info) => id === state.tabId && (info.url || info.status === 'complete') && schedule());
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0 || d.tabId !== state.tabId) return;
  Object.assign(state, { sel: null, view: 'after', detect: null, prev: {} }); // the new document starts as After with nothing selected
  schedule();
});
chrome.storage.onChanged.addListener((changes, area) => area === 'local' && (changes.edits || changes.sets) && schedule());
chrome.permissions.onAdded.addListener(schedule);
chrome.permissions.onRemoved.addListener(schedule);
await refresh();
