import { urlMatches } from '../extension/lib/match.js';

const MAX_LISTED = 20;
const UNSAFE = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

export function escapeText(s) {
  return String(s ?? '').replace(UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function listTabs(tabs) {
  const lines = tabs.slice(0, MAX_LISTED).map((t) => `  ${t.id} ${escapeText(t.url)} ${escapeText(t.title)}`);
  if (tabs.length > MAX_LISTED) lines.push(`  …and ${tabs.length - MAX_LISTED} more`);
  return lines.join('\n');
}

// arg: integer or numeric string = tabId; string with `*` = glob; other string = URL substring.
export function resolveTab(arg, tabs) {
  let matches;
  if (typeof arg === 'number' || (typeof arg === 'string' && /^\d+$/.test(arg))) {
    const id = Number(arg);
    matches = tabs.filter((t) => t.id === id);
    if (!matches.length) throw new Error(`No tab matches id ${id}. Open tabs:\n${listTabs(tabs)}`);
  } else if (typeof arg === 'string' && arg) {
    const glob = arg.includes('*');
    matches = tabs.filter((t) => (glob ? urlMatches(arg, t.url) : t.url.includes(arg)));
    if (!matches.length) throw new Error(`No tab matches "${escapeText(arg)}". Open tabs:\n${listTabs(tabs)}`);
  } else {
    throw new Error('tab must be a tabId or a URL substring/glob');
  }
  if (matches.length > 1) {
    throw new Error(`${matches.length} tabs match "${escapeText(arg)}"; pass a tabId or a more specific pattern:\n${listTabs(matches)}`);
  }
  return matches[0];
}
