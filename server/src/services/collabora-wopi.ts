import { createHmac } from 'node:crypto';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import {
  deleteWopiLockRow,
  getWopiLockRow,
  isCloudDocWopiDbLocksReady,
  upsertWopiLockRow,
  type DbWopiLockRow,
} from '../db/cloud-docs.js';
import { sha256Hex, signJwt, verifyJwt } from '../security/crypto.js';
import { allowedServerOrigins, isCanonicalServerOrigin } from '../security/server-url.js';
import { PayloadTooLargeError, readResponseBytesBounded } from '../util/bounded-stream.js';
import { getMimeTypeForFilename, OnlyOfficeServiceError } from './onlyoffice-docbuilder.js';
import {
  CLOUD_DOC_CONVERT_DEFAULT_TIMEOUT_MS,
  CLOUD_DOC_CONVERT_MAX_TIMEOUT_MS,
  CLOUD_DOC_ERROR_CODES,
  CLOUD_DOCS_MAX_UPLOAD_BYTES,
} from '../../../shared/cloud-docs.js';
import {
  defaultCollaboraPublicUrl,
  OFFICE_ENGINE_DEFAULTS,
  resolveOfficeEngine,
} from '../../../shared/office-engine.js';

const DISCOVERY_MAX_BYTES = 2 * 1024 * 1024;
const DISCOVERY_TIMEOUT_MS = 5_000;
const MAX_WOPI_LOCK_LENGTH = 1024;
const DEFAULT_WOPI_TOKEN_TTL_SECONDS = 4 * 3600;
const NATIVE_CONTAINER_PROTOCOLS = new Set(['capacitor:', 'ionic:', 'app:', 'tauri:']);

export const CSP_TRUSTED_NATIVE_FRAME_ANCESTORS = [
  'https://localhost',
  'https://localhost:*',
  'http://localhost',
  'http://localhost:*',
  'capacitor://localhost',
  'ionic://localhost',
  'app://localhost',
  'tauri://localhost',
] as const;

function normalizeHttpOrHttpsOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return null;
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolvePostMessageOrigin(env: Pick<Env, 'SERVER_URL'>): string {
  const raw = env.SERVER_URL?.trim() || 'http://localhost:19138';
  return normalizeHttpOrHttpsOrigin(raw) ?? 'http://localhost:19138';
}

export function resolveCollaboraTrustedOrigins(
  env: Pick<Env, 'SERVER_URL' | 'COLLABORA_PUBLIC_URL' | 'ALLOWED_ORIGINS'>,
): string[] {
  const out = new Set<string>([resolvePostMessageOrigin(env)]);
  if (env.COLLABORA_PUBLIC_URL?.trim()) {
    const pubOrigin = normalizeHttpOrHttpsOrigin(env.COLLABORA_PUBLIC_URL.trim());
    if (pubOrigin) out.add(pubOrigin);
  }
  for (const item of allowedServerOrigins(env)) {
    const origin = normalizeHttpOrHttpsOrigin(item);
    if (origin) out.add(origin);
  }
  return Array.from(out);
}

/**
 * Validate a caller-supplied WebView / browser origin for Collabora WOPI PostMessageOrigin.
 * Only configured server/CORS origins or exact native container origins on localhost are accepted.
 */
export function resolveAllowedClientOrigin(
  candidate: string | null | undefined,
  env: Pick<Env, 'SERVER_URL' | 'COLLABORA_PUBLIC_URL' | 'ALLOWED_ORIGINS'>,
): string | null {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'null' || /[\s;,]/.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  if (parsed.pathname && parsed.pathname !== '/') return null;

  const hostLower = parsed.hostname.toLowerCase();
  if (NATIVE_CONTAINER_PROTOCOLS.has(parsed.protocol)) {
    if (hostLower !== 'localhost' || parsed.port) return null;
    return `${parsed.protocol}//localhost`;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.origin === 'null') return null;
  if (hostLower === 'localhost') {
    return parsed.port === '0' ? null : parsed.origin;
  }

  return resolveCollaboraTrustedOrigins(env).includes(parsed.origin) ? parsed.origin : null;
}

/**
 * Resolve WOPI PostMessageOrigin from an HTTP config request.
 * When a browser-supplied Origin header is present, it is authoritative and cannot be overridden by ?clientOrigin=.
 */
export function resolveRequestWopiPostMessageOrigin(
  reqOriginHeader: string | undefined,
  clientOriginQuery: string | undefined,
  env: Pick<Env, 'SERVER_URL' | 'COLLABORA_PUBLIC_URL' | 'ALLOWED_ORIGINS'>,
): string | undefined {
  if (typeof reqOriginHeader === 'string' && reqOriginHeader.trim().length > 0) {
    return resolveAllowedClientOrigin(reqOriginHeader, env) ?? undefined;
  }
  return resolveAllowedClientOrigin(clientOriginQuery, env) ?? undefined;
}

export interface CollaboraResolvedUrls {
  serverBaseUrl: string;
  publicUrl: string;
  internalUrl: string;
  wopiHostUrl: string;
}

export function resolveCollaboraUrls(
  env: Pick<
    Env,
    | 'SERVER_URL'
    | 'COLLABORA_PUBLIC_URL'
    | 'COLLABORA_INTERNAL_URL'
    | 'COLLABORA_WOPI_HOST_URL'
    | 'COLLABORA_WOPI_INTERNAL_PORT'
  > & Partial<Pick<Env, 'ALLOWED_ORIGINS'>>,
  requestOrigin?: string,
): CollaboraResolvedUrls {
  const configuredServerBaseUrl = (env.SERVER_URL?.trim() || 'http://localhost:19138').replace(/\/+$/, '');
  const trimmedRequestOrigin = requestOrigin?.trim().replace(/\/+$/, '') || '';
  const allowedOrigins = allowedServerOrigins(env);
  const hasAllowedRequestOrigin = Boolean(
    trimmedRequestOrigin
    && allowedOrigins.has(trimmedRequestOrigin)
    && isCanonicalServerOrigin(trimmedRequestOrigin),
  );
  const serverBaseUrl = hasAllowedRequestOrigin ? trimmedRequestOrigin : configuredServerBaseUrl;

  const explicitPublicUrl = env.COLLABORA_PUBLIC_URL?.trim() || '';
  let publicUrl = (explicitPublicUrl || defaultCollaboraPublicUrl(configuredServerBaseUrl)).replace(/\/+$/, '');
  if (hasAllowedRequestOrigin) {
    if (!explicitPublicUrl) {
      publicUrl = defaultCollaboraPublicUrl(trimmedRequestOrigin).replace(/\/+$/, '');
    } else {
      try {
        const pubParsed = new URL(explicitPublicUrl);
        const srvParsed = new URL(configuredServerBaseUrl);
        if (pubParsed.origin === srvParsed.origin) {
          const cleanPath = pubParsed.pathname.replace(/\/+$/, '');
          publicUrl = `${trimmedRequestOrigin}${cleanPath}`;
        }
      } catch {
        // Keep configured publicUrl if URL parsing fails
      }
    }
  }
  const internalUrl = (env.COLLABORA_INTERNAL_URL?.trim() || OFFICE_ENGINE_DEFAULTS.COLLABORA_INTERNAL_URL).replace(
    /\/+$/,
    '',
  );
  const internalPort = env.COLLABORA_WOPI_INTERNAL_PORT?.trim() || OFFICE_ENGINE_DEFAULTS.COLLABORA_WOPI_INTERNAL_PORT;
  const wopiHostUrl = (env.COLLABORA_WOPI_HOST_URL?.trim() || `http://127.0.0.1:${internalPort}`).replace(/\/+$/, '');
  return { serverBaseUrl, publicUrl, internalUrl, wopiHostUrl };
}

export function resolveCollaboraWopiSecret(
  env: Pick<Env, 'COLLABORA_WOPI_SECRET' | 'JWT_SIGNING_KEY'>,
): string {
  const explicit = env.COLLABORA_WOPI_SECRET?.trim();
  if (explicit) return explicit;
  return createHmac('sha256', env.JWT_SIGNING_KEY)
    .update('imcodes-collabora-wopi-secret')
    .digest('hex');
}

export function buildWopiCloudDocFileId(cloudDocId: string): string {
  return `cd_${cloudDocId}`;
}

export function buildWopiServerFileId(serverId: string, normalizedPath: string): string {
  return `sf_${sha256Hex(`${serverId}:${normalizedPath}`).slice(0, 32)}`;
}

export interface WopiTokenClaims {
  type: 'wopi-access';
  sourceKind: 'cloud_doc' | 'server_file';
  fileId: string;
  actorId: string;
  actorName: string;
  canWrite: boolean;
  allowDownload: boolean;
  cloudDocId?: string;
  baseDocVersion?: number;
  sessionKey?: string;
  sessionId?: string;
  serverId?: string;
  filePath?: string;
  userId?: string | null;
  sva?: number;
  authIssuedAt?: number;
  shareId?: string | null;
  externalShareToken?: string | null;
  deviceToken?: string | null;
  sessionName?: string | null;
  allowedRoot?: string | null;
  postMessageOrigin?: string | null;
  iat?: number;
  exp?: number;
}

export function signWopiToken(
  claims: Omit<WopiTokenClaims, 'type' | 'iat' | 'exp'>,
  wopiSecret: string,
  ttlSeconds = DEFAULT_WOPI_TOKEN_TTL_SECONDS,
): string {
  return signJwt(
    {
      ...claims,
      type: 'wopi-access',
    } as Record<string, unknown>,
    wopiSecret,
    ttlSeconds,
  );
}

export function issueWopiAccessCredential(
  claims: Omit<WopiTokenClaims, 'type' | 'iat' | 'exp'>,
  env: Pick<Env, 'COLLABORA_WOPI_SECRET' | 'JWT_SIGNING_KEY'>,
  ttlSeconds = DEFAULT_WOPI_TOKEN_TTL_SECONDS,
): { accessToken: string; accessTokenTtl: number } {
  const secret = resolveCollaboraWopiSecret(env);
  const accessToken = signWopiToken(claims, secret, ttlSeconds);
  const decoded = verifyWopiToken(accessToken, secret);
  const expSec = decoded?.exp ?? Math.floor(Date.now() / 1000) + ttlSeconds;
  return {
    accessToken,
    accessTokenTtl: expSec * 1000,
  };
}

export function verifyWopiToken(token: string, wopiSecret: string): WopiTokenClaims | null {
  const payload = verifyJwt(token, wopiSecret);
  if (!payload || payload.type !== 'wopi-access') return null;
  if (
    (payload.sourceKind !== 'cloud_doc' && payload.sourceKind !== 'server_file')
    || typeof payload.fileId !== 'string'
    || !payload.fileId
    || typeof payload.actorId !== 'string'
    || !payload.actorId
    || typeof payload.actorName !== 'string'
    || typeof payload.canWrite !== 'boolean'
    || typeof payload.allowDownload !== 'boolean'
  ) {
    return null;
  }

  if (payload.sourceKind === 'cloud_doc') {
    if (typeof payload.cloudDocId !== 'string' || !payload.cloudDocId || typeof payload.userId !== 'string' || !payload.userId) {
      return null;
    }
  } else {
    if (typeof payload.serverId !== 'string' || !payload.serverId || typeof payload.filePath !== 'string' || !payload.filePath) {
      return null;
    }
  }

  return {
    type: 'wopi-access',
    sourceKind: payload.sourceKind,
    fileId: payload.fileId,
    actorId: payload.actorId,
    actorName: payload.actorName,
    canWrite: payload.canWrite,
    allowDownload: payload.allowDownload,
    cloudDocId: typeof payload.cloudDocId === 'string' ? payload.cloudDocId : undefined,
    ...(typeof payload.baseDocVersion === 'number' ? { baseDocVersion: payload.baseDocVersion } : {}),
    ...(typeof payload.sessionKey === 'string' ? { sessionKey: payload.sessionKey } : {}),
    ...(typeof payload.sessionId === 'string' ? { sessionId: payload.sessionId } : {}),
    serverId: typeof payload.serverId === 'string' ? payload.serverId : undefined,
    filePath: typeof payload.filePath === 'string' ? payload.filePath : undefined,
    userId: typeof payload.userId === 'string' || payload.userId === null ? payload.userId : undefined,
    sva: typeof payload.sva === 'number' ? payload.sva : undefined,
    authIssuedAt: typeof payload.authIssuedAt === 'number' ? payload.authIssuedAt : undefined,
    shareId: typeof payload.shareId === 'string' || payload.shareId === null ? payload.shareId : undefined,
    externalShareToken:
      typeof payload.externalShareToken === 'string' || payload.externalShareToken === null
        ? payload.externalShareToken
        : undefined,
    deviceToken:
      typeof payload.deviceToken === 'string' || payload.deviceToken === null
        ? payload.deviceToken
        : undefined,
    sessionName:
      typeof payload.sessionName === 'string' || payload.sessionName === null
        ? payload.sessionName
        : undefined,
    allowedRoot:
      typeof payload.allowedRoot === 'string' || payload.allowedRoot === null
        ? payload.allowedRoot
        : undefined,
    postMessageOrigin:
      typeof payload.postMessageOrigin === 'string' || payload.postMessageOrigin === null
        ? payload.postMessageOrigin
        : undefined,
    iat: typeof payload.iat === 'number' ? payload.iat : undefined,
    exp: typeof payload.exp === 'number' ? payload.exp : undefined,
  };
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function parseXmlAttributesStrict(attrSource: string): Record<string, string> | null {
  const trimmed = attrSource.trim();
  if (!trimmed) return {};
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_:-]+)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(trimmed)) !== null) {
    if (trimmed.slice(lastIndex, match.index).trim() !== '') {
      return null;
    }
    lastIndex = attrRe.lastIndex;
    const key = match[1]?.toLowerCase();
    if (!key || Object.prototype.hasOwnProperty.call(attrs, key)) {
      return null;
    }
    attrs[key] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  }
  if (trimmed.slice(lastIndex).trim() !== '') {
    return null;
  }
  return attrs;
}

/**
 * Strictly validate XML structure, attributes, and nesting depth for Collabora `/hosting/discovery`
 * (`ext -> Map<actionName, urlsrc>`). Rejects DOCTYPE/entities/CDATA, malformed or duplicate
 * attributes, closing-tag attributes, unclosed tags, and `<action>` tags outside exact depth
 * `<wopi-discovery><net-zone><app><action>`.
 */
export function parseCollaboraDiscoveryXml(xml: string): Map<string, Map<string, string>> {
  const trimmed = xml.trim();
  if (!trimmed || /<!(?:DOCTYPE|ENTITY|\[CDATA\[)/i.test(trimmed)) {
    return new Map();
  }

  let cleaned = trimmed.replace(/^<\?xml\b[^?<>]*\?>/i, '');
  if (cleaned.includes('<!--')) {
    const strippedComments = cleaned.replace(/<!--[\s\S]*?-->/g, '');
    if (strippedComments.includes('<!--') || strippedComments.includes('-->')) {
      return new Map();
    }
    cleaned = strippedComments;
  }
  if (/<\?/.test(cleaned)) {
    return new Map();
  }
  cleaned = cleaned.trim();
  if (!cleaned.startsWith('<')) {
    return new Map();
  }

  const byExt = new Map<string, Map<string, string>>();
  const stack: string[] = [];
  let sawRoot = false;
  let rootClosed = false;

  const tagRe = /<(\/?)([a-zA-Z0-9_:-]+)((?:[ \t\r\n]+[a-zA-Z0-9_:-]+[ \t\r\n]*=[ \t\r\n]*(?:"[^"<]*"|'[^'<]*'))*)[ \t\r\n]*(\/?)>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(cleaned)) !== null) {
    const between = cleaned.slice(lastIndex, match.index);
    if (between.includes('<') || between.includes('>') || between.trim() !== '') {
      return new Map();
    }
    if (rootClosed && between.trim() !== '') {
      return new Map();
    }
    lastIndex = tagRe.lastIndex;

    const isClosing = match[1] === '/';
    const tagName = (match[2] ?? '').toLowerCase();
    const attrSource = match[3] ?? '';
    const isSelfClosing = match[4] === '/';

    if (isClosing && (isSelfClosing || attrSource.trim() !== '')) {
      return new Map();
    }
    if (rootClosed) {
      return new Map();
    }

    if (isClosing) {
      const top = stack.pop();
      if (top !== tagName) {
        return new Map();
      }
      if (stack.length === 0) {
        rootClosed = true;
      }
      continue;
    }

    const attrs = parseXmlAttributesStrict(attrSource);
    if (!attrs) {
      return new Map();
    }

    if (stack.length === 0) {
      if (tagName !== 'wopi-discovery' || sawRoot) {
        return new Map();
      }
      sawRoot = true;
    } else if (stack.length === 1 && stack[0] === 'wopi-discovery') {
      if (tagName !== 'net-zone' && tagName !== 'proof-key') {
        return new Map();
      }
    } else if (stack.length === 2 && stack[0] === 'wopi-discovery' && stack[1] === 'net-zone') {
      if (tagName !== 'app') {
        return new Map();
      }
    } else if (
      stack.length === 3
      && stack[0] === 'wopi-discovery'
      && stack[1] === 'net-zone'
      && stack[2] === 'app'
    ) {
      if (tagName !== 'action') {
        return new Map();
      }
      const ext = attrs.ext?.trim().replace(/^\./, '').toLowerCase();
      const actionName = attrs.name?.trim().toLowerCase();
      const urlsrc = attrs.urlsrc?.trim();
      if (ext && actionName && urlsrc) {
        let actionMap = byExt.get(ext);
        if (!actionMap) {
          actionMap = new Map<string, string>();
          byExt.set(ext, actionMap);
        }
        if (!actionMap.has(actionName)) {
          actionMap.set(actionName, urlsrc);
        }
      }
    } else {
      return new Map();
    }

    if (!isSelfClosing) {
      stack.push(tagName);
    } else if (stack.length === 0) {
      rootClosed = true;
    }
  }

  const trailing = cleaned.slice(lastIndex).trim();
  if (!sawRoot || !rootClosed || stack.length !== 0 || trailing !== '') {
    return new Map();
  }

  return byExt;
}

/**
 * Rewrite an internal Collabora discovery `urlsrc` onto the configured public origin + subpath.
 * Rejects unconfigured origins, embedded credentials, non-HTTP(S) schemes, and path traversal.
 */
export function rewriteCollaboraActionUrl(
  rawUrlSrc: string,
  publicUrl: string,
  internalUrl?: string,
  extraAllowedOrigins?: Iterable<string>,
): string | null {
  const authorityEnd = rawUrlSrc.indexOf('://');
  const afterScheme = authorityEnd >= 0 ? rawUrlSrc.slice(authorityEnd + 3) : rawUrlSrc;
  const rawPathStart = afterScheme.indexOf('/');
  const rawPathPart = rawPathStart >= 0 ? afterScheme.slice(rawPathStart).split(/[?#]/)[0] ?? '' : '';
  const decodedRawPath = (() => {
    try {
      return decodeURIComponent(rawPathPart);
    } catch {
      return rawPathPart;
    }
  })();
  if (decodedRawPath.split('/').some((seg) => seg === '..') || decodedRawPath.includes('\\')) {
    return null;
  }

  let raw: URL;
  let pub: URL;
  let internal: URL | null = null;
  try {
    raw = new URL(rawUrlSrc);
    pub = new URL(publicUrl);
    if (internalUrl?.trim()) {
      internal = new URL(internalUrl);
    }
  } catch {
    return null;
  }
  if ((raw.protocol !== 'http:' && raw.protocol !== 'https:') || raw.username || raw.password) {
    return null;
  }
  if (pub.protocol !== 'http:' && pub.protocol !== 'https:') {
    return null;
  }
  const allowedOrigins = new Set<string>([pub.origin]);
  if (internal && (internal.protocol === 'http:' || internal.protocol === 'https:')) {
    allowedOrigins.add(internal.origin);
  }
  if (extraAllowedOrigins) {
    for (const candidate of extraAllowedOrigins) {
      if (!candidate?.trim()) continue;
      try {
        const parsed = new URL(candidate);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          allowedOrigins.add(parsed.origin);
        }
      } catch {
        // Ignore unparseable candidate origin entries.
      }
    }
  }
  if (!allowedOrigins.has(raw.origin)) {
    return null;
  }

  const pubBasePath = pub.pathname.replace(/\/+$/, '');
  const rawPath = raw.pathname || '/';
  const finalPath =
    pubBasePath && rawPath !== pubBasePath && !rawPath.startsWith(`${pubBasePath}/`)
      ? `${pubBasePath}${rawPath.startsWith('/') ? '' : '/'}${rawPath}`
      : rawPath;
  const search = raw.search === '?' ? '' : raw.search;
  return `${pub.origin}${finalPath}${search}`;
}

export const COLLABORA_MOBILE_UI_DEFAULTS =
  'UIMode=compact;TextRuler=false;TextSidebar=false;SpreadsheetSidebar=false;PresentationSidebar=false;TextStatusbar=false;SpreadsheetStatusbar=false;PresentationStatusbar=false';

export function buildCollaboraEditorUrl(
  actionUrl: string,
  params: {
    wopiSrc: string;
    lang?: string;
    mobile?: boolean;
    mode?: 'view' | 'edit';
  },
): string {
  const url = new URL(actionUrl);
  url.searchParams.set('WOPISrc', params.wopiSrc);
  if (params.lang?.trim()) {
    url.searchParams.set('lang', params.lang.trim());
  }
  if (params.mode === 'edit') {
    url.searchParams.delete('permission');
  } else if (params.mode === 'view' && !url.searchParams.has('permission')) {
    url.searchParams.set('permission', 'readonly');
  }
  if (params.mobile) {
    url.searchParams.delete('ui');
    url.searchParams.set('ui_defaults', COLLABORA_MOBILE_UI_DEFAULTS);
    url.searchParams.set('imcodes_mobile', '1');
  }
  return url.toString();
}

interface CachedDiscovery {
  actions: Map<string, Map<string, string>>;
  servicePrefix: string;
  expiresAt: number;
}

const discoveryCache = new Map<string, CachedDiscovery>();
const discoveryInflight = new Map<string, Promise<CachedDiscovery | null>>();

export function clearCollaboraDiscoveryCache(): void {
  discoveryCache.clear();
  discoveryInflight.clear();
}

export function resolveCandidateDiscoveryPrefixes(internalUrl: string, publicUrl: string): string[] {
  try {
    const internalPath = new URL(internalUrl).pathname.replace(/\/+$/, '');
    if (internalPath) {
      return [''];
    }
    const pubPath = new URL(publicUrl).pathname.replace(/\/+$/, '');
    if (pubPath) {
      return [pubPath, ''];
    }
  } catch {
    // Fall back to direct root path
  }
  return [''];
}

async function fetchCollaboraDiscoveryCached(
  env: Pick<Env, 'SERVER_URL' | 'COLLABORA_PUBLIC_URL' | 'COLLABORA_INTERNAL_URL' | 'COLLABORA_WOPI_HOST_URL'>,
  now: () => number = Date.now,
): Promise<CachedDiscovery | null> {
  const { internalUrl, publicUrl } = resolveCollaboraUrls(env);
  const cacheKey = `${internalUrl}|${publicUrl}`;
  const existing = discoveryCache.get(cacheKey);
  if (existing && existing.expiresAt > now()) {
    return existing;
  }
  const inflight = discoveryInflight.get(cacheKey);
  if (inflight) {
    return inflight;
  }

  const run = (async (): Promise<CachedDiscovery | null> => {
    const prefixes = resolveCandidateDiscoveryPrefixes(internalUrl, publicUrl);
    for (let i = 0; i < prefixes.length; i += 1) {
      const prefix = prefixes[i]!;
      const discoveryUrl = `${internalUrl}${prefix}/hosting/discovery`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort('discovery_timeout'), DISCOVERY_TIMEOUT_MS);
      try {
        const res = await fetch(discoveryUrl, {
          method: 'GET',
          headers: { Accept: 'application/xml, text/xml' },
          redirect: 'error',
          signal: controller.signal,
        });
        if (res.status >= 300 && res.status < 400) {
          return null;
        }
        if (res.status === 404 && i < prefixes.length - 1) {
          continue;
        }
        if (!res.ok) {
          return null;
        }
        const buf = await readResponseBytesBounded(res, DISCOVERY_MAX_BYTES, controller);
        const xml = buf.toString('utf8');
        const actions = parseCollaboraDiscoveryXml(xml);
        if (actions.size === 0) {
          return null;
        }
        const entry: CachedDiscovery = {
          actions,
          servicePrefix: prefix,
          expiresAt: now() + OFFICE_ENGINE_DEFAULTS.COLLABORA_DISCOVERY_CACHE_TTL_MS,
        };
        discoveryCache.set(cacheKey, entry);
        return entry;
      } catch {
        // Network error / redirect / timeout / size limit -> fail closed cleanly
        return null;
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  })();

  discoveryInflight.set(cacheKey, run);
  try {
    return await run;
  } finally {
    if (discoveryInflight.get(cacheKey) === run) {
      discoveryInflight.delete(cacheKey);
    }
  }
}

export async function getCollaboraDiscoveryActionUrl(
  env: Pick<Env, 'SERVER_URL' | 'COLLABORA_PUBLIC_URL' | 'COLLABORA_INTERNAL_URL' | 'COLLABORA_WOPI_HOST_URL'> &
    Partial<Pick<Env, 'ALLOWED_ORIGINS'>>,
  extWithoutDot: string,
  mode: 'view' | 'edit',
  options?: { now?: () => number; requestOrigin?: string },
): Promise<
  | { status: 'ok'; actionUrl: string; resolvedMode: 'view' | 'edit' }
  | { status: 'unavailable' }
  | { status: 'unsupported' }
> {
  const cached = await fetchCollaboraDiscoveryCached(env, options?.now);
  if (!cached) {
    return { status: 'unavailable' };
  }
  const normExt = extWithoutDot.trim().replace(/^\./, '').toLowerCase();
  const actionMap = cached.actions.get(normExt);
  if (!actionMap) {
    return { status: 'unsupported' };
  }
  let resolvedMode: 'view' | 'edit';
  let rawActionUrl: string | undefined;
  const viewActionUrl = actionMap.get('view') ?? actionMap.get('view_comment');
  if (mode === 'edit') {
    if (actionMap.has('edit')) {
      resolvedMode = 'edit';
      rawActionUrl = actionMap.get('edit');
    } else if (viewActionUrl) {
      resolvedMode = 'view';
      rawActionUrl = viewActionUrl;
    } else {
      return { status: 'unsupported' };
    }
  } else {
    if (viewActionUrl) {
      resolvedMode = 'view';
      rawActionUrl = viewActionUrl;
    } else if (actionMap.has('edit')) {
      resolvedMode = 'view';
      rawActionUrl = actionMap.get('edit');
    } else {
      return { status: 'unsupported' };
    }
  }
  if (!rawActionUrl) {
    return { status: 'unsupported' };
  }
  const baseUrls = resolveCollaboraUrls(env);
  const { publicUrl, internalUrl } = resolveCollaboraUrls(env, options?.requestOrigin);
  const rewritten = rewriteCollaboraActionUrl(rawActionUrl, publicUrl, internalUrl, [baseUrls.publicUrl]);
  if (!rewritten) {
    return { status: 'unavailable' };
  }
  return { status: 'ok', actionUrl: rewritten, resolvedMode };
}

interface WopiLockEntry {
  lockId: string;
  expiresAt: number;
}

export type WopiLockResult =
  | { ok: true; unlockedRow?: DbWopiLockRow | null; lockRow?: DbWopiLockRow | null }
  | { ok: false; status: 400 | 409; currentLock: string };

export class WopiLockManager {
  private readonly locks = new Map<string, WopiLockEntry>();
  private readonly fileQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly ttlMs: number = OFFICE_ENGINE_DEFAULTS.WOPI_LOCK_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async withLockCriticalSection<T>(fileId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.fileQueues.get(fileId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.fileQueues.set(fileId, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.fileQueues.get(fileId) === next) {
        this.fileQueues.delete(fileId);
      }
    }
  }

  private getActiveEntry(fileId: string): WopiLockEntry | null {
    const entry = this.locks.get(fileId);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.locks.delete(fileId);
      return null;
    }
    return entry;
  }

  getLock(fileId: string): string | null {
    return this.getActiveEntry(fileId)?.lockId ?? null;
  }

  lock(fileId: string, lockId: string, oldLockId?: string | null): WopiLockResult {
    if (!lockId || lockId.length > MAX_WOPI_LOCK_LENGTH) {
      return { ok: false, status: 400, currentLock: '' };
    }
    const existing = this.getActiveEntry(fileId);
    if (oldLockId !== undefined && oldLockId !== null && oldLockId !== '') {
      if (oldLockId.length > MAX_WOPI_LOCK_LENGTH) {
        return { ok: false, status: 400, currentLock: '' };
      }
      if (!existing) {
        return { ok: false, status: 409, currentLock: '' };
      }
      if (existing.lockId !== oldLockId) {
        return { ok: false, status: 409, currentLock: existing.lockId };
      }
      this.locks.set(fileId, { lockId, expiresAt: this.now() + this.ttlMs });
      return { ok: true };
    }

    if (existing) {
      if (existing.lockId !== lockId) {
        return { ok: false, status: 409, currentLock: existing.lockId };
      }
      existing.expiresAt = this.now() + this.ttlMs;
      return { ok: true };
    }

    this.locks.set(fileId, { lockId, expiresAt: this.now() + this.ttlMs });
    return { ok: true };
  }

  refreshLock(fileId: string, lockId: string): WopiLockResult {
    if (!lockId || lockId.length > MAX_WOPI_LOCK_LENGTH) {
      return { ok: false, status: 400, currentLock: '' };
    }
    const existing = this.getActiveEntry(fileId);
    if (!existing) {
      return { ok: false, status: 409, currentLock: '' };
    }
    if (existing.lockId !== lockId) {
      return { ok: false, status: 409, currentLock: existing.lockId };
    }
    existing.expiresAt = this.now() + this.ttlMs;
    return { ok: true };
  }

  unlock(fileId: string, lockId: string): WopiLockResult {
    if (!lockId || lockId.length > MAX_WOPI_LOCK_LENGTH) {
      return { ok: false, status: 400, currentLock: '' };
    }
    const existing = this.getActiveEntry(fileId);
    if (!existing) {
      return { ok: false, status: 409, currentLock: '' };
    }
    if (existing.lockId !== lockId) {
      return { ok: false, status: 409, currentLock: existing.lockId };
    }
    this.locks.delete(fileId);
    return { ok: true };
  }

  /**
   * MS WOPI PutFile lock + size rule:
   * - Locked file: requires matching non-empty `X-WOPI-Lock`.
   * - Unlocked file: accepts empty lock ONLY when existing file size is explicitly 0;
   *   non-empty unlocked, unknown size (`null`), or non-empty header on unlocked file rejects with 409 (`X-WOPI-Lock: ''`).
   */
  checkPutLock(
    fileId: string,
    requestLockId?: string | null,
    existingFileSize: number | null = 0,
  ): { ok: true } | { ok: false; currentLock: string } {
    const existing = this.getActiveEntry(fileId);
    const trimmed = requestLockId ?? '';
    if (existing) {
      if (!trimmed || existing.lockId !== trimmed) {
        return { ok: false, currentLock: existing.lockId };
      }
      return { ok: true };
    }
    if (trimmed) {
      return { ok: false, currentLock: '' };
    }
    if (existingFileSize === null || existingFileSize > 0) {
      return { ok: false, currentLock: '' };
    }
    return { ok: true };
  }

  clear(): void {
    this.locks.clear();
  }

  async getLockDb(db: Database, fileId: string): Promise<string | null> {
    const row = await getWopiLockRow(db, fileId, this.now());
    if (row) return row.lock_id;
    if (!(await isCloudDocWopiDbLocksReady(db))) {
      return this.getLock(fileId);
    }
    return null;
  }

  async lockDb(
    db: Database,
    params: {
      fileId: string;
      docId: string | null;
      lockId: string;
      lockInstanceId?: string | null;
      oldLockId?: string | null;
      baseVersion?: number | null;
      currentDocVersion?: number | null;
    },
  ): Promise<WopiLockResult> {
    if (!params.lockId || params.lockId.length > MAX_WOPI_LOCK_LENGTH) {
      return { ok: false, status: 400, currentLock: '' };
    }
    const now = this.now();
    const dbRow = await getWopiLockRow(db, params.fileId, now);
    const dbReady = await isCloudDocWopiDbLocksReady(db);
    const legacyLockId = !dbRow && !dbReady ? this.getLock(params.fileId) : null;
    const existingLockId = dbRow?.lock_id ?? legacyLockId;

    if (params.oldLockId !== undefined && params.oldLockId !== null && params.oldLockId !== '') {
      if (params.oldLockId.length > MAX_WOPI_LOCK_LENGTH) {
        return { ok: false, status: 400, currentLock: '' };
      }
      if (!existingLockId) {
        return { ok: false, status: 409, currentLock: '' };
      }
      if (existingLockId !== params.oldLockId) {
        return { ok: false, status: 409, currentLock: existingLockId };
      }
      if (legacyLockId !== null) {
        this.unlock(params.fileId, legacyLockId);
      }
      await upsertWopiLockRow(db, {
        fileId: params.fileId,
        docId: params.docId,
        lockId: params.lockId,
        lockInstanceId: dbRow?.lock_instance_id ?? params.lockInstanceId ?? null,
        preserveLockInstanceId: true,
        baseVersion: params.baseVersion ?? (dbRow && dbRow.base_version !== null ? Number(dbRow.base_version) : null),
        preservePutFileState: true,
        expiresAt: now + this.ttlMs,
        updatedAt: now,
      });
      return { ok: true, lockRow: dbRow ?? null };
    }

    if (existingLockId) {
      if (existingLockId !== params.lockId) {
        return { ok: false, status: 409, currentLock: existingLockId };
      }
      if (legacyLockId !== null) {
        this.unlock(params.fileId, legacyLockId);
      }
      await upsertWopiLockRow(db, {
        fileId: params.fileId,
        docId: params.docId,
        lockId: params.lockId,
        lockInstanceId: dbRow?.lock_instance_id ?? params.lockInstanceId ?? null,
        preserveLockInstanceId: true,
        baseVersion: dbRow && dbRow.base_version !== null ? Number(dbRow.base_version) : (params.baseVersion ?? null),
        preservePutFileState: true,
        expiresAt: now + this.ttlMs,
        updatedAt: now,
      });
      return { ok: true, lockRow: dbRow ?? null };
    }

    // Stale first LOCK check: if client's WOPI token bound an older docVersion than DB, reject 409.
    if (
      typeof params.baseVersion === 'number'
      && typeof params.currentDocVersion === 'number'
      && params.baseVersion < params.currentDocVersion
    ) {
      return { ok: false, status: 409, currentLock: '' };
    }

    await upsertWopiLockRow(db, {
      fileId: params.fileId,
      docId: params.docId,
      lockId: params.lockId,
      lockInstanceId: params.lockInstanceId ?? null,
      preserveLockInstanceId: false,
      baseVersion: params.baseVersion ?? params.currentDocVersion ?? null,
      expiresAt: now + this.ttlMs,
      updatedAt: now,
    });
    return { ok: true };
  }

  async refreshLockDb(db: Database, fileId: string, lockId: string, docId: string | null = null): Promise<WopiLockResult> {
    if (!lockId || lockId.length > MAX_WOPI_LOCK_LENGTH) {
      return { ok: false, status: 400, currentLock: '' };
    }
    const now = this.now();
    const dbRow = await getWopiLockRow(db, fileId, now);
    const dbReady = await isCloudDocWopiDbLocksReady(db);
    const legacyLockId = !dbRow && !dbReady ? this.getLock(fileId) : null;
    const existingLockId = dbRow?.lock_id ?? legacyLockId;
    if (!existingLockId) {
      return { ok: false, status: 409, currentLock: '' };
    }
    if (existingLockId !== lockId) {
      return { ok: false, status: 409, currentLock: existingLockId };
    }
    if (legacyLockId !== null) {
      this.unlock(fileId, legacyLockId);
    }
    await upsertWopiLockRow(db, {
      fileId,
      docId: dbRow?.doc_id ?? docId,
      lockId,
      lockInstanceId: dbRow?.lock_instance_id ?? null,
      preserveLockInstanceId: true,
      baseVersion: dbRow && dbRow.base_version !== null ? Number(dbRow.base_version) : null,
      preservePutFileState: true,
      expiresAt: now + this.ttlMs,
      updatedAt: now,
    });
    return { ok: true, lockRow: dbRow ?? null };
  }

  async unlockDb(db: Database, fileId: string, lockId: string): Promise<WopiLockResult> {
    if (!lockId || lockId.length > MAX_WOPI_LOCK_LENGTH) {
      return { ok: false, status: 400, currentLock: '' };
    }
    const now = this.now();
    const dbRow = await getWopiLockRow(db, fileId, now);
    const dbReady = await isCloudDocWopiDbLocksReady(db);
    const legacyLockId = !dbRow && !dbReady ? this.getLock(fileId) : null;
    const existingLockId = dbRow?.lock_id ?? legacyLockId;
    if (!existingLockId) {
      return { ok: false, status: 409, currentLock: '' };
    }
    if (existingLockId !== lockId) {
      return { ok: false, status: 409, currentLock: existingLockId };
    }
    if (dbRow) {
      await deleteWopiLockRow(db, fileId);
    }
    if (legacyLockId !== null) {
      this.unlock(fileId, legacyLockId);
    }
    return { ok: true, unlockedRow: dbRow ?? null };
  }

  async checkPutLockDb(
    db: Database,
    fileId: string,
    requestLockId?: string | null,
    existingFileSize: number | null = 0,
  ): Promise<{ ok: true } | { ok: false; currentLock: string }> {
    const dbRow = await getWopiLockRow(db, fileId, this.now());
    const dbReady = await isCloudDocWopiDbLocksReady(db);
    const existingLockId = dbRow?.lock_id ?? (!dbReady ? this.getLock(fileId) : null);
    const trimmed = requestLockId ?? '';
    if (existingLockId) {
      if (!trimmed || existingLockId !== trimmed) {
        return { ok: false, currentLock: existingLockId };
      }
      return { ok: true };
    }
    if (trimmed) {
      return { ok: false, currentLock: '' };
    }
    if (existingFileSize === null || existingFileSize > 0) {
      return { ok: false, currentLock: '' };
    }
    return { ok: true };
  }
}

export const wopiLockManager = new WopiLockManager();

export interface ConvertViaCollaboraOptions {
  env: Pick<
    Env,
    | 'OFFICE_ENGINE'
    | 'ONLYOFFICE_ENABLED'
    | 'COLLABORA_ENABLED'
    | 'SERVER_URL'
    | 'COLLABORA_PUBLIC_URL'
    | 'COLLABORA_INTERNAL_URL'
    | 'COLLABORA_WOPI_HOST_URL'
  >;
  bytes: Buffer;
  sourceFilename: string;
  targetType: string;
  timeoutMs?: number;
}

export interface ConvertViaCollaboraResult {
  bytes: Buffer;
  fileType: string;
  mimeType: string;
}

export async function convertViaCollabora(
  options: ConvertViaCollaboraOptions,
): Promise<ConvertViaCollaboraResult> {
  if (resolveOfficeEngine(options.env) !== 'collabora') {
    throw new OnlyOfficeServiceError(
      CLOUD_DOC_ERROR_CODES.ONLYOFFICE_DISABLED,
      'Collabora Online integration is disabled',
      503,
    );
  }

  const targetType = options.targetType.trim().replace(/^\./, '').toLowerCase();
  if (!targetType || !/^[a-z0-9]{2,10}$/.test(targetType)) {
    throw new OnlyOfficeServiceError(
      CLOUD_DOC_ERROR_CODES.UNSUPPORTED_FORMAT,
      'Unsupported target format',
      400,
    );
  }

  const timeoutMs = Math.min(
    Math.max(50, options.timeoutMs ?? CLOUD_DOC_CONVERT_DEFAULT_TIMEOUT_MS),
    CLOUD_DOC_CONVERT_MAX_TIMEOUT_MS,
  );
  const { internalUrl, publicUrl } = resolveCollaboraUrls(options.env);
  const cacheEntry = discoveryCache.get(`${internalUrl}|${publicUrl}`);
  const candidatePrefixes =
    cacheEntry && cacheEntry.expiresAt > Date.now()
      ? [cacheEntry.servicePrefix]
      : resolveCandidateDiscoveryPrefixes(internalUrl, publicUrl);

  const sourceMime = getMimeTypeForFilename(options.sourceFilename);
  let lastStatus: 400 | 413 | 422 | 502 | 503 | 504 = 502;

  for (let i = 0; i < candidatePrefixes.length; i += 1) {
    const prefix = candidatePrefixes[i]!;
    const convertUrl = `${internalUrl}${prefix}/cool/convert-to/${encodeURIComponent(targetType)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('convert_timeout'), timeoutMs);
    try {
      const form = new FormData();
      form.append('data', new Blob([new Uint8Array(options.bytes)], { type: sourceMime }), options.sourceFilename);

      const res = await fetch(convertUrl, {
        method: 'POST',
        body: form,
        redirect: 'error',
        signal: controller.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        throw new OnlyOfficeServiceError(
          CLOUD_DOC_ERROR_CODES.CONVERTER_FAILED,
          'Collabora conversion redirect rejected',
          502,
        );
      }

      if (res.status === 404 && i < candidatePrefixes.length - 1) {
        continue;
      }

      if (!res.ok) {
        lastStatus = res.status >= 400 && res.status < 500 ? 422 : 502;
        throw new OnlyOfficeServiceError(
          CLOUD_DOC_ERROR_CODES.CONVERTER_FAILED,
          `Collabora conversion failed with HTTP ${res.status}`,
          lastStatus,
        );
      }

      const outBytes = await readResponseBytesBounded(res, CLOUD_DOCS_MAX_UPLOAD_BYTES, controller);
      if (outBytes.length === 0) {
        throw new OnlyOfficeServiceError(
          CLOUD_DOC_ERROR_CODES.CONVERTER_FAILED,
          'Collabora conversion returned empty file',
          502,
        );
      }

      return {
        bytes: outBytes,
        fileType: targetType,
        mimeType: getMimeTypeForFilename(`converted.${targetType}`),
      };
    } catch (err) {
      if (err instanceof OnlyOfficeServiceError) throw err;
      if (err instanceof PayloadTooLargeError) {
        throw new OnlyOfficeServiceError(
          CLOUD_DOC_ERROR_CODES.FILE_TOO_LARGE,
          'Converted output exceeds maximum allowed size',
          413,
        );
      }
      if (controller.signal.aborted && controller.signal.reason === 'convert_timeout') {
        throw new OnlyOfficeServiceError(
          CLOUD_DOC_ERROR_CODES.CONVERTER_TIMEOUT,
          'Collabora conversion timed out',
          504,
        );
      }
      throw new OnlyOfficeServiceError(
        CLOUD_DOC_ERROR_CODES.CONVERTER_FAILED,
        err instanceof Error ? err.message : 'Collabora conversion failed',
        lastStatus,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  throw new OnlyOfficeServiceError(
    CLOUD_DOC_ERROR_CODES.CONVERTER_FAILED,
    'Collabora conversion endpoint not found',
    502,
  );
}
