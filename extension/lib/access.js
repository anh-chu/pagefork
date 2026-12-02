// Pagefork starts with no site access (optional host permissions). These helpers name what to ask for.

// "https://a.com/*" for a web page, null for pages extensions can't edit (chrome://, the Web Store, file:// …).
export function originPattern(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    if (u.hostname === 'chromewebstore.google.com' || u.hostname === 'chrome.google.com') return null;
    return `${u.protocol}//${u.hostname}/*`;
  } catch {
    return null;
  }
}

export function noAccessMessage(url) {
  const o = originPattern(url);
  if (!o) return `Pagefork can't edit this kind of page (${url.slice(0, 80)}). Chrome doesn't let extensions change it.`;
  return `Pagefork doesn't have access to ${new URL(url).hostname} yet. Ask the user to click the Pagefork icon in Chrome's toolbar and allow access, then try again.`;
}
