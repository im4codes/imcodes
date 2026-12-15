/**
 * Which canonical server URLs the product accepts.
 *
 * Plain HTTP is allowed only for loopback, so a development machine works while
 * a deployment cannot quietly serve enrolment over cleartext.
 *
 * This lives on its own because two very different callers need the same
 * answer: the enrolment routes, which decide whether a request has a usable
 * canonical origin, and the install-command renderer, which interpolates that
 * origin into a script executed as root. A second copy of this rule that drifted
 * would either break development or widen what can be pasted into a shell.
 */
export function isAllowedServerUrl(value: string): boolean {
  if (/^https:\/\//.test(value)) return true;
  if (/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(value)) return true;
  return false;
}

/**
 * True when the value is exactly an origin — scheme, host and optional port,
 * with no path, query, fragment or credentials.
 *
 * Origins cannot contain whitespace, quotes or shell metacharacters, because
 * `URL` rejects them in a hostname. That is what makes interpolating this value
 * into a shell or PowerShell script safe, so it is asserted rather than assumed.
 */
export function isCanonicalServerOrigin(value: string): boolean {
  if (!isAllowedServerUrl(value)) return false;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

export function allowedServerOrigins(env: { SERVER_URL?: string; ALLOWED_ORIGINS?: string }): Set<string> {
  const origins = new Set<string>();
  if (env.SERVER_URL) origins.add(env.SERVER_URL.replace(/\/$/, ''));
  for (const value of (env.ALLOWED_ORIGINS ?? '').split(',')) {
    const origin = value.trim();
    if (origin) origins.add(origin.replace(/\/$/, ''));
  }
  return origins;
}

/**
 * Resolve the effective canonical server origin for an HTTP request.
 *
 * Uses trusted `resolvedHost` (or the incoming `Host` header) when it forms a
 * canonical origin present in `allowedServerOrigins(env)`, and otherwise falls
 * back to `env.SERVER_URL`. Unlisted or malformed Host headers never override `SERVER_URL`.
 */
export function resolveRequestServerOrigin(
  c: {
    get?: (key: string) => unknown;
    req?: { header?: (name: string) => string | undefined };
  } | null | undefined,
  env: { SERVER_URL?: string; ALLOWED_ORIGINS?: string; NODE_ENV?: string },
): string {
  const fallback = (env.SERVER_URL ?? '').trim().replace(/\/+$/, '');
  const rawHost = ((c?.get?.('resolvedHost') as string | null | undefined)?.trim()
    || c?.req?.header?.('host')?.trim()
    || '');
  if (!rawHost || /[\s/\\?#@]/.test(rawHost)) {
    return fallback;
  }

  const firstColon = rawHost.indexOf(':');
  const lastColon = rawHost.lastIndexOf(':');
  const isBareIpv6 = !rawHost.startsWith('[') && firstColon !== -1 && firstColon !== lastColon;
  const authority = isBareIpv6 ? `[${rawHost}]` : rawHost;

  let parsedForHost: URL;
  try {
    parsedForHost = new URL(`http://${authority}`);
  } catch {
    return fallback;
  }
  if (
    parsedForHost.username
    || parsedForHost.password
    || parsedForHost.pathname !== '/'
    || parsedForHost.search
    || parsedForHost.hash
  ) {
    return fallback;
  }

  const hostname = parsedForHost.hostname.toLowerCase();
  const isLoopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  const schemes: Array<'http' | 'https'> = isLoopback
    ? ['http', 'https']
    : env.NODE_ENV === 'production'
      ? ['https']
      : ['http', 'https'];
  const allowed = allowedServerOrigins(env);

  for (const scheme of schemes) {
    try {
      const candidate = new URL(`${scheme}://${authority}`).origin;
      if (allowed.has(candidate) && isCanonicalServerOrigin(candidate)) {
        return candidate;
      }
    } catch {
      // Ignore unparseable host/scheme combinations and fall back safely.
    }
  }

  return fallback;
}
