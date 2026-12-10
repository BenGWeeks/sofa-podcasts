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

/**
 * The automatic "Now listening" status (NIP-38) is locked off in this version. It is posted with
 * nobody looking, and a paid feed can put the listener's own address or code in any name, which no
 * filter can be sure to find. It can come back for shows that are found in a public podcast
 * directory, whose feeds are the same for everyone. Sharing by hand is not affected: what is
 * posted is shown first.
 */
export const AUTO_STATUS = false as boolean;
