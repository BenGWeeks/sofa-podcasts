/**
 * `npm start`: serve the built app (dist/) and its API on http://127.0.0.1:PORT, and nothing
 * else. No dependencies beyond Node itself. Sofa opens this address as a web app.
 */
import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi } from './api.ts';
import { loadEnv } from './env.ts';
import { log } from './log.ts';

const projectDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(projectDir, 'dist');
const env = loadEnv(projectDir);
const version = (JSON.parse(readFileSync(join(projectDir, 'package.json'), 'utf8')) as { version: string }).version;
const HOST = '127.0.0.1';
const hosts = [`127.0.0.1:${env.port}`, `localhost:${env.port}`];
const api = createApi({ env, version, allowedHosts: () => hosts });

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

/** Pictures and media come from podcast hosts anywhere; scripts only from here; sockets to Nostr relays. */
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  'img-src * data: blob:', 'media-src * blob:', "connect-src 'self' wss: ws://localhost:* ws://127.0.0.1:*",
  "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
].join('; ');

const server = createServer(async (req, res) => {
  try {
    if (!hosts.includes(req.headers.host ?? '')) { res.statusCode = 403; res.end(); return; }
    if (await api(req, res)) return;
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; res.end(); return; }
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://local').pathname);
    let file = normalize(join(distDir, path));
    if (!file.startsWith(distDir + sep) && file !== distDir) { res.statusCode = 404; res.end(); return; }
    // A single-page app: anything that is not a file is the page itself.
    try { if (!statSync(file).isFile()) file = join(distDir, 'index.html'); } catch { file = join(distDir, 'index.html'); }
    const body = readFileSync(file);
    res.setHeader('content-type', TYPES[extname(file)] ?? 'application/octet-stream');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    if (file.endsWith('index.html')) {
      res.setHeader('content-security-policy', CSP);
      res.setHeader('cache-control', 'no-cache');
    } else {
      res.setHeader('cache-control', path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
    }
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch (e) {
    log.error('request failed:', e);
    res.statusCode = 500;
    res.end();
  }
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { api.close(); server.close(); process.exit(0); });

server.listen(env.port, HOST, () => {
  log.info(`Sofa Podcasts ${version} on http://${HOST}:${env.port} (discovery: ${env.podcastIndexKey ? 'Podcast Index' : 'iTunes'})`);
  void api.warm();
});
