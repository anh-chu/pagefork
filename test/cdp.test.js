import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapEvaluateResult, runJs, getHtml, getHtmlExpression, setHtml, createSessions, screenshot, withConsole, MAX_SHOT_HEIGHT } from '../extension/cdp.js';

test('mapEvaluateResult: value, undefined, unserializable, exception', () => {
  assert.deepEqual(mapEvaluateResult({ result: { type: 'object', value: { a: 1 } } }), { value: { a: 1 } });
  assert.deepEqual(mapEvaluateResult({ result: { type: 'undefined' } }), { value: null, note: 'undefined' });
  assert.deepEqual(mapEvaluateResult({ result: { type: 'number', unserializableValue: 'NaN' } }), { value: 'NaN', note: 'unserializable' });
  assert.deepEqual(mapEvaluateResult({ result: { type: 'string', value: '' } }), { value: '' });
  assert.throws(() => mapEvaluateResult({ exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: boom\n at x' } } }), /Error: boom/);
  assert.throws(() => mapEvaluateResult({ exceptionDetails: { text: 'Uncaught' } }), /Uncaught/);
});

test('runJs uses returnByValue/awaitPromise and falls back when replMode is rejected', async () => {
  const calls = [];
  const send = async (m, p) => {
    calls.push(p);
    if (p.replMode) throw new Error("Invalid parameter 'replMode'");
    return { result: { type: 'number', value: 2 } };
  };
  assert.deepEqual(await runJs(send, '1+1'), { value: 2 });
  assert.equal(calls[0].replMode, true);
  assert.equal(calls[1].replMode, undefined);
  assert.equal(calls[1].awaitPromise, true);
});

test('runJs: a returned promise is awaited and serialised, and its handle released', async () => {
  const calls = [];
  const send = async (m, p) => {
    calls.push([m, p]);
    if (m === 'Runtime.evaluate') return { result: { type: 'object', subtype: 'promise', objectId: 'o1' } };
    if (m === 'Runtime.callFunctionOn') return { result: { type: 'object', value: { a: 1 } } };
    return {};
  };
  assert.deepEqual(await runJs(send, 'Promise.resolve({a: 1})'), { value: { a: 1 } });
  const [, fn] = calls.find(([m]) => m === 'Runtime.callFunctionOn');
  assert.deepEqual([fn.objectId, fn.awaitPromise, fn.returnByValue], ['o1', true, true]);
  assert.ok(calls.some(([m, p]) => m === 'Runtime.releaseObject' && p.objectId === 'o1'));
});

test('runJs: a rejected returned promise surfaces the page error', async () => {
  const send = async (m) =>
    m === 'Runtime.evaluate'
      ? { result: { type: 'object', objectId: 'o2' } }
      : m === 'Runtime.callFunctionOn'
        ? { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: nope' } } }
        : {};
  await assert.rejects(runJs(send, 'Promise.reject(new Error("nope"))'), /Error: nope/);
});

test('runJs: a non-serialisable value surfaces CDP message', async () => {
  const send = async () => {
    throw new Error('Object reference chain is too long');
  };
  await assert.rejects(runJs(send, 'x'), /reference chain/);
});

test('runJs: runaway script is terminated at the timeout', async () => {
  const seen = [];
  let unblock;
  const send = (m) => {
    seen.push(m);
    if (m === 'Runtime.terminateExecution') return Promise.resolve(unblock());
    return new Promise((r) => (unblock = () => r({ exceptionDetails: { text: 'terminated' } })));
  };
  await assert.rejects(runJs(send, 'while(true){}', { timeoutMs: 50 }), /still running after 50ms; execution terminated/);
  assert.ok(seen.includes('Runtime.terminateExecution'));
});

test('get_html expression: default whole document, selectors joined with markers, zero matches throws', () => {
  const doc = {
    documentElement: { outerHTML: '<html></html>' },
    querySelectorAll: (s) => (s === 'li' ? [{ outerHTML: '<li>1</li>' }, { outerHTML: '<li>2</li>' }] : []),
  };
  const run = (sel) => new Function('document', `return ${getHtmlExpression(sel)}`)(doc);
  assert.equal(run(undefined), '<html></html>');
  assert.equal(run('li'), '<li>1</li>\n<!-- pagefork:match 2/2 -->\n<li>2</li>');
  assert.throws(() => run('p'), /No element matches selector p/);
});

test('getHtml returns the evaluated string', async () => {
  assert.equal(await getHtml(async () => ({ result: { type: 'string', value: '<html>' } })), '<html>');
});

function domSend(count, log) {
  return async (m, p) => {
    log.push([m, p]);
    if (m === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (m === 'DOM.querySelectorAll') return { nodeIds: Array.from({ length: count }, (_, i) => i + 10) };
    return { result: { type: 'undefined' } };
  };
}

test('setHtml outer: one DOM.setOuterHTML; zero or many matches error with the count', async () => {
  const log = [];
  await setHtml(domSend(1, log), '#a', '<b></b>', 'outer');
  assert.deepEqual(log.at(-1), ['DOM.setOuterHTML', { nodeId: 10, outerHTML: '<b></b>' }]);
  await assert.rejects(setHtml(domSend(0, []), '#a', 'x'), /matched 0 elements/);
  await assert.rejects(setHtml(domSend(3, []), '.a', 'x'), /matched 3 elements/);
});

test('setHtml inner: placeholder via createElement (no HTML string sink), then setOuterHTML on it', async () => {
  const log = [];
  await setHtml(domSend(1, log), '#a', '<i>hi</i>', 'inner');
  const methods = log.map(([m]) => m);
  assert.deepEqual(methods, ['DOM.getDocument', 'DOM.querySelectorAll', 'Runtime.evaluate', 'DOM.getDocument', 'DOM.querySelectorAll', 'DOM.setOuterHTML']);
  const expr = log[2][1].expression;
  assert.match(expr, /createElement\('pagefork-ph'\)/);
  assert.doesNotMatch(expr, /innerHTML|outerHTML|insertAdjacentHTML/);
  assert.match(log[4][1].selector, /^pagefork-ph\[data-pagefork="/);
  assert.equal(log[5][1].outerHTML, '<i>hi</i>');
});

test('sessions: attach once per tab, re-attach after detach, tolerate "already attached", surface other failures', async () => {
  const attaches = [];
  let failWith = null;
  const dbg = {
    attach: async ({ tabId }) => {
      attaches.push(tabId);
      if (failWith) throw new Error(failWith);
    },
    sendCommand: async (t, m) => `${t.tabId}:${m}`,
  };
  const s = createSessions(dbg);
  const send = await s.send(1);
  assert.equal(await send('X'), '1:X');
  await s.send(1);
  assert.deepEqual(attaches, [1]);
  s.forget(1);
  await s.send(1);
  assert.deepEqual(attaches, [1, 1]);
  failWith = 'Another debugger is already attached to the tab with id: 2.';
  await s.send(2);
  failWith = 'Cannot access a chrome:// URL';
  await assert.rejects(s.send(3), /chrome:\/\//);
});

test('screenshot: viewport by default; fullPage clips to the content size, height capped', async () => {
  const calls = [];
  const send = async (m, p) => {
    calls.push([m, p]);
    if (m === 'Page.getLayoutMetrics') return { cssContentSize: { width: 1200, height: 50000 } };
    return { data: 'QUJD' };
  };
  assert.equal(await screenshot(send), 'QUJD');
  assert.deepEqual(calls, [['Page.captureScreenshot', { format: 'jpeg', quality: 70 }]]);
  calls.length = 0;
  await screenshot(send, { fullPage: true });
  const [, p] = calls.find(([m]) => m === 'Page.captureScreenshot');
  assert.equal(p.captureBeyondViewport, true);
  assert.deepEqual(p.clip, { x: 0, y: 0, width: 1200, height: MAX_SHOT_HEIGHT, scale: 1 });
});

test('screenshot: a beyond-viewport capture (selector or fullPage) clears the size override afterwards, even when the capture fails', async () => {
  for (const opts of [{ selector: '#a' }, { fullPage: true }]) {
    for (const fail of [false, true]) {
      const calls = [];
      const send = async (m, p) => {
        calls.push(m);
        if (m === 'Runtime.evaluate') return { result: { value: { x: 0, y: 0, width: 1790, height: 1063 } } };
        if (m === 'Page.getLayoutMetrics') return { cssContentSize: { width: 1790, height: 1063 } };
        if (m === 'Page.captureScreenshot' && fail) throw new Error('boom');
        return { data: 'QUJD' };
      };
      await screenshot(send, opts).catch(() => {});
      assert.equal(calls.at(-1), 'Emulation.clearDeviceMetricsOverride', JSON.stringify([opts, fail]));
    }
  }
  const calls = [];
  await screenshot(async (m) => (calls.push(m), { data: 'QUJD' }));
  assert.deepEqual(calls, ['Page.captureScreenshot'], 'a plain viewport shot sends nothing else');
});

test('sessions: another holder of the debugger gives a clear message and is not cached; our own surviving attach is reused', async () => {
  let probe = 'not attached';
  let attaches = 0;
  const sent = [];
  const dbg = {
    attach: async ({ tabId }) => { attaches++; throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`); },
    sendCommand: async (t, m) => {
      sent.push(m);
      if (probe === 'not attached') throw new Error(`Debugger is not attached to the tab with id: ${t.tabId}.`);
      return { result: {} };
    },
  };
  const s = createSessions(dbg);
  await assert.rejects(s.send(2), /^Error: another extension or DevTools is using the debugger on this tab$/);
  await assert.rejects(s.send(2), /another extension or DevTools/);
  assert.equal(attaches, 2, 'not cached: a second send attaches again');
  probe = 'ours';
  const send = await s.send(2);
  await send('X');
  await send('Y');
  assert.equal(attaches, 3, 'reused after the probe resolved: no re-attach');
  assert.equal(sent.at(-1), 'Y');
});

test('sessions: an attach that succeeds while another client holds the tab (Dia) is caught by the probe', async () => {
  const dbg = {
    attach: async () => {},
    sendCommand: async (t) => { throw new Error(`Debugger is not attached to the tab with id: ${t.tabId}.`); },
  };
  const s = createSessions(dbg);
  await assert.rejects(s.send(5), /^Error: another extension or DevTools is using the debugger on this tab$/);
});

// ---- frame contexts
test('runJs and getHtml with a contextId pass it on every Runtime.evaluate; without one no contextId is sent', async () => {
  const calls = [];
  const send = async (m, p) => (calls.push([m, p]), { result: { type: 'string', value: 'x' } });
  await runJs(send, '1', { contextId: 7 });
  await getHtml(send, 'p', { contextId: 7 });
  assert.ok(calls.filter(([m]) => m === 'Runtime.evaluate').every(([, p]) => p.contextId === 7));
  calls.length = 0;
  await runJs(send, '1');
  await getHtml(send, 'p');
  assert.ok(calls.every(([, p]) => !('contextId' in p)));
});

test('runJs: the timeout sends terminateExecution through the same send (the frame\'s session)', async () => {
  const seen = [];
  const send = (m) => (seen.push(m), m === 'Runtime.evaluate' ? new Promise(() => {}) : Promise.resolve({}));
  await assert.rejects(runJs(send, 'while(1);', { timeoutMs: 20, contextId: 3 }), /still running/);
  assert.ok(seen.includes('Runtime.terminateExecution'));
});

test('setHtml in a context: evaluate then DOM.requestNode then DOM.setOuterHTML; 0 or 2 matches throw "matched N elements"', async () => {
  const calls = [];
  let count = 1;
  const send = async (m, p) => {
    calls.push(m);
    if (m === 'Runtime.evaluate') return p.expression.endsWith('.length') ? { result: { type: 'number', value: count } } : { result: { type: 'object', objectId: 'o1' } };
    if (m === 'DOM.requestNode') return { nodeId: 9 };
    return {};
  };
  await setHtml(send, '#x', '<i></i>', 'outer', { contextId: 5 });
  assert.deepEqual(calls.filter((m) => m !== 'Runtime.releaseObject'), ['Runtime.evaluate', 'Runtime.evaluate', 'DOM.getDocument', 'DOM.requestNode', 'DOM.setOuterHTML']);
  for (count of [0, 2]) await assert.rejects(setHtml(send, '#x', '<i></i>', 'outer', { contextId: 5 }), new RegExp(`matched ${count} elements`));
});

test('setHtml without a context keeps today\'s call sequence', async () => {
  const calls = [];
  const send = async (m) => (calls.push(m), m === 'DOM.getDocument' ? { root: { nodeId: 1 } } : m === 'DOM.querySelectorAll' ? { nodeIds: [2] } : {});
  await setHtml(send, '#x', '<i></i>');
  assert.deepEqual(calls, ['DOM.getDocument', 'DOM.querySelectorAll', 'DOM.setOuterHTML']);
});

// A fake chrome.debugger with a page whose frames are known by their markers. root -> A (same process, context 11); child session s1
// (an out-of-process iframe, context 21) holds a grandchild session s2 (context 31), which is only announced when asked of s1.
function fakeDbg(marks) {
  const log = [];
  let onEvent;
  const dbg = {
    attach: async () => {},
    sendCommand: async (src, method, params) => {
      log.push([src.sessionId ?? 'root', method, params?.autoAttach]);
      const emit = (s, m, p) => onEvent({ tabId: 1, ...(s && { sessionId: s }) }, m, p);
      if (method === 'Target.setAutoAttach' && params.autoAttach) {
        if (!src.sessionId) emit(undefined, 'Target.attachedToTarget', { sessionId: 's1' });
        if (src.sessionId === 's1') emit('s1', 'Target.attachedToTarget', { sessionId: 's2' });
      }
      if (method === 'Runtime.enable') {
        const ids = { root: [11], s1: [21], s2: [31] }[src.sessionId ?? 'root'];
        for (const id of ids) emit(src.sessionId, 'Runtime.executionContextCreated', { context: { id, auxData: { isDefault: true } } });
        emit(src.sessionId, 'Runtime.executionContextCreated', { context: { id: 1000, auxData: { isDefault: false } } });
      }
      if (method === 'Runtime.evaluate' && params.contextId !== undefined) return { result: { value: marks[`${src.sessionId ?? 'root'}:${params.contextId}`] ?? null } };
      return { result: { value: 0 } };
    },
  };
  return { dbg, log, bind: (s) => (onEvent = (...a) => s.onEvent(...a)) };
}

test('sessions.frame finds an out-of-process and a nested frame by its marker, auto-attach goes off then on and recurses into the child', async () => {
  for (const [key, want] of [['root:11', { sessionId: undefined, contextId: 11 }], ['s1:21', { contextId: 21 }], ['s2:31', { contextId: 31 }]]) {
    const f = fakeDbg({ [key]: 'tok' });
    const sessions = createSessions(f.dbg);
    f.bind(sessions);
    const got = await sessions.frame(1, 'tok');
    assert.equal(got.contextId, want.contextId, key);
    const attach = f.log.filter(([, m]) => m === 'Target.setAutoAttach');
    assert.deepEqual(attach.slice(0, 2).map(([s, , on]) => [s, on]), [['root', false], ['root', true]], 'off, then on');
    if (key === 's2:31') assert.ok(attach.some(([s]) => s === 's1'), 'auto-attach was asked of the child session, which is where the nested frame appears');
  }
});

test('sessions.frame: the evaluate for the found frame is sent to its own session; no context with the marker gives the frame-gone error', async () => {
  const f = fakeDbg({ 's1:21': 'tok' });
  const sessions = createSessions(f.dbg);
  f.bind(sessions);
  const got = await sessions.frame(1, 'tok');
  f.log.length = 0;
  await got.send('Runtime.evaluate', { expression: '1', contextId: got.contextId });
  assert.deepEqual(f.log.map(([s, m]) => [s, m]), [['s1', 'Runtime.evaluate']]);
  const none = fakeDbg({});
  const s2 = createSessions(none.dbg);
  none.bind(s2);
  await assert.rejects(s2.frame(1, 'tok'), /frame context not found/);
});

test('sessions.frame: a sibling OOPIF that detaches during discovery is skipped; the selected same-process frame is still found', async () => {
  const f = fakeDbg({ 'root:11': 'tok' });
  const real = f.dbg.sendCommand;
  f.dbg.sendCommand = async (src, method, params) => {
    if (src.sessionId === 's1') throw new Error('No session with given id');
    return real(src, method, params);
  };
  const sessions = createSessions(f.dbg);
  f.bind(sessions);
  assert.equal((await sessions.frame(1, 'tok')).contextId, 11);
});

test('sessions.frame: a real failure on the root session is not swallowed', async () => {
  const f = fakeDbg({});
  const real = f.dbg.sendCommand;
  f.dbg.sendCommand = async (src, method, params) => {
    if (!src.sessionId && method === 'Target.setAutoAttach') throw new Error('boom');
    return real(src, method, params);
  };
  const sessions = createSessions(f.dbg);
  f.bind(sessions);
  await assert.rejects(sessions.frame(1, 'tok'), /boom/);
});

test('withConsole: hooks, runs, returns the recorded lines and restores; a throw still restores', async () => {
  const calls = [];
  const send = async (m, p) => (calls.push([m, p.expression ?? '']), m === 'Runtime.evaluate' && /return l\.lines/.test(p.expression) ? { result: { value: ['log: hi'] } } : { result: {} });
  const r = await withConsole(send, async () => 'ran');
  assert.deepEqual(r, { result: 'ran', lines: ['log: hi'] });
  assert.equal(calls.length, 2);
  calls.length = 0;
  await assert.rejects(withConsole(send, async () => { throw new Error('x'); }), /x\nconsole:\nlog: hi/);
  assert.equal(calls.length, 2);
});

test('withConsole: a hook that cannot be installed leaves the run untouched', async () => {
  const send = async () => { throw new Error('nope'); };
  assert.deepEqual(await withConsole(send, async () => 1), { result: 1, lines: [] });
});

test('screenshot with a selector clips to the element in document coordinates', async () => {
  const seen = [];
  const send = async (m, p) => {
    seen.push([m, p]);
    if (m === 'Runtime.evaluate') return { result: { type: 'object', value: { x: 10, y: 20, width: 100, height: 50 } } };
    return { data: 'IMG' };
  };
  assert.equal(await screenshot(send, { selector: '.card' }), 'IMG');
  const cap = seen.find(([m]) => m === 'Page.captureScreenshot')[1];
  assert.deepEqual(cap.clip, { x: 10, y: 20, width: 100, height: 50, scale: 1 });
  assert.equal(cap.captureBeyondViewport, true);
});
