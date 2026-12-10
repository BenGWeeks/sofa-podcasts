/**
 * The test build only (`npm run build:unlocked` → dist-unlocked/): payments on, for trying the
 * screens against a test server with a fake wallet. `npm start` never serves it, and the real
 * server always reads shared/features.ts.
 */
export const PAYMENTS = true as boolean;
export const AUTO_STATUS = false as boolean;
