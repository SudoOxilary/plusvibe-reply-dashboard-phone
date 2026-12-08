// Local / any-Node-host server: `node server.js`. Same API code as the Cloudflare Worker.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApi, missingConfig } from './src/app.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
loadDotEnv();

const missing = missingConfig(process.env);
if (missing.length) { console.error('Missing env vars: ' + missing.join(', ') + ' (see .env.example)'); process.exit(1); }

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/manifest.json': ['manifest.json', 'application/manifest+json'],
  '/favicon.png': ['favicon.png', 'image/png'],
  '/icon-256.png': ['icon-256.png', 'image/png'],
};
const PORT = Number(process.env.PORT) || 3000;

// Saved replies (templates + Calendly links) live in data/replies.json.
const REPLIES_FILE = path.join(dir, 'data', 'replies.json');
const fileStore = {
  get: () => (fs.existsSync(REPLIES_FILE) ? fs.readFileSync(REPLIES_FILE, 'utf8') : null),
  put: (v) => { fs.mkdirSync(path.dirname(REPLIES_FILE), { recursive: true }); fs.writeFileSync(REPLIES_FILE, v); },
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const file = STATIC[url.pathname];
  if (req.method === 'GET' && file) {
    res.writeHead(200, { 'Content-Type': file[1], 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(path.join(dir, 'public', file[0])));
  }
  if (!url.pathname.startsWith('/api/')) { res.writeHead(404); return res.end('Not found'); }

  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const request = new Request(url, { method: req.method, headers: req.headers, body: req.method === 'GET' ? undefined : body });
  const response = await handleApi(request, process.env, req.socket.remoteAddress, fileStore);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(PORT, () => console.log(`Unibox reply app on http://localhost:${PORT}`));

function loadDotEnv() {
  const f = path.join(dir, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
