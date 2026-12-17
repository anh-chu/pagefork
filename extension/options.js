import { downloadBundle } from './lib/download.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, children = []) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children);
  return n;
};
async function send(msg) {
  const r = await chrome.runtime.sendMessage(msg);
  if (!r?.ok) throw new Error(r?.error ?? 'No answer from the extension');
  return r.result;
}

// ---- connection
chrome.storage.local.get(['bridgeUrl', 'token']).then(({ bridgeUrl = '', token = '' }) => {
  $('url').value = bridgeUrl;
  $('token').value = token;
});
$('save').addEventListener('click', async () => {
  await chrome.storage.local.set({ bridgeUrl: $('url').value.trim(), token: $('token').value });
  $('status').textContent = 'Saved';
});

// Live connection state, read from the toolbar badge background.js keeps (ON, OFF, AUTH, DUP, …).
const CONN = {
  ON: ['on', 'Connected'],
  AUTH: ['bad', "The token doesn't match the bridge's."],
  DUP: ['bad', 'Another browser is connected to this bridge.'],
  OFF: ['', 'Not connected. Waiting for the bridge: it starts when your agent uses Pagefork.'],
  '…': ['', 'Connecting…'],
};
async function loadConn() {
  const { bridgeUrl, token } = await chrome.storage.local.get(['bridgeUrl', 'token']);
  const [kind, text] = !bridgeUrl || !token ? ['', 'Not set up yet'] : CONN[await chrome.action.getBadgeText({})] ?? CONN.OFF;
  $('conn').className = `conn ${kind}`;
  $('conn').textContent = text;
}
loadConn();
setInterval(loadConn, 1000);
for (const b of document.querySelectorAll('button.copy')) {
  b.onclick = async () => {
    await navigator.clipboard.writeText(b.dataset.copy);
    b.textContent = 'Copied';
    setTimeout(() => (b.textContent = 'Copy'), 1500);
  };
}

// ---- site access (optional host permissions)
async function loadAccess() {
  const { origins = [] } = await chrome.permissions.getAll();
  const all = origins.includes('<all_urls>');
  $('accessStatus').textContent = all
    ? 'Pagefork can edit pages on all sites.'
    : origins.length
      ? `Pagefork can edit pages on: ${origins.map((o) => o.replace(/^https?:\/\/|\/\*$/g, '')).join(', ')}.`
      : 'Pagefork has no site access yet. Allow it here, or per site from the toolbar icon.';
  $('allowAll').hidden = all;
  $('removeAccess').hidden = !origins.length;
}
$('allowAll').addEventListener('click', async () => {
  await chrome.permissions.request({ origins: ['<all_urls>'] });
  await loadAccess();
});
$('removeAccess').addEventListener('click', async () => {
  const { origins = [] } = await chrome.permissions.getAll();
  await chrome.permissions.remove({ origins });
  await loadAccess();
});
chrome.permissions.onAdded.addListener(loadAccess);
chrome.permissions.onRemoved.addListener(loadAccess);
loadAccess();

// ---- export
async function loadSets() {
  const sets = await send({ type: 'allSets' });
  $('setsEmpty').hidden = sets.length > 0;
  $('setsTable').hidden = $('export').hidden = $('delete').hidden = sets.length === 0;
  $('sets').replaceChildren(
    ...sets.map((s) =>
      el('tr', {}, [
        el('td', {}, [el('input', { type: 'checkbox', value: s.name, checked: false })]),
        el('td', {}, [
          el('a', { textContent: s.name, href: `editor.html?set=${encodeURIComponent(s.name)}`, target: '_blank' }),
          ...(s.overview ? [el('div', { className: 'muted', textContent: s.overview })] : []),
        ]),
        el('td', { textContent: String(s.count) }),
        el('td', { textContent: s.enabled ? 'On' : 'Off' }),
      ]),
    ),
  );
}
$('export').addEventListener('click', async () => {
  const names = [...document.querySelectorAll('#sets input:checked')].map((c) => c.value);
  if (names.length) downloadBundle(await send({ type: 'export', names }), names);
});

$('delete').addEventListener('click', async () => {
  const names = [...document.querySelectorAll('#sets input:checked')].map((c) => c.value);
  if (!names.length) return;
  const b = $('delete');
  if (!b.dataset.armed) {
    b.dataset.armed = '1';
    b.textContent = `Confirm: delete ${names.length} set${names.length === 1 ? '' : 's'}`;
    b.classList.add('danger');
    setTimeout(() => (delete b.dataset.armed, (b.textContent = 'Delete selected'), b.classList.remove('danger')), 4000);
    return;
  }
  for (const set of names) await send({ type: 'delete', set });
  $('setsStatus').textContent = `Deleted ${names.join(', ')}. Pages with their html or js edits show them until reloaded.`;
  await loadSets();
});

// ---- import: preview first, because an imported set runs someone else's code in your pages
let pending = null;
const fail = (message) => {
  $('importError').hidden = false;
  $('importError').textContent = message;
  $('preview').hidden = true;
};
async function previewText(text) {
  $('importError').hidden = true;
  $('importStatus').textContent = '';
  if (!text.trim()) return ($('preview').hidden = true);
  try {
    pending = text;
    const plan = await send({ type: 'previewImport', text: pending });
    $('previewRows').replaceChildren(
      ...plan.map((p) =>
        el('tr', {}, [
          el('td', {}, [el('div', { textContent: p.name === p.from ? p.name : `${p.name} (renamed from ${p.from})` }), ...(p.overview ? [el('div', { className: 'muted', textContent: p.overview })] : [])]),
          el('td', { textContent: Object.entries(p.kinds).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ') }),
          el('td', { className: 'sites', textContent: p.sites.join('\n') }),
        ]),
      ),
    );
    const js = plan.reduce((n, p) => n + p.kinds.js, 0);
    $('jsWarn').hidden = !js;
    $('jsWarn').textContent = `${js} JavaScript edit${js === 1 ? '' : 's'} will run on the pages listed. Import only files from people you trust.`;
    $('preview').hidden = false;
    $('doImport').disabled = false;
  } catch (e) {
    fail(e.message);
  }
}
$('file').addEventListener('change', async () => {
  const file = $('file').files[0];
  $('paste').value = '';
  await previewText(file ? await file.text() : '');
});
$('paste').addEventListener('input', () => {
  $('file').value = '';
  previewText($('paste').value);
});
$('doImport').addEventListener('click', async () => {
  try {
    const done = await send({ type: 'import', text: pending });
    $('importStatus').textContent = `Imported ${done.map((d) => d.name).join(', ')}. Reload those pages to see them.`;
    $('file').value = '';
    $('paste').value = '';
    $('doImport').disabled = true;
    pending = null;
    await loadSets();
  } catch (e) {
    fail(e.message);
  }
});

loadSets().catch((e) => ($('setsEmpty').hidden = false, ($('setsEmpty').textContent = e.message)));
if (location.hash === '#import') $('import').scrollIntoView();
