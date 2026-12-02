// Save a sets bundle as a .json file from an extension page.
export function downloadBundle(bundle, names) {
  const slug = names.join('-').replace(/[^\w-]+/g, '-').slice(0, 60) || 'sets';
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `live-edit-${slug}-${bundle.exportedAt.slice(0, 10)}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
