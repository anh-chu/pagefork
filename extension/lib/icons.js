// Small stroke icons (24-unit grid), built as SVG nodes so they work under the extension's CSP.
const PATHS = {
  // two offset boxes: one thing standing in for another
  replace: ['M4 8.5A1.5 1.5 0 0 1 5.5 7H13a1.5 1.5 0 0 1 1.5 1.5V16A1.5 1.5 0 0 1 13 17.5H5.5A1.5 1.5 0 0 1 4 16z', 'M9.5 7V5.5A1.5 1.5 0 0 1 11 4h7.5A1.5 1.5 0 0 1 20 5.5V13a1.5 1.5 0 0 1-1.5 1.5H14.5'],
  // a box with something added beside it
  reshape: ['M4 6.5A1.5 1.5 0 0 1 5.5 5h7A1.5 1.5 0 0 1 14 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 4 17.5z', 'M18 9v6', 'M15 12h6'],
  // a drop: new paint on the same shape
  restyle: ['M12 3.5c3 3.6 5.5 6.6 5.5 9.8a5.5 5.5 0 0 1-11 0c0-3.2 2.5-6.2 5.5-9.8z'],
  // crosshair corners: found on the page, not saved
  detected: ['M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8', 'M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8', 'M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16', 'M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16', 'M12 10v4', 'M10 12h4'],
  back: ['m14.5 6-6 6 6 6'],
  copy: ['M8 8.5A1.5 1.5 0 0 1 9.5 7h8A1.5 1.5 0 0 1 19 8.5v10a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 8 18.5z', 'M16 7V5.5A1.5 1.5 0 0 0 14.5 4h-8A1.5 1.5 0 0 0 5 5.5v10A1.5 1.5 0 0 0 6.5 17H8'],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  scan: ['M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8', 'M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8', 'M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16', 'M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16', 'M7.5 12h9'],
  panel: ['M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z', 'M14.5 5v14'],
  lock: ['M6 11.5A1.5 1.5 0 0 1 7.5 10h9a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 18.5z', 'M8.5 10V7.5a3.5 3.5 0 0 1 7 0V10'],
  stack: ['m12 4 8 4-8 4-8-4z', 'm4 12 8 4 8-4', 'm4 16 8 4 8-4'],
};

export function icon(name) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'i');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of PATHS[name] ?? []) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}
