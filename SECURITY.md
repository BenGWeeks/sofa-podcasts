# Security Policy

Sofa Podcasts is a podcast app for a living-room TV PC. A small local server fetches podcast feeds
from the internet for the page, can hold a Podcast Index API key, and asks Lightning addresses for
invoices; the page can pair with a Nostr signer on your phone, which signs posts and zap requests. We take security reports seriously and
appreciate responsible disclosure.

## Supported versions

Security fixes are made against:

| Version                                                                        | Supported |
| ------------------------------------------------------------------------------ | --------- |
| `main` branch                                                                  | Yes       |
| Older commits                                                                  | No        |

Please update to the latest `main` before reporting, and check whether the issue still reproduces. The
version is shown in **Settings → About**.

## Reporting a vulnerability

**Please do not open a public issue, pull request or discussion for a security problem.**

Report it privately:

1. Go to the [Security tab](https://github.com/BenGWeeks/sofa-podcasts/security) of this repository and
   choose **Report a vulnerability** (GitHub private vulnerability reporting).
2. Describe the issue, the affected version or commit, the steps to reproduce, and the impact you expect.

**Never include secrets in a report.** Do not paste Podcast Index keys, `.env` files, Nostr private keys,
`bunker://` or `nostr+walletconnect://` strings, private (paid) feed addresses, or the contents of
`~/.config/sofa-podcasts/` or a browser profile. If you need to demonstrate an issue, use a throwaway
key, a throwaway Nostr account and a public feed. If you have accidentally exposed a real secret, revoke
or rotate it first (for example, a new Podcast Index key, or revoke the signer's connection in your signer
app), then tell us.

## What is in scope

- The Sofa Podcasts app in this repository: the page (`src/`), the local server (`server/`) and the code
  they share (`shared/`).
- The local server's guards: the loopback-only listener, the Host, Origin and `x-sofa-podcasts` header
  checks, and anything that lets another website, or a feed, use the API.
- The feed fetcher (`/api/fetch`, `/api/payment-details`): anything that lets a feed or a redirect reach
  this machine or the home network, get past the size and time limits, or have fetched text treated as
  HTML in the app's origin.
- Leaks of the Podcast Index key or secret, or of a private feed's address or token, into the page, a
  log, a Nostr post or a third party.
- QR boosts: reading who to pay from the feed, the feed confirmation, the LNURL-pay checks (metadata
  identity, amount, description hash, expiry) and anything that could make the TV show an invoice for
  someone the feed didn't name.
- Nostr: the NIP-46 pairing and session, the posting approval, and anything that could post without
  being shown first, post as another account, or reveal the private key.
- Zaps (NIP-57): the zap target lookup (`/api/qr/zap-target`), the zap request the phone signs and the
  server's check of it, and anything that could make a zap name more in public than the screen said, or
  use a signature after the account, the confirmed feed or the recipient changed.
- The locks in `shared/features.ts` and the build scan that checks them (`scripts/check-build.ts`):
  anything that switches a locked feature on without changing the source.
- Voice search's request to Sofa's control socket.
- The systemd user service in `deploy/`.

## What is out of scope

- Vulnerabilities in Sofa Launcher, the browser that shows the app, your signer app, your phone's
  wallet, podcast hosts, Podcast Index, Apple's directories or Nostr relays. Report those to their
  maintainers (Sofa Launcher has [its own policy](https://github.com/BenGWeeks/sofa-launcher/security)).
- What a podcast feed says: its titles, artwork, show notes and who it names to be paid are the
  publisher's. The app treats them as untrusted text, but a publisher paying the wrong person in their
  own feed is not a vulnerability here.
- Issues that need physical access to an unlocked PC, root on the machine, or malware already running as
  the same user. Other accounts on the same PC can reach the loopback server (see Voice search in the
  README); don't run it on a PC whose other users you don't trust.
- Anyone in the room with the remote being able to use the TV. That's the intended design.
- Social engineering, spam, or denial of service through volume.
- Findings from automated scanners without a demonstrated, realistic impact.

## What to expect

- We aim to **acknowledge your report within a few days**.
- We will investigate, keep you updated, and tell you whether we consider it a vulnerability.
- We follow **coordinated disclosure**: please give us reasonable time to ship a fix before you disclose
  publicly. We will agree a disclosure timeline with you, and credit you in the advisory and release notes if
  you wish.
- This is a small, volunteer-run project and we cannot offer a bug bounty.

## How Sofa Podcasts protects itself

- **Loopback only:** the server listens on `127.0.0.1` (port 5177 by default). Every API call must name
  this server in its Host header, come from its own origin (exactly `http://` and that Host, when the
  browser names one) and carry an `x-sofa-podcasts` header. That stops other websites open in a browser
  from using it; it does not stop other programs, or other accounts on the same PC, which can reach
  loopback too. Requests that change something must also name the page's origin, and their JSON bodies are
  size-capped (1 KB for a discovery switch).
- **Strict page:** `npm start` serves the built page with this Content Security Policy:
  `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src * data: blob:;
  media-src * blob:; connect-src 'self' wss: ws://localhost:* ws://127.0.0.1:*; frame-ancestors 'none';
  base-uri 'none'; form-action 'none'; object-src 'none'`, plus `nosniff` and `no-referrer`. Artwork and
  audio load from any host, and the page can open a socket to any `wss://` relay. (`npm run dev` sets no
  CSP.) Fetched feeds, chapters and transcripts
  are passed back as text, never as HTML. The font is bundled: the TV never calls a font host.
- **A guarded feed fetcher** for what feeds point to (feeds, chapters, transcripts, OPML) and for
  payment lookups (reading who to pay, Lightning addresses): http(s) only, no credentials in the address, every host name resolved and
  refused if any address isn't public (loopback, private, link-local, `.local` and the like, however it
  is written), the connection made only to the addresses checked, every redirect checked the same way,
  and size and time limits. A failed fetch is logged by kind only, never with the address, which can hold
  a private feed's token. Reading who to pay is https on every hop and strict UTF-8. Discovery (Apple's
  charts and search, Podcast Index) uses an ordinary fetch to those fixed hosts, and the browser loads
  artwork and audio straight from wherever the feed says.
- **The Podcast Index key stays on the server:** it signs each request there, never follows a redirect
  with a signed request, and is never sent to the page (which is told only whether a key is set). The key
  and secret are scrubbed from the server's log.
- **Sources you switch off are never contacted:** Settings → Discovery switches Apple and Podcast Index
  on and off; the server refuses a switched-off source's requests and aborts any under way.
- **Your signing key stays on your phone:** Nostr signing is only through a NIP-46 remote signer (such
  as Amber). The TV makes its own temporary pairing key (a throwaway client key) and keeps it, with the
  bunker's address, in its browser profile; anything that looks like a private key (`nsec1…`, 64 hex
  digits) is refused with a warning. It asks the signer only for `get_public_key`, `sign_event:1` and,
  with zaps on, `sign_event:9734`. Pairing itself sends NIP-46 requests through the relays, signed with
  the pairing key. No note is posted from your account until you choose **Allow posting**, and every
  note is shown exactly before it is sent. The text the app writes for a note names no link, tag,
  episode or show; a message you type is sent as you wrote it (trimmed, control characters turned into spaces, at most
  500 characters), so a link or a title you type can become public. In this version the only note is
  Share: the separate "Also post on Nostr" boost note needs the wallet, which is off. A boost message
  can still become public, in a zap: the recipient's zap receipt publishes the zap request, message
  included.
- **What relays and hosts can see:** reading comments, where they are on, asks the configured relays
  (and Fountain's) about the episodes you look at, and "From people you follow" sends your public key to the configured relays
  to read your follow list, then asks about the people on it. Podcast hosts see the server's requests
  for feeds and the browser's for artwork and audio, as with any podcast app.
- **The TV pays nothing:** a boost is shown as a QR code for an invoice from the show's Lightning
  address, and you pay it with your phone's own wallet. The first tip for a show asks you to confirm
  its feed: the address it was finally read from, and its `podcast:guid`. Boost asks again when either
  differs. Recipients or anything else changed in the feed under the same address and guid don't ask
  again: who is paid is whoever that feed names, shown before each boost. The server checks that the Lightning address's
  metadata names that address and no other, that the invoice is for exactly the amount asked, that its
  description hash matches, and that it has not expired.
- **Zaps are signed on the phone, and still paid from it:** a boost **can** go as a NIP-57 zap when
  all of these hold: a signer is paired and posting is allowed; the Lightning address takes zaps
  (`allowsNostr`, a `nostrPubkey`, and a NIP-05 answered by that same host naming the recipient); at
  least one configured relay can be named in public; and the phone's signer returns a valid signature.
  Otherwise (a declined or timed-out signature included) it can go as a plain boost, provided the
  confirmed feed and recipient still match. The zap request
  (kind 9734) is signed by your phone's signer; your key never reaches the TV, and the TV still pays
  nothing. Before a zap the screen says what becomes public: your account, the amount, your message,
  and the episode or show ids only for a show opened from a public directory, or one whose comments
  you turned on past the warning (turning comments on for a show you added by its address also lets
  its ids go in a zap; the app can't tell for itself that such a feed is public). The server accepts
  the signed request only in exactly the form the page makes, puts those exact bytes in the LNURL
  callback, and checks that the invoice's description hash is the SHA-256 of them. After any wait for
  the signer, the confirmed feed and the recipient are checked again: if either changed, nothing is
  asked for, not even a plain boost. If the account or the posting approval changed, or an id that was signed
  has since lost its permission, the signature isn't used and it goes as a plain boost.
- **Features are constants, not settings:** they live in `shared/features.ts`, so nothing in `.env`,
  the browser's storage or a link can switch one:
  - `QR_BOOSTS` (on): boosts by QR code, paid from the phone.
  - `ZAPS` (on): a QR boost can go as a NIP-57 zap, as above.
  - `WALLET` (off): no wallet kept by the server, no `/api/wallet` or `/api/boost` routes, no phone
    pairing page for a wallet, and no wallet file or keyring is read. The TV can't pay.
  - `AUTO_STATUS` (off): no automatic "Now listening" (NIP-38) posts.

  `npm run check` (not a plain `npm run build`) then scans `dist/` (`scripts/check-build.ts`): it
  requires `QR_BOOSTS` and `ZAPS` on and `WALLET` off, the QR and zap paths (`/api/qr/zap-target`,
  `sign_event:9734`) in the built page, and no wallet path or screen. It doesn't check `AUTO_STATUS`.
- **Voice search:** the server sends Sofa's control socket one fixed request, with nothing from the page
  in it, and only when the socket belongs to the same user. The app never touches a microphone.
- **Pinned CI:** every GitHub Action is pinned to a full commit SHA, and each job gets only the permissions
  it needs. gitleaks scans the whole history. A check for the maintainer's private details starts on
  every pull request and push to `main`, and is skipped where its `PRIVACY_DENYLIST` secret isn't
  available (pull requests from forks, for example).
