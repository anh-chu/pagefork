import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDesignSystem, cutHtml, folderNames, tokenEntry } from '../bridge/design.js';

const comp = (id, name, over = {}) => ({ id, seq: Number(id.slice(1)), pattern: 'https://a.com/*', kind: 'component', payload: { name, match: { selector: '.b' }, level: 'restyle', css: '[data-pagefork-c="x"]{color:var(--brand)}', ...over } });
const tok = (id, tokens) => ({ id, seq: Number(id.slice(1)), pattern: 'https://a.com/*', kind: 'tokens', payload: { tokens } });
const png = Buffer.from('png-bytes').toString('base64');
const map = (files) => Object.fromEntries(files);

test('folder names are unique ignoring case and stay in [A-Za-z0-9_-]', () => {
  assert.deepEqual(folderNames(['Card', 'Card-2', 'card']), ['Card', 'Card-2', 'card-3']);
  assert.deepEqual(folderNames(['card', 'Card', 'Card-2']), ['card', 'Card-2', 'Card-2-2']);
  assert.deepEqual(folderNames(['btn', 'btn', 'btn']), ['btn', 'btn-2', 'btn-3']);
});

test('$type table', () => {
  const t = (k, v) => tokenEntry(k, v);
  assert.deepEqual(t('x', '#0af'), { $value: { colorSpace: 'srgb', components: [0, 2 / 3, 1], hex: '#00aaff' }, $type: 'color' });
  assert.ok(Math.abs(t('x', '#00aaff80').$value.alpha - 0.50196) < 1e-4);
  assert.equal(t('x', 'rgb(0, 128, 255)').$type, 'color');
  assert.deepEqual([t('x', '16px').$type, t('x', '1.5rem').$value], ['dimension', { value: 1.5, unit: 'rem' }]);
  assert.equal(t('x', '2em').$type, undefined);
  assert.deepEqual([t('x', '200ms').$type, t('x', '0.2s').$type], ['duration', 'duration']);
  assert.deepEqual(t('font-weight-bold', '700'), { $value: 700, $type: 'fontWeight' });
  assert.deepEqual(t('z', '700'), { $value: 700, $type: 'number' });
  assert.deepEqual(t('font-sans', '"Inter", system-ui'), { $value: ['Inter', 'system-ui'], $type: 'fontFamily' });
  assert.deepEqual(t('x', 'red'), { $value: 'red' });
});

test('output is deterministic, sorted, LF only, one trailing newline, no timestamps', () => {
  const data = {
    name: 'brand',
    overview: 'a\r\nb\rc',
    edits: [tok('e1', { '--z': 'red', '--a': '1px' }), tok('e2', { '--z': 'blue' }), comp('e3', 'btn', { note: 'n' })],
  };
  const make = () => buildDesignSystem({ data, tabUrl: 'https://a.com/', captures: { e3: { present: true, count: 2, original: '<b>x\r\ny</b>', rendered: null, before: png, after: png } } });
  const a = make();
  assert.deepEqual(a, make());
  const m = map(a);
  assert.deepEqual(Object.keys(JSON.parse(m['tokens.json'])), ['a', 'z']);
  assert.equal(JSON.parse(m['tokens.json']).z.$value, 'blue'); // later wins
  for (const [rel, body] of a) {
    if (typeof body !== 'string') continue;
    assert.doesNotMatch(body, /\r/, rel);
    assert.match(body, /[^\n]\n$/, rel);
    assert.doesNotMatch(body, /\d{4}-\d\d-\d\dT/, rel);
  }
  assert.equal(m['components/btn/original.html'], '<b>x\ny</b>\n');
  assert.ok(Buffer.isBuffer(m['components/btn/before.png']) && Buffer.isBuffer(m['components/btn/after.png']));
});

test('original.html is cut at 20000 and never splits a surrogate pair', () => {
  assert.equal(cutHtml('a'.repeat(20001)).length, 20000);
  const s = `${'a'.repeat(19999)}😀`;
  const out = cutHtml(s);
  assert.equal(out.length, 19999);
  const m = map(buildDesignSystem({ data: { name: 's', edits: [comp('e1', 'c')] }, tabUrl: 'u', captures: { e1: { present: true, count: 1, original: s } } }));
  assert.equal(m['components/c/original.html'].length, 20000); // 19999 + the trailing newline
});

test('states: absent, held, failed, tokens only; slots and tokens referenced', () => {
  const tpl = '<b>{{text}} {{attr:title}} {{text}}<pagefork-slot name="children"></pagefork-slot><pagefork-slot selector=".x"></pagefork-slot></b>';
  const data = {
    name: 's',
    edits: [tok('e1', { '--brand': 'red' }), comp('e2', 'off', { level: 'replace', template: tpl, css: 'a{color:var(--brand);border:var(--gone)}' }), comp('e3', 'held'), comp('e4', 'boom'), comp('e5', 'nocap')],
  };
  const m = map(
    buildDesignSystem({
      data,
      tabUrl: 'https://a.com/p',
      captures: { e2: { present: false, count: 0, reason: '0 instances on the captured page' }, e3: { present: false, held: true }, e4: { error: 'Cannot access contents of the page' } },
      captureNote: null,
    }),
  );
  const off = m['components/off/spec.md'];
  assert.match(off, /Not on the captured page \(https:\/\/a\.com\/p\): 0 instances on the captured page/);
  assert.match(off, /Slots used: \{\{text\}\}, \{\{attr:title\}\}, <pagefork-slot name="children">, <pagefork-slot selector="\.x">/);
  assert.match(off, /--brand \(defined in tokens\.json\), --gone \(not defined in tokens\.json\)/);
  assert.equal(m['components/off/original.html'], undefined);
  assert.equal(m['components/off/before.png'], undefined);
  assert.match(m['components/off/new.html'], /^<!-- template, not rendered: the component is not on the captured page -->\n<b>/);
  assert.match(m['components/held/spec.md'], /held out by the side panel's Before/);
  assert.match(m['components/held/new.html'], /^<!-- restyle:/);
  assert.match(m['components/boom/spec.md'], /not captured: Cannot access contents of the page/);
  assert.match(m['components/nocap/spec.md'], /unknown \(not captured\)/);
  const only = buildDesignSystem({ data: { name: 't', edits: [tok('e1', { '--a': '1' })] }, tabUrl: null, captureNote: 'No active tab' });
  assert.deepEqual(only.map(([r]) => r), ['README.md', 'tokens.json']);
  assert.match(map(only)['README.md'], /not captured \(No active tab\)/);
});

test('reshape and replace present: new.html is the rendered clone', () => {
  const m = map(buildDesignSystem({ data: { name: 's', edits: [comp('e1', 'r', { level: 'replace', template: '<i></i>' })] }, tabUrl: 'u', captures: { e1: { present: true, count: 1, rendered: '<i data-pagefork-r="r"></i>' } } }));
  assert.equal(m['components/r/new.html'], '<i data-pagefork-r="r"></i>\n');
  assert.match(m['components/r/spec.md'], /Instances on the captured page: 1/);
});

test('a token named --__proto__ survives the merge and is written to tokens.json', () => {
  const data = { name: 's', enabled: true, edits: [tok('e1', JSON.parse('{"--__proto__":"hotpink","--a":"red"}'))] };
  const out = JSON.parse(map(buildDesignSystem({ data }))['tokens.json']);
  assert.deepEqual(Object.keys(out), ['__proto__', 'a']);
  assert.equal(Object.getOwnPropertyDescriptor(out, '__proto__').value.$value, 'hotpink');
});

test('type inference keeps the value: quoted commas stay in one family, out-of-range numerals get no number type', () => {
  assert.deepEqual(tokenEntry('font-family', '"ACME, Inc", serif'), { $value: ['ACME, Inc', 'serif'], $type: 'fontFamily' });
  assert.deepEqual(tokenEntry('font-family', "'A,B'"), { $value: 'A,B', $type: 'fontFamily' });
  assert.deepEqual(tokenEntry('font-family', '"Bob\'s, X", Arial'), { $value: ["Bob's, X", 'Arial'], $type: 'fontFamily' });
  const nines = '9'.repeat(400);
  for (const [k, v] of [['extreme', nines], ['size', `${nines}px`], ['time', `${nines}ms`], ['w', `-${nines}`]]) assert.deepEqual(tokenEntry(k, v), { $value: v }, k);
  assert.deepEqual(tokenEntry('weight', '9'.repeat(400)), { $value: '9'.repeat(400) });
});

test('identical capture notes appear once in spec.md', () => {
  const data = { name: 's', overview: '', enabled: true, edits: [comp('e1', 'Card')] };
  const captures = { e1: { present: true, count: 1, rendered: null, original: '<i></i>', errors: ['screenshot: X', 'screenshot: X', 'debugger: Y'] } };
  const spec = map(buildDesignSystem({ data, captures }))['components/Card/spec.md'];
  assert.equal(spec.split('- screenshot: X').length - 1, 1);
  assert.equal(spec.split('- debugger: Y').length - 1, 1);
});
