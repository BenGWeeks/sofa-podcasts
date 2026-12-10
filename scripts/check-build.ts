// `npm run check`, after the build: the page in this repo's dist/ is the release this version
// ships, QR boosts on and the wallet locked off. `node scripts/check-build.ts` always scans the
// repo's own dist/ (nothing in the environment can point it elsewhere); the tests call scanBuild
// on made-up builds.
//
// - The flags are the real exports of shared/features.ts (imported, not read as text), and must be
//   exactly QR_BOOSTS = true, WALLET = false and ZAPS = true.
// - The app is what index.html loads (comments taken out): its module script, then every script
//   and stylesheet reachable from it. That app must hold the QR paths. No file anywhere in the
//   build may hold the wallet's: no NWC connection string, no wallet or boost route, no add-wallet
//   screen or steps. The zaps are on: the app must hold the zap target route and the signer
//   permission for zap requests.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QR_BOOSTS, WALLET, ZAPS } from '../shared/features.ts';

export const DIST = join(fileURLToPath(new URL('..', import.meta.url)), 'dist');

/** Strings only the wallet's code holds. */
export const WALLET_ONLY = ['nostr+walletconnect', '/api/wallet', '/api/boost', 'Add a wallet', 'Decide later', 'It went through', 'Sending through your wallet'];
/** Strings only the zaps' code holds. */
export const ZAP_ONLY = ['/api/qr/zap-target', 'sign_event:9734', 'Public on Nostr', 'Approve the zap', 'As a zap it is public', 'if this becomes a zap'];
/** Strings the zaps' code must bring (ZAPS on). */
export const ZAP_MARKERS = ['/api/qr/zap-target', 'sign_event:9734'];
/** Strings only the QR boost's code holds. */
export const QR_MARKERS = ['/api/qr/invoice', '/api/qr/paid', '/api/payment-details', 'Show QR code for'];

export interface ScanResult {
  problems: string[];
  /** Files index.html loads, directly or not. */
  loaded: number;
}

/** Scan the build in `dir`. `flags`: the features (tests only; the CLI uses shared/features.ts). */
export function scanBuild(dir: string, flags: { QR_BOOSTS: boolean; WALLET: boolean; ZAPS: boolean } = { QR_BOOSTS, WALLET, ZAPS }): ScanResult {
  const problems: string[] = [];
  if (flags.QR_BOOSTS !== true) problems.push(`QR_BOOSTS must be true in this version (it is ${flags.QR_BOOSTS})`);
  if (flags.WALLET !== false) problems.push(`WALLET must be false in this version (it is ${flags.WALLET})`);
  if (flags.ZAPS !== true) problems.push(`ZAPS must be true in this version (it is ${flags.ZAPS})`);

  /** A path the page asks for ("/assets/x.js", "./x.js", "assets/x.js"), as a file in the build, or null. */
  const inBuild = (ref: string, from: string): string | null => {
    const clean = ref.split(/[?#]/)[0]!;
    const file = normalize(clean.startsWith('/') ? join(dir, clean) : clean.startsWith('./') || clean.startsWith('../') ? join(dirname(from), clean) : join(dir, clean));
    return file.startsWith(dir + sep) && existsSync(file) && statSync(file).isFile() ? file : null;
  };

  const index = join(dir, 'index.html');
  // Comments taken out first: a commented-out <script> loads nothing.
  const html = (existsSync(index) ? readFileSync(index, 'utf8') : '').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  const entries = [...html.matchAll(/<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)].map((m) => inBuild(m[1]!, index)).filter((f): f is string => !!f);
  if (!entries.length) problems.push('index.html loads no app (no module script found in the build)');
  const styles = [...html.matchAll(/<link\b[^>]*\brel=["'](?:stylesheet|modulepreload)["'][^>]*\bhref=["']([^"']+)["'][^>]*>/gi)].map((m) => inBuild(m[1]!, index)).filter((f): f is string => !!f);

  // Everything the entry can load: static and dynamic imports and Vite's preload lists name the files.
  const reachable = new Set<string>();
  const queue = [...entries, ...styles];
  while (queue.length) {
    const file = queue.shift()!;
    if (reachable.has(file)) continue;
    reachable.add(file);
    if (!file.endsWith('.js')) continue;
    for (const m of readFileSync(file, 'utf8').matchAll(/["'`]((?:\.{1,2}\/|\/?assets\/)[\w./-]+\.(?:js|css))["'`]/g)) {
      const next = inBuild(m[1]!, file);
      if (next && !reachable.has(next)) queue.push(next);
    }
  }
  const app = [...reachable].map((f) => readFileSync(f, 'utf8')).join('\n');
  for (const s of QR_MARKERS) if (!app.includes(s)) problems.push(`the app index.html loads lacks "${s}"`);
  if (flags.ZAPS) for (const s of ZAP_MARKERS) if (!app.includes(s)) problems.push(`the app index.html loads lacks "${s}" (ZAPS is on)`);

  const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
  for (const file of existsSync(dir) ? files(dir) : []) {
    if (!/\.(js|mjs|html|css|json|webmanifest|svg|map|txt)$/.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    for (const s of WALLET_ONLY) if (text.includes(s)) problems.push(`${file.slice(dir.length + 1)} holds "${s}" (WALLET is off)`);
    if (!flags.ZAPS) for (const s of ZAP_ONLY) if (text.includes(s)) problems.push(`${file.slice(dir.length + 1)} holds "${s}" (ZAPS is off)`);
  }
  return { problems, loaded: reachable.size };
}

// Run as a script: the repo's own dist/, and only that.
const asScript = (() => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (asScript) {
  const { problems, loaded } = scanBuild(DIST);
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log(`build matches this version: QR boosts and zaps on, wallet off (${loaded} files loaded from index.html)`);
}
