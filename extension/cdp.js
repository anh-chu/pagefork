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
async function evaluateValue(send, code) {
  const res = await evaluate(send, code, { returnByValue: false });
  const objectId = res.result?.objectId;
  if (res.exceptionDetails || !objectId) return res; // primitives carry their value already
  try {
    return await send('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { return this; }', returnByValue: true, awaitPromise: true });
  } finally {
    send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

export async function runJs(send, code, { timeoutMs = RUN_JS_TIMEOUT_MS } = {}) {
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
    const res = await Promise.race([evaluateValue(send, code), guard]);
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

export async function getHtml(send, selector) {
  return mapEvaluateResult(await evaluate(send, getHtmlExpression(selector))).value;
}

async function single(send, selector) {
  const { root } = await send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await send('DOM.querySelectorAll', { nodeId: root.nodeId, selector });
  if (nodeIds.length !== 1) throw new Error(`Selector ${selector} matched ${nodeIds.length} elements (need exactly 1)`);
  return nodeIds[0];
}

// Trusted-Types safe: DOM.setOuterHTML is not a page sink. Inner mode swaps the children for a
// placeholder element (createElement is not a TT sink) and replaces that placeholder.
export async function setHtml(send, selector, html, mode = 'outer') {
  const nodeId = await single(send, selector);
  if (mode === 'outer') {
    await send('DOM.setOuterHTML', { nodeId, outerHTML: html });
    return;
  }
  const mark = Math.random().toString(36).slice(2);
  mapEvaluateResult(
    await evaluate(
      send,
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); const ph = document.createElement('pagefork-ph'); ph.setAttribute('data-pagefork', ${JSON.stringify(mark)}); el.replaceChildren(ph); })()`,
    ),
  );
  const phId = await single(send, `pagefork-ph[data-pagefork="${mark}"]`);
  await send('DOM.setOuterHTML', { nodeId: phId, outerHTML: html });
}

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
  return {
    async send(tabId) {
      await ensure(tabId);
      return (method, params) => dbg.sendCommand({ tabId }, method, params);
    },
    forget: (tabId) => attached.delete(tabId),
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
  return (await send('Page.captureScreenshot', params)).data;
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
