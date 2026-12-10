// `npm run check`, after the build: the page in dist/ matches shared/features.ts. With QR boosts
// on and the wallet locked off, the QR paths are there and nothing of the wallet is: no NWC
// connection string, no wallet or boost route, no add-wallet or pairing page, no wallet steps.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
const features = readFileSync(join(root, 'shared/features.ts'), 'utf8');
const on = (name) => new RegExp(`export const ${name} = true\\b`).test(features);

/** Strings only the wallet's code holds. */
const WALLET_ONLY = ['nostr+walletconnect', '/api/wallet', '/api/boost', 'Add a wallet', 'Decide later', 'It went through', 'Sending through your wallet'];
/** Strings only the QR boost's code holds. */
const QR_ONLY = ['/api/qr/invoice', '/api/qr/paid', '/api/payment-details', 'Show QR code for'];

const files = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
const text = files(dist).filter((f) => /\.(js|html|css|json|webmanifest|svg)$/.test(f)).map((f) => readFileSync(f, 'utf8')).join('\n');
const problems = [];
for (const s of WALLET_ONLY) if (!on('WALLET') && text.includes(s)) problems.push(`WALLET is off but the build holds "${s}"`);
for (const s of QR_ONLY) {
  if (on('QR_BOOSTS') && !text.includes(s)) problems.push(`QR_BOOSTS is on but the build lacks "${s}"`);
  if (!on('QR_BOOSTS') && text.includes(s)) problems.push(`QR_BOOSTS is off but the build holds "${s}"`);
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`build matches the features: QR boosts ${on('QR_BOOSTS') ? 'on' : 'off'}, wallet ${on('WALLET') ? 'on' : 'off'}`);
