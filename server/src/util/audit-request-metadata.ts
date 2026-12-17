export interface AuditRequestContext {
  req: {
    header: (name: string) => string | undefined;
  };
  get?: (key: never) => unknown;
}

export interface AuditRequestMetadata {
  platform: string;
  appVersion: string;
  bundleVersion: string;
  ip: string;
  userAgent?: string;
}

const MAX_IP_LEN = 128;
const MAX_USER_AGENT_LEN = 200;

function sanitizeHeaderValue(raw: string | undefined, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function extractAuditClientIp(c: AuditRequestContext, explicitIp?: string): string {
  const direct = sanitizeHeaderValue(explicitIp, MAX_IP_LEN);
  if (direct) return direct;

  const middlewareIp = c.get ? sanitizeHeaderValue(c.get('clientIp' as never) as string | undefined, MAX_IP_LEN) : undefined;
  if (middlewareIp) return middlewareIp;

  const cfIp = sanitizeHeaderValue(c.req.header('cf-connecting-ip') ?? c.req.header('CF-Connecting-IP'), MAX_IP_LEN);
  if (cfIp) return cfIp;

  const realIp = sanitizeHeaderValue(c.req.header('x-real-ip') ?? c.req.header('X-Real-IP'), MAX_IP_LEN);
  if (realIp) return realIp;

  const forwarded = c.req.header('x-forwarded-for') ?? c.req.header('X-Forwarded-For');
  if (typeof forwarded === 'string') {
    const firstIp = sanitizeHeaderValue(forwarded.split(',')[0], MAX_IP_LEN);
    if (firstIp) return firstIp;
  }

  return 'unknown';
}

export function extractAuditRequestMetadata(c: AuditRequestContext, explicitIp?: string): AuditRequestMetadata {
  const platform = (c.req.header('X-Platform') ?? c.req.header('x-platform') ?? 'unknown').trim().toLowerCase() || 'unknown';
  const appVersion = (c.req.header('X-App-Version') ?? c.req.header('x-app-version') ?? 'unknown').trim() || 'unknown';
  const bundleVersion = (c.req.header('X-Bundle-Version') ?? c.req.header('x-bundle-version') ?? 'none').trim() || 'none';
  const ip = extractAuditClientIp(c, explicitIp);
  const userAgent = sanitizeHeaderValue(c.req.header('user-agent') ?? c.req.header('User-Agent'), MAX_USER_AGENT_LEN);
  return {
    platform,
    appVersion,
    bundleVersion,
    ip,
    ...(userAgent ? { userAgent } : {}),
  };
}
