// Serves the built site (out/) on http://localhost:3000, with the headers from out/_headers, to look at the real thing.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';

const OUT = new URL('../out/', import.meta.url).pathname;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.txt': 'text/plain',
  '.webp': 'image/webp', '.png': 'image/png', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.woff2': 'font/woff2', '.woff': 'font/woff' };

// read on every request, so a rebuild is picked up without restarting the preview
function siteHeaders() {
  try {
    const block = readFileSync(join(OUT, '_headers'), 'utf8').split('\n\n')[0].split('\n').slice(1);
    const headers = Object.fromEntries(block.map((line) => line.trim()).filter(Boolean).map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]));
    delete headers['Strict-Transport-Security'];         // this preview is plain http
    return headers;
  } catch { return {}; }                                 // not built yet
}

const BASE = (process.env.NEXT_PUBLIC_BASE_PATH || '').replace(/\/$/, '');
const port = Number(process.env.PORT) || 3000;
createServer(async (req, res) => {
  const headers = siteHeaders();
  let path;
  try { path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)); } catch { res.writeHead(400).end(); return; }
  if (BASE && path.startsWith(BASE)) path = path.slice(BASE.length) || '/';
  const file = join(OUT, path.endsWith('/') ? `${path}index.html` : path);
  if (!file.startsWith(OUT)) { res.writeHead(403).end(); return; }
  try {
    const body = await readFile(file);
    res.writeHead(200, { ...headers, 'content-type': TYPES[extname(file)] || 'application/octet-stream' }).end(body);
  } catch {
    const body = await readFile(join(OUT, '404.html')).catch(() => 'Not found');
    res.writeHead(404, { ...headers, 'content-type': 'text/html; charset=utf-8' }).end(body);
  }
}).listen(port, () => console.log(`Plut00 preview on http://localhost:${port}`));
