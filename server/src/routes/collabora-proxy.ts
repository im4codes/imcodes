import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Env } from '../env.js';
import { resolveRequestServerOrigin } from '../security/server-url.js';
import { PayloadTooLargeError, readResponseBytesBounded, readStreamBytesBounded } from '../util/bounded-stream.js';
import {
  CSP_TRUSTED_NATIVE_FRAME_ANCESTORS,
  resolveCandidateDiscoveryPrefixes,
  resolveCollaboraTrustedOrigins,
  resolveCollaboraUrls,
} from '../services/collabora-wopi.js';
import { resolveOfficeEngine } from '../../../shared/office-engine.js';

const VERSION_PARAM_RE = /^[A-Za-z0-9._-]+$/;
const COOL_HTML_MAX_BYTES = 2 * 1024 * 1024;
const COOL_HTML_TIMEOUT_MS = 10_000;
const BRANDING_ASSET_TIMEOUT_MS = 2_000;
const BRANDING_HASH_CACHE_TTL_MS = 5_000;
const POST_BODY_MAX_BYTES = 256 * 1024;

interface BrandingHashEntry {
  cssHash: string;
  jsHash: string;
  expiresAt: number;
}

const brandingHashCache = new Map<string, BrandingHashEntry>();
let cachedPreScript: { path: string; mtimeMs: number; bytes: Buffer; hash: string } | null = null;

export function clearCollaboraBrandingProxyCacheForTests(): void {
  brandingHashCache.clear();
  cachedPreScript = null;
}

const EXPLICIT_HOST_LABEL_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const EXPLICIT_IPV4_RE =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const EXPLICIT_IPV6_RE = /^\[[0-9A-Fa-f:]+\]$/;
const SCHEMELESS_HOST_PORT_RE = /^([^/:@?#]+?)(?::(\*|[1-9]\d{0,4}))?$/;

function isSafeExplicitHost(host: string): boolean {
  if (!host || host.includes('*') || host.length > 253) return false;
  return EXPLICIT_IPV4_RE.test(host) || EXPLICIT_IPV6_RE.test(host) || EXPLICIT_HOST_LABEL_RE.test(host);
}

/**
 * Validate a single upstream CSP frame-ancestors source token.
 * Accepts only explicit non-wildcard http/https origins or schemeless explicit host[:port|:*] sources;
 * drops bare schemes (e.g. https:), host wildcards (*, https://*, *.example.com), 'none', and malformed tokens.
 */
function normalizeSafeUpstreamAncestorSource(token: string): string | null {
  const trimmed = token.trim();
  if (!trimmed || trimmed === '*') return null;
  const lower = trimmed.toLowerCase();
  if (lower === "'none'" || lower === "'self'") return null;
  if (/^['"]/.test(trimmed) || /[\s,;?#]/.test(trimmed)) return null;

  if (trimmed.includes('://')) {
    if (!/^https?:\/\//i.test(trimmed)) return null;
    const hasWildcardPort = trimmed.endsWith(':*');
    const urlToParse = hasWildcardPort ? trimmed.slice(0, -2) : trimmed;
    let parsed: URL;
    try {
      parsed = new URL(urlToParse);
    } catch {
      return null;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.pathname && parsed.pathname !== '/') return null;
    if (hasWildcardPort && parsed.port) return null;
    if (parsed.port === '0') return null;
    if (parsed.hostname.toLowerCase() === 'localhost' || !isSafeExplicitHost(parsed.hostname)) return null;
    return hasWildcardPort ? `${parsed.protocol}//${parsed.hostname.toLowerCase()}:*` : parsed.origin;
  }

  // Bare scheme sources (https:, http:, data:, etc.) or paths/userinfo are unsafe/invalid as host sources
  if (trimmed.includes('/') || trimmed.includes('@')) return null;
  const match = SCHEMELESS_HOST_PORT_RE.exec(trimmed);
  if (!match) return null;
  const host = match[1] ?? '';
  const port = match[2];
  if (host.toLowerCase() === 'localhost' || !isSafeExplicitHost(host)) return null;
  if (port && port !== '*') {
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  }
  return port ? `${host.toLowerCase()}:${port}` : host.toLowerCase();
}

function splitCspPolicies(cspHeader: string): string[] {
  const policies: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cspHeader.length; i += 1) {
    const ch = cspHeader[i]!;
    if ((ch === "'" || ch === '"') && cspHeader[i - 1] !== '\\') {
      quote = quote === ch ? null : quote === null ? ch : quote;
      current += ch;
      continue;
    }
    if (ch === ',' && quote === null) {
      const trimmed = current.trim();
      if (trimmed) policies.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) policies.push(tail);
  return policies;
}

/**
 * Rewrite upstream Collabora cool.html Content-Security-Policy frame-ancestors
 * per independent comma-separated policy to allow trusted web deployments and
 * explicit native mobile container origins while dropping wildcard/bare-scheme
 * upstream sources and preserving all other CSP directives verbatim.
 */
export function rewriteCollaboraCspHeader(
  cspHeader: string | null | undefined,
  env: Pick<Env, 'SERVER_URL' | 'COLLABORA_PUBLIC_URL' | 'ALLOWED_ORIGINS'>,
): string {
  const trustedConfiguredOrigins = resolveCollaboraTrustedOrigins(env);
  const buildFrameAncestorsDirective = (upstreamTokens: string[]): string => {
    const ancestors = new Set<string>(["'self'"]);
    for (const token of upstreamTokens) {
      const safe = normalizeSafeUpstreamAncestorSource(token);
      if (safe) ancestors.add(safe);
    }
    for (const origin of trustedConfiguredOrigins) {
      ancestors.add(origin);
    }
    for (const nativeOrigin of CSP_TRUSTED_NATIVE_FRAME_ANCESTORS) {
      ancestors.add(nativeOrigin);
    }
    return `frame-ancestors ${Array.from(ancestors).join(' ')}`;
  };

  const policies = splitCspPolicies(cspHeader ?? '');
  if (policies.length === 0) {
    return buildFrameAncestorsDirective([]);
  }

  let anyPolicyHadFrameAncestors = false;
  const rewrittenPolicies = policies
    .map((policy) => {
      const directives = policy
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean);
      const upstreamTokens: string[] = [];
      const nextDirectives: string[] = [];
      let frameAncestorsIndex = -1;

      for (const directive of directives) {
        const tokens = directive.split(/\s+/).filter(Boolean);
        const name = tokens[0]?.toLowerCase();
        if (name === 'frame-ancestors') {
          anyPolicyHadFrameAncestors = true;
          if (frameAncestorsIndex === -1) {
            frameAncestorsIndex = nextDirectives.length;
            nextDirectives.push('');
            upstreamTokens.push(...tokens.slice(1));
          }
          continue;
        }
        nextDirectives.push(directive);
      }

      if (frameAncestorsIndex >= 0) {
        nextDirectives[frameAncestorsIndex] = buildFrameAncestorsDirective(upstreamTokens);
      }
      return nextDirectives.join('; ');
    })
    .filter(Boolean);

  if (rewrittenPolicies.length === 0) {
    return buildFrameAncestorsDirective([]);
  }
  if (!anyPolicyHadFrameAncestors) {
    rewrittenPolicies[0] = `${rewrittenPolicies[0]}; ${buildFrameAncestorsDirective([])}`;
  }
  return rewrittenPolicies.join(', ');
}

function resolveBrandingPreScriptPath(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(process.cwd(), 'deploy/collabora/branding-pre.js'),
    resolve(here, '../../../deploy/collabora/branding-pre.js'),
    resolve(here, '../../../../deploy/collabora/branding-pre.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function loadCollaboraBrandingPreScript(): { bytes: Buffer; hash: string } | null {
  const filePath = resolveBrandingPreScriptPath();
  if (!filePath) return null;
  try {
    const stat = statSync(filePath);
    if (cachedPreScript && cachedPreScript.path === filePath && cachedPreScript.mtimeMs === stat.mtimeMs) {
      return { bytes: cachedPreScript.bytes, hash: cachedPreScript.hash };
    }
    const bytes = readFileSync(filePath);
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
    cachedPreScript = { path: filePath, mtimeMs: stat.mtimeMs, bytes, hash };
    return { bytes, hash };
  } catch {
    return null;
  }
}

export interface CollaboraCoolHtmlHashes {
  cssHash: string;
  jsHash: string;
  preHash?: string | null;
}

/**
 * Rewrites `coolwsd`'s dynamic `cool.html` so `branding.css` and `branding.js`
 * carry content-hash `?v=` query parameters (bypassing 128-day immutable browser/WKWebView caches)
 * and injects an external `'self'` `branding-pre.js?v=...` script tag right before `global.js`.
 * Strictly zero inline `<script>` or `<style>` blocks so `coolwsd` CSP remains intact.
 */
export function rewriteCollaboraCoolHtml(html: string, hashes: CollaboraCoolHtmlHashes): string {
  let out = html;

  out = out.replace(
    /(<link\b[^>]*\bhref=")([^"]*\/browser\/[^/"]+\/branding\.css)(?:\?[^"]*)?("[^>]*>)/i,
    `$1$2?v=${encodeURIComponent(hashes.cssHash)}$3`,
  );

  out = out.replace(
    /(<script\b[^>]*\bsrc=")([^"]*\/browser\/[^/"]+\/branding\.js)(?:\?[^"]*)?("[^>]*>)/i,
    `$1$2?v=${encodeURIComponent(hashes.jsHash)}$3`,
  );

  if (hashes.preHash && !/\/branding-pre\.js(?:\?[^"]*)?"/i.test(out)) {
    out = out.replace(
      /(<script\b[^>]*\bsrc="([^"]*\/browser\/[^/"]+\/)global\.js(?:\?[^"]*)?"[^>]*>\s*<\/script>)/i,
      `<script type="text/javascript" src="$2branding-pre.js?v=${encodeURIComponent(hashes.preHash)}"></script>\n$1`,
    );
  }

  return out;
}

async function fetchAssetHash(url: string, fallback: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort('branding_hash_timeout'), BRANDING_ASSET_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) return fallback;
    const bytes = await readResponseBytesBounded(res, COOL_HTML_MAX_BYTES, controller);
    if (bytes.length === 0) return fallback;
    return createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveBrandingAssetHashes(
  internalUrl: string,
  prefix: string,
  version: string,
  fallbackVersion: string,
): Promise<{ cssHash: string; jsHash: string }> {
  const cacheKey = `${internalUrl}|${prefix}|${version}`;
  const now = Date.now();
  const cached = brandingHashCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return { cssHash: cached.cssHash, jsHash: cached.jsHash };
  }

  const base = `${internalUrl}${prefix}/browser/${encodeURIComponent(version)}`;
  const [cssHash, jsHash] = await Promise.all([
    fetchAssetHash(`${base}/branding.css`, fallbackVersion),
    fetchAssetHash(`${base}/branding.js`, fallbackVersion),
  ]);

  brandingHashCache.set(cacheKey, {
    cssHash,
    jsHash,
    expiresAt: now + BRANDING_HASH_CACHE_TTL_MS,
  });
  return { cssHash, jsHash };
}

function isCollaboraProxyEnabled(env: Pick<Env, 'OFFICE_ENGINE' | 'ONLYOFFICE_ENABLED' | 'COLLABORA_ENABLED'>): boolean {
  return resolveOfficeEngine(env) === 'collabora' || env.COLLABORA_ENABLED === 'true';
}

export function createCollaboraBrowserProxyRoutes(): Hono<{ Bindings: Env }> {
  const router = new Hono<{ Bindings: Env }>();

  router.get('/:version/branding-pre.js', (c) => {
    const version = c.req.param('version') ?? '';
    if (!VERSION_PARAM_RE.test(version) || !isCollaboraProxyEnabled(c.env)) {
      return c.text('Not found', 404);
    }
    const loaded = loadCollaboraBrandingPreScript();
    if (!loaded) {
      return c.text('Not found', 404);
    }
    return new Response(new Uint8Array(loaded.bytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-cache, must-revalidate',
        'X-Content-Type-Options': 'nosniff',
        'ETag': `"${loaded.hash}"`,
      },
    });
  });

  const handleCoolHtml = async (c: Context<{ Bindings: Env }, '/:version/cool.html'>) => {
    const version = c.req.param('version') ?? '';
    if (!VERSION_PARAM_RE.test(version) || !isCollaboraProxyEnabled(c.env)) {
      return c.text('Not found', 404);
    }

    const { internalUrl, publicUrl } = resolveCollaboraUrls(c.env, resolveRequestServerOrigin(c, c.env));
    const prefixes = resolveCandidateDiscoveryPrefixes(internalUrl, publicUrl);
    const incomingUrl = new URL(c.req.url);
    const method = c.req.method.toUpperCase();

    let bodyBytes: Uint8Array | undefined;
    if (method === 'POST') {
      const contentLen = Number(c.req.header('content-length') ?? '0');
      if (Number.isFinite(contentLen) && contentLen > POST_BODY_MAX_BYTES) {
        return c.text('Payload too large', 413);
      }
      if (c.req.raw.body) {
        try {
          bodyBytes = await readStreamBytesBounded(c.req.raw.body, POST_BODY_MAX_BYTES);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            return c.text('Payload too large', 413);
          }
          throw err;
        }
      } else {
        const arr = new Uint8Array(await c.req.arrayBuffer());
        if (arr.byteLength > POST_BODY_MAX_BYTES) {
          return c.text('Payload too large', 413);
        }
        bodyBytes = arr;
      }
    }

    const forwardHeaders = new Headers();
    for (const key of ['content-type', 'accept', 'accept-language', 'cookie', 'user-agent', 'x-forwarded-proto', 'x-forwarded-host', 'x-forwarded-for']) {
      const val = c.req.header(key);
      if (val) forwardHeaders.set(key, val);
    }
    const hostHeader = c.req.header('host');
    if (hostHeader && !forwardHeaders.has('x-forwarded-host')) {
      forwardHeaders.set('x-forwarded-host', hostHeader);
    }

    const fallbackVersion = (process.env.APP_VERSION || version || '1').replace(/[^A-Za-z0-9._-]/g, '') || '1';

    for (let i = 0; i < prefixes.length; i += 1) {
      const prefix = prefixes[i]!;
      const targetUrl = `${internalUrl}${prefix}/browser/${encodeURIComponent(version)}/cool.html${incomingUrl.search}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort('cool_html_timeout'), COOL_HTML_TIMEOUT_MS);
      try {
        const upstreamRes = await fetch(targetUrl, {
          method,
          headers: forwardHeaders,
          body: bodyBytes ? Buffer.from(bodyBytes) : undefined,
          redirect: 'manual',
          signal: controller.signal,
        });

        if (upstreamRes.status === 404 && i < prefixes.length - 1) {
          continue;
        }

        const rawBytes = await readResponseBytesBounded(upstreamRes, COOL_HTML_MAX_BYTES, controller);
        const contentType = upstreamRes.headers.get('content-type') ?? 'text/html; charset=utf-8';
        const isHtmlResponse = upstreamRes.ok && contentType.toLowerCase().includes('text/html');
        const outHeaders = new Headers();
        upstreamRes.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (
            lower === 'content-length'
            || lower === 'content-encoding'
            || lower === 'transfer-encoding'
            || lower === 'connection'
            || (isHtmlResponse && lower === 'x-frame-options')
          ) {
            return;
          }
          outHeaders.set(key, value);
        });
        if (!outHeaders.has('cache-control')) {
          outHeaders.set('cache-control', 'no-store');
        }

        if (isHtmlResponse) {
          outHeaders.set(
            'content-security-policy',
            rewriteCollaboraCspHeader(upstreamRes.headers.get('content-security-policy'), c.env),
          );
          const [{ cssHash, jsHash }, pre] = await Promise.all([
            resolveBrandingAssetHashes(internalUrl, prefix, version, fallbackVersion),
            Promise.resolve(loadCollaboraBrandingPreScript()),
          ]);
          const rewritten = rewriteCollaboraCoolHtml(rawBytes.toString('utf8'), {
            cssHash,
            jsHash,
            preHash: pre?.hash ?? null,
          });
          return new Response(rewritten, {
            status: upstreamRes.status,
            headers: outHeaders,
          });
        }

        return new Response(new Uint8Array(rawBytes), {
          status: upstreamRes.status,
          headers: outHeaders,
        });
      } catch {
        if (i < prefixes.length - 1) continue;
        return c.text('Collabora upstream unavailable', 502);
      } finally {
        clearTimeout(timer);
      }
    }

    return c.text('Collabora upstream unavailable', 502);
  };

  router.get('/:version/cool.html', handleCoolHtml);
  router.post(
    '/:version/cool.html',
    bodyLimit({
      maxSize: POST_BODY_MAX_BYTES,
      onError: (c) => c.text('Payload too large', 413),
    }),
    handleCoolHtml,
  );

  return router;
}
