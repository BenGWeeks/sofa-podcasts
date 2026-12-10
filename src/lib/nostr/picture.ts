/**
 * Pictures from Nostr profiles (the signed-in account's, comment authors', the people you
 * follow): loaded straight from their own https address, without a referrer, so only an address
 * on the public internet is taken; never one on the TV's own network, or a name that spells out
 * an address. The same rule as Sofa Market's shop pictures.
 */
const MAX_PICTURE = 2048;

/** A host that is somebody's own network (or a name that spells out any address): never asked. */
export function isPublicHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (!h.includes('.') || h.startsWith('[') || /^[\d.]+$/.test(h)) return false;
  if (/(^|\.)((nip|sslip|xip)\.io|(localtest|lvh)\.me)$/.test(h)) return false;
  return !/\.(local|localhost|lan|home|internal|intranet|private|corp|arpa|test|invalid|onion)$/.test(h);
}

/** https only (no data:, http:, credentials), on a public host; '' otherwise. */
export function accountPicture(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_PICTURE) return '';
  try {
    const u = new URL(value.trim());
    return u.protocol === 'https:' && !u.username && !u.password && isPublicHost(u.hostname) ? u.href : '';
  } catch {
    return '';
  }
}

