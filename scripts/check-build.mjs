// `npm run check`, after the build: the page in dist/ is the release this version ships, QR
// boosts on and the wallet locked off.
//
// - The flags are the real exports of shared/features.ts (imported, not read as text), and must be
//   exactly QR_BOOSTS = true and WALLET = false.
// - The app is what dist/index.html loads: its module script, then every script and stylesheet
//   reachable from it. That app must hold the QR paths. No file anywhere in dist/ may hold the
//   wallet's: no NWC connection string, no wallet or boost route, no add-wallet screen or steps.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
// SOFA_DIST: another build folder (tests/check-build.test.ts only).
const dist = process.env.SOFA_DIST ?? join(root, 'dist');
const features = await import(new URL('../shared/features.ts', import.meta.url).href);

/** Strings only the wallet's code holds. */
export const WALLET_ONLY = ['nostr+walletconnect', '/api/wallet', '/api/boost', 'Add a wallet', 'Decide later', 'It went through', 'Sending through your wallet'];
/** Strings only the QR boost's code holds. */
export const QR_MARKERS = ['/api/qr/invoice', '/api/qr/paid', '/api/payment-details', 'Show QR code for'];

const problems = [];
if (features.QR_BOOSTS !== true) problems.push(`QR_BOOSTS must be true in this version (it is ${features.QR_BOOSTS})`);
if (features.WALLET !== false) problems.push(`WALLET must be false in this version (it is ${features.WALLET})`);

/** A path the page asks for ("/assets/x.js", "./x.js", "assets/x.js"), as a file in dist/, or null. */
function inDist(ref, from) {
  const clean = ref.split(/[?#]/)[0];
  const file = normalize(clean.startsWith('/') ? join(dist, clean) : clean.startsWith('./') || clean.startsWith('../') ? join(dirname(from), clean) : join(dist, clean));
  return file.startsWith(dist + sep) && existsSync(file) && statSync(file).isFile() ? file : null;
}

// Comments taken out first: a commented-out <script> loads nothing.
const html = (existsSync(join(dist, 'index.html')) ? readFileSync(join(dist, 'index.html'), 'utf8') : '').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
const entries = [...html.matchAll(/<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)].map((m) => inDist(m[1], join(dist, 'index.html'))).filter(Boolean);
if (!entries.length) problems.push('dist/index.html loads no app (no module script found in dist/)');
const styles = [...html.matchAll(/<link\b[^>]*\brel=["'](?:stylesheet|modulepreload)["'][^>]*\bhref=["']([^"']+)["'][^>]*>/gi)].map((m) => inDist(m[1], join(dist, 'index.html'))).filter(Boolean);

// Everything the entry can load: static and dynamic imports and Vite's preload lists name the files.
const reachable = new Set();
const queue = [...entries, ...styles];
while (queue.length) {
  const file = queue.shift();
  if (reachable.has(file)) continue;
  reachable.add(file);
  if (!file.endsWith('.js')) continue;
  for (const m of readFileSync(file, 'utf8').matchAll(/["'`]((?:\.{1,2}\/|\/?assets\/)[\w./-]+\.(?:js|css))["'`]/g)) {
    const next = inDist(m[1], file);
    if (next && !reachable.has(next)) queue.push(next);
  }
}
const app = [...reachable].map((f) => readFileSync(f, 'utf8')).join('\n');
for (const s of QR_MARKERS) if (!app.includes(s)) problems.push(`the app index.html loads lacks "${s}"`);

const files = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
for (const file of existsSync(dist) ? files(dist) : []) {
  if (!/\.(js|mjs|html|css|json|webmanifest|svg|map|txt)$/.test(file)) continue;
  const text = readFileSync(file, 'utf8');
  for (const s of WALLET_ONLY) if (text.includes(s)) problems.push(`${file.slice(dist.length + 1)} holds "${s}" (WALLET is off)`);
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`build matches this version: QR boosts on, wallet off (${reachable.size} files loaded from index.html)`);
