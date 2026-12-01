/**
 * Single shared entry point for Git repository remote URL/SCP parsing, canonical key parsing,
 * host+port formatting, and canonical repository ID normalization across daemon, server, and
 * memory-namespace modules (pure TypeScript, zero third-party or daemon-only dependencies).
 */

export interface ParsedRemoteTarget {
  kind: 'url' | 'scp';
  protocol: 'http' | 'https' | 'ssh';
  host: string;
  hostname: string;
  username?: string;
  port?: string;
  hasExplicitPort: boolean;
  owner: string;
  repo: string;
}

export type CanonicalParts = {
  host: string;
  owner: string;
  repo: string;
};

const DEFAULT_PROTOCOL_PORTS: Record<'http' | 'https' | 'ssh', string> = {
  http: '80',
  https: '443',
  ssh: '22',
};

const CANONICAL_HOST_PATTERN = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/;
const KNOWN_PUBLIC_GIT_HOSTS = new Set(['github.com', 'gitlab.com']);

function stripGitSuffix(value: string): string {
  return value.endsWith('.git') ? value.slice(0, -4) : value;
}

export function isValidNetworkPort(port: string | number | null | undefined): boolean {
  if (port === undefined || port === null) return false;
  const trimmed = String(port).trim();
  if (!/^\d{1,5}$/.test(trimmed)) return false;
  const num = Number(trimmed);
  return Number.isInteger(num) && num >= 1 && num <= 65535;
}

export function isIpLiteralHost(hostname: string): boolean {
  const trimmed = hostname.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1).includes(':');
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(trimmed)) {
    return trimmed.split('.').every((octet) => Number(octet) <= 255);
  }
  return trimmed.includes(':') && /^[0-9a-fA-F:]+$/.test(trimmed);
}

export function isKnownPublicGitHost(hostname: string): boolean {
  return KNOWN_PUBLIC_GIT_HOSTS.has(stripHostPort(hostname).trim().toLowerCase());
}

export function stripHostPort(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx !== -1) return trimmed.slice(0, closeIdx + 1);
  }
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx > 0 && /^\d+$/.test(trimmed.slice(colonIdx + 1))) {
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

export function formatHostWithNonDefaultPort(
  hostname: string,
  port: string | number | undefined,
  defaultPort: string,
): string {
  const rawHost = hostname.trim();
  const cleanHost = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
  const cleanPort = port !== undefined ? String(port).trim() : '';
  if (cleanPort && /^\d+$/.test(cleanPort) && cleanPort !== defaultPort) {
    return `${cleanHost}:${cleanPort}`;
  }
  return cleanHost;
}

function parseUrlRemote(value: string): ParsedRemoteTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') return null;
  const protocol = parsed.protocol.slice(0, -1) as 'http' | 'https' | 'ssh';
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const explicitPort = parsed.port ? parsed.port.trim() : undefined;
  if (explicitPort && !isValidNetworkPort(explicitPort)) return null;
  const host = formatHostWithNonDefaultPort(parsed.hostname, explicitPort, DEFAULT_PROTOCOL_PORTS[protocol]);
  const owner = parts.slice(0, -1).join('/');
  const repo = stripGitSuffix(parts[parts.length - 1]!);
  if (!host || !owner || !repo) return null;
  let username: string | undefined;
  if (protocol === 'ssh' && parsed.username) {
    try {
      username = decodeURIComponent(parsed.username).trim() || undefined;
    } catch {
      return null;
    }
  }
  return {
    kind: 'url',
    protocol,
    host,
    hostname: parsed.hostname,
    ...(username ? { username } : {}),
    ...(explicitPort ? { port: explicitPort } : {}),
    hasExplicitPort: Boolean(explicitPort),
    owner,
    repo,
  };
}

/** Distinguish URL vs SCP git remote into normalized components (protocol default ports stripped, non-default ports preserved). */
export function parseRemoteTarget(url: string): ParsedRemoteTarget | null {
  const value = url.trim();
  if (!value) return null;
  if (value.includes('://')) {
    return parseUrlRemote(value);
  }

  // SCP-style SSH remote: [user@]host:owner[/subgroup]/repo[.git]
  const userSshMatch = value.match(/^([^@/\s]+)@(\[[0-9a-fA-F:]+\]|[^:/\s]+):([^\s]+?)(?:\.git)?$/);
  const hostOnlyMatch = !userSshMatch && !value.includes('\\') && !value.includes('@') && !value.startsWith('[')
    ? value.match(/^([^:/\s]{2,}):([^\s]+?)(?:\.git)?$/)
    : null;
  if (!userSshMatch && !hostOnlyMatch) return null;

  const username = userSshMatch ? userSshMatch[1]!.trim() : undefined;
  const hostname = (userSshMatch ? userSshMatch[2] : hostOnlyMatch![1])!.trim();
  const rawPath = (userSshMatch ? userSshMatch[3] : hostOnlyMatch![2])!;
  if (rawPath.startsWith('/')) return null;
  // Do not misclassify canonical keys with explicit ports (e.g. git.corp.com:8443/team/repo) as userless SCP aliases.
  if (!userSshMatch && /^\d{1,5}\//.test(rawPath)) return null;
  const parts = rawPath.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const owner = parts.slice(0, -1).join('/');
  const repo = stripGitSuffix(parts[parts.length - 1]!);
  if (!hostname || !owner || !repo) return null;
  return {
    kind: 'scp',
    protocol: 'ssh',
    host: hostname,
    hostname,
    ...(username ? { username } : {}),
    hasExplicitPort: false,
    owner,
    repo,
  };
}

/** Parse a single remote URL (HTTPS/HTTP/SSH/SCP) into host/owner/repo. */
export function parseRemoteUrl(url: string): { host: string; owner: string; repo: string } | null {
  const target = parseRemoteTarget(url);
  if (!target) return null;
  return { host: target.host, owner: target.owner, repo: target.repo };
}

export function parseCanonicalRepositoryKey(key: string): CanonicalParts | null {
  const trimmed = key.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  // Never misclassify raw scheme URLs or SCP remotes (e.g. git@host:org/sub/repo) as canonical keys.
  if (trimmed.includes('://') || /^[^/\s]+@[^:/\s]+:/.test(trimmed)) return null;
  const segments = trimmed.split('/');
  if (segments.length < 3 || segments.some((segment) => segment.length === 0)) return null;
  const rawHost = segments[0]!;
  if (!CANONICAL_HOST_PATTERN.test(rawHost)) return null;
  const hostPortIdx = rawHost.startsWith('[')
    ? (rawHost.indexOf(']:') !== -1 ? rawHost.indexOf(']:') + 1 : -1)
    : rawHost.lastIndexOf(':');
  if (hostPortIdx !== -1 && !isValidNetworkPort(rawHost.slice(hostPortIdx + 1))) return null;
  const repoSegment = segments[segments.length - 1]!;
  if (repoSegment.endsWith('.git') || repoSegment.includes('@') || repoSegment.includes(':')) return null;
  if (segments.slice(1, -1).some((seg) => seg.includes('@') || seg.includes(':'))) return null;
  return {
    host: rawHost.trim().toLowerCase(),
    owner: segments.slice(1, -1).join('/').trim().toLowerCase(),
    repo: repoSegment.trim().toLowerCase(),
  };
}

export function formatCanonicalRepositoryKey(parts: CanonicalParts): string {
  return `${parts.host.trim().toLowerCase()}/${parts.owner.trim().toLowerCase()}/${parts.repo.trim().toLowerCase()}`;
}

function parseKnownCanonicalRepositoryParts(trimmed: string): CanonicalParts | null {
  const remote = parseRemoteTarget(trimmed);
  if (remote) return remote;
  return parseCanonicalRepositoryKey(stripGitSuffix(trimmed));
}

/**
 * Strictly parse a Git remote URL/SCP target or canonical repository key into a canonical repo ID,
 * returning `null` for unparseable or invalid inputs.
 */
export function parseAndNormalizeCanonicalRepoId(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const parts = parseKnownCanonicalRepositoryParts(trimmed);
  return parts ? formatCanonicalRepositoryKey(parts) : null;
}

export function normalizeCanonicalRepoId(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const parts = parseKnownCanonicalRepositoryParts(value);
  if (parts) {
    return formatCanonicalRepositoryKey(parts);
  }
  return stripGitSuffix(value.toLowerCase()).replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
}
