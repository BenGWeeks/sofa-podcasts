/**
 * A show's Podcasting 2.0 guid when its feed has none: the spec's own fallback, a UUIDv5 of the
 * feed address with its scheme and trailing slashes taken off, in the "podcast" namespace
 * (https://podcastindex.org/namespace/1.0#guid). Apps that comment on such a show (Fountain,
 * Podcast Index) tag the comments with this id. It is only a hash of the address, so it is
 * used only for shows whose address a public directory lists (see comments.svelte.ts): a
 * private feed's address could be guessed back from it.
 */
import { sha1 } from '@noble/hashes/legacy.js';

export const PODCAST_NAMESPACE = 'ead4c236-bf58-58c6-a2c6-a6b28d128cb6';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** RFC 9562 version 5: SHA-1 of the namespace's 16 bytes then the name's UTF-8. */
export function uuidV5(name: string, namespace: string): string {
  if (!UUID.test(namespace)) throw new Error('Not a UUID namespace');
  const ns = Uint8Array.from(namespace.replace(/-/g, '').match(/../g)!, (h) => parseInt(h, 16));
  const text = new TextEncoder().encode(name);
  const input = new Uint8Array(ns.length + text.length);
  input.set(ns);
  input.set(text, ns.length);
  const b = sha1(input).slice(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x50; // version 5
  b[8] = (b[8]! & 0x3f) | 0x80; // RFC variant
  const h = hex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** The feed address as the spec hashes it: no scheme (https://, http://, …), no trailing slashes. */
export const guidAddress = (feedUrl: string): string => feedUrl.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/+$/, '');

/** The spec's guid for a feed that has none of its own ('' for no address). */
export function derivedPodcastGuid(feedUrl: string): string {
  const address = guidAddress(feedUrl);
  return address ? uuidV5(address, PODCAST_NAMESPACE) : '';
}
