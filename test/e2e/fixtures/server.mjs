import http from 'node:http';

// Strict-CSP fixture pages: no inline script or style, Trusted Types required.
const CSP = "script-src 'self'; style-src 'self'; require-trusted-types-for 'script'";
const page = (title) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><link rel="stylesheet" href="/app.css"><script src="/app.js"></script></head><body><h1 id="h">${title}</h1><div id="box"><span>inner</span></div></body></html>`;

export function startFixtureServer(port = 0) {
  const server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end('window.__order = [];');
    if (path === '/app.css') return res.writeHead(200, { 'content-type': 'text/css' }).end('h1 { color: rgb(0, 0, 255); }');
    if (path === '/host') {
      const port = req.headers.host.split(':')[1];
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>Host</title></head><body><h1 id="h">Host</h1><iframe id="cross" src="http://localhost:${port}/framed"></iframe><iframe id="same" src="/framed?same"></iframe></body></html>`;
      return res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    }
    if (path === '/framed') {
      return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html><head><meta charset="utf-8"><title>Framed</title></head><body><h1 id="h">Framed</h1></body></html>');
    }
    if (path === '/page' || path === '/other') {
      return res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': CSP }).end(page(path === '/page' ? 'Fixture' : 'Other'));
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}
