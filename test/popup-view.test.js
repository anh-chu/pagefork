import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeEdit } from '../extension/lib/popup-view.js';

test('describeEdit: the note wins; otherwise a short line from the edit', () => {
  assert.equal(describeEdit({ kind: 'css', note: 'Red title', payload: { css: 'h1{}' } }), 'Red title');
  assert.equal(describeEdit({ kind: 'html', payload: { selector: '#x' } }), 'Replace #x');
  assert.equal(describeEdit({ kind: 'js', payload: { code: 'a\n  b' } }), 'a b');
  assert.equal(describeEdit({ kind: 'css', payload: { css: 'x'.repeat(100) } }).length, 70);
});


test('describeEdit: a component without a note names itself and its selector', () => {
  assert.equal(describeEdit({ kind: 'component', payload: { name: 'btn', match: { selector: '#app > li > button' }, level: 'restyle', css: 'x{}' } }), 'Component btn (#app > li > button)');
});

test('describeEdit: reshape and replace edits name their level and the variant in use', () => {
  const base = { name: 'btn', match: { selector: '#app > li > button' }, css: 'x{}' };
  assert.equal(describeEdit({ kind: 'component', payload: { ...base, level: 'reshape', template: '<i/>', position: 'after' } }), 'Component btn: reshape (#app > li > button)');
  const replace = { ...base, level: 'restyle', variants: { compact: { level: 'replace', template: '<b/>' } }, variant: 'compact' };
  assert.equal(describeEdit({ kind: 'component', payload: replace }), 'Component btn: replace, variant compact (#app > li > button)');
  assert.equal(describeEdit({ kind: 'component', payload: { ...base, level: 'replace', template: '<b/>', variants: { a: {} }, variant: 'a' } }), 'Component btn: replace, variant a (#app > li > button)');
});
