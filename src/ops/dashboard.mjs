import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { renderIncidents } from './screen.mjs';

// A read-only loopback endpoint per invocation. A fresh opaque path prevents
// other tabs from guessing a report URL. No cross-origin access or mutations.
export async function startDashboard(store, port) {
  const route = '/' + randomUUID() + '/';
  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    const host = '127.0.0.1:' + server.address().port;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.method !== 'GET' || req.headers.host !== host ||
        (req.headers.origin && req.headers.origin !== 'http://' + host) ||
        ![undefined, 'same-origin', 'none'].includes(req.headers['sec-fetch-site']) ||
        ![route, route + 'state.json'].includes(req.url)) {
      res.writeHead(404).end();
      return;
    }
    try {
      const state = store.read();
      const html = req.url === route;
      const body = html ? renderIncidents(state, { live: true }) : JSON.stringify(state);
      res.setHeader('Content-Type', (html ? 'text/html' : 'application/json') + '; charset=utf-8');
      res.end(body);
    } catch {
      res.writeHead(503).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    url: `http://127.0.0.1:${server.address().port}${route}`,
    close() {
      return new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}
