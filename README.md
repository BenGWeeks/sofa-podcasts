# Sofa Podcasts

<img src="assets/brand/logo-512.png" alt="" width="96" align="right">

A [KnowAll AI](https://knowall.ai) app. A podcast app for the living-room TV, driven by a TV remote: arrows, OK, Back and the media
keys. It runs as a small local web app that Sofa Launcher
opens full screen, next to Netflix, YouTube and the rest.

It speaks the open podcast standards (RSS, OPML, and the Podcasting 2.0 namespace: chapters,
transcripts and value-for-value), so it works with the same feeds as any other podcast app.
It is its own app with its own design, and is not affiliated with any other podcast app.

> Working name. Version 0.1: the first working version.

## What it does

- **10-foot interface.** Everything works with arrows, OK and Back. Lime means "you are
  here": one lime outline on a card, or a lime button, and nothing else on the screen looks like
  it. Each new screen puts the focus on its first useful item, and text is readable from the
  sofa (sized for 4K, nothing smaller than 24 px at 1080p). No hover-only controls. The only
  typing is search, with an on-screen keyboard (a plugged-in keyboard, paste and Sofa's own
  keyboard work too: typed text followed by Enter searches).
- **Voice search.** A microphone button beside the search box, when Sofa offers it: press OK, say
  what you want, and the first result is focused (see [Voice search](#voice-search)).
- **Home, Search, Library**, and a gear for Settings. Home always has something to play: what
  you were listening to, new episodes and your shows, then Apple's charts (Trending, News,
  Comedy, True crime, History, Science) and, with a Podcast Index key, the Lightning shows.
  Library has Up next and your shows.
- **Media keys.** Play/pause, next/previous and seek work through the browser's Media Session,
  which is also how Sofa's "now playing" (and Nod.ie) sees what's playing, over MPRIS.
- **Discovery**, two switches in Settings → Discovery, kept by the local server
  (`~/.config/sofa-podcasts/sources.json`), so every tab and every restart has the same ones. A
  source switched off is never contacted: the server fetches nothing at start, asks the switches
  as it sends each directory request (follow-up lookups and refreshes behind a saved chart
  included), aborts that source's requests still under way when it is switched off, and answers
  403 to any tab asking for it. Settings sends only the switch you pressed, which the server
  merges into what it keeps (another tab's choice of the other switch stands) and saves to a
  temporary file renamed over the old one; if that fails, nothing changes and Settings says
  "Couldn't save that setting". The page asks no source for anything until the server has said
  which are on, and keeps no copy of its own.
  - **Apple Podcasts (charts and search)** (on unless switched off): Home's Trending and category
    rows, from Apple's keyless charts for `PODCAST_COUNTRY`, and Search while Lightning shows are
    off.
  - **Lightning shows (Podcast Index)**: with a [Podcast Index](https://podcastindex.org) key,
    on unless switched off; without one, Settings says "Needs a Podcast Index key". A Home row of
    shows whose feeds carry a `podcast:value` block, so they can be tipped, like Fountain's: the
    most popular such feeds (`/podcasts/bytag?podcast-value`) that are live, in English and
    recent (the newest episode in the last 60 days when Podcast Index gives its date; `bytag`
    documents only `lastUpdateTime`, when the feed last changed, which is used otherwise), each
    card with a small bolt. While it is on, Search uses Podcast Index and marks the
    value-enabled results with the bolt (as best it can: a failed marking lookup leaves them
    unmarked).

  With both off, Home shows only your own rows (continue listening, new episodes and your
  shows; with none, "Paste a feed address" and "Turn on a source in Settings"), and Search says
  "Search is off. Turn on a source in Settings, or paste a feed address.": a pasted feed
  address still opens.
  The last good charts and Lightning shows are kept on disk and shown at once, so Home works
  when a directory doesn't answer. A feed address typed into Search opens that feed. The bolt is
  only a hint from the directory: tipping, where unlocked, reads who to pay from the feed itself.
- **Library.** Subscribe and unsubscribe; OPML import; new episodes across your shows; per-show
  episode lists; played/unplayed; resume where you left off; an Up next queue that plays on by
  itself. All kept on the TV, in the app's own browser profile (IndexedDB).
- **Playback.** Audio and video podcasts, speed (0.8× to 2×), back 15 s and forward 30 s,
  Podcasting 2.0 chapters (with chapter art, and next/previous jump by chapter), and
  transcripts shown as a big "lyrics" view of the line being spoken. Full-screen Now playing
  with artwork.
- **Value for value (Lightning): locked off in this version.** The code is here, but nothing
  can pay and the screens don't show it; see [Payments are locked off](#payments-are-locked-off).
  When unlocked: reads `podcast:value` blocks (recipients and splits). Boosts with an optional message, and streaming sats per minute, paid through Nostr Wallet
  Connect: keysend to node recipients, or LNURL-pay for Lightning-address recipients.
  Off by default, with a daily budget (see [Payment safety](#payment-safety)).
- **Nostr.** A Share button (kind 1 note with the episode
  link and time), and boost messages can also go to Nostr. Signing only through a NIP-46 remote
  signer such as Amber: your key stays on your phone (see [Nostr](#nostr)).

## Quick start (a development PC)

Needs Node.js 22.18 or newer (the small server is TypeScript that Node runs directly, with no
flags: Node strips the types itself, by default since 22.18).

```bash
npm install
cp .env.example .env        # optional: add keys (below)
npm run dev                 # http://127.0.0.1:5173 with the API
```

`npm run check` runs svelte-check, the tests and a production build.

## Setup

All settings live in `.env` (gitignored; `.env.example` lists them) and on the Settings
screen. Never commit `.env`.

### Podcast Index key (recommended)

1. Sign up for a free key at <https://api.podcastindex.org/signup>.
2. Put it in `.env`:
   ```
   PODCASTINDEX_API_KEY=your-key
   PODCASTINDEX_API_SECRET=your-secret
   ```
3. Restart the server. Settings → Discovery now has a "Lightning shows (Podcast Index)" switch,
   on, and Settings → About says "Search via Podcast Index".

The key and secret stay on the local server, which signs each request and never lets a signed
request follow a redirect (the key would go with it): neither is ever sent to the page, which
is told only whether a key is set. Without a key, search uses Apple's iTunes Search API (while
its switch is on). The charts always come from Apple's iTunes RSS feeds for `PODCAST_COUNTRY`
(default `gb`), then Apple's newer marketing feed if that fails.

### A wallet for boosts and streaming sats (not in this version)

This is how it will work once payments are unlocked. Until then `NWC_URL`, `NWC_MOCK` and
`DAILY_BUDGET_SATS` are ignored.

1. In a wallet that offers **Nostr Wallet Connect** (NWC), create a new connection for this app
   **with its own spending limit** (a budget in the wallet itself is the strongest cap).
2. Either put the `nostr+walletconnect://…` string in `.env` as `NWC_URL=…`, or choose
   Settings → Value for value → Wallet → Connect on the TV and paste it (a keyboard plugged into
   the TV works; the string is shown masked).
3. Set a daily budget: `DAILY_BUDGET_SATS` in `.env` is the default; the − and + on the Settings
   screen change it.
4. Switch **Payments** on in Settings. It asks you to confirm. Nothing is ever paid while it is
   off, whatever `.env` says.
5. Streaming sats: on a show's page, choose **Streaming sats: Off** to switch it on for that show
   (it asks first). The rate per minute is in Settings.

To try the screens without real money, set `NWC_MOCK=true`: a pretend wallet answers
"paid" to everything and moves nothing. Settings shows "Pretend wallet".

### Voice search

Nothing to set up: the microphone button appears when Sofa's control socket is there
(`$XDG_RUNTIME_DIR/sofa-launcher/control.sock`) and belongs to the same user. Sofa needs to be a
version that can listen for an app, and this app's tile there must have the id `sofa-podcasts`.

This app never touches a microphone. Sofa does the listening, shows its listening bar, and sends
back the words. The page asks its own server, and the server sends Sofa one fixed request with
nothing from the page in it, one at a time. Back, or closing the dialog, stops Sofa listening.
One press of OK is one request: a held OK is ignored, and nothing is tried again by itself.

Websites open in a browser on this PC can't make that request. Other **accounts on the same PC**
can: the server answers on loopback, which they share, and Sofa then listens as if you had
pressed the button (its bar shows). Don't run this on a PC whose other users you don't trust.

### Nostr pairing (optional)

1. Settings → Nostr → **Pair signer**. A `nostrconnect://` QR code appears.
2. Scan it with your signer app (for example Amber) and approve. Or choose **Use bunker://**
   and paste a `bunker://` string from your signer.
3. Choose **Allow posting**: Nostr posts are public and permanent, so nothing is posted until
   you allow it (the first Share asks too).

Relays come from `NOSTR_RELAYS` in `.env` (wss:// only).

## Run it on the TV, inside Sofa

Sofa opens web apps in a Chromium app window with a profile of their own, and allows plain
http only on loopback or the local network. So the app is served on `http://127.0.0.1:5177`
by its small server, and Sofa opens that address.

1. On the TV PC, clone the project, then build it:
   ```bash
   cd ~/GitHub/sofa-podcasts
   npm ci && npm run build
   cp .env.example .env   # and fill in what you use
   ```
2. Run the server at login as a **systemd user service** (no root needed):
   ```bash
   mkdir -p ~/.config/systemd/user
   cp deploy/sofa-podcasts.service ~/.config/systemd/user/
   # Check WorkingDirectory and the node path (`command -v node`) in that file.
   systemctl --user daemon-reload
   systemctl --user enable --now sofa-podcasts
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5177/   # 200
   ```
   It listens on 127.0.0.1 only. Logs: `journalctl --user -u sofa-podcasts`.
3. Add the app to Sofa's `config.toml` (`~/.config/sofa-launcher/config.toml`):
   ```toml
   [[apps]]
   id = "sofa-podcasts"
   name = "Sofa Podcasts"
   type = "web"
   url = "http://127.0.0.1:5177/"
   searchUrl = "http://127.0.0.1:5177/?q="
   remoteNavigation = false
   art = "/home/tvuser/GitHub/sofa-podcasts/assets/brand/tile.png"
   ```
   `remoteNavigation = false`: the app moves focus itself; Sofa's navigation helper isn't
   needed. `art` is the tile picture (1280×800, 16:10): use the full path to your clone. `searchUrl` lets Sofa (and a voice assistant) open a search: `/?q=<words>`.
   `/?feed=<feed address>` opens a show.
4. Restart Sofa (`sofa-launcher --restart`) and the tile appears. To update later:
   `git pull && npm ci && npm run build && systemctl --user restart sofa-podcasts`.

How it fits with Sofa, using standard web APIs only:

- **Back**: Sofa sends web apps Alt+Left, which the browser treats as "history back". Every
  screen and dialog is a history entry, so Back closes the dialog or screen on top. Back from
  another tab returns to Home; Back on Home puts `[sofa:home]` in the window title for a moment,
  which Sofa reads as "show the launcher's home screen".
- **Media keys and now playing**: the Media Session API (play, pause, stop, seek, next,
  previous, and the episode's title, show and artwork), which the browser publishes over
  MPRIS. Sofa's "pause when going Home" uses the same.
- **Your data**: subscriptions, progress, queue, settings and the Nostr pairing live in the
  browser profile Sofa keeps for this app. The latest 30 part-heard episodes stay under Continue
  listening even after their feed drops them. An episode is known by its feed's id for it: if a
  feed changes the id, it counts as a new episode, and the old one keeps its place. Progress of an episode that is in none of your lists
  is dropped at the first start after 180 days. The app is made for one window at a time (Sofa
  opens one): two at once can overwrite each other's changes.
  OPML files to import go in `~/.config/sofa-podcasts/import/`. The server keeps two files of its
  own: `~/.config/sofa-podcasts/charts.json` (the last good charts) and `sources.json` (the
  discovery switches).

## Remote

| Button | Does |
|---|---|
| Arrows | Move the focus |
| OK | Choose. On the progress bar or the transcript: play/pause |
| Back | Close the dialog or screen on top; from Home, back to Sofa |
| Left / Right on the progress bar or the transcript | Back 15 s / forward 30 s |
| Play/pause, Stop | As labelled |
| Next / Previous | Next/previous chapter; with no chapters, Next plays the next in Up next |
| Fast-forward / Rewind | Forward 30 s / back 15 s |

## Look and brand

Sofa Podcasts is a KnowAll AI app and uses KnowAll's brand: lime `#9dfe0a` for the focus and
the logo only, plus the progress bar on Now playing (with ink `#0d1013` text on it), charcoal `#0f1216` and the panel greys
`#1a2027` / `#232b34` / `#2d3641`, text `#f1f5f8` and mist `#b6c1cc`, all set in `src/app.css`,
with the whole focus style (`--focus*`) beside them. Surfaces are told apart by shade, not lines.
The font is Mulish, bundled from `@fontsource-variable/mulish` and served by the app itself:
the TV never calls a font host.

The app's own mark is a sofa wearing headphones, in lime on charcoal, drawn to stay clear at
32 pixels:

| File | What |
|---|---|
| `assets/brand/logo.svg` | The mark (copied to `public/icon.svg`: the favicon, the header and Settings → About) |
| `assets/brand/logo-512.png` | The mark, 512×512 |
| `assets/brand/tile.png` | Sofa's launcher tile, 1280×800: the mark and "Sofa Podcasts" |
| `assets/brand/build.py` | Copies the favicon and rebuilds the PNGs and `tile.svg` (the wordmark as outlines, from the bundled Mulish) |
| `public/brand/knowall*.png` | KnowAll AI's own logo, tinted, for the "by KnowAll AI" credit (header, Settings → About) |

To rebuild after changing `logo.svg` (needs `rsvg-convert` and `uv`):

```bash
uv run --with fonttools --with brotli --with uharfbuzz python assets/brand/build.py
```

## Payments are locked off

`PAYMENTS` in `shared/features.ts` is `false`, and it is a constant in the source on purpose:
nothing in `.env`, in the browser's saved settings or in a link can turn it on. While it is off,
the server has no wallet endpoint and never reads `NWC_URL`, no wallet is ever handed out, the
payment service refuses every call, and the screens show no wallet, boost or streaming controls.
A wallet connection saved on screen by an earlier version is deleted when the app starts.
`tests/payments-lock.test.ts` starts the whole app with old "payments on" settings to prove it.

Before it is switched on: the wallet secret must stay in the server rather than reach the page,
and the daily budget must be kept by the server, where neither a changed clock nor a cleared
browser profile resets it.

## Payment safety

How payments work once unlocked.

All payments are made in the page, by one module (`src/lib/payments/service.ts`), and every
rule is enforced there in code, not only in the screens:

- **Off by default.** Payments are off until switched on in Settings, after an on-screen
  confirmation. `.env` cannot switch them on. Switching off also cancels any boost waiting for
  confirmation.
- **Daily budget.** Each payment's total is reserved against today's cap (the TV PC's local
  day) **before** anything is sent, so two payments can't both slip under it. Money goes back
  into the budget only when the wallet definitely refused; if a payment timed out (it may still
  have gone through) it stays counted. Settings can't set a negative or absurd budget.
- **Every boost is confirmed on screen.** Choosing an amount only *prepares* the boost: the
  service works out the split and returns a single-use confirmation id, valid for two minutes.
  The review screen shows exactly who gets what and the budget left; its **Back** button has
  focus first, so OK alone never sends. Only **Send** with that id pays, once.
- **Streaming needs an opt-in per show**, confirmed on screen, and the service also refuses to
  pay for more minutes than have really passed since the last stream payment for that show
  (at most 10 minutes per payment, sent every five minutes of listening).
- **Splits** follow the spec (fee recipients first, as a percentage; the rest by share), are
  rounded down, never exceed the amount, and recipients are checked (66-hex node keys,
  well-formed Lightning addresses) before anything is paid.
- **Lightning addresses**: the invoice's amount is decoded and must match exactly.
- **The wallet can do four things**: `pay_keysend`, `pay_invoice`, `get_info`, `get_balance`.
  Any other NWC method is refused before a key is touched. A request that may have reached the
  wallet is never retried on another relay.
- **The connection string** comes only from `.env` (`NWC_URL`, handed to this app's own page
  by the local server and held in memory) or from the Settings screen (kept in the app's
  browser profile). It is never logged (the server redacts wallet strings, keys and secrets in
  every log line), never put in a URL, and shown only masked. Errors never echo it.
- **Tests use a mock wallet only**: nothing in the test suite can reach a wallet or a relay.

## Nostr

The Nostr code is its own framework-free module (`src/lib/nostr/`), written to be reused by a
music player.

- **Signing: NIP-46 remote signer only.** Pair by showing a `nostrconnect://` QR code
  (`startPairing`) or by pasting a `bunker://` string (`connectBunker`). The app keeps only its
  own throwaway client key and the bunker's address; the one-time secret in the code is
  dropped once connected. Anything that looks like a private key
  (`nsec1…`, 64-hex) is refused with a warning. It asks the signer only for
  `get_public_key`, `sign_event:1` and `sign_event:30315`.
- **Nothing is posted until you allow it** (`NostrClient.publish` checks this every time), and
  unpairing forgets that approval. It also checks that the signer signed as the paired
  account, and signed exactly the post it was sent. Pressing Back while the signer is awaited
  posts nothing, even if it signs later; once it is on its way to the relays, Share says so.
  Unpairing is immediate, with or without the signer.
- **What a post says is what you see**: the text, and under it the episode's and the show's ids
  that go with it. Nothing that carries a paid feed's personal token is posted, and a show id
  only if it is a proper one (a UUID).
- **Switching Now listening off**, or unpairing, also stops a status that is still waiting to be
  signed. Only the empty one that clears it is posted after that.
- **Now listening (NIP-38) is locked off** in this version (`AUTO_STATUS` in `shared/features.ts`),
  because it posts with nobody looking and no filter finds every private address or code a paid feed
  can put in a name. It can come back for shows found in a public podcast directory. When on, it is
  kind 30315 with `d` = `"music"` and a NIP-40 `expiration`. It
  has the names of the episode and the show, and never a web address: it is posted with nobody
  looking, and a paid feed's pages can be the listener's own. A name that holds anything like an
  address, a login or a code is left out whole. Why `music` and not `general`: NIP-38 defines `general` as
  the status a person sets by hand ("Working", "Hiking"), so writing to it would overwrite
  theirs; `music` is defined as "what you are currently listening to", set live by a player and
  expiring when playback stops, and clients already show it as "listening to". (NIP-38 allows
  other `d` values such as `podcast`, but no client would show them.) The status is posted when
  an episode starts or resumes, renewed in its last minute (never more than once every two minutes), never claims more than 30 minutes
  ahead (so a crashed player's status soon disappears), cleared with an empty status on stop,
  and after two minutes paused.
- **Share**: a kind 1 note, "Listening to “Episode” from Show (at 12:34)", with the episode link
  and NIP-73 `i`/`k` tags (`podcast:item:guid`, `podcast:guid`). It shows you the note first.
- **Never a private address**: paid feeds carry a personal token in their feed and audio
  addresses, so those are never posted as a link or an id. A web page is linked only if its
  address is plain: https, nothing after a `?` or `#`, and no long random code in it. Otherwise
  the show's page is linked, or nothing (`src/lib/public-links.ts`).
- **Boosts to Nostr**: on the boost screen, "Also post on Nostr" (after posting is allowed).
- Tests use a mock publisher and fake signers: they never reach a relay.

## The local server

`server/` is a small Node server with no dependencies of its own. It serves `dist/` and an
API for the page, on 127.0.0.1 only:

- `/api/search?q=&source=`: exactly the source the page names (`podcastindex`, only with a key,
  or `itunes`); none or any other is refused, never assumed. `/api/trending?chart=`, `/api/feed-url?id=`:
  Apple. `/api/lightning`: the Lightning shows (404 without a key). Each answers 403 while its
  source is switched off. The last good charts and Lightning shows are saved in
  `~/.config/sofa-podcasts/charts.json`; a refresh whose shows have no feed address never
  replaces a chart that has some.
- `GET /api/sources`: the discovery switches, `{ "apple": true, "lightning": true }`.
  `PATCH /api/sources` with one of them, e.g. `{ "apple": false }`: merged, saved, and all of
  them answered (500, and nothing changed, if it can't be saved).
- `/api/fetch?url=`: feeds, chapters, transcripts, OPML and Lightning-address lookups, which
  most podcast hosts don't allow a web page to fetch directly (no CORS). It refuses anything that
  is not a public address (loopback, private, link-local and the like, however it is written,
  including IPv4 hidden inside IPv6, and `.local` names), connects only to the addresses it
  checked, checks every redirect the same way, and has size and time limits. Feeds in other
  character sets are converted to UTF-8. Text is
  passed back as text, never as HTML.
- `/api/opml/local`: OPML files in `~/.config/sofa-podcasts/import/`, up to 5 MB each. Links,
  folders and anything outside it are refused.
- `/api/dictate` (POST): asks Sofa to listen for a search ([Voice search](#voice-search)).

Every API call must name this server in its Host header, come from its own origin (exactly
`http://` and that Host, when the browser names one), and carry an `x-sofa-podcasts` header, so
other websites open in a browser can't use it. Only GET is accepted, apart from that one POST,
whose contents are ignored, and `PATCH /api/sources` (a discovery switch: true/false values,
nothing else is read; a change must name the page's origin). Pages get a strict Content-Security-Policy.

## Project layout

```
server/            local server: static files, discovery, guarded fetch, .env, redacting log
shared/            types shared by server and page, and features.ts (the payments lock)
src/lib/feed/      RSS + Podcasting 2.0 parsing, OPML, chapters, transcripts
src/lib/library/   subscriptions, progress, new episodes, Up next (pure rules + store)
src/lib/payments/  value-for-value: splits, budget, NWC wallet, LNURL, payment service
src/lib/nostr/     NIP-46 signer, NIP-38 status, kind 1 notes, posting rules (reusable)
src/lib/nav/       remote focus (spatial) and history-backed screens and dialogs
src/lib/player/    playback, Media Session, chapters and transcript state
src/ui/            Svelte screens, dialogs and parts
public/            favicon and the KnowAll AI credit images
assets/brand/      the app's logo, launcher tile and the script that renders them
tests/             Vitest
deploy/            systemd user unit for the TV
```

## Done, and not yet

Done in 0.1: everything in [What it does](#what-it-does), with tests for feeds, library rules,
splits and payment safety, NWC, Nostr events and posting rules, the server's guards and
discovery, and remote focus.

Not yet:

- Not yet tried on the TV with a real remote, a real wallet or a real signer. The UI has been
  driven with arrow keys in a headless browser at 1920×1080.
- Payments ([locked off](#payments-are-locked-off)).
- Voice search has been tried only with a pretend Sofa, not with a microphone.
- `podcast:valueTimeSplit` (value splits that change during an episode, such as for music in
  a show), `podcast:liveItem`, `podcast:alternateEnclosure`, `podcast:remoteItem` and
  Podcasting 2.0 "funding" links.
- Downloads for offline listening; a sleep timer; per-show speed; skip-silence.
- OPML export (the code exists, `toOpml`, but no button yet).
- Nostr: showing other people's boosts and comments; zaps (NIP-57) instead of keysend.
- A balance display for the wallet (`get_balance` is allowed but not shown).

### Known issues

All rare, and left for later:

- If saving fails while a show is opened during a refresh, and the TV then restarts within half a
  minute, an episode its feed has just dropped can be missing from Continue listening.
- An episode that has played, is added to Up next again and then won't play leaves Up next anyway.
- The browser's own Back button (not the remote's Back) doesn't give up a pairing that was started
  by typing a `bunker://` address.
- In a feed over 5 MB, a date written inside old show notes can make the app keep the oldest
  episodes instead of the newest.
- An episode marked played by hand in an early version (commit 14f3243 or before) starts near where
  it was left when played again, not at the beginning.

## Licence

MIT. See [LICENSE](LICENSE). The KnowAll AI name and robot logo (`public/brand/knowall*.png`)
belong to KnowAll AI and are not covered by the MIT licence.
