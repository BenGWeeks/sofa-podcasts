/**
 * Value for value (boosts by QR code, the wallet, streaming sats) is locked off in this version.
 * The server keeps the wallet and the daily budget; it stays off until Ben has approved a first
 * real payment. See "Payments are locked off" in the README.
 *
 * This is a constant in the source on purpose, not a setting: nothing in .env, in the
 * browser's storage or in a link can switch it on. With it off the server has no payment
 * endpoints and never reads wallet.json or the keyring, PaymentService refuses every call, and
 * the interface shows none of it. Only the test build (`npm run build:unlocked`, which swaps
 * in features.unlocked.ts) and the tests turn it on.
 */
export const PAYMENTS = false as boolean;

/**
 * The automatic "Now listening" status (NIP-38) is locked off in this version. It is posted with
 * nobody looking, and a paid feed can put the listener's own address or code in any name, which no
 * filter can be sure to find. It can come back for shows that are found in a public podcast
 * directory, whose feeds are the same for everyone. Sharing by hand is not affected: what is
 * posted is shown first.
 */
export const AUTO_STATUS = false as boolean;
