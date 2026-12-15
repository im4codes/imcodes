import type { LookupFunction } from 'node:net';

/**
 * Shared SSRF IP classification utilities.
 *
 * Literal URL IP checks reject RFC 2544 / Clash·Mihomo·sing-box Fake-IP
 * benchmarking space (198.18.0.0/15 and ::ffff:198.18.0.0/15), while DNS
 * resolution of non-IP hostnames permits Fake-IP addresses so transparent
 * proxy gateways work without weakening private/loopback/metadata SSRF guards.
 */

export function normalizeIpHost(rawHost: string): string {
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zoneIdx = host.indexOf('%');
  if (zoneIdx !== -1) host = host.slice(0, zoneIdx);
  return host.replace(/\.+$/u, '');
}

export function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets as [number, number, number, number];
}

export function isFakeIpBenchmarkOctets(o: readonly [number, number, number, number]): boolean {
  return o[0] === 198 && (o[1] === 18 || o[1] === 19);
}

export function isForbiddenIpv4Octets(o: readonly [number, number, number, number]): boolean {
  const [a, b, c] = o;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT & cloud metadata)
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & AWS/GCP metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

export function parseIpv6Groups(rawIp: string): number[] | null {
  let ip = normalizeIpHost(rawIp);
  if (!ip.includes(':')) return null;
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4Octets(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const rawGroups = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (rawGroups.length !== 8) return null;
  const groups: number[] = [];
  for (const g of rawGroups) {
    if (!/^[0-9a-f]{1,4}$/iu.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

function extractMappedIpv4Octets(v6: readonly number[], includeNat64AndCompat: boolean): [number, number, number, number] | null {
  const isStrictMapped = v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff;
  const isCompatV4 = includeNat64AndCompat && v6.slice(0, 6).every((g) => g === 0);
  const isNat64 = includeNat64AndCompat && v6[0] === 0x0064 && v6[1] === 0xff9b && v6.slice(2, 6).every((g) => g === 0);
  if (!isStrictMapped && !isCompatV4 && !isNat64) return null;
  return [
    (v6[6]! >> 8) & 0xff,
    v6[6]! & 0xff,
    (v6[7]! >> 8) & 0xff,
    v6[7]! & 0xff,
  ];
}

/** Return true when `rawHostOrIp` is in RFC 2544 / Fake-IP range (198.18.0.0/15 or ::ffff:198.18.0.0/15). */
export function isFakeIpBenchmarkAddress(rawHostOrIp: string): boolean {
  const host = normalizeIpHost(rawHostOrIp);
  if (!host) return false;
  const v4 = parseIpv4Octets(host);
  if (v4) return isFakeIpBenchmarkOctets(v4);
  const v6 = parseIpv6Groups(host);
  if (!v6) return false;
  const mappedOctets = extractMappedIpv4Octets(v6, false);
  return mappedOctets !== null && isFakeIpBenchmarkOctets(mappedOctets);
}

/** Return true when `rawHostOrIp` is a loopback, private, link-local, metadata, or reserved IP literal. */
export function isForbiddenIpAddress(rawHostOrIp: string): boolean {
  const host = normalizeIpHost(rawHostOrIp);
  if (!host) return true;
  const v4 = parseIpv4Octets(host);
  if (v4) return isForbiddenIpv4Octets(v4);
  const v6 = parseIpv6Groups(host);
  if (!v6) return false;
  if (v6.every((g) => g === 0)) return true; // ::
  if (v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1) return true; // ::1
  if (v6[0] === 0x2001 && v6[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  if ((v6[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (includes fd00:ec2::254)
  if ((v6[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((v6[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((v6[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  const mappedOctets = extractMappedIpv4Octets(v6, true);
  if (mappedOctets) return isForbiddenIpv4Octets(mappedOctets);
  return false;
}

/**
 * Validate a single DNS-resolved IP record for a non-IP hostname.
 * Rejects non-IP strings and all forbidden ranges except Fake-IP 198.18.0.0/15 (and ::ffff:198.18.0.0/15).
 */
export function isForbiddenDnsResolvedAddress(rawAddress: string): boolean {
  const addr = normalizeIpHost(rawAddress);
  if (!addr || (!parseIpv4Octets(addr) && !parseIpv6Groups(addr))) return true;
  return isForbiddenIpAddress(addr) && !isFakeIpBenchmarkAddress(addr);
}

export interface PinnedLookupAddress {
  address: string;
  family: 4 | 6;
}

/**
 * Create a Node `net.LookupFunction` pinned to already-validated IP addresses.
 * Supports both `{ all: true }` (Node autoSelectFamily default) and single-address callbacks.
 */
export function makePinnedLookupFn(addresses: readonly PinnedLookupAddress[]): LookupFunction {
  return (_hostname, lookupOpts, cb) => {
    const first = addresses[0];
    if (!first) {
      cb(new Error('pinned_lookup_empty'), '', 4);
      return;
    }
    if (lookupOpts && typeof lookupOpts === 'object' && 'all' in lookupOpts && lookupOpts.all) {
      cb(null, addresses.map((a) => ({ address: a.address, family: a.family })));
      return;
    }
    cb(null, first.address, first.family);
  };
}
