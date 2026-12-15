import { isIP } from 'node:net';
import logger from '../util/logger.js';

export type RpIdFallbackReason =
  | 'invalid_configured_rp_id'
  | 'ip_literal_not_matched'
  | 'domain_mismatch';

export interface ResolvedWebAuthnRpId {
  rpId: string;
  matchedConfigured: boolean;
  fallbackReason: RpIdFallbackReason | null;
  visitingHostname: string;
}

export interface WebAuthnRpInfo {
  rpId: string;
  origin: string;
  matchedConfigured: boolean;
  fallbackReason: RpIdFallbackReason | null;
}

/**
 * Extract the normalized lowercase hostname (without brackets, port, or trailing dots)
 * from a Host header / authority string such as "app.im.codes:443" or "[::1]:8080".
 */
export function extractHostname(hostOrAuthority: string | null | undefined): string {
  const raw = (hostOrAuthority ?? '').trim().toLowerCase();
  if (!raw) return 'localhost';

  // Bracketed IPv6 literal with optional :port, e.g. "[::1]:8080" or "[::1]"
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx !== -1) {
      const inner = raw.slice(1, closeIdx).replace(/\.+$/, '');
      return inner || 'localhost';
    }
  }

  // Bare IPv6 literal (contains multiple colons) with no port
  const firstColon = raw.indexOf(':');
  const lastColon = raw.lastIndexOf(':');
  if (firstColon !== -1 && firstColon !== lastColon) {
    return raw.replace(/\.+$/, '') || 'localhost';
  }

  const withoutPort = firstColon !== -1 ? raw.slice(0, firstColon) : raw;
  const normalized = withoutPort.replace(/\.+$/, '');
  return normalized || 'localhost';
}

function normalizeConfiguredRpId(configuredRpId: string | null | undefined): string | null {
  const trimmed = (configuredRpId ?? '').trim().toLowerCase();
  if (!trimmed) return null;
  // Reject schemes, paths, whitespace, double dots, or invalid authority punctuation
  if (/[:/\s\\?#]/.test(trimmed) || trimmed.includes('..')) {
    return '';
  }
  const normalized = trimmed.replace(/^\.+|\.+$/g, '');
  if (!normalized || isIP(normalized) !== 0) {
    return '';
  }
  return normalized;
}

function buildCanonicalOrigin(scheme: 'http' | 'https', rawHost: string): { origin: string; hostname: string } {
  const trimmed = rawHost.trim();
  const firstColon = trimmed.indexOf(':');
  const lastColon = trimmed.lastIndexOf(':');
  const isBareIpv6 = trimmed !== '' && !trimmed.startsWith('[') && firstColon !== -1 && firstColon !== lastColon;
  const authority = isBareIpv6 ? `[${trimmed}]` : (trimmed || 'localhost');
  try {
    const parsed = new URL(`${scheme}://${authority}`);
    const hostname = extractHostname(parsed.hostname);
    return { origin: parsed.origin, hostname };
  } catch {
    const hostname = extractHostname(trimmed);
    const formattedHost = hostname.includes(':') ? `[${hostname}]` : hostname;
    return { origin: `${scheme}://${formattedHost}`, hostname };
  }
}

/**
 * Validate `WEBAUTHN_RP_ID` against the visiting host.
 *
 * WebAuthn requires `rp.id` to be a registrable domain suffix of (or equal to)
 * the caller's effective domain, and never an IP literal. When the server is
 * accessed via a custom domain (or reverse proxy on a different host) while
 * `WEBAUTHN_RP_ID` is pinned to another domain such as `im.codes`, accepting
 * the mismatched `WEBAUTHN_RP_ID` causes browsers and iOS ASWebAuthenticationSession
 * to fail with `SecurityError`. In that case, safely fall back to the visiting
 * hostname so custom domains still work out of the box.
 */
export function resolveWebAuthnRpId(
  configuredRpId: string | null | undefined,
  visitingHost: string | null | undefined,
): ResolvedWebAuthnRpId {
  const visitingHostname = extractHostname(visitingHost);
  const rawEntries = (configuredRpId ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (rawEntries.length === 0) {
    return {
      rpId: visitingHostname,
      matchedConfigured: false,
      fallbackReason: null,
      visitingHostname,
    };
  }

  const validCandidates: string[] = [];
  let hasInvalid = false;
  for (const entry of rawEntries) {
    const candidate = normalizeConfiguredRpId(entry);
    if (candidate === null || candidate === '') {
      hasInvalid = true;
    } else {
      validCandidates.push(candidate);
    }
  }

  if (validCandidates.length === 0) {
    return {
      rpId: visitingHostname,
      matchedConfigured: false,
      fallbackReason: 'invalid_configured_rp_id',
      visitingHostname,
    };
  }

  if (isIP(visitingHostname) !== 0) {
    return {
      rpId: visitingHostname,
      matchedConfigured: false,
      fallbackReason: 'ip_literal_not_matched',
      visitingHostname,
    };
  }

  let bestMatch: string | null = null;
  for (const candidate of validCandidates) {
    if (visitingHostname === candidate || visitingHostname.endsWith(`.${candidate}`)) {
      if (!bestMatch || candidate.length > bestMatch.length) {
        bestMatch = candidate;
      }
    }
  }

  if (bestMatch) {
    return {
      rpId: bestMatch,
      matchedConfigured: true,
      fallbackReason: null,
      visitingHostname,
    };
  }

  return {
    rpId: visitingHostname,
    matchedConfigured: false,
    fallbackReason: hasInvalid ? 'invalid_configured_rp_id' : 'domain_mismatch',
    visitingHostname,
  };
}

function parseServerUrlHost(serverUrl: string | undefined): string {
  if (!serverUrl) return '';
  try {
    return new URL(serverUrl).host;
  } catch {
    return '';
  }
}

/**
 * Compute `{ rpId, origin }` from a Hono request context using `resolvedHost`
 * (or Host header / `SERVER_URL` fallback when route is invoked outside root
 * middleware), `NODE_ENV`, and `WEBAUTHN_RP_ID`, logging a warning whenever a
 * configured `WEBAUTHN_RP_ID` is overridden by the visiting hostname fallback.
 */
export function resolveWebAuthnRpInfo(c: {
  env: { NODE_ENV?: string; WEBAUTHN_RP_ID?: string; SERVER_URL?: string };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  get: (key: any) => unknown;
  req?: { header: (name: string) => string | undefined };
}): WebAuthnRpInfo {
  const resolvedHost = (c.get('resolvedHost') as string | null | undefined)?.trim()
    || c.req?.header?.('host')?.trim()
    || parseServerUrlHost(c.env.SERVER_URL)
    || 'localhost';
  const isSecure = c.env.NODE_ENV === 'production';
  const scheme = isSecure ? 'https' : 'http';
  const canonical = buildCanonicalOrigin(scheme, resolvedHost);
  const configuredRpId = c.env.WEBAUTHN_RP_ID;
  const resolved = resolveWebAuthnRpId(configuredRpId, canonical.hostname);

  if (resolved.fallbackReason) {
    logger.warn(
      {
        configuredRpId,
        visitingHost: resolvedHost,
        canonicalOrigin: canonical.origin,
        fallbackRpId: resolved.rpId,
        reason: resolved.fallbackReason,
      },
      '[webauthn] WEBAUTHN_RP_ID does not match visiting host; falling back to visiting hostname',
    );
  }

  return {
    rpId: resolved.rpId,
    origin: canonical.origin,
    matchedConfigured: resolved.matchedConfigured,
    fallbackReason: resolved.fallbackReason,
  };
}
