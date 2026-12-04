import { BlockList, isIP } from 'node:net';

/**
 * Addresses ForgeFlow never connects to on a user's behalf (a datasource URL is the user's
 * input): private, loopback, link-local (cloud metadata at 169.254.169.254), shared (CGNAT),
 * multicast, documentation, benchmarking and reserved ranges (IANA special-purpose registries).
 * Without this, a datasource URL would let anyone with `integrations.manage` reach the server's
 * own network (SSRF).
 */
const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // shared address space (CGNAT)
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 96], // unspecified, loopback, IPv4-compatible (deprecated)
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard-only
  ['2001::', 23], // IETF protocol assignments (Teredo, ORCHID…)
  ['2001:db8::', 32], // documentation
  ['3fff::', 20], // documentation
  ['5f00::', 16], // segment routing SIDs
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv6');
}

/** The 16 bytes of an IPv6 address (`isIP(address) === 6`, no zone). */
function ipv6Bytes(address: string): number[] {
  let text = address.toLowerCase();
  const tail: number[] = [];
  // A trailing dotted quad (::ffff:10.0.0.1) is the last 4 bytes.
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    tail.push(...dotted.slice(1, 5).map(Number));
    text = text.slice(0, dotted.index) + '0:0';
  }
  const [head = '', rest] = text.split('::');
  const groups = (part: string) => (part === '' ? [] : part.split(':'));
  const before = groups(head);
  const after = rest === undefined ? [] : groups(rest);
  const zeros = rest === undefined ? 0 : 8 - before.length - after.length;
  const words = [...before, ...Array<string>(zeros).fill('0'), ...after].map((w) =>
    Number.parseInt(w, 16),
  );
  const bytes = words.flatMap((w) => [w >> 8, w & 0xff]);
  if (tail.length === 4) bytes.splice(12, 4, ...tail);
  return bytes;
}

/**
 * The IPv4 address an IPv6 one stands for, where routers would deliver it to that IPv4 host:
 * IPv4-mapped (::ffff:a.b.c.d), NAT64 (64:ff9b::a.b.c.d) and 6to4 (2002:aabb:ccdd::).
 */
function embeddedIpv4(address: string): string | undefined {
  const b = ipv6Bytes(address);
  const zeroUpTo = (n: number) => b.slice(0, n).every((x) => x === 0);
  if (zeroUpTo(10) && b[10] === 0xff && b[11] === 0xff) return b.slice(12).join('.');
  if (
    b[0] === 0x00 &&
    b[1] === 0x64 &&
    b[2] === 0xff &&
    b[3] === 0x9b &&
    b.slice(4, 12).every((x) => x === 0)
  ) {
    return b.slice(12).join('.');
  }
  if (b[0] === 0x20 && b[1] === 0x02) return b.slice(2, 6).join('.');
  return undefined;
}

/**
 * Whether ForgeFlow may connect to `address` (an IP address, without brackets) for a user:
 * only a public unicast address. Anything else, or anything not an IP address, is refused.
 */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !BLOCKED.check(address, 'ipv4');
  if (family !== 6 || address.includes('%')) return false;
  if (BLOCKED.check(address, 'ipv6')) return false;
  const v4 = embeddedIpv4(address);
  return v4 === undefined || !BLOCKED.check(v4, 'ipv4');
}

/** Decides which resolved addresses may be connected to (tests swap in one that allows loopback). */
export type AddressPolicy = (address: string) => boolean;

/** ALLOW_PRIVATE_ADDRESSES: everything, a machine's own network included (never production). */
export const anyAddress: AddressPolicy = () => true;

/** The host of a URL as an IP address, if it is one (URL keeps IPv6 hosts in brackets). */
export function ipLiteralOf(hostname: string): string | undefined {
  const bare =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return isIP(bare) ? bare : undefined;
}

/** Names that only mean something inside a network: never a public datasource. */
const INTERNAL_NAME =
  /(?:^|\.)(?:localhost|local|internal|intranet|lan|home\.arpa|localdomain)\.?$/i;

/**
 * Why a datasource URL's host cannot be public, checked when it is saved: a private IP address,
 * localhost, an internal domain, or a name without a dot (a container or intranet host name).
 * The connection itself checks the resolved addresses again (a public name may point inside).
 */
export function hostProblem(hostname: string, policy: AddressPolicy): string | undefined {
  const literal = ipLiteralOf(hostname);
  if (literal !== undefined) {
    return policy(literal) ? undefined : 'points to a private or reserved address';
  }
  if (INTERNAL_NAME.test(hostname) || !hostname.replace(/\.$/, '').includes('.')) {
    return 'must be a public host name (not localhost or an internal name)';
  }
  return undefined;
}
