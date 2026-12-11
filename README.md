<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/logo.svg">
    <img alt="Sofa Podcasts" src="assets/logo.svg" width="100%">
  </picture>
</p>

Sofa Podcasts is a **podcast app for the living-room TV, driven by a TV remote**: arrows, OK, Back
and the media keys. A [KnowAll AI](https://knowall.ai) app, it runs as a small local web app that
[Sofa Launcher](https://github.com/BenGWeeks/sofa-launcher) opens full screen, next to Netflix,
YouTube and the rest.

It speaks the open podcast standards (RSS, OPML, and the Podcasting 2.0 namespace: chapters,
transcripts and value-for-value), so it works with the same feeds as any other podcast app.
It is its own app with its own design, and is not affiliated with any other podcast app.

**10-foot podcast app** | **Remote controlled** | **Chapters and transcripts** | **Boosts and zaps by QR code** | **Nostr sign-in by phone** | **Podcasting 2.0** | **Svelte + Node**

![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20Sofa%20Launcher-lightgrey.svg)
![Svelte](https://img.shields.io/badge/svelte-5-ff3e00.svg)
![TypeScript](https://img.shields.io/badge/typescript-strict-3178c6.svg)
![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Podcasting 2.0](https://img.shields.io/badge/podcasting-2.0-e81c24.svg)

> Version 0.1: the first working version.

![Sofa Podcasts home screen: your shows, then Apple's charts](docs/screenshots/home.png)

## Screenshots

Taken from the real app at 1920×1080 on a fresh profile (not signed in), following three public
podcasts by their feed address.

| A show | Now playing |
|---|---|
| ![A show's page: subscribe, play latest, its episodes](docs/screenshots/show.png) | ![Now playing, with chapter marks on the progress bar](docs/screenshots/now-playing.png) |
| A show's page, with its value-for-value recipients and its episodes. | Now playing: chapter marks on the progress bar, speed, chapters, transcript, Boost and Share. |

| Transcript | Boost |
|---|---|
| ![The transcript as a big "lyrics" view of the line being spoken](docs/screenshots/transcript.png) | ![Boost: the recipient from the feed, the amounts, and Show QR code](docs/screenshots/boost.png) |
| The transcript, as a big "lyrics" view of the line being spoken. | Boost: who the feed names to be paid, the amount, then a QR code paid with the phone's own wallet, never from the TV. |

## What it does

- **10-foot interface.** Everything works with arrows, OK and Back. Lime means "you are
  here": one lime outline on a card, or a lime button, and nothing else on the screen looks like
  it. Each new screen puts the focus on its first useful item, and text is readable from the
  sofa (sized for 4K, nothing smaller than 24 px at 1080p). No hover-only controls. The only
  typing is search, with an on-screen keyboard (a plugged-in keyboard, paste and Sofa's own
  keyboard work too: typed text followed by Enter searches).
- **Voice search.** A microphone button beside the search box, when Sofa offers it: press OK, say
  what you want, and the first result is focused (see [Voice search](#voice-search)).
- **Home, Search, Library, Settings.** Home always has something to play: what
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
- **Playback.** Audio and video podcasts, speed (0.8× to 2×), back 30 s and forward 10 s,
  Podcasting 2.0 chapters (with chapter art, and next/previous jump by chapter), and
  transcripts shown as a big "lyrics" view of the line being spoken. Full-screen Now playing
  with artwork.
- **Value for value (Lightning): boosts by QR code.** Reads `podcast:value` blocks (recipients
  and splits). A boost to a show whose feed names a Lightning address is shown as a **QR code**
  and paid with your phone's own wallet: the TV itself pays nothing. When the Lightning address
  takes zaps, a Nostr signer is paired with posting allowed, a relay can be named and the phone
  signs, the boost can go as a NIP-57 **zap**, its zap request signed on your phone; otherwise it
  can go as a plain boost, as long as the confirmed feed and recipient haven't changed (see [Zaps](#zaps-zaps-on)). The wallet kept by the
  server (Nostr Wallet Connect, keysend splits, one-press boosts, a daily budget; see
  [Payment safety](#payment-safety)) is locked off in this version; see
  [QR boosts on, wallet locked off](#qr-boosts-on-wallet-locked-off). Streaming sats (per minute
  of listening) are not in this version; they come later.
- **Nostr.** A Share button (a plain kind 1 note with the time you're at), and a boost can go as
  a zap (NIP-57), its message then public through the zap receipt. Boost messages as notes of their
  own ("Also post on Nostr") come with the wallet. Signing only through a NIP-46 remote
  signer such as Amber: your key stays on your phone (see [Nostr](#nostr)).

## Quick start (a development PC)

Needs Node.js 22.18 or newer (the small server is TypeScript that Node runs directly, with no
flags: Node strips the types itself, by default since 22.18). For development, use Node.js 24.15.0
or newer in the 24.x line: the tests' jsdom needs it.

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
its switch is on), and Home's rows from Nostr name episodes from your library alone (see
[Nostr pairing](#nostr-pairing-optional)). The charts always come from Apple's iTunes RSS feeds for `PODCAST_COUNTRY`
(default `gb`), then Apple's newer marketing feed if that fails.

### Boosts and a wallet (not in this version)

This is how it will work once payments are unlocked.

**Boost by QR code (the default).** Choose Boost and an amount. The server asks the show's
Lightning address for an invoice (LNURL-pay, LUD-06/16), and the TV shows it as a QR code. You
scan it with your phone's wallet and approve the payment there. Nothing on the TV can spend, so
there is no budget for this: every payment is approved on the phone.

- A code pays one recipient: the Lightning address with the largest split (never an app's fee).
  The screen says who and where, next to the amount: "Boost to Alice (alice@example.com)". A
  show whose recipients are all keysend nodes can't be paid this way: the screen says "This
  show needs a connected wallet" and offers Add wallet.
- **The trust model: the feed's publisher decides who gets paid for their show, and the owner
  confirms which feed that is.** The TV never takes recipients from another feed, pays nothing
  when it can't tell which item is meant, and shows who will be paid before anything is. What a
  publisher contradicts in their own feed (two items sharing an audio file, an XHTML guid beside a
  real one) is accepted as theirs.
- **The owner confirms which feed gets tips, and Sofa asks again whenever the feed changes.**
  - The first tip for any show asks: Boost reads the feed and shows "Tips need this show's feed
    confirmed. Feed: <host>, <title>" (the final host after redirects, and the channel's title,
    both from that read), with **Use this feed for tips** and Cancel.
  - Confirming saves that read's https address and its strict `podcast:guid` (exactly one, in the
    podcast namespace, directly in the channel) as the show's tip feed (`tip-feed:<show>` in the
    TV's browser storage). Only once that is saved do the usual choices follow, naming the
    recipient; nothing is paid in that step. If it can't be saved, Boost says "Couldn't save
    that, nothing was paid" and stops. Cancel saves nothing and pays nothing.
  - Every later Boost must read exactly the confirmed feed: the same final address, and the same
    guid when the confirmed one has one (one confirmed without a guid, now read with one, counts
    as changed). Otherwise it says "This show's feed has changed to <new host>, "<title>". Use
    the new feed for tips?", and only that explicit choice makes it the tip feed.
  - Before every payment action (Show QR code, Pay from wallet, Send) Boost checks the saved tip
    feed again; if another feed was confirmed meanwhile, it reads the feed afresh (asking again)
    and pays nothing. A failed Send goes back to a fresh read too, never to the earlier choices,
    and "This may have gone through: check your wallet before trying again" stays on screen
    whatever that read finds. A QR code is shown only if the confirmed feed is unchanged when it
    arrives, and a code on screen is hidden (saying why) if the confirmed feed changes.
  - A confirmation saves only over what was saved when the owner was asked (checked in the same
    storage transaction as the write): if another feed was confirmed meanwhile, nothing is saved
    and the prompt is shown again as it now stands.
  - Nothing else ever sets the tip feed: library reads, refreshes and saved episodes play no part
    in it, and records from earlier test versions are not read (the first tip asks).
  - The episode is looked for only inside that confirmed read: by its exact guid, then its audio
    address; two items with that guid pay nothing.
  - The read's size is checked before it is parsed (over the library's 5,000,000-character limit,
    it is refused unparsed); then one strict parse serves both who the feed is and who is paid.
- **Who to pay comes only from the feed, read again when Boost opens.** The TV fetches the feed
  through its own route (`/api/payment-details`: https on every hop, a redirect to http refused
  before it is followed) and reads it there and then, and both the QR code and the wallet use
  only that: payment details saved earlier (in the library, the queue or history, by any
  version) are never used to pay. That read has its own small reader, with none of the
  library's leniency:
  - The feed must be UTF-8 and say nothing else (a UTF-8 byte order mark or none; an XML
    declaration, `<?xml` and whitespace at the very start, naming UTF-8 or no encoding; a
    Content-Type, read structurally, with one readable `charset` of utf-8 or none, and only one
    Content-Type field, and fewer header fields than the server collects), decoded strictly. It is then
    parsed as received as XML, so well-formed XML keeps its exact meaning. If it isn't well-formed,
    there is one repair, the same one the show page makes first: an `&` that starts no entity is
    escaped, and the text is parsed again. A feed with a document type or entities of its own (`<!DOCTYPE`
    or `<!ENTITY` anywhere) is never repaired: not well-formed, it pays nothing. The repair passes over processing
    instructions, comments and CDATA whole, as they are; one left open fails it, and the repaired
    text, with every `amp;` it put in taken out, must be the text as received, exactly. Any error then (an undeclared
    prefix, an entity XML doesn't know, even whitespace before the declaration) and nothing is
    paid. No HTML recovery, no other repairs.
  - Names are exact: `podcast:value` and `podcast:valueRecipient` count only in the namespace
    `https://podcastindex.org/namespace/1.0`, or the GitHub address the spec gave first
    (`https://github.com/Podcastindex-org/podcast-namespace/blob/main/docs/1.0.md`, which older
    feeds such as Podcasting 2.0's own still declare): whatever the prefix, case counts, and the
    same list, read the same exact way by the show page's "Value for value" (`src/lib/feed/namespace.ts`).
    And only as
    direct children: of the channel for the show, of the item for the episode. The item's `guid`
    and `enclosure` must be direct children in no namespace. Anything else is ignored. An item
    with two guids or two enclosures, or more than one value block on the item or on the
    channel (both counted before either is used), pays nothing.
  - The episode is found by its guid first: exactly one item among all the feed's items (not
    only the 300 the library shows) may have the opened episode's saved guid (compared trimmed,
    otherwise exact, as the library saves it). Only then must that item's one `enclosure` `url`
    be the opened episode's saved audio address, exactly. If not (no such item, two or more, or
    other audio, or payment details given more than once, on the item or the channel), the TV
    says "This episode can't be tipped from here." A saved guid as long as the library keeps
    (1,000 characters, so possibly cut short) never picks an item.

  Meanwhile it says "Checking payment details…" and offers no way to pay. If any of that fails,
  it says "Couldn't check this episode's payment details. Try again." and offers Try again.
- An episode with its own payment details pays only those. Any `podcast:value` block on the
  episode counts, whatever its type or method (even with none given). If none of its blocks can
  be paid as written (a guest's node with half a routing record, say, or no `type`), the TV says
  "This episode's payment details can't be used" and nothing is paid, by QR or wallet: the
  show's recipients are never paid instead. An episode with no block of its own uses the show's.
- The Lightning address's metadata must name that address and no other: every
  `text/identifier` (LUD-16) or `text/email` entry in it must be the address shown, exactly
  (case aside), and there must be at least one. Metadata that names someone else, or no one, is
  refused before an invoice is asked for.
- The invoice is checked in full before it is shown (`server/payments/bolt11.ts`): the BOLT 11
  checksum and the node's signature; its amount must be exactly the one asked for; its
  description hash must be the SHA-256 of that exact metadata, so it is the invoice for this
  address and this request; and it must not have expired (an invoice without an expiry field
  lasts an hour, BOLT 11's default). No code is made unless this PC's clock is set automatically
  (`timedatectl` says `NTPSynchronized=yes`; asked afresh, with a timeout, for every code):
  otherwise the TV says "This PC's clock isn't set automatically, so a code can't be timed." An
  invoice dated more than five seconds after the PC's clock is refused too (one of the two
  clocks is wrong, so how long it has left can't be known). Anything that can't be decoded is refused. The amount must
  be one the recipient takes (its `minSendable`/`maxSendable`). Every request is https, each
  redirect included: an http hop is refused before it is made. The address's own server is
  still trusted to issue the invoice. A message goes only
  in the invoice's comment (LUD-12), cut to the length the recipient allows. The amount and
  message can't be changed while the code is being made.
- The TV says "Paid" only with proof: the recipient's verify address (LUD-21, https only)
  returns a preimage that hashes to this invoice's payment hash (asked every few seconds, each
  code on its own: a slow answer about a hidden code doesn't hold up the next). Otherwise it says "Paid on
  your phone? Thanks!".
- The code is shown for ten minutes at most (on both the PC's clocks, checked again before it is
  first shown), never past the invoice's expiry as the server worked it out, and never longer
  than the invoice's whole signed life (a PC clock that is behind would think it had longer). It is timed on the PC's monotonic clock from when the code
  was asked for (so time on the way only shortens it). It is also hidden at once when the wall
  clock and the monotonic clock disagree by more than five seconds (after a sleep, or the clock
  being set), checked every second and when the screen comes back. **Hide code** hides it
  (it cancels nothing: a phone that scanned it may still pay it). A code with a second or
  less left is not shown, and the server refuses an invoice with under 30 seconds left: both say
  "That code had too little time left. Make a new one." It is hidden at once on Back and on Home.
  When it goes, by itself or with Hide code, the TV says only "Code hidden. If you haven't paid it, check your phone before
  making a new code." It never says an invoice expired or can't be paid: the PC's clock may be
  wrong, and the phone may still be able to pay it.

**A wallet (optional)**, for what a QR code can't do: keysend splits and one-press boosts.

1. In a wallet that offers **Nostr Wallet Connect** (NWC), make a new connection for the TV with
   permission to pay **and set a budget for that connection in the wallet itself**. The TV's
   limits count tips only, not network fees; the wallet's budget counts everything, and it is
   the limit that holds whatever happens on the TV.
2. On the TV: Settings → Value for value → **Add wallet**. It shows a QR code. Scan it with
   your phone's camera: it opens a one-time page on this PC, over your home Wi-Fi, where you
   paste the `nostr+walletconnect://…` string and press Add. The TV closes the page as soon as
   the wallet is added, or when you leave the screen. If the page closes early (the TV's screen
   stalled for a few seconds, say), or the TV hears nothing from the server for longer than it
   keeps the page (it restarted, say), the TV hides the code and offers a new one at once. That code is
   finished from then on (setting the clock back doesn't bring it back; only New code shows
   one). Before saying what happened it closes that session (so nothing can be added after), then asks the
   server: added, nothing added, or (if either can't be confirmed) "Couldn't confirm whether the
   wallet was added." Each code is its own
   session: a screen keeps open and closes only the one it shows.
3. Switch **Payments from the wallet** on (it asks first), and set the **daily budget**
   (`DAILY_BUDGET_SATS` in `.env` is the default, 1,000 sats) and the **largest payment**. Both
   are tips, not counting network fees.

**Remove wallet** in Settings deletes the connection at once, stops payments (including the
rest of a boost being paid) and deletes its key. The key counts as deleted only when the keyring
positively says it has none (`secret-tool` ran and found nothing); if it won't delete it just
then, can't be asked, is missing or times out, the TV says so in Settings, remembers it and
keeps trying, also after a restart. Also delete the connection in your wallet app to be sure.

The phone's page (`WALLET_PAIRING_PORT` in `.env`, default 8766) is copied from Sofa's
Lightning Piggy and has its rules: it listens on the PC's home-network address only and answers
only private and link-local addresses; its one path has a 128-bit random token; it lasts five
minutes and closes after five failed tries; it takes at most 4 KB; it has no scripts, loads
nothing and is sent with strict headers (`default-src 'none'`, no caching, no framing, no
referrer). It also closes a few seconds after the TV's add-wallet screen stops asking for it
(the screen renews it every second), so a crashed or closed page doesn't leave it open.

Accepted for now, as with Lightning Piggy: the page is **plain HTTP on the home network**, so
the connection string crosses your Wi-Fi to the PC unencrypted (do it only on your own Wi-Fi),
and the page's address, with its token, stays in the phone's browser history (it is useless
once the page has closed or expired).

**Where the connection string is kept.** Only in the server. It never reaches the page, the
browser's storage or any log. It is saved in `~/.config/sofa-podcasts/wallet.json` (only your
account can read it, 0600), encrypted with AES-256-GCM. The key is kept apart from it:

- in the **desktop keyring** when there is one (GNOME Keyring or KWallet, through the Secret
  Service on the session D-Bus, using `secret-tool` from `libsecret-tools`). The TV has one:
  the `sofa-podcasts` user service reaches it over `/run/user/<uid>/bus`. The keyring item is
  scoped to the data folder (its real path, as the lock's name is), so a second copy (a dev server with its own folder) never shares,
  replaces or deletes this one's key.
- otherwise in `~/.config/sofa-podcasts/wallet.key` (0600). Settings says which.

What this protects against: a copy of `wallet.json` on its own (a backup, a synced or shared
folder, a support bundle) is no use without the key; and nothing in the page, the browser
profile or the logs can leak the string. What it doesn't: anyone or any program that can run
as your account on the TV can ask the unlocked keyring (or read `wallet.key`) and decrypt it,
just as the server does. The wallet's own budget for this connection is the limit that holds
even then. With the key-file fallback, the protection is only against copies of `wallet.json`
without `wallet.key`.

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

1. **Sign in** at the top right (or Settings → Nostr → **Pair signer**). A `nostrconnect://`
   QR code appears. Signing in posts nothing, and the TV never holds your private key.
2. Scan it with your signer app (for example Amber) and approve. Or choose **Use bunker://**
   and paste a `bunker://` string from your signer.
3. Choose **Allow posting**: Nostr posts are public and permanent, so nothing is posted until
   you allow it (the first Share asks too).

Relays come from `NOSTR_RELAYS` in `.env` (wss:// only).

Once signed in, the top right shows your picture and name from your Nostr profile (kind 0:
display name, else name, else a short npub). It is read only from those configured relays, once
the server's config has loaded (with none configured, or the server not answering, it isn't
asked for, and the short npub shows). It is asked once while you are signed in, and kept on the
TV for the accounts paired. The picture is shown only from a public https address, loaded
straight from there without a referrer.

**Several accounts.** Up to four accounts can be paired on the TV, each a pairing of its own
(its own client key and phone), and one is signed in at a time. Pressing your name opens the
account menu: every account paired, with its picture and name, the signed-in one marked
"✓ Signed in". OK on another one signs in as it at once, with no phone needed. Its **Sign out**
(to the right of each) asks first, then forgets that account's pairing, its settings (posting
allowed, Now listening) and what the TV kept of its profile: signing in again reads it afresh.
Signing out of the signed-in account switches to the one used most recently, or signs you out
if it was the last (Settings → Nostr → **Sign out** does the same, asked the same way). **Add account** pairs another
phone and signs in as it ("Signed in as …"; a phone already paired here answering just signs in
as it: "Already paired: signed in as …"); with four paired it says so and offers a Sign out instead (none is
ever dropped for you). Your earlier single pairing is account 1, signed in, as it was. Posting
is allowed per account: a new one asks again.

A switch is as signing out of one and in as the other, without forgetting the first: Home's
"From people you follow", the name comments would be written under, and zaps are the new
account's, and anything still waiting for the old one's phone is never sent for the new one.

**Phone not answering.** If a request to an account's phone times out (45 s: for example
because Sofa was removed from your signer app), that account is marked "Phone not answering" in
the menu (and in Settings), and the error says "Your phone didn't answer. If you removed Sofa
from your signer, pair again." **Pair again** pairs that account afresh: the same account
coming back keeps its settings, and the mark goes (as it does whenever a request is signed);
another account answering is added instead, as Add account. The mark goes only when that
account's phone signs, as that account, exactly what was asked: a signature from another account
(or of something else) is refused and leaves "Pair again" there. A zap's plain-boost note says
what happened to that attempt: "your phone didn't answer" only if it timed out, else "your phone
didn't sign the zap" (a no on the phone), whatever the mark says.

Sign out, Allow posting, Share, Boost (a zap is only ever for the account it was opened for),
the account menu and pairing each act only for the account signed in when they were opened: if
it changes meanwhile (another window pairs someone else, switches account or signs out), they
close and say "Signed-in account changed". A Boost's code goes with it, whether on screen or
still being asked for (a late one is never shown), and its Nostr note is posted only as the
account it was opened for. Several
windows: the saved record is the truth, and each window follows it as soon as it is saved.

Comments on episodes are read from those relays and also from Fountain's, `wss://relay.fountain.fm`,
where most podcast comments are. That relay is only read from, for comments: nothing is posted
to it, and it is never asked about your account or your "now listening" status.

Comments show where you listen: the newest three under Now playing and on an episode's page,
with **All comments (n)** for the rest. Home has two rows from Nostr whenever comments are on.
Neither needs a Podcast Index key:

- **On Nostr now**: episodes people wrote about in the last two weeks (kind 1 and kind 1111
  notes tagged `k=podcast:item:guid`), newest first.
- **From people you follow** (signed in only): the same, by the people on your follow list
  (kind 3), with who wrote it. Your key is sent only to read that list, and only to the
  configured relays; the relays are then asked about the people you follow.

Each episode a note names (by its show's `podcast:guid` and its own guid) is named like this:

1. **From the library first**: the shows you follow, and those opened lately, played or in Up
   next, with the episodes the TV already holds for them. Nothing is asked of anyone. The card
   is the episode, with its artwork and how many comments; OK opens it as the library has it (one
   still in Up next or part-played opens even if its feed has dropped it since).
2. **Then Podcast Index, only with a key** (and its switch on in Settings → Discovery): it is
   asked about what the library can't name, and the episodes it names get the same cards.
   Without a key it is never asked.
3. **Anything left is shown as its newest note**: who wrote it (their name and picture from
   their own profile, kind 0), what they wrote (plain text, cleaned as comments are) and when.
   Its title is never made up from the note, and an episode its feed gave no title (shown
   elsewhere as "Untitled episode") is shown as its note too; one whose publisher really
   titled it "Untitled episode" keeps that title (an episode saved before the TV flagged missing
   titles, with exactly that placeholder, counts as having none). OK opens the note. If its
   show is known (the library has it, or Podcast Index named it for another note, in either
   row), the note offers **Open the show**, which opens it and the episode, if its feed has it;
   a note in both rows opens the same show in each. A note with no words, or only links (web
   addresses, `nostr:` references, invisible characters aside), is left out, and so is one in
   On Nostr now that can't be checked (below).

So without a key, episodes from shows you have are full cards; in From people you follow the
rest are notes, and in On Nostr now only notes on shows you have. Without a key, On Nostr now
reads only notes about the shows it could show (the library's, or ones matched before), so
busy shows elsewhere can't crowd yours out. In either row, with a key or without, notes on a
show whose publisher is known to have said no are dropped before the count, so they can't
crowd out the others either. With a key, more of them are full cards, and more
notes can be checked. If Podcast Index is slow, what was found by the deadline is shown, and
the rows are asked for again the next time Home opens, not five minutes later.
Opening a Podcast Index card marks its show as one from a public directory; a show from your
library stays as it was (one added by its address stays so).

A publisher's no to comments (`podcast:socialInteract protocol="disabled"`) is honoured however
an episode is named. An episode whose feed says no is left out (also one whose feed, read when
its card is opened, says so: it isn't opened, a short message says why, and its card goes), and
so is a show whose feed said no when the TV last read it. That includes the notes no one could name on a show whose
`podcast:guid` the library or Podcast Index has matched to that feed since the app started,
and a note opened before that match: it closes once the match shows a no for its show or episode
(an open note's show is looked up in the library at every refresh, even if no relay sends the
note again). A no read from any feed a show guid is matched to, by the library or Podcast
Index, is remembered for that show (or episode) until the app restarts, however many feeds
share the guid. So is every no any read of a feed finds (the whole show's and each
episode's: every item and live item, past the episodes the TV keeps, repeats and items with
nothing to play included, also in a feed that isn't well-formed XML: one whose only fault is a
bare `&` is read as XML with it escaped, and one still broken is read leniently, where a `socialInteract` under
any prefix counts and an item's guid and the show's are found wherever they are, CDATA included;
a repeat's no is the kept episode's too, a UUID in any case), by the feed's
address and by the guid notes name the show by (a feed with no `podcast:guid` of its own
counts through every show guid that address has been known by this session, and every no
an address has given goes to a guid it is known by later), however the read came about (a show page, a
card opened from Home, a refresh) and whatever happens next: a later read that no longer has
the episode, or no longer says no, doesn't bring the card back. An episode in Up next or
Continue listening whose item says no on a later read (its audio taken away, say) is saved so.

Every comments lookup (Details, Now playing from Up next or Continue listening) and every
episode opened from Home's rows goes through one gate, which checks the publisher's saved no,
every no the rows keep, and whether the feed could be checked.

A feed too big to read whole (past 5 MB of text, as shows with thousands of episodes have, so
the app reads only its newest episodes; or past the server's 20 MB limit, so it reads none) is
unchecked, not a no: a no could be in the part not read. The episodes it read can still be
checked; any other episode's can't, nor any of them if some of the show's own details were cut
too. Those episodes' Details don't ask Nostr for comments and say so in one plain line, and On
Nostr now leaves them out when the rows are next made, as for any show that can't be checked;
From people you follow still shows them, and a card already shown or open stays. This is saved,
so it holds after a restart, until a read of the whole feed checks it again; it is saved under a
SHA-256 digest of the feed's address, with digests of the episodes' guids, never the address
itself (a private feed's holds its subscriber's token). Such a read can add
a no, but never lifts one: only a read of the whole feed can. Names and pictures are asked for
only for the people the shown cards display.

A note on a show the TV has never matched to a feed can't be checked against its publisher's
no. **On Nostr now** (strangers) leaves such notes out: it shows only what could be checked,
against a feed the library has or one Podcast Index named. **From people you follow** shows
them: they are from people you chose. A publisher's known no hides a note in both rows.

A note or episode opened from either row closes by itself if comments are switched off, its
publisher says no, or (from the friends row) that account is no longer signed in, along with
anything opened over it (a Boost or a Share for that episode).

Everything is read only, within the comments' limits (relays, events, characters, time), every
note signature-checked, and shown as plain text.

A show whose feed has no `podcast:guid` is matched by the guid the Podcasting 2.0 spec derives
from its feed address (or Podcast Index's guid for it), but only for shows opened from a public
directory (Apple or Podcast Index). A show added by its address never is: the derived guid is a
hash of the address, and a private feed's address could be guessed back from it.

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
| Left / Right on the progress bar or the transcript | Back 30 s / forward 10 s |
| Play/pause, Stop | As labelled |
| Next / Previous | Next/previous chapter; with no chapters, Next plays the next in Up next |
| Fast-forward / Rewind | Forward 10 s / back 30 s |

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

## QR boosts on, wallet locked off

Two constants in `shared/features.ts`: `QR_BOOSTS` is `true` and `WALLET` is `false` (a third,
`ZAPS`, is `true`: see [Zaps](#zaps-zaps-on)). They are
constants in the source on purpose: nothing in `.env`, in the browser's saved settings or in a
link can change them.

- `QR_BOOSTS` on: Boost on an episode reads the show's feed again, asks you to confirm the feed
  the first time (or when it has changed), and shows a QR code for an invoice the server got
  from the recipient's Lightning address and checked. Your phone's wallet pays it; the TV never
  does. `/api/qr` and `/api/payment-details` are there for it.
- `WALLET` off: no `/api/wallet` or `/api/boost` routes, no phone pairing page, `wallet.json`
  and the keyring are never read, the payment service refuses every call, and no NWC client is
  ever made. Settings shows no wallet section, and the boost screen offers no wallet. The built
  page holds none of the wallet's paths or screens.

Payment settings an earlier version kept in the browser are deleted when the app starts.
`tests/payments-lock.test.ts` starts the whole app with old "payments on" settings to prove it,
and checks the server as built: the QR routes, and no wallet, boost or pairing route, with no
wallet file, keyring, wallet pairing or NWC client ever made (a build with both off has no
payment route at all). `tests/payments-qr-only.test.ts` checks the page in this state. After
the build, `npm run check` scans `dist/` (`scripts/check-build.ts`): the QR paths and the
zaps' (`/api/qr/zap-target`, `sign_event:9734`) must be there, and no wallet string
(`nostr+walletconnect`, `/api/wallet`, `/api/boost`, the add-wallet screen, the wallet's steps)
may be.

The wallet stays off until Ben has approved a first real payment. For trying the screens there is a
test build, `npm run build:unlocked` (into `dist-unlocked/`, with `shared/features.unlocked.ts`,
both on); `npm start` never serves it, and its server must be made with
`createApi({ features: { qrBoosts: true, wallet: true } })` and fakes, as the tests do.

### Zaps (`ZAPS`, on)

A third constant, `ZAPS`, is `true` (Ben approved switching it on with the pairing fix). A QR
boost goes as a NIP-57 zap where it can. Every one of these must hold, or it is a plain QR
boost, said as "Boost to", with no error:

- The recipient's Lightning address takes zaps: its LNURL-pay answer has `allowsNostr: true`
  and a valid `nostrPubkey`. Its NIP-05 (`/.well-known/nostr.json?name=` on the same name and
  domain, answered by that host itself with a 2xx status: a redirect is refused) names a valid
  key for the recipient, which is who is zapped.
- A Nostr signer is paired, and posting from your account is approved. It is still the
  account the dialog was opened for, read again from storage just before signing and again
  after: signed in as someone else meanwhile (even in another window), the signer isn't asked,
  or its signature isn't used and the boost goes as a plain one.
- The relay list configured on the server has loaded, and at least one of its relays can be
  named in public (below). Until it has loaded it is a plain boost: the built-in defaults are
  never named in a zap.
- The screen said "Zap" when OK was pressed. The choice is fixed then: a zap target that turns
  up afterwards never turns a "Boost" into a signature.
- Your phone's signer signs the zap request. Every request to the signer waits 45 seconds,
  set explicitly rather than the library's 30. Back stops the wait, and then no code is made.

Everything in the zap request becomes public with the receipt, so it names only what may be:

- The relays: only those written as a plain `wss://` host (and port), then nothing or a single
  "/". A relay address with a login, a query, a fragment or any path is left out, read as
  written (so `/tenant/..` counts as a path), because a path can be an invite code. The host
  must be written in plain ASCII letters, digits, dots and hyphens: an IPv6 address or an
  international (IDN) name in the relay list doesn't count, and with no other relay the boost
  is a plain one. This is deliberate.
- The amount in msats, and the recipient's `p`.
- The boost message, as its content.
- The episode and show, as NIP-73 `i` and `k` tags, only as comments name them. The show must
  be known to be public, by every address it goes by: opened from a public directory, or its
  comments turned on past the warning. Then come the show's podcast:guid (a UUID), and the
  episode's guid if it may be said in public. On its own the episode's guid must also be a
  plain token (letters, digits, `-` and `_`, no long code), so a guid that is a link or a host
  name is not named; the show's id still is. Otherwise neither id is named. The ids signed are
  at most those of the request the screen (and its notice) showed when OK was pressed, taken
  from that request itself rather than read again. Permission is read again from storage just
  before signing, and can only remove them: withdrawn in the meantime, even in another tab, an
  id is left out; granted in the meantime, it is still not named.

After any wait for the phone's signer (signed, declined or timed out), and before anything goes
to the recipient, the feed confirmed for tips and the recipient are checked again: changed,
nothing is sent at all, not even a plain boost, and the screen says the feed changed. A
signature is then used only if the account is still the same, posting from it is still
approved and permission for its ids still holds, all read again from storage. Otherwise that
signature isn't used and the boost goes as a plain one.

Before a zap the screen says exactly that, for example "Public on Nostr: your account, the
amount, your message and this episode." It says "this show" when only the show's id is named,
and neither when no id is. It is said whenever a zap would make public something no zap code
on this TV has yet (kept by kind: account and amount, a message, the show, the episode), so a
first zap without ids doesn't stand for a later one with them. The message editor says a zap's message is public,
or, while the zap target is still being looked up, that it will be if this becomes a zap. A
message edited when the editor said neither is never signed: the boost stays a plain one.

The server accepts the request only in exactly the form the page makes:

- NIP-01's seven fields, in order, with no other bytes.
- One `p` and one `amount` (two elements each), and one `relays` list (1 to 8, each a plain
  host, no repeats).
- At most one `i` per kind, each a public podcast id (an episode id is also checked on its own,
  as above), each with exactly one `k` naming its kind. No other `k`. An episode's id only with
  its show's.
- A valid signature, this amount, the message and a recent whole-second time.

Only then are those exact bytes put in the LNURL callback's `nostr` parameter, percent-encoded
as NIP-57 has it (a space is `%20`, never `+`), with no comment. Any `amount`, `comment` or
`nostr` already in the callback address the recipient gave is dropped first (and its `#`
fragment), for a zap and a plain boost alike, so each is sent once, with the value set here. The
invoice is then checked as for any QR boost (its amount, its timestamp and the time it has
left), except that its description hash must be the SHA-256 of those bytes, not of the
metadata. Only an invoice that passes every other check but that one (the recipient's server
re-serialised the request, or ignored it) leads to a plain boost: that invoice is dropped,
never shown, and the server asks once more for a plain boost, with the same amount and message
rules and every check a plain boost gets, and refuses an invoice with the dropped one's payment
hash (a server that ignored `nostr` and sent the same invoice twice: no code). Any other
failure, or a server that answers the zap request with an error (`status: 'ERROR'`) or no
invoice, is an error, with no plain boost asked for: the request was not refused as a zap, it
failed. The QR screen then says "This code is a plain boost, not a zap: the recipient's server
didn't accept the zap." If the phone refuses the zap or doesn't answer in time, it goes as a
plain boost as before. Refused, the screen says "This code is a plain boost: your phone didn't
sign the zap. If your phone didn't ask you, sign out here on the TV and sign in again, then
approve on your phone, to allow zaps." (a signer paired before zaps came was never asked for
`sign_event:9734`); timed out, "This code is a plain boost: your phone didn't answer. If you
removed Sofa from your signer, pair again." With a message, either note adds "Your message may be shortened or left
out.": as a plain boost it goes as the invoice's comment, cut to what the recipient allows
(`commentAllowed`), or left out if it takes none. The code's display time starts when the
invoice is asked for, after signing. The QR screen says "Zap" only when the invoice is one. The
signer is asked for `sign_event:9734` only when `ZAPS` is on. Zap receipts (kind 9735) are not
watched yet, so the screen never says "Zapped".

With `ZAPS` off there is no `/api/qr/zap-target` route, and no zap request is made or passed
on. The release scan requires `ZAPS = true` and that the app holds the zap target route and the
zap permission; scanned as off, the build may hold none of the zap code.
`tests/zaps.test.ts` and `tests/zaps-dialog.test.ts` cover it.

Every answer from a Lightning address counts only with a 2xx status. This covers the LNURL pay
request, the invoice callback, LUD-21 "is it paid" and NIP-05, with or without zaps. A 503 that
carries a valid-looking body is still an error: no QR code is made, or "paid" stays unknown and
is asked again. `tests/server.test.ts` checks each of these.

## Payment safety

How payments work once unlocked. The page only ever asks the server "boost this episode N sats"
or "make me a QR code for N sats". It never builds or pays an invoice
itself and never sees the wallet. Every payment from the wallet goes through one module on the
server (`server/payments/service.ts`), and every rule is enforced there in code, not only in the
screens:

- **Off by default.** Payments from the wallet are off until switched on in Settings, after an
  on-screen confirmation. `.env` cannot switch them on. Removing the wallet switches them off.
- **Switching off, a lower limit, Remove and a new wallet stop everything under way.** Each
  boost carries the wallet and the permission it was reviewed under. Switching off, lowering the
  daily budget or the largest payment, removing the wallet or adding one cancels every boost
  waiting for confirmation, and the server checks again right before each split is sent, so the
  rest of a boost being paid stops (what was already sent stays counted; only the unsent rest
  goes back). Adding and removing take turns,
  and a wallet whose adding was cancelled on the TV is not saved (its new key is deleted).
- **Daily budget, kept by the server.** At most the budget (default 1,000 sats) in any 24
  hours, in **tips, not counting network fees** (set a budget in the wallet for those). Each
  boost is written down whole, every split with its recipient, amount and payment hash (or its
  own id for keysend), in `wallet.json`, synced to disk, **before** anything is sent, in one
  step, so requests made at the same time can't together go over it. Each split is saved as
  "sending" before it is published, and its outcome is saved as it arrives. A split counts while
  it is being paid, however long that takes, and a paid one for 24 hours from when it was paid.
  The file is written whole (a short write is finished, not saved half), synced and renamed.
- **Paid, not paid, or not known.** Each split ends as one of the three. Money goes back into
  the budget only when it was certainly not paid (the request never left the PC, or the wallet
  answered with an error that means it didn't pay: not enough balance, over its quota, rate
  limited, restricted, unauthorised, not implemented). Anything else once the request went out
  (a timeout, a dropped or refusing relay, any other wallet error, an answer that isn't exactly
  right, the server stopping) may have paid: it stays counted, is never retried, and the TV says
  "Not sure this went through: check your wallet before trying again". It never says "Nothing
  was sent" after a request went out. A wallet's answer counts as paid only when it is for the
  method asked, has a result and no error, and carries a preimage (for an invoice, one that
  hashes to its payment hash); a "not paid" code counts only in an answer that is otherwise
  exactly right. What the TV says is always this app's own words, never a wallet's error text.
  A cleared browser profile changes nothing: the page keeps no payment state.
- **Not known stays counted until you say.** A split that may have gone is saved as unresolved
  and counts against the budget, past the 24 hours, until you decide. That includes a boost cut
  off by the server stopping (only its splits that were being sent: paid ones stay paid, unsent
  ones go back) and one whose last save failed (a full disk, say; once the disk takes writes
  again the boost is finished: unsent splits go back, the one being sent stays to settle). The next time Boost opens
  they are listed first, by recipient, with the account, the episode, when it began and its
  payment hash: **It went through**
  (it counts for 24 hours from then), **I checked my wallet: it didn't go through** (given
  back), or **Decide later** (where focus lands; it stays counted).
- **One writer at a time, held by the kernel.** The server that opens the payment folder first
  binds a Unix socket named after it (in Linux's abstract namespace) and holds it while it runs.
  The kernel lets only one socket have that name and frees it the moment the process dies, so
  there is no lock file to go stale and no process id to check. Another server using the same
  folder (a dev server, say), or a second copy in the same process, shows the wallet but refuses
  to add, remove or pay, and says why in Settings. It tries the lock again (at most every two
  seconds, when asked) and, once the other has stopped, reads the file afresh and takes over.
- **One boost of an episode at a time, and what came before is shown.** While a boost of an
  episode is being sent, another of the same episode is refused. Boost shows any boost of the
  episode in the last 24 hours (sent, not sure, not paid), on the first screen and again on the
  review above Send, so a reply lost with the screen doesn't lead to a second tip by mistake.
  Each review remembers the episode's boosts on record: if another began after it (another
  screen, say), Send asks for a new review. An old boost dropped from the record doesn't count.
- **Saved payment details are never paid.** The wallet, like the QR code, pays only from the feed
  read again when Boost opens (above). The server also refuses a keysend block not marked as
  read by this version. The QR choice is named from the same block the QR request sends, and a
  code that comes back for anyone else is not shown.
- **A file it doesn't recognise stops payments.** `wallet.json` is read strictly: anything
  missing, extra or malformed blocks adding, removing and paying (Settings says the settings
  could not be read) and the file is left as it was, rather than being emptied. No earlier
  format was ever deployed, so there is nothing to migrate.
- **The clock can't reset it.** The 24 hours are counted on the server's payment clock: while
  the PC stays on, it runs on the time since boot, which no clock setting moves, so setting the
  clock back or forward does nothing, even across server restarts. After the PC restarts it takes
  the wall clock again, but never goes back before the last time it saw, so setting the clock
  back still frees nothing. Setting the clock **forward and then restarting the PC** does count
  as time passed: that needs the PC's administrator, and the wallet's own budget still holds.
- **Largest payment.** No single boost is bigger than this (Settings, default 500 sats; tips,
  not counting network fees).
- **Every boost from the wallet is confirmed on screen.** Choosing an amount only *prepares* the
  boost: the server works out the split, fetches and checks every Lightning-address invoice
  (as for QR codes), and returns a single-use confirmation id, valid for two minutes. The review
  screen shows exactly who gets what, at which node or address, and the budget left; its
  **Back** button has focus first, so OK alone never sends. Only **Send** with that id pays,
  once, and it pays exactly the invoices that were reviewed. If one of them is about to expire,
  or the wallet or the switch changed, Send asks for a new review.
- **Splits** follow the spec (fee recipients first, as a percentage; the rest by share), are
  rounded down, never exceed the amount, and recipients are checked (66-hex node keys,
  well-formed Lightning addresses) before anything is paid. A keysend recipient's routing record
  (`customKey`/`customValue`, for a wallet behind a shared node) must be whole and exact: a
  decimal key in the custom range (65536 and up, not one the payment itself uses) with a value
  of 1 to 256 characters, untrimmed and without control characters. A recipient with half a
  record, a bad one, or one on a Lightning address is dropped rather than paid to the node
  alone; the review shows the account it goes to. The page sends the episode's value
  block with each request and the server checks it again.
- **The boostagram** (the note every keysend recipient, and any node on the way, can read) has
  only that it is a boost, the app's name, the amounts and your message. Nothing from the feed:
  no address, guid or id, not even the show's or episode's title. A private feed's subscriber
  token can hide in any of those, however plain they look. The review screen still shows the
  titles on the TV.
- **Every split has a reference you can find in your wallet**: its payment hash. For a Lightning
  address it is the invoice's; for keysend the TV chooses the preimage, the wallet sends it with
  the payment, and the hash is sha256 of it (a wallet's proof is believed only if it is that
  preimage).
- **Lightning addresses** (wallet payments and QR codes): https only, the whole way, through
  the server's guarded fetch; the amount must be one the recipient takes; the invoice is decoded
  in full and must be signed, for exactly that amount, for that address's metadata (description
  hash), and say when it expires.
- **The wallet can do four things**: `pay_keysend`, `pay_invoice`, `get_info`, `get_balance`.
  Any other NWC method is refused before a key is touched. A request that may have reached the
  wallet is never retried on another relay. Switching off, Remove or a new wallet reach the NWC
  client too: it checks right before publishing on each relay it tries (after connecting, and
  again when it moves to the next relay), so a payment stopped while it was connecting is never
  sent. Nothing is sent on a relay before its socket opens. A relay's events are checked for
  shape (field types and sizes) before anything in them is read; a "not paid" error counts only
  with its code and message both text, in an answer with exactly one `e` tag, this request's;
  anything malformed after the request went out is unknown.
- **The connection string** is kept only by the server, encrypted (see
  [Boosts and a wallet](#boosts-and-a-wallet-not-in-this-version)), and decrypted only to pay.
  It is never sent to the page, logged (the server redacts wallet strings, keys and secrets in
  every log line), or put in a URL. Errors never echo it.
- **Tests use fakes only**: a mock wallet, a fake keyring and fake Lightning addresses. Nothing
  in the test suite can reach a wallet, a relay or a Lightning address.

## Nostr

The Nostr code is its own framework-free module (`src/lib/nostr/`), written to be reused by a
music player.

- **Signing: NIP-46 remote signer only.** Pair by showing a `nostrconnect://` QR code
  (`startPairing`) or by pasting a `bunker://` string (`connectBunker`). The app keeps only its
  own throwaway client key and the bunker's address; the one-time secret in the code is
  dropped once connected. Anything that looks like a private key
  (`nsec1…`, 64-hex) is refused with a warning. It asks the signer only for
  `get_public_key` and `sign_event:1`, plus `sign_event:30315` only in a build with "Now
  listening" (`AUTO_STATUS`) and `sign_event:9734` only with zaps (`ZAPS`). Every signer made
  here waits up to 45 s for each request (`NIP46_TIMEOUT_MS`).
- **One QR attempt, one pool.** Each code has its own relay pool: the first signed answer
  carrying exactly its secret is claimed at once, that pool is destroyed, and a signer pinned to
  the answer's author (with a pool of its own) is made. Cancel or the five-minute limit settles
  it at once and closes every relay; so does every relay closing (Try again shows straight
  away). The account key the signer gives must be 64 lowercase hex before anything keeps, saves
  or looks it up. A pairing dialog belongs to the account (or none) it was opened under: if
  another window pairs meanwhile, its result is dropped. A pasted `bunker://` attempt gives up
  the moment its keyboard goes, however it goes (the browser's own Back included).
- **Approval pages.** A signer that asks for approval on its own page first (nsec.app:
  `auth_url`) has that https page shown as a QR code, "Approve on your phone". Known
  limitation: that is shown only while pairing. A signer that asks for approval on its page
  later (when a post or zap is signed) has nowhere to show it: the request fails (at once after
  a restart; in the session it was paired in, after the library's five-minute wait for
  approval).
- **Nothing is posted until you allow it** (`NostrClient.publish` checks this every time), per
  account: signing out of one forgets its approval, and a new account asks again (Pair again
  for the same account keeps it). Only the signed-in account has a live signer: switching away
  closes it (and its connections), and switching back resumes that account's own pairing. It also checks that the signer signed as the paired
  account, and signed exactly the post it was sent. Pressing Back while the signer is awaited
  posts nothing, even if it signs later; once it is on its way to the relays, Share says so.
  Unpairing is immediate, with or without the signer.
- **What a post says is what you see**: posts are plain text, with no link and no tags, and the
  text shown is the whole post.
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
- **Share**: a kind 1 note, "Listening to a podcast episode (at 12:34)": no link, no tags. It
  shows you the note first.
- **No titles in posts, for now**: a paid feed's titles can carry the listener's own link, and
  whether a show is public can't yet be told reliably, so posts name no episode or show. Titles
  can come back for shows found through Search, the charts or the Lightning row once that is
  recorded (feat/comments). No address of any kind is posted.
- **Every post is shown before it is sent, exactly, and nothing else is posted.**
- **Boosts to Nostr**: on the boost screen, "Also post on Nostr" (after posting is allowed). The
  note holds only the amount and your message ("Boosted a podcast episode with 1,000 sats"): no
  titles, no link, no tags. The review shows its exact text above "Send … and post"; that text is what is posted,
  and only if all of the boost was paid (otherwise nothing is posted, and it says why).
- **Several accounts, one record** (`sofa-podcasts:nostr` in the app's localStorage, written
  whole, so every window reads the same thing): `session` and `settings` are the signed-in
  account's, exactly as one account was always saved (an earlier version's record is read as it
  is, and written back in the same shape while there is one account), and `accounts` holds the
  others (at most three), each `{ session, settings, usedAt }`. A session is the app's own
  client key, the bunker's public key and relays (never its secret) and the account's public
  key; settings are `approvedAt`, `shareStatus` and `notAnswering` (Phone not answering). No
  private key of any account is ever stored. Each account's profile (name, picture) is kept in
  `sofa-podcasts:accounts`, and forgotten when you sign out of it. Every paired account's key,
  not just the signed-in one's, is kept from relays that aren't configured (the key guard).
- Tests use a mock publisher and fake signers: they never reach a relay.

### What the TV keeps in the app's browser profile

| Where | What | Per account? |
|---|---|---|
| localStorage `sofa-podcasts:nostr` | Every account paired (see above): pairings, posting allowed, Now listening, Phone not answering | Yes, one entry each |
| localStorage `sofa-podcasts:accounts` | Each paired account's name and picture (kind 0), at most four | Yes; forgotten on Sign out |
| localStorage `sofa-podcasts:comments:*` | Comments on or off, shows turned on, publishers' no's, feeds too big to check (by digest) | No: about shows, not you |
| localStorage `sofa-podcasts:speed`, `sofa-podcasts:zap-public-seen` | Playback speed; which zap notices you've seen | No |
| IndexedDB `sofa-podcasts` | Your library: shows, episodes, progress, Up next, confirmed tip feeds | No: one library per TV |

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
  passed back as text, never as HTML. A fetch that fails is logged by kind only (timed out,
  certificate, name not found...), never with the address or host name, which can hold a
  private feed's token.
- `/api/payment-details?feed=`: the same, for reading who to pay before a boost, but https on
  every hop (a redirect's scheme is checked before its name is even looked up) and UTF-8 only,
  decoded strictly. Only there while QR codes or the wallet are unlocked.
- `/api/opml/local`: OPML files in `~/.config/sofa-podcasts/import/`, up to 5 MB each. Links,
  folders and anything outside it are refused.
- `/api/dictate` (POST): asks Sofa to listen for a search ([Voice search](#voice-search)).
- Only when payments are unlocked: `/api/wallet` (status, `DELETE` removes it),
  `/api/wallet/pairing` (`POST` opens the phone's page and returns its session, `DELETE
  ?session=` closes it, `POST …/renew {session}` keeps it open while the screen is there; both
  act on that session only), `/api/wallet/settings`,
  `/api/boost/prepare|confirm|cancel|resolve|recent`, `/api/qr/invoice` and `/api/qr/paid` (see
  [Payment safety](#payment-safety)).
  Bodies are JSON, 64 KB at most.

Every API call must name this server in its Host header, come from its own origin (exactly
`http://` and that Host, when the browser names one), and carry an `x-sofa-podcasts` header, so
other websites open in a browser can't use it. Only GET is accepted, apart from those POSTs and
DELETEs and `PATCH /api/sources` (a discovery switch: true/false values, nothing else is read),
which must also name the page's origin. Pages get a strict Content-Security-Policy.

## Project layout

```
server/            local server: static files, discovery, guarded fetch, .env, redacting log
server/payments/   value for value: the wallet (encrypted), phone pairing, budget, NWC, LNURL, QR
shared/            types shared by server and page, and features.ts (the payment locks)
src/lib/feed/      RSS + Podcasting 2.0 parsing, OPML, chapters, transcripts
src/lib/library/   subscriptions, progress, new episodes, Up next (pure rules + store)
src/lib/payments/  deletes payment settings an earlier version kept in the browser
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
  driven with arrow keys in a headless browser at 1920×1080. The keyring has been seen from the
  TV's user service, but a key has not been stored in it.
- The wallet kept by the server ([locked off](#qr-boosts-on-wallet-locked-off)).
- Voice search has been tried only with a pretend Sofa, not with a microphone.
- `podcast:valueTimeSplit` (value splits that change during an episode, such as for music in
  a show), `podcast:liveItem`, `podcast:alternateEnclosure`, `podcast:remoteItem` and
  Podcasting 2.0 "funding" links.
- Downloads for offline listening; a sleep timer; per-show speed; skip-silence.
- OPML export (the code exists, `toOpml`, but no button yet).
- Nostr: watching zap receipts (kind 9735), so the screen can say "Zapped"; zaps from the wallet
  instead of keysend.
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
- An earlier version read no guid in some broken feeds, so it saved those episodes under their
  audio address. The first read of each feed under this version moves what was saved to the
  episode's own guid, once (it is marked `ids-v2:<SHA-256 of the feed's address>`, never the
  address, and a feed first followed under this version is marked on its first read and never
  moved). It moves only when exactly one episode has that address and every copy held has its
  title and date. Two limits: a Details dialog left open across that one first read still acts on
  the old id, and "exactly one" is checked only among the 300 newest episodes read from a feed.
  If, before the update, the earlier version had already read a newer guid-less episode onto a
  played one's address, that played mark was already the newer episode's (it has the same id, so
  it showed as played then), and the move keeps it on that episode.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to contribute. This is a public repository, so **never commit secrets or personal details**. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Licence

Sofa Podcasts is released under the [MIT License](LICENSE). The KnowAll AI name and robot logo
(`public/brand/knowall*.png`) belong to KnowAll AI and are not covered by the MIT licence.

Podcast names and artwork shown in the screenshots belong to their publishers.
