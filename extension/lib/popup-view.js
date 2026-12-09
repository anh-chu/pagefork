const short = (s, n = 70) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// One line per edit: Claude's note when it left one, else the edit itself.
export function describeEdit(e) {
  if (e.note) return e.note;
  if (e.kind === 'html') return `Replace ${e.payload.selector}`;
  if (e.kind === 'component') return `Component ${e.payload.name} (${e.payload.match.selector})`;
  if (e.kind === 'css') return short(e.payload.css);
  return short(e.payload.code);
}

