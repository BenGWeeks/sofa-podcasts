/**
 * `npm start`: serve the built app (dist/) and its API on http://127.0.0.1:PORT, and nothing
 * else. No dependencies beyond Node itself. Sofa opens this address as a web app.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApi } from './api.ts';
import { loadEnv, type Env } from './env.ts';
import { log } from './log.ts';

const projectDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOST = '127.0.0.1';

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

/**
 * The service: the API and the built page, listening on 127.0.0.1. It contacts nothing by itself:
 * directories only when the page asks for a source that is switched on.
 */
export function serve(env: Env, version: string, distDir = join(projectDir, 'dist'), signals = false): Promise<Server> {
  const hosts = [`127.0.0.1:${env.port}`, `localhost:${env.port}`];
  const api = createApi({ env, version, allowedHosts: () => hosts });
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

  // Stopped (systemd, Ctrl+C): the payment side is closed first (only when it was started as the service).
  if (signals) for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { api.close(); server.close(); process.exit(0); });

  return new Promise((listening) => {
    server.listen(env.port, HOST, () => {
      log.info(`Sofa Podcasts ${version} on http://${HOST}:${env.port} (discovery: ${env.podcastIndexKey ? 'Podcast Index' : 'iTunes'})`);
      listening(server);
    });
  });
}

// `node server/main.ts`: the service, with .env.
const started = (): boolean => {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (started()) {
  const version = (JSON.parse(readFileSync(join(projectDir, 'package.json'), 'utf8')) as { version: string }).version;
  void serve(loadEnv(projectDir), version, undefined, true);
}
