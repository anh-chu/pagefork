// CDP helpers. `send(method, params)` is injected, so these run in Node tests against a fake.

export const RUN_JS_TIMEOUT_MS = 14000;
export const MAX_SHOT_HEIGHT = 8000; // css px; keeps a full-page capture of an endless feed bounded

// Runtime.evaluate result -> {value, note?} or throws the page error text (R6).
export function mapEvaluateResult(res) {
  if (res.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new Error(d.exception?.description || d.text || 'Script error');
  }
  const r = res.result ?? {};
  if (r.unserializableValue !== undefined) return { value: r.unserializableValue, note: 'unserializable' };
  if (r.type === 'undefined') return { value: null, note: 'undefined' };
  return { value: r.value ?? null };
}

// Evaluate params that pick a frame's context; nothing at all without one, so the main-frame calls are unchanged.
const ctx = (contextId) => (contextId === undefined ? {} : { contextId });

async function evaluate(send, expression, extra = {}) {
  const params = { expression, returnByValue: true, awaitPromise: true, userGesture: true, ...extra };
  try {
    return await send('Runtime.evaluate', { ...params, replMode: true });
  } catch (e) {
    // replMode is experimental: retry without it only if Chrome rejects the parameter
    if (/replMode/i.test(e.message)) return send('Runtime.evaluate', params);
    throw e;
  }
}

// replMode awaits top-level `await` but not a promise the code returns, and returnByValue would
// serialise that promise as {}. So take a handle, then await and serialise it in a second call.
async function evaluateValue(send, code, extra = {}) {
  const res = await evaluate(send, code, { ...extra, returnByValue: false });
  const objectId = res.result?.objectId;
  if (res.exceptionDetails || !objectId) return res; // primitives carry their value already
  try {
    return await send('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { return this; }', returnByValue: true, awaitPromise: true });
  } finally {
    send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

// `contextId` runs the code in one frame's execution context instead of the session's main frame.
export async function runJs(send, code, { timeoutMs = RUN_JS_TIMEOUT_MS, contextId } = {}) {
  let timer;
  let timedOut = false;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      send('Runtime.terminateExecution', {}).catch(() => {});
      reject(new Error(`Script still running after ${timeoutMs}ms; execution terminated`));
    }, timeoutMs);
  });
  try {
    const res = await Promise.race([evaluateValue(send, code, ctx(contextId)), guard]);
    return mapEvaluateResult(res);
  } catch (e) {
    throw timedOut ? new Error(`Script still running after ${timeoutMs}ms; execution terminated`) : e;
  } finally {
    clearTimeout(timer);
  }
}

export function getHtmlExpression(selector) {
  return `(() => {
  const sel = ${JSON.stringify(selector ?? null)};
  if (!sel) return document.documentElement.outerHTML;
  const els = [...document.querySelectorAll(sel)];
  if (!els.length) throw new Error('No element matches selector ' + sel);
  return els.map((e, i) => (i ? '\\n<!-- pagefork:match ' + (i + 1) + '/' + els.length + ' -->\\n' : '') + e.outerHTML).join('');
})()`;
}

export async function getHtml(send, selector, { contextId } = {}) {
  return mapEvaluateResult(await evaluate(send, getHtmlExpression(selector), ctx(contextId))).value;
}

// The one element a selector matches, as a DOM nodeId. Inside a frame's context the match is counted and fetched there
// (DOM.querySelectorAll only sees the session's main document), then turned into a node.
async function single(send, selector, contextId) {
  if (contextId !== undefined) {
    const sel = JSON.stringify(selector);
    const n = mapEvaluateResult(await evaluate(send, `document.querySelectorAll(${sel}).length`, ctx(contextId))).value;
    if (n !== 1) throw new Error(`Selector ${selector} matched ${n} elements (need exactly 1)`);
    const res = await evaluate(send, `document.querySelector(${sel})`, { ...ctx(contextId), returnByValue: false });
    mapEvaluateResult(res);
    const objectId = res.result?.objectId;
    await send('DOM.getDocument', { depth: 0 }); // DOM.requestNode needs the document known to the DOM agent
    try {
      return (await send('DOM.requestNode', { objectId })).nodeId;
    } finally {
      send('Runtime.releaseObject', { objectId }).catch(() => {});
    }
  }
  const { root } = await send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await send('DOM.querySelectorAll', { nodeId: root.nodeId, selector });
  if (nodeIds.length !== 1) throw new Error(`Selector ${selector} matched ${nodeIds.length} elements (need exactly 1)`);
  return nodeIds[0];
}

// Trusted-Types safe: DOM.setOuterHTML is not a page sink. Inner mode swaps the children for a
// placeholder element (createElement is not a TT sink) and replaces that placeholder.
export async function setHtml(send, selector, html, mode = 'outer', { contextId } = {}) {
  const nodeId = await single(send, selector, contextId);
  if (mode === 'outer') {
    await send('DOM.setOuterHTML', { nodeId, outerHTML: html });
    return;
  }
  const mark = Math.random().toString(36).slice(2);
  mapEvaluateResult(
    await evaluate(
      send,
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); const ph = document.createElement('pagefork-ph'); ph.setAttribute('data-pagefork', ${JSON.stringify(mark)}); el.replaceChildren(ph); })()`,
      ctx(contextId),
    ),
  );
  const phId = await single(send, `pagefork-ph[data-pagefork="${mark}"]`, contextId);
  await send('DOM.setOuterHTML', { nodeId: phId, outerHTML: html });
}

const SESSION_GONE = /No session with given id|Session with given id not found|Target closed|not attached/i;
export const FRAME_GONE_MSG = 'frame context not found';
export const FRAME_MARK = "globalThis[Symbol.for('pagefork.frame')] ?? null";

export const DEBUGGER_BUSY_MSG = 'another extension or DevTools is using the debugger on this tab';

// chrome.debugger wrapper: attach once per tab, forget on detach.
export function createSessions(dbg) {
  const attached = new Set();
  async function ensure(tabId) {
    if (attached.has(tabId)) return;
    try {
      await dbg.attach({ tabId }, '1.3');
    } catch (e) {
      // our own attach can outlive a service-worker restart; anything else is a real failure
      if (!/already attached/i.test(e.message)) throw e;
    }
    // Another extension or DevTools holds the debugger when commands fail "not attached". Probe after every first
    // attach: some browsers (Dia) let attach succeed while another client holds the tab.
    try {
      await dbg.sendCommand({ tabId }, 'Runtime.evaluate', { expression: '0', returnByValue: true });
    } catch (probe) {
      if (/not attached/i.test(probe.message)) throw new Error(DEBUGGER_BUSY_MSG);
    }
    attached.add(tabId);
  }
  const watchers = new Set();
  const sendTo = (tabId, sessionId) => (method, params) => dbg.sendCommand(sessionId ? { tabId, sessionId } : { tabId }, method, params);
  // Every session reachable from `sessionId` (undefined = the tab's own): Chrome attaches an out-of-process iframe as a
  // child session, and a nested one only shows up after auto-attach is asked of its parent's session. Switching
  // auto-attach off and on again makes Chrome announce the existing targets again, so nothing is cached.
  async function discover(tabId, sessionId, out) {
    const send = sendTo(tabId, sessionId);
    const kids = [];
    const watch = (src, method, params) => src.tabId === tabId && src.sessionId === sessionId && method === 'Target.attachedToTarget' && kids.push(params.sessionId);
    watchers.add(watch);
    try {
      await send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
      await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe', exclude: false }] });
      await send('Runtime.evaluate', { expression: '0' }); // a round trip, so the attach events have arrived
    } finally {
      watchers.delete(watch);
    }
    out.push(sessionId);
    // A sibling that detached (removed, or moved process) while we looked is not the frame we want: skip it.
    for (const k of kids) await discover(tabId, k, out).catch((e) => { if (!SESSION_GONE.test(e.message)) throw e; });
  }
  // The default (main world) execution contexts of one session, from the events Runtime.enable replays.
  async function contexts(tabId, sessionId) {
    const send = sendTo(tabId, sessionId);
    const ids = [];
    const watch = (src, method, params) => src.tabId === tabId && src.sessionId === sessionId && method === 'Runtime.executionContextCreated' && params.context?.auxData?.isDefault && ids.push(params.context.id);
    watchers.add(watch);
    try {
      await send('Runtime.enable', {});
      await send('Runtime.disable', {});
    } finally {
      watchers.delete(watch);
    }
    return ids;
  }
  return {
    async send(tabId) {
      await ensure(tabId);
      return (method, params) => dbg.sendCommand({ tabId }, method, params);
    },
    forget: (tabId) => attached.delete(tabId),
    // chrome.debugger.onEvent feeds this.
    onEvent: (src, method, params) => watchers.forEach((w) => w(src, method, params)),
    // The CDP session and execution context of the frame whose main world holds `mark` under Symbol.for('pagefork.frame')
    // (the caller set it with chrome.scripting in exactly that document). No API maps a webNavigation frame to a CDP one.
    async frame(tabId, mark) {
      await ensure(tabId);
      const found = [];
      await discover(tabId, undefined, found);
      for (const sessionId of found) {
        const send = sendTo(tabId, sessionId);
        const ids = await contexts(tabId, sessionId).catch((e) => { if (SESSION_GONE.test(e.message) && sessionId) return []; throw e; });
        for (const contextId of ids) {
          // bare Runtime.evaluate: evaluate() would grant user activation to every frame probed
          const seen = await send('Runtime.evaluate', { expression: FRAME_MARK, contextId, returnByValue: true }).then((r) => r.result?.value, () => null); // a context that went away is not it
          if (seen === mark) return { send, contextId, done: () => sendTo(tabId, undefined)('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => {}) };
        }
      }
      throw new Error(FRAME_GONE_MSG);
    },
  };
}

export async function screenshot(send, { fullPage = false, selector } = {}) {
  const params = { format: 'jpeg', quality: 70 };
  if (selector) {
    const { value: r } = await runJs(send, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) throw new Error('No element matches selector ' + ${JSON.stringify(selector)}); const b = e.getBoundingClientRect(); return { x: b.left + scrollX, y: b.top + scrollY, width: b.width, height: b.height }; })()`);
    if (!r.width || !r.height) throw new Error('Element has no box: ' + selector);
    params.captureBeyondViewport = true;
    params.clip = { x: r.x, y: r.y, width: Math.min(r.width, 4000), height: Math.min(r.height, MAX_SHOT_HEIGHT), scale: 1 };
  } else if (fullPage) {
    const { cssContentSize: size } = await send('Page.getLayoutMetrics', {});
    params.captureBeyondViewport = true;
    params.clip = { x: 0, y: 0, width: size.width, height: Math.min(size.height, MAX_SHOT_HEIGHT), scale: 1 };
  }
  try {
    return (await send('Page.captureScreenshot', params)).data;
  } finally {
    // captureBeyondViewport resizes the tab's layout to the clip; if the browser fails to restore it the tab stays at the
    // clip's size, cropped in the window, and a reload does not undo it. Drop any leftover override.
    if (params.captureBeyondViewport) await send('Emulation.clearDeviceMetricsOverride', {}).catch(() => {});
  }
}

// One element's box (document coordinates, css px) as a PNG, base64. Capped so a huge element stays bounded.
export async function clipShot(send, r) {
  const params = { format: 'png', captureBeyondViewport: false, clip: { x: r.x, y: r.y, width: Math.min(r.width, 4000), height: Math.min(r.height, 4000), scale: 1 } };
  return (await send('Page.captureScreenshot', params)).data;
}

// Runs fn() with the page's console.log/info/warn/error/debug recorded; resolves {result, lines}. The page's own console
// still gets every call. Best effort: if the hook cannot be installed or read back, the run goes ahead without lines.
const HOOK = '__pageforkConsole';
const MAX_CONSOLE_LINES = 50;
const MAX_CONSOLE_CHARS = 500;
export async function withConsole(send, fn) {
  const evalIn = (expression) => send('Runtime.evaluate', { expression, returnByValue: true });
  let hooked = false;
  try {
    const r = await evalIn(`(() => {
      const l = (window.${HOOK} = { lines: [], orig: {} });
      for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
        l.orig[k] = console[k];
        console[k] = (...a) => {
          if (l.lines.length < ${MAX_CONSOLE_LINES}) l.lines.push(k + ': ' + a.map((x) => { try { return typeof x === 'string' ? x : JSON.stringify(x) ?? String(x); } catch { return String(x); } }).join(' ').slice(0, ${MAX_CONSOLE_CHARS}));
          return l.orig[k].apply(console, a);
        };
      }
    })()`);
    hooked = !r.exceptionDetails;
  } catch {}
  let lines = [];
  const unhook = async () => {
    if (!hooked) return;
    try {
      const r = await evalIn(`(() => { const l = window.${HOOK}; if (!l) return []; for (const k in l.orig) console[k] = l.orig[k]; delete window.${HOOK}; return l.lines; })()`);
      lines = Array.isArray(r.result?.value) ? r.result.value : [];
    } catch {}
  };
  try {
    const result = await fn();
    await unhook();
    return { result, lines };
  } catch (e) {
    await unhook();
    if (lines.length) e.message += `\nconsole:\n${lines.join('\n')}`;
    throw e;
  }
}
