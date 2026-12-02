(() => {
  if (document.getElementById('leb-focus')) return;
  const rows = [...document.querySelectorAll('.athing.submission')];
  const pts = (r) => parseInt(r.nextElementSibling?.querySelector('.score')?.textContent) || 0;
  const bar = document.createElement('div');
  bar.id = 'leb-focus';
  bar.style.cssText = 'position:sticky;top:0;z-index:9;display:flex;gap:12px;align-items:center;max-width:892px;margin:12px auto;padding:12px 14px;border-radius:12px;background:#21262d;color:#e6edf3;font:14px system-ui;box-shadow:0 8px 24px rgba(0,0,0,.35)';
  const label = document.createElement('span');
  const range = Object.assign(document.createElement('input'), { type: 'range', min: 0, max: 300, step: 10, value: 100 });
  range.style.cssText = 'flex:1;accent-color:#ff2d75';
  const apply = () => {
    let shown = 0;
    for (const r of rows) {
      const hide = pts(r) < +range.value;
      r.style.display = r.nextElementSibling.style.display = r.nextElementSibling.nextElementSibling.style.display = hide ? 'none' : '';
      if (!hide) shown++;
    }
    label.textContent = `Focus: ${range.value}+ points · ${shown} of ${rows.length} stories`;
  };
  range.oninput = apply;
  bar.append(label, range);
  document.querySelector('#hnmain').before(bar);
  apply();
})();
