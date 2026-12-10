/**
 * Value for value comes in two parts that are unlocked separately. In this version QR boosts are
 * on and the wallet is locked off. See "QR boosts on, wallet locked off" in the README.
 *
 * These are constants in the source on purpose, not settings: nothing in .env, in the browser's
 * storage or in a link can switch them. Only the test build (`npm run build:unlocked`, which
 * swaps in features.unlocked.ts) and the tests turn the wallet on. `npm run check` scans the
 * built page to confirm it matches them (scripts/check-build.ts).
 *
 * QR_BOOSTS (on): boosts by QR code, paid with the phone's own wallet. The server asks the
 * show's Lightning address for an invoice, checks it, and the TV shows it; the TV pays nothing.
 * Off: no boost screen, no /api/qr routes, no Lightning address is asked for anything.
 */
export const QR_BOOSTS = true as boolean;

/**
 * WALLET (off): a Nostr Wallet Connect wallet kept by the server, which pays from the TV. Off: no
 * /api/wallet or /api/boost routes, no phone pairing page, no wallet.json or keyring is read,
 * PaymentService refuses every call and nothing can reach the NWC client. The page holds none of
 * its paths or screens.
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

/**
 * ZAPS (on, as Ben approved with the pairing fix): a QR boost goes as a NIP-57 zap when
 * everything for one is there: the recipient's Lightning address takes zaps and names their Nostr
 * account, and a Nostr signer is paired with posting approved. The phone's signer signs the zap
 * request; the TV still pays nothing. Without any of that it is a plain QR boost, and is called
 * one. Off: no /api/qr/zap-target route and no zap request is ever made or passed on.
 */
export const ZAPS = true as boolean;
