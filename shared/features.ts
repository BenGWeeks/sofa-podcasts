/**
 * Value for value (boosts, streaming sats and the wallet) is locked off in this version. It
 * stays off until the wallet secret and the daily budget are kept by the server; see
 * "Payments are locked off" in the README.
 *
 * This is a constant in the source on purpose, not a setting: nothing in .env, in the
 * browser's storage or in a link can switch it on. With it off the server has no wallet
 * endpoint and never reads NWC_URL, no wallet is ever handed out, PaymentService refuses every
 * call, and the interface shows none of it.
 */
export const PAYMENTS = false as boolean;
