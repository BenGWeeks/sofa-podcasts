/**
 * Is an IP address on the public internet? Decided from its bytes, never its spelling: the
 * same address can be written many ways (::ffff:127.0.0.1 is also ::ffff:7f00:1).
 * Follows IANA's special-purpose address registries.
 */
import { isIP } from 'node:net';

type Range = [prefix: string, bits: number];

/** Not public: this machine, home and provider networks, documentation, tests, multicast, reserved. */
const IPV4_REFUSED: Range[] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
/**
 * Public IPv6 is all inside 2000::/3. Everything outside it is refused without being listed:
 * ::, ::1, IPv4-compatible (::/96), NAT64 (64:ff9b::/96 and 64:ff9b:1::/48), discard (100::/64),
 * fc00::/7, fe80::/10, fec0::/10 and ff00::/8. These are the special ranges inside it.
 */
const IPV6_PUBLIC: Range = ['2000::', 3];
const IPV6_REFUSED: Range[] = [
  ['2001::', 23], // protocol assignments, including Teredo (2001::/32), which can carry any IPv4 address
  ['2001:db8::', 32], ['3fff::', 20], // documentation
  ['2002::', 16], // 6to4: carries any IPv4 address
];
/** IPv4 written as IPv6: judged as the IPv4 address it is. */
const IPV4_MAPPED: Range = ['::ffff:0:0', 96];

/** The 4 or 16 bytes of an address, or null if it is not one. */
export function addressBytes(ip: string): number[] | null {
  const plain = ip.replace(/%.*$/, ''); // a zone, as in fe80::1%eth0
  const kind = isIP(plain);
  if (kind === 4) return plain.split('.').map(Number);
  if (kind !== 6) return null;
  // A dotted tail (::ffff:10.0.0.1) is two ordinary groups.
  const hex = plain.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_m, a, b, c, d) => `${(Number(a) * 256 + Number(b)).toString(16)}:${(Number(c) * 256 + Number(d)).toString(16)}`);
  const [head = '', tail] = hex.split('::');
  const groups = (s: string) => (s ? s.split(':').map((g) => parseInt(g, 16)) : []);
  const left = groups(head), right = tail === undefined ? [] : groups(tail);
  const all = [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
  return all.flatMap((g) => [g >> 8, g & 255]);
}

function inRange(bytes: number[], [prefix, bits]: Range): boolean {
  const start = addressBytes(prefix)!;
  if (start.length !== bytes.length) return false;
  for (let i = 0, left = bits; left > 0; i++, left -= 8) {
    const mask = left >= 8 ? 255 : (255 << (8 - left)) & 255;
    if ((bytes[i]! & mask) !== (start[i]! & mask)) return false;
  }
  return true;
}

export function isPublicAddress(ip: string): boolean {
  const bytes = addressBytes(ip);
  if (!bytes) return false;
  if (bytes.length === 4) return !IPV4_REFUSED.some((r) => inRange(bytes, r));
  if (inRange(bytes, IPV4_MAPPED)) return isPublicAddress(bytes.slice(12).join('.'));
  return inRange(bytes, IPV6_PUBLIC) && !IPV6_REFUSED.some((r) => inRange(bytes, r));
}
