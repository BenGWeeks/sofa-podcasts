# Contributing to Sofa Podcasts

Thanks for helping make Sofa Podcasts better! Sofa Podcasts is a 10-foot podcast app for a living-room
TV PC, driven entirely by a TV remote, that [Sofa Launcher](https://github.com/BenGWeeks/sofa-launcher)
opens full screen. Bug reports, ideas, docs and code are all welcome.

**Found a security problem?** Please do not open a public issue. See [SECURITY.md](SECURITY.md).

## Write everything as if it were public

**This repository is public.** Anything you commit, including old commits, branches, issues, PR descriptions
and screenshots, can be read by anyone and stays in the history.

- **Never commit secrets.** That means no Podcast Index keys, `.env` files, Nostr private keys (`nsec1…`),
  `bunker://` or `nostr+walletconnect://` strings, Lightning wallet details, private (paid) feed
  addresses, SSH keys, Wi-Fi details, or anything copied from a browser profile or
  `~/.config/sofa-podcasts/`. Secrets belong in the gitignored `.env`, the OS keyring or your phone, never
  in source, tests, fixtures, docs or CI logs.
- **Use placeholders for anything personal or site-specific.** Prefer `example.com`,
  `feeds.example.com`, `alice@example.com` (a Lightning address), `192.0.2.10` (a documentation
  address) and `my-tv-pc` over real domains, IP addresses, hostnames, usernames, npubs or family members'
  names. Test fixtures are made up: fake feeds, fake keys and fake invoices. Real values go in your local
  `.env`, not in the repo.
  A detail the maintainer has made public on purpose is let through by exact phrase, from the
  `PRIVACY_ALLOWLIST` repository variable. Only the phrase standing on its own passes: a part of it, or a
  longer name or address containing it, is still caught.
- **Check screenshots and recordings before committing.** Take them on a fresh browser profile and a
  fresh data folder (`SOFA_PODCASTS_DATA=/tmp/sofa-podcasts-shots npm start`), not signed in to Nostr, with
  public podcasts only. Real screenshots can leak your subscriptions, your Nostr name and picture, a
  paid feed, a pairing code or an invoice.
- **If a secret is ever committed, treat it as leaked**, even if you delete it in a later commit, because it
  stays in the history. Rotate or revoke it first, then tell the maintainer privately (see
  [SECURITY.md](SECURITY.md)).
- **Keep third-party assets licence-clean.** Artwork and logos must be ones we're allowed to
  redistribute, with their source noted. The KnowAll AI name and logo are not covered by the MIT licence.

## Ways to contribute

- **Report a bug or suggest a feature** by opening an issue. Search existing issues first. Include the
  version (**Settings → About**), the browser, whether it ran inside Sofa Launcher, and the feed address if
  it is a public one. Never paste keys, `.env` contents or a private feed's address.
- **Pick up an issue.** Comment on it first so work isn't duplicated.
- **Improve the docs**, mostly the [README](README.md).

## Development setup

For development, use Node.js 24 (24.15.0 or newer in the 24.x line, as CI does) and npm: the tests'
jsdom needs it. The app itself runs on Node.js 22.18 or newer (`engines` in package.json). The small
server is TypeScript that Node runs directly, with no build step.

```sh
git clone https://github.com/BenGWeeks/sofa-podcasts.git
cd sofa-podcasts
npm ci
cp .env.example .env   # optional: a Podcast Index key, the store country, Nostr relays
npm run dev            # http://127.0.0.1:5173, with the same /api as the real server
```

To run it as the TV does: `npm run build`, then `npm start` (`http://127.0.0.1:5177`). The server writes
its few files to `~/.config/sofa-podcasts/` (or `SOFA_PODCASTS_DATA`), and the page keeps your library in
the browser's IndexedDB.

## Checks that must pass

CI runs this on every pull request. Run it locally before you push:

```sh
npm run check        # svelte-check (zero warnings) + Vitest + production build + build scan
```

That is `npm run typecheck`, `npm test`, `npm run build` and `scripts/check-build.ts`, which scans `dist/`
to confirm the built page matches `QR_BOOSTS`, `ZAPS` and `WALLET` in `shared/features.ts` (a plain
`npm run build` doesn't scan). CI also runs gitleaks over the whole history, and a check for the
maintainer's private details (skipped where its secret isn't available, such as pull requests from
forks).

## Code conventions

- **TypeScript strict mode**, Svelte 5 runes, and no new runtime dependencies without discussion.
- **Security first.** The server listens on 127.0.0.1 only and checks every API call's Host, Origin and
  `x-sofa-podcasts` header (which keeps web pages in a browser out, not other programs on the PC). Every server request for a feed document,
  chapters, a transcript, remote OPML or a payment lookup goes through the guarded fetcher (artwork and audio are loaded by the browser directly)
  (`server/safe-fetch.ts`), and fetched text is never rendered as HTML. Treat everything in a feed as
  untrusted.
- **Features are constants.** In `shared/features.ts`, `QR_BOOSTS` and `ZAPS` are on, and `WALLET`
  and `AUTO_STATUS` are off on purpose. Don't switch one, or add a way round one (a setting, an `.env`
  value, a query string). `npm run check` fails if the build doesn't match `QR_BOOSTS`, `ZAPS` and
  `WALLET` (it doesn't check `AUTO_STATUS`).
- **The signing key stays on the phone, and the TV pays nothing.** Nostr signing, zap requests
  included, goes through a NIP-46 remote signer only (the TV holds just a temporary pairing key); no
  note is posted from the user's account until they allow it, and every note is shown exactly before
  it is sent. Boosts and zaps are paid from the phone's own wallet.
- **Remote-only UX.** Every feature must be fully usable with arrows, OK and Back, with no hover-only
  controls. Each new screen puts the focus on its first useful item.
- **10-foot UI.** Size things in `rem` (1rem = 1% of the screen width), keep text at `--text-min` or
  larger, and use lime only for the focus (see "Look and brand" in the README).

## Testing

- **Unit tests** use Vitest, in `tests/`. Add tests for every behaviour change, especially feed parsing,
  library rules, payment checks, Nostr posting rules, the server's guards and remote focus.
- **Tests must not depend on the internet:** use made-up feeds, relays, signers, wallets and invoices,
  as the existing tests do. Loopback servers and sockets on 127.0.0.1 are fine; some tests use them.
- **On a real TV**, try remote handling, playback and anything that talks to Sofa Launcher inside Sofa
  itself. Note what you could and couldn't verify in the PR.

## Pull requests

1. Branch from `main`, and keep each PR **small and focused** on one change.
2. Use a [Conventional Commits](https://www.conventionalcommits.org/) style title in the imperative, e.g.
   `fix(boost): ask again when the feed changes`.
3. Describe **what changed, why, and how you verified it**, including what you couldn't test (e.g. "not tried
   on a physical remote").
4. **Include before/after screenshots for any UI change**, taken as described above.
5. Make sure the checks above pass, then address review comments until no threads are unresolved.
