// Picks iframes by URL glob from webNavigation.getAllFrames() results. Pure: used by the bridge, the extension and tests.
import { urlMatches } from './match.js';

const MAX_LISTED = 20;
const UNSAFE = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;
const esc = (s) => String(s ?? '').replace(UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

// Every subframe (never the top frame) whose URL matches the glob.
export const framesFor = (frames, glob) => frames.filter((f) => f.frameId !== 0 && urlMatches(glob, f.url));

function list(frames) {
  const lines = frames.slice(0, MAX_LISTED).map((f) => `  ${f.frameId} ${esc(f.url)}`);
  if (frames.length > MAX_LISTED) lines.push(`  …and ${frames.length - MAX_LISTED} more`);
  return lines.join('\n');
}

// Exactly one matching subframe -> {frameId, documentId, url}; none or several -> an error that names the frames.
export function pickFrame(frames, glob) {
  const hits = framesFor(frames, glob);
  if (!hits.length) {
    const subs = frames.filter((f) => f.frameId !== 0);
    throw new Error(`No frame in this tab matches "${esc(glob)}".${subs.length ? ` Frames:\n${list(subs)}` : ' The tab has no iframes.'}`);
  }
  if (hits.length > 1) throw new Error(`${hits.length} frames match "${esc(glob)}"; pass a more specific frame pattern:\n${list(hits)}`);
  const { frameId, documentId, url } = hits[0];
  return { frameId, documentId, url };
}
