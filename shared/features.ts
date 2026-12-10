/**
 * Value for value is locked off in this version, in two parts that can be unlocked separately
 * (QR boosts first). See "Payments are locked off" in the README.
 *
 * These are constants in the source on purpose, not settings: nothing in .env, in the browser's
 * storage or in a link can switch them on. Only the test build (`npm run build:unlocked`, which
 * swaps in features.unlocked.ts) and the tests turn them on.
 *
 * QR_BOOSTS: boosts by QR code, paid with the phone's own wallet. Off: no boost screen, no
 * /api/qr routes, no Lightning address is asked for anything.
 */
export const QR_BOOSTS = false as boolean;

/**
 * WALLET: a Nostr Wallet Connect wallet kept by the server, which pays from the TV. Off: no
 * /api/wallet or /api/boost routes, no phone pairing page, no wallet.json or keyring is read,
 * PaymentService refuses every call and nothing can reach the NWC client.
 */
export const WALLET = false as boolean;

/**
 * The automatic "Now listening" status (NIP-38) is locked off in this version. It is posted with
 * nobody looking, and a paid feed can put the listener's own address or code in any name, which no
 * filter can be sure to find. It can come back for shows that are found in a public podcast
 * directory, whose feeds are the same for everyone. Sharing by hand is not affected: what is
 * posted is shown first.
 */
export const AUTO_STATUS = false as boolean;
