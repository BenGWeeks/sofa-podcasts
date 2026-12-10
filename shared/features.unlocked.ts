/**
 * The test build only (`npm run build:unlocked` → dist-unlocked/): QR boosts and the wallet on,
 * for trying the screens against a test server with a fake wallet. `npm start` never serves it,
 * and the real server always reads shared/features.ts.
 */
export const QR_BOOSTS = true as boolean;
export const WALLET = true as boolean;
export const AUTO_STATUS = false as boolean;
export const ZAPS = true as boolean;
