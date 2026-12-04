// Pure URL-pattern helpers shared by the extension and the bridge (no chrome.* here).
// Strings are compared literally: no URL parsing, so U+00A0 and %20 stay distinct.

const globBody = (glob, star) =>
  glob
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join(star);

// `*` matches anything. In the scheme and host of a pattern that spells out a path (https://*.a.com/…) it stays inside
// that part, so it can't reach a look-alike in another site's path or query.
export function globToRegExp(glob) {
  const m = /^([a-z*][a-z0-9+.*-]*:\/\/)([^/]*)(\/[\s\S]*)$/i.exec(glob);
  if (!m) return new RegExp(`^${globBody(glob, '[\\s\\S]*')}$`);
  return new RegExp(`^${globBody(m[1], '[a-z0-9+.-]*')}${globBody(m[2], '[^/?#]*')}${globBody(m[3], '[\\s\\S]*')}$`);
}

export function stripHash(url) {
  const i = url.indexOf('#');
  return i === -1 ? url : url.slice(0, i);
}

export function stripQuery(url) {
  const base = stripHash(url);
  const i = base.indexOf('?');
  return i === -1 ? base : base.slice(0, i);
}

// origin + path of a URL, the default pattern for persisted edits.
export function defaultPattern(url) {
  return stripQuery(url);
}

// A pattern without `?` also matches a URL carrying a query string.
export function urlMatches(pattern, url) {
  if (!pattern || typeof url !== 'string') return false;
  const re = globToRegExp(pattern);
  if (re.test(stripHash(url))) return true;
  return !pattern.includes('?') && re.test(stripQuery(url));
}

// Pattern-vs-pattern comparison used by clear_edits.
export function patternCovers(arg, stored) {
  if (arg === '*') return true;
  return arg === stored || globToRegExp(arg).test(stored);
}
