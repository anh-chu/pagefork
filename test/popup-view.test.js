import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeEdit } from '../extension/lib/popup-view.js';

test('describeEdit: the note wins; otherwise a short line from the edit', () => {
  assert.equal(describeEdit({ kind: 'css', note: 'Red title', payload: { css: 'h1{}' } }), 'Red title');
  assert.equal(describeEdit({ kind: 'html', payload: { selector: '#x' } }), 'Replace #x');
  assert.equal(describeEdit({ kind: 'js', payload: { code: 'a\n  b' } }), 'a b');
  assert.equal(describeEdit({ kind: 'css', payload: { css: 'x'.repeat(100) } }).length, 70);
});

