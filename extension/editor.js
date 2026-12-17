// Edit a set by hand: each edit's pages pattern (a URL glob, * matches anything), note and code.
import { checkFramePattern } from './lib/bundle.js';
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

const name = new URLSearchParams(location.search).get('set') ?? '';
const LABEL = { css: 'CSS', js: 'JavaScript', html: 'HTML', component: 'CSS', tokens: 'Tokens (JSON)' };
let rows = []; // {id?, kind, fields}
let dirty = false;
let seen = []; // ids loaded, so a save keeps edits added elsewhere meanwhile

// A plain textarea that behaves like a small code editor: Tab indents, Shift+Tab outdents, Enter keeps indentation.
function codeArea(value) {
  const ta = el('textarea', { className: 'code', value, spellcheck: false, rows: Math.min(30, Math.max(6, value.split('\n').length + 1)) });
  ta.setAttribute('autocapitalize', 'off');
  ta.addEventListener('keydown', (ev) => {
    const { selectionStart: a, selectionEnd: b, value: v } = ta;
    const lineStart = v.lastIndexOf('\n', a - 1) + 1;
    if (ev.key === 'Tab' && !ev.shiftKey && a === b) {
      ev.preventDefault();
      ta.setRangeText('  ', a, b, 'end');
    } else if (ev.key === 'Tab') {
      ev.preventDefault();
      const nl = v.indexOf('\n', b > a ? b - 1 : b);
      const end = nl === -1 ? v.length : nl;
      const block = v.slice(lineStart, end);
      const next = ev.shiftKey ? block.replace(/^ {1,2}/gm, '') : block.replace(/^/gm, '  ');
      ta.setRangeText(next, lineStart, end, 'select');
    } else if (ev.key === 'Enter' && a === b) {
      const indent = /^[ \t]*/.exec(v.slice(lineStart, a))[0];
      if (!indent) return;
      ev.preventDefault();
      ta.setRangeText(`\n${indent}`, a, b, 'end');
    } else return;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return ta;
}

function field(label, control) {
  const id = `f${Math.random().toString(36).slice(2)}`;
  control.id = id;
  return [el('label', { htmlFor: id, textContent: label }), control];
}

function editBox(row, index) {
  const f = row.fields;
  const remove = el('button', { className: 'link', textContent: 'Remove' });
  remove.onclick = () => {
    rows = rows.filter((r) => r !== row);
    dirty = true;
    render();
  };
  const parts = [
    el('div', { className: 'head' }, [el('span', { className: 'kind', textContent: `${index + 1} · ${row.kind}` }), remove]),
    ...field('Pages', f.pattern),
    ...(row.kind === 'css' || row.kind === 'html' || row.kind === 'js' ? field('Frame', f.frame) : []),
    ...field('Note', f.note),
  ];
  if (row.kind === 'html') {
    parts.push(el('div', { className: 'pair' }, [el('div', {}, field('Selector', f.selector)), el('div', {}, field('Replace', f.mode))]));
  }
  if (row.kind === 'component') parts.push(...(f.fingerprint ? field('Fingerprint', f.fingerprint) : field('Selector', f.selector)));
  if (f.template) parts.push(el('div', { className: 'codes' }, [el('div', {}, field(LABEL[row.kind], f.code)), el('div', {}, field('Template', f.template))]));
  else parts.push(...field(LABEL[row.kind], f.code));
  return el('div', { className: 'edit' }, parts);
}

function makeRow(e) {
  const p = e.payload ?? {};
  const mode = el('select', {}, [el('option', { value: 'outer', textContent: 'Element' }), el('option', { value: 'inner', textContent: 'Contents' })]);
  mode.value = p.mode ?? 'outer';
  return {
    id: e.id,
    kind: e.kind,
    orig: p, // component payloads carry more than the form shows (name, level, later template/variants): keep it
    fields: {
      pattern: el('input', { value: e.pattern ?? '', placeholder: 'https://*.example.com/*', spellcheck: false }),
      note: el('input', { value: e.note ?? '', maxLength: 200 }),
      frame: el('input', { value: e.frame ?? '', placeholder: 'empty: the page itself; or an iframe URL, e.g. https://*.stripe.com/*', spellcheck: false }),
      selector: el('input', { value: p.selector ?? p.match?.selector ?? '', spellcheck: false }),
      ...(p.match?.fingerprint !== undefined && { fingerprint: el('input', { value: p.match.fingerprint, readOnly: true, spellcheck: false }) }),
      mode,
      code: codeArea(e.kind === 'tokens' ? JSON.stringify(p.tokens ?? {}, null, 2) : e.kind === 'css' || e.kind === 'component' ? p.css ?? '' : e.kind === 'js' ? p.code ?? '' : p.html ?? ''),
      // components that reshape or replace (or carry a template) edit it as code next to the css
      ...(e.kind === 'component' && (p.template !== undefined || (p.level ?? 'restyle') !== 'restyle') && { template: codeArea(p.template ?? '') }),
    },
  };
}

function render() {
  $('edits').replaceChildren(...rows.map(editBox));
}

// An empty template field removes the key; variants and everything else stay as loaded.
function componentPayload(orig, f, css) {
  const { template: _, ...rest } = orig ?? {};
  const template = f.template?.value;
  const base = f.template && template === '' ? rest : f.template ? { ...rest, template } : orig;
  return { ...base, match: f.fingerprint ? orig.match : { ...orig?.match, selector: f.selector.value.trim() }, css };
}

function parseTokens(code, i) {
  try {
    return JSON.parse(code);
  } catch {
    throw new Error(`Edit ${i + 1}: tokens must be a JSON object of "--name": "value"`);
  }
}

function collect() {
  return rows.map(({ id, kind, orig, fields: f }, i) => {
    const code = f.code.value;
    const payload = kind === 'tokens' ? { tokens: parseTokens(code, i) } : kind === 'component' ? componentPayload(orig, f, code) : kind === 'css' ? { css: code } : kind === 'js' ? { code } : { selector: f.selector.value.trim(), html: code, mode: f.mode.value };
    const frame = f.frame.value.trim();
    const badFrame = frame && checkFramePattern(frame);
    if (badFrame) throw new Error(`Edit ${i + 1}: ${badFrame}`);
    return { ...(id && { id }), kind, pattern: f.pattern.value, ...(frame && { frame }), note: f.note.value, payload };
  });
}

function status(text, error = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', error);
}

for (const b of document.querySelectorAll('.add button')) {
  b.onclick = () => {
    const pattern = rows.at(-1)?.fields.pattern.value ?? '';
    rows.push(makeRow({ kind: b.dataset.kind, pattern }));
    dirty = true;
    render();
    rows.at(-1).fields.code.focus();
  };
}

$('save').onclick = async () => {
  try {
    const { needReload } = await send({ type: 'saveSet', set: name, overview: $('overview').value, edits: collect(), seen });
    dirty = false;
    status(needReload ? `Saved. Reload ${needReload === 1 ? 'the open page' : `${needReload} open pages`} to see the html and js changes.` : 'Saved.');
    await load();
  } catch (e) {
    status(e.message, true);
  }
};

document.addEventListener('input', () => {
  dirty = true;
  status('');
});
document.addEventListener('keydown', (ev) => {
  if ((ev.metaKey || ev.ctrlKey) && ev.key === 's') {
    ev.preventDefault();
    $('save').click();
  }
});
addEventListener('beforeunload', (ev) => dirty && ev.preventDefault());

const when = (iso) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

// Newest first. The newest version is the set as it stands, so only older ones can be restored.
async function loadHistory() {
  const list = (await send({ type: 'versions', set: name })).reverse();
  $('history').hidden = list.length < 2;
  $('versions').replaceChildren(
    ...list.map((v, i) => {
      const restore = el('button', { textContent: 'Restore' });
      restore.onclick = async () => {
        if (dirty && !confirm('Discard your unsaved changes and restore this version?')) return;
        try {
          const { needReload } = await send({ type: 'restoreVersion', set: name, v: v.v });
          dirty = false;
          await load();
          status(needReload ? `Restored version ${v.v}. Reload the open page to see the html and js changes.` : `Restored version ${v.v}.`);
        } catch (e) {
          status(e.message, true);
        }
      };
      return el('li', {}, [
        el('span', { className: 'what', textContent: `v${v.v} · ${v.label} · ${v.edits} ${v.edits === 1 ? 'edit' : 'edits'}` }),
        el('span', { className: 'when', textContent: when(v.at) }),
        i === 0 ? el('span', { className: 'when', textContent: 'Current' }) : restore,
      ]);
    }),
  );
}

async function load() {
  const { edits, overview } = await send({ type: 'setEdits', set: name });
  $('title').textContent = name;
  document.title = `${name} · Pagefork`;
  $('overview').value = overview ?? '';
  rows = edits.map(makeRow);
  seen = edits.map((e) => e.id);
  render();
  await loadHistory().catch(() => void ($('history').hidden = true));
}

load().catch((e) => status(e.message, true));
