import { describeEdit, describeVersion } from './lib/popup-view.js';
import { downloadBundle } from './lib/download.js';
import { originPattern } from './lib/access.js';
import { icon } from './lib/icons.js';

const $ = (id) => document.getElementById(id);
const editorUrl = (set) => chrome.runtime.getURL(`editor.html?set=${encodeURIComponent(set)}`);
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

async function send(msg) {
  const r = await chrome.runtime.sendMessage({ ...msg, tabId: tab.id, url: tab.url });
  if (!r?.ok) throw new Error(r?.error ?? 'No answer from the extension');
  return r.result;
}

function el(tag, props = {}, children = []) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children);
  return n;
}

function render(state) {
  $('dot').classList.toggle('on', state.connected);
  $('status').replaceChildren(state.connected ? 'Connected' : el('a', { href: '#', textContent: 'Not connected', onclick: openSetup }));
  try {
    const u = new URL(state.url);
    $('page').textContent = u.host + u.pathname;
  } catch {
    $('page').textContent = state.url;
  }
  // No site access yet: ask for it here (first use), instead of showing sets that can't apply.
  const site = originPattern(state.url);
  $('access').hidden = state.access;
  $('accessButtons').hidden = !site;
  $('accessText').textContent = !site
    ? "Chrome doesn't let extensions change this kind of page."
    : `Pagefork needs access to edit ${new URL(state.url).hostname}${state.sets.length ? ' and apply your saved changes' : ''}.`;
  $('allowAll').onclick = () => allow(['<all_urls>']);
  $('allowSite').onclick = () => allow([site]);
  if (!state.access) {
    $('empty').hidden = $('changes').hidden = $('live').hidden = true;
    return;
  }
  $('empty').hidden = state.sets.length > 0;
  $('changes').hidden = state.sets.length === 0;
  $('live').hidden = !state.live;
  $('live').textContent = `${state.live} unsaved edit${state.live === 1 ? '' : 's'}, gone on reload`;
  if (!state.sets.length) return;

  const anyOn = state.sets.some((s) => s.enabled);
  $('toggle').setAttribute('aria-checked', String(anyOn));
  $('toggle').onclick = () => use(null, !anyOn);
  $('exportAll').hidden = state.sets.length < 2;
  $('exportAll').onclick = () => exportSets(state.sets.map((s) => s.name));

  // Overviews are written by Claude (describe_set); notes come with each saved edit. Text only, never HTML.
  $('sets').replaceChildren(...state.sets.map((s) => {
    const sw = el('button', { className: 'switch', role: 'switch' });
    sw.setAttribute('aria-checked', String(s.enabled));
    sw.setAttribute('aria-label', `Set ${s.name}`);
    sw.onclick = () => use(s.name, !s.enabled);
    const exp = el('button', { className: 'link', textContent: 'Export' });
    exp.onclick = (ev) => {
      ev.preventDefault(); // inside <summary>: export, don't toggle
      exportSets([s.name]);
    };
    const edit = el('button', { className: 'link', textContent: 'Edit' });
    edit.onclick = (ev) => {
      ev.preventDefault();
      chrome.tabs.create({ url: editorUrl(s.name) });
    };
    const del = el('button', { className: 'link', textContent: 'Delete' });
    del.onclick = (ev) => {
      ev.preventDefault();
      confirmTwice(del, 'Confirm delete', () => deleteSet(s.name));
    };
    const history = el('button', { className: 'link', textContent: 'History' });
    const past = el('ul', { className: 'history', hidden: true });
    history.onclick = (ev) => {
      ev.preventDefault();
      past.hidden = !past.hidden;
      if (past.hidden) return;
      edits.open = true;
      showHistory(s.name, past);
    };
    const edits = el('details', {}, [
      el('summary', {}, [el('span', { className: 'count', textContent: `${s.edits.length} edit${s.edits.length === 1 ? '' : 's'}` }), history, edit, exp, del]),
      past,
      el('ul', {}, s.edits.map((e) => el('li', {}, [el('span', { className: 'kind', textContent: e.kind }), el('span', { textContent: describeEdit(e) })]))),
    ]);
    return el('div', { className: `set${s.enabled ? '' : ' off'}` }, [
      el('div', { className: 'head' }, [el('span', { className: 'name', textContent: s.name }), sw]),
      ...(s.overview ? [el('p', { textContent: s.overview })] : []),
      edits,
    ]);
  }));
}

// A set's earlier versions, newest first; the newest is the set as it stands. Restoring takes two clicks, and
// is itself saved as a version, so it can be undone from the same list.
async function showHistory(name, list) {
  try {
    const versions = (await send({ type: 'versions', set: name })).reverse();
    list.replaceChildren(
      ...(versions.length < 2
        ? [el('li', {}, [el('span', { textContent: 'No earlier versions' })])]
        : versions.map((v, i) => {
            const restore = el('button', { className: 'link', textContent: i === 0 ? 'Current' : 'Restore', disabled: i === 0 });
            if (i) restore.onclick = () => confirmTwice(restore, 'Confirm', () => restoreVersion(name, v.v));
            return el('li', {}, [el('span', { className: 'kind', textContent: `v${v.v}` }), el('span', { textContent: describeVersion(v) }), restore]);
          })),
    );
  } catch (e) {
    $('error').hidden = false;
    $('error').textContent = e.message;
  }
}

async function restoreVersion(name, v) {
  try {
    await send({ type: 'restoreVersion', set: name, v });
  } catch (e) {
    $('error').hidden = false;
    $('error').textContent = e.message;
  }
  await refresh();
}

async function refresh() {
  try {
    render(await send({ type: 'state' }));
    $('error').hidden = true;
  } catch (e) {
    $('error').hidden = false;
    $('error').textContent = e.message;
  }
}

async function use(set, on) {
  try {
    await send({ type: 'use', set, on });
  } catch (e) {
    $('error').hidden = false;
    $('error').textContent = e.message;
  }
  await refresh();
}

// No dialogs in a popup: the first click arms the button for 3 s, the second one acts.
function confirmTwice(button, armedText, act) {
  if (button.dataset.armed) return act();
  const text = button.textContent;
  button.dataset.armed = '1';
  button.textContent = armedText;
  button.classList.add('danger');
  setTimeout(() => {
    delete button.dataset.armed;
    button.textContent = text;
    button.classList.remove('danger');
  }, 3000);
}

// Must run in the click handler (a user gesture). If Chrome's prompt closes the popup, the background
// still reloads tabs with saved edits once access is granted. The popup refreshes from onAdded below, so
// it updates however access is granted, even if the request never resolves here.
async function allow(origins) {
  try {
    await chrome.permissions.request({ origins });
  } catch (e) {
    $('error').hidden = false;
    $('error').textContent = e.message;
  }
}

async function deleteSet(name) {
  try {
    await send({ type: 'delete', set: name });
  } catch (e) {
    $('error').hidden = false;
    $('error').textContent = e.message;
  }
  await refresh();
}

async function exportSets(names) {
  try {
    downloadBundle(await send({ type: 'export', names }), names);
  } catch (e) {
    $('error').hidden = false;
    $('error').textContent = e.message;
  }
}

$('import').onclick = (ev) => {
  ev.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL('options.html#import') }); // a file picker would close this popup
};
function openSetup(ev) {
  ev.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL('options.html#setup') });
}
$('settings').onclick = (ev) => {
  ev.preventDefault();
  chrome.runtime.openOptionsPage();
};
// open() needs the click's user gesture: it is called before anything is awaited.
$('openPanel').prepend(icon('panel'));
$('accessIcon').append(icon('lock'));
$('openPanel').onclick = () =>
  chrome.sidePanel.open({ windowId: tab.windowId }).then(
    () => window.close(),
    (e) => {
      $('error').hidden = false;
      $('error').textContent = e.message;
    },
  );
chrome.permissions.onAdded.addListener(refresh);
chrome.permissions.onRemoved.addListener(refresh);
await refresh();
