/** Whoever is signed in, as their own profile says: read and cleaned. A pretend relay reader: nothing here reaches a relay. */
import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { nip19 } from 'nostr-tools';
import { accountName, accountPicture, fetchAccount, localAccountStore, MAX_ACCOUNTS, NO_PROFILE, parseAccount, shortNpub } from '../src/lib/nostr/account.ts';
import type { RelayReader } from '../src/lib/nostr/comments.ts';

const sk = generateSecretKey(), ME = getPublicKey(sk);
const NOW = 1_765_000_000;
const profile = (meta: Record<string, unknown>, at = NOW, key = sk) => finalizeEvent({ kind: 0, created_at: at, tags: [], content: JSON.stringify(meta) }, key);
const reader = (events: unknown[], complete = true): RelayReader & { query: ReturnType<typeof vi.fn> } => ({ query: vi.fn(async () => ({ events, complete })) }) as never;

describe('the signed-in profile', () => {
  it('goes by display name, else name, else a short npub', () => {
    expect(parseAccount(profile({ display_name: 'Ben W', name: 'ben' }))!.name).toBe('Ben W');
    expect(parseAccount(profile({ name: 'ben' }))!.name).toBe('ben');
    const none = parseAccount(profile({ about: 'hi' }))!;
    expect(accountName(ME, none)).toBe(shortNpub(ME));
    expect(accountName(ME, null)).toMatch(/^npub1[0-9a-z]{5}…[0-9a-z]{6}$/);
    expect(shortNpub(ME).startsWith(nip19.npubEncode(ME).slice(0, 10))).toBe(true);
    // A name is one plain, short line.
    expect(parseAccount(profile({ name: 'Ben‮\u0000 W\n\nhi' }))!.name).toBe('Ben W hi');
    expect(parseAccount(profile({ name: 'x'.repeat(500) }))!.name.length).toBeLessThanOrEqual(40);
  });

  it('takes a picture only from a public https address', () => {
    expect(accountPicture('https://pics.example/me.jpg')).toBe('https://pics.example/me.jpg');
    for (const bad of ['http://pics.example/me.jpg', 'data:image/png;base64,AAAA', 'javascript:alert(1)', 'https://me:pw@pics.example/a.jpg', 'https://192.168.1.2/a.jpg', 'https://nas.local/a.jpg', 'https://localhost/a.jpg', 'https://10.0.0.1.nip.io/a.jpg', `https://pics.example/${'a'.repeat(2100)}`, 42, null]) {
      expect(accountPicture(bad), String(bad).slice(0, 40)).toBe('');
    }
    expect(parseAccount(profile({ name: 'ben', picture: 'http://pics.example/me.jpg' }))!.picture).toBe('');
  });

  it('is not a profile when it isn’t one, or is too big to look at', () => {
    expect(parseAccount({ ...profile({ name: 'x' }), kind: 1 })).toBeNull();
    expect(parseAccount({ ...profile({}), content: 'not json' })).toBeNull();
    expect(parseAccount({ ...profile({}), content: '[1]' })).toBeNull();
    expect(parseAccount(profile({ name: 'x', about: 'y'.repeat(64_000) }))).toBeNull();
  });
});

describe('asking the relays for it', () => {
  it('asks for that key’s profile alone, within limits, and takes the newest signed one', async () => {
    const r = reader([profile({ name: 'older' }, NOW - 100), profile({ name: 'newer' }, NOW), { ...profile({ name: 'forged' }, NOW + 10), sig: 'f'.repeat(128) }, profile({ name: 'someone else' }, NOW + 20, generateSecretKey())]);
    expect((await fetchAccount(ME, { relays: ['wss://r.example'], reader: r, now: NOW }))!.name).toBe('newer');
    const [relays, filters, options] = r.query.mock.calls[0]!;
    expect(relays).toEqual(['wss://r.example']);
    expect(filters).toEqual([{ kinds: [0], authors: [ME], limit: 1 }]);
    expect(options).toMatchObject({ maxEventsPerRelay: 4, maxChars: 400_000 });
  });

  it('doesn’t believe one dated more than a minute ahead', async () => {
    expect((await fetchAccount(ME, { relays: ['wss://r'], reader: reader([profile({ name: 'now' }, NOW), profile({ name: 'future' }, NOW + 61)]), now: NOW }))!.name).toBe('now');
    expect((await fetchAccount(ME, { relays: ['wss://r'], reader: reader([profile({ name: 'soon' }, NOW + 60)]), now: NOW }))!.name).toBe('soon');
  });

  it('says there is none only when a relay answered in full', async () => {
    expect(await fetchAccount(ME, { relays: ['wss://r'], reader: reader([]), now: NOW })).toBeNull();
    await expect(fetchAccount(ME, { relays: ['wss://r'], reader: reader([], false), now: NOW })).rejects.toThrow();
    await expect(fetchAccount(ME, { relays: [], reader: reader([]), now: NOW })).rejects.toThrow();
  });
});

describe('kept on this TV', () => {
  it('for a few keys at most, read back through the same rules, "none" kept as just that', () => {
    const data: Record<string, string> = {};
    const storage = { getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => { data[k] = v; } };
    const store = localAccountStore(storage);
    const keys = Array.from({ length: MAX_ACCOUNTS + 2 }, () => getPublicKey(generateSecretKey()));
    vi.useFakeTimers();
    keys.forEach((k, i) => { vi.setSystemTime(1_000_000 + i); store.save(k, { name: `n${i}`, picture: '', at: i }); });
    vi.useRealTimers();
    expect(keys.map((k) => (store.load(k) as { name?: string } | null)?.name ?? null)).toEqual([null, null, 'n2', 'n3', 'n4', 'n5']);
    store.save(ME, NO_PROFILE);
    expect(store.load(ME)).toEqual({ miss: true });
    data['sofa-podcasts:accounts'] = JSON.stringify({ [ME]: { name: 'x', picture: 'http://evil.example/a.jpg', at: 1 } });
    expect(store.load(ME)).toEqual({ name: 'x', picture: '', at: 1 });
  });
});
