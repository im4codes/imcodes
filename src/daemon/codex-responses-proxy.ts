import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import {
  normalizeCcPresetCodexSupportsSearchTool,
  normalizeCcPresetCodexToolMode,
} from '../../shared/cc-presets.js';
import logger from '../util/logger.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import {
  CodexResponsesWireState,
  adaptInboundResponsesJson,
  adaptOutboundResponsesRequest,
  createInboundSseTranslator,
  type ResponsesAdapterContext,
} from './codex-responses-wire-adapter.js';

export interface CodexResponsesProxyUpstream {
  baseUrl: string;
  apiKey?: string;
  httpHeaders?: Record<string, string>;
  /**
   * True only when the upstream intentionally authenticates using the
   * downstream Codex client's Authorization header (e.g. `requiresOpenaiAuth: true`
   * with no preset key/auth header). Preset-managed routes leave this false so
   * stale CLI process credentials never override or leak past preset credentials.
   */
  allowClientAuthPassthrough?: boolean;
}

export interface RegisteredCodexResponsesProxyRoute {
  routeId: string;
  proxyBaseUrl: string;
  upstreamKey: string;
  ownerToken?: string;
  unregister: () => void;
}

export interface RegisterSessionProxyOptions {
  ownerToken?: string;
  persistForProcessRestart?: boolean;
  ccPreset?: string;
  requestedModel?: string;
  ccSessionId?: string;
}

export interface RestoreSessionProxyOptions {
  sessionName: string;
  upstream: CodexResponsesProxyUpstream;
  expectedOwnerToken?: string;
  expectedRouteId?: string;
}

export interface PersistedSessionProxyCandidate {
  routeId: string;
  ownerToken?: string;
}

export interface ReconcilePersistedProxyOptions {
  candidateRoutes?: ReadonlyMap<string, PersistedSessionProxyCandidate>;
}

export interface UnregisterSessionProxyOptions {
  expectedOwnerToken?: string;
  expectedRouteId?: string;
  requireExactOwnerMatch?: boolean;
}

interface InternalProxyRoute {
  routeId: string;
  boundPort: number;
  ownerToken?: string;
  upstream: CodexResponsesProxyUpstream;
  wireState: CodexResponsesWireState;
}

interface SessionProxyEntry extends RegisteredCodexResponsesProxyRoute {
  persisted: boolean;
}

interface PersistedSessionProxyEntry {
  routeId: string;
  port: number;
  targetFingerprint: string;
  ownerToken?: string;
  ccPreset?: string;
  requestedModel?: string;
  ccSessionId?: string;
  updatedAt: number;
}

interface PersistedProxyRoutesState {
  sessions: Record<string, PersistedSessionProxyEntry>;
}

interface RevocationRecord {
  seq: number;
  ownerToken?: string;
  requireExactOwnerMatch?: boolean;
}

const ROUTE_PATH_RE = /^\/r\/([0-9a-f]{32})(\/.*)?$/;
const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
const MAX_UPSTREAM_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PERSISTED_ROUTES_FILENAME = 'codex-proxy-routes.json';

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'accept-encoding',
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-encoding',
]);

let proxyLifecycleGeneration = 0;
let proxyServer: http.Server | null = null;
let proxyPort: number | null = null;
let startPromise: Promise<number> | null = null;
const recoveryServers = new Map<number, http.Server>();
const recoveryStartPromises = new Map<number, Promise<number>>();
const inFlightLifecycleOps = new Set<Promise<unknown>>();

const routes = new Map<string, InternalProxyRoute>();
const sessionRoutes = new Map<string, SessionProxyEntry>();
const sessionLockTails = new Map<string, Promise<void>>();
let actionSeqCounter = 0;
const activeSessionOpCounts = new Map<string, number>();
const activeSessionRegisterCounts = new Map<string, number>();
const activeSessionLaunches = new Map<string, Map<symbol, string | undefined>>();
const sessionRevocations = new Map<string, RevocationRecord[]>();

export function beginSessionCodexProxyLaunch(
  sessionName: string,
  ownerToken?: string,
): () => void {
  const leaseId = Symbol('codex-proxy-launch');
  let map = activeSessionLaunches.get(sessionName);
  if (!map) {
    map = new Map();
    activeSessionLaunches.set(sessionName, map);
  }
  map.set(leaseId, ownerToken);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = activeSessionLaunches.get(sessionName);
    if (!current) return;
    current.delete(leaseId);
    if (current.size === 0) {
      activeSessionLaunches.delete(sessionName);
    }
  };
}

export function isSessionCodexProxyLaunchActive(
  sessionName: string,
  options: { excludingOwnerToken?: string } = {},
): boolean {
  const map = activeSessionLaunches.get(sessionName);
  if (!map || map.size === 0) return false;
  if (!('excludingOwnerToken' in options)) return true;
  for (const ownerToken of map.values()) {
    if (ownerToken !== options.excludingOwnerToken) return true;
  }
  return false;
}

export function getActiveCodexProxyLaunchSessionNames(): Set<string> {
  return new Set(activeSessionLaunches.keys());
}

export function supportsSurvivingProcessProxy(params: {
  useRustPty?: boolean;
  backend?: string;
} = {}): boolean {
  if (params.useRustPty) return false;
  const effective = params.backend
    ?? ((process.platform === 'win32' || process.env.IMCODES_MUX === 'conpty') ? 'conpty' : 'tmux');
  return effective === 'tmux' || effective === 'wezterm';
}

export function buildSessionProxyOwnerToken(owner?: {
  sessionInstanceId?: string;
  runtimeEpoch?: string;
} | null): string | undefined {
  if (!owner) return undefined;
  const instanceId = owner.sessionInstanceId?.trim() ?? '';
  const epoch = owner.runtimeEpoch?.trim() ?? '';
  if (!instanceId && !epoch) return undefined;
  return `${instanceId}:${epoch}`;
}

export function buildUpstreamTargetFingerprint(baseUrl: string): string {
  const normalized = new URL(baseUrl.trim()).toString();
  return createHash('sha256').update(normalized).digest('hex');
}

function nextActionSeq(): number {
  actionSeqCounter += 1;
  return actionSeqCounter;
}

function routeFingerprint(routeId: string): string {
  return createHash('sha256').update(routeId).digest('hex').slice(0, 12);
}

function sanitizeProxyErrorMessage(err: unknown): string {
  const parts: string[] = [];
  if (err instanceof Error) {
    if (err.message) parts.push(err.message);
    if (err.cause instanceof Error && err.cause.message && err.cause.message !== err.message) {
      parts.push(err.cause.message);
    }
  } else {
    parts.push(String(err));
  }
  const combined = parts.join(' ').trim() || 'Unknown proxy error';
  return combined
    .replace(/\/r\/[0-9a-f]{32}/gi, '/r/[redacted]')
    .replace(/(https?:\/\/)([^/\s:@]+):([^/@\s]+)@/gi, '$1[redacted]@')
    .replace(/\?[^\s'"`)}\]]*/g, '?[redacted]');
}

function trackLifecycleOp<T>(fn: (enteredLifecycleGen: number) => Promise<T>): Promise<T> {
  const enteredLifecycleGen = proxyLifecycleGeneration;
  const op = fn(enteredLifecycleGen);
  inFlightLifecycleOps.add(op);
  void op.finally(() => {
    inFlightLifecycleOps.delete(op);
  }).catch(() => {});
  return op;
}

function assertLifecycleActive(enteredLifecycleGen: number): void {
  if (proxyLifecycleGeneration !== enteredLifecycleGen) {
    throw new Error('Codex responses proxy shut down');
  }
}

function persistedRoutesFile(): string {
  return join(resolveImcodesHome(), PERSISTED_ROUTES_FILENAME);
}

function readPersistedRoutesState(): PersistedProxyRoutesState {
  const filePath = persistedRoutesFile();
  try {
    if (!existsSync(filePath)) return { sessions: {} };
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedProxyRoutesState> & { port?: unknown };
    const legacyPort = typeof parsed?.port === 'number' && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535
      ? parsed.port
      : undefined;
    const rawSessions = parsed?.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)
      ? parsed.sessions
      : {};
    const sessions: Record<string, PersistedSessionProxyEntry> = {};
    for (const [name, entry] of Object.entries(rawSessions)) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.routeId !== 'string' || !/^[0-9a-f]{32}$/.test(entry.routeId)) continue;
      const entryPort = typeof entry.port === 'number' && Number.isInteger(entry.port) && entry.port > 0 && entry.port <= 65535
        ? entry.port
        : legacyPort;
      if (entryPort === undefined) continue;
      if (typeof entry.targetFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(entry.targetFingerprint)) continue;
      sessions[name] = {
        routeId: entry.routeId,
        port: entryPort,
        targetFingerprint: entry.targetFingerprint,
        ...(typeof entry.ownerToken === 'string' && entry.ownerToken ? { ownerToken: entry.ownerToken } : {}),
        ...(typeof entry.ccPreset === 'string' && entry.ccPreset ? { ccPreset: entry.ccPreset } : {}),
        ...(typeof entry.requestedModel === 'string' && entry.requestedModel ? { requestedModel: entry.requestedModel } : {}),
        ...(typeof entry.ccSessionId === 'string' && entry.ccSessionId ? { ccSessionId: entry.ccSessionId } : {}),
        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now(),
      };
    }
    return { sessions };
  } catch {
    return { sessions: {} };
  }
}

function writePersistedRoutesState(state: PersistedProxyRoutesState): void {
  const filePath = persistedRoutesFile();
  try {
    if (Object.keys(state.sessions).length === 0) {
      rmSync(filePath, { force: true });
      return;
    }
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    logger.warn({ err: sanitizeProxyErrorMessage(err) }, 'codex-responses-proxy failed to persist route metadata');
  }
}

function savePersistedSessionRoute(
  sessionName: string,
  entry: PersistedSessionProxyEntry,
): void {
  const state = readPersistedRoutesState();
  state.sessions[sessionName] = entry;
  writePersistedRoutesState(state);
}

function ownersMatch(
  expectedOwnerToken: string | undefined,
  entryOwnerToken: string | undefined,
  requireExactOwnerMatch = false,
): boolean {
  if (requireExactOwnerMatch) {
    return expectedOwnerToken === entryOwnerToken;
  }
  if (expectedOwnerToken !== undefined && entryOwnerToken !== undefined) {
    return expectedOwnerToken === entryOwnerToken;
  }
  return true;
}

function deletePersistedSessionRoute(
  sessionName: string,
  expectedOwnerToken?: string,
  expectedRouteId?: string,
  requireExactOwnerMatch = false,
): void {
  const state = readPersistedRoutesState();
  const existing = state.sessions[sessionName];
  if (!existing) return;
  if (expectedRouteId !== undefined && existing.routeId !== expectedRouteId) {
    return;
  }
  if (!ownersMatch(expectedOwnerToken, existing.ownerToken, requireExactOwnerMatch)) {
    return;
  }
  delete state.sessions[sessionName];
  writePersistedRoutesState(state);
}

async function withSessionLock<T>(sessionName: string, fn: () => Promise<T>): Promise<T> {
  activeSessionOpCounts.set(sessionName, (activeSessionOpCounts.get(sessionName) ?? 0) + 1);
  const prev = sessionLockTails.get(sessionName) ?? Promise.resolve();
  let release!: () => void;
  const currentTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  sessionLockTails.set(sessionName, currentTail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (sessionLockTails.get(sessionName) === currentTail) {
      sessionLockTails.delete(sessionName);
    }
    const nextCount = (activeSessionOpCounts.get(sessionName) ?? 1) - 1;
    if (nextCount <= 0) {
      activeSessionOpCounts.delete(sessionName);
      sessionRevocations.delete(sessionName);
    } else {
      activeSessionOpCounts.set(sessionName, nextCount);
    }
  }
}

function recordSessionRevocation(
  sessionName: string,
  ownerToken?: string,
  requireExactOwnerMatch = false,
): void {
  if ((activeSessionOpCounts.get(sessionName) ?? 0) <= 0) return;
  const seq = nextActionSeq();
  const list = sessionRevocations.get(sessionName) ?? [];
  list.push({
    seq,
    ...(ownerToken !== undefined ? { ownerToken } : {}),
    ...(requireExactOwnerMatch ? { requireExactOwnerMatch: true } : {}),
  });
  if (list.length > 32) {
    list.splice(0, list.length - 32);
  }
  sessionRevocations.set(sessionName, list);
}

function wasSessionRegisterRevoked(sessionName: string, enteredSeq: number, ownerToken?: string): boolean {
  const list = sessionRevocations.get(sessionName);
  if (!list) return false;
  for (const rec of list) {
    if (rec.seq <= enteredSeq) continue;
    if (rec.requireExactOwnerMatch) {
      if (rec.ownerToken === ownerToken) return true;
      continue;
    }
    if (rec.ownerToken === undefined || ownerToken === undefined || rec.ownerToken === ownerToken) {
      return true;
    }
  }
  return false;
}

export function shouldUseCodexResponsesProxy(params: {
  baseUrl?: string;
  wireApi?: unknown;
  codexToolMode?: unknown;
  codexSupportsSearchTool?: unknown;
}): boolean {
  if (!params.baseUrl?.trim()) return false;
  if (params.wireApi === 'chat') return false;
  if (normalizeCcPresetCodexToolMode(params.codexToolMode) === 'code_mode_only') return false;
  if (normalizeCcPresetCodexSupportsSearchTool(params.codexSupportsSearchTool) === false) return false;
  return true;
}

export function buildCodexProxyUpstreamKey(upstream: CodexResponsesProxyUpstream): string {
  const sortedHeaders = upstream.httpHeaders
    ? Object.entries(upstream.httpHeaders).sort(([a], [b]) => a.localeCompare(b))
    : [];
  return JSON.stringify({
    baseUrl: upstream.baseUrl.trim(),
    apiKey: upstream.apiKey ?? '',
    httpHeaders: sortedHeaders,
    allowClientAuthPassthrough: upstream.allowClientAuthPassthrough === true,
  });
}

export function buildUpstreamTargetUrl(baseUrl: string, suffix: string, incomingSearch: string): string {
  const parsed = new URL(baseUrl);
  const basePath = parsed.pathname.replace(/\/+$/, '');
  const cleanSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`;
  parsed.pathname = `${basePath}${cleanSuffix}` || '/';
  const rawBaseQuery = parsed.search.startsWith('?') ? parsed.search.slice(1) : '';
  const rawIncomingQuery = incomingSearch.startsWith('?') ? incomingSearch.slice(1) : incomingSearch;
  const combinedQuery = [rawBaseQuery, rawIncomingQuery].filter(Boolean).join('&');
  const hash = parsed.hash;
  parsed.search = '';
  parsed.hash = '';
  const originAndPath = parsed.toString();
  return `${originAndPath}${combinedQuery ? `?${combinedQuery}` : ''}${hash}`;
}

export function buildUpstreamHeaders(
  incoming: http.IncomingHttpHeaders,
  upstream: CodexResponsesProxyUpstream,
  forceJsonContentType: boolean,
): Record<string, string> {
  const out: Record<string, string> = {};
  const setHeaderCaseInsensitive = (name: string, value: string): void => {
    const lower = name.toLowerCase();
    for (const existing of Object.keys(out)) {
      if (existing.toLowerCase() === lower) {
        delete out[existing];
      }
    }
    out[name] = value;
  };
  const findConfiguredAuthHeader = (): { name: string; value: string } | undefined => {
    if (!upstream.httpHeaders) return undefined;
    let found: { name: string; value: string } | undefined;
    for (const [key, value] of Object.entries(upstream.httpHeaders)) {
      if (key.toLowerCase() === 'authorization') {
        found = { name: key, value };
      }
    }
    return found;
  };

  for (const [key, rawValue] of Object.entries(incoming)) {
    if (rawValue === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQUEST_HEADERS.has(lower)) continue;
    if (lower === 'authorization') continue;
    const value = Array.isArray(rawValue) ? rawValue.join(', ') : rawValue;
    setHeaderCaseInsensitive(key, value);
  }

  if (upstream.httpHeaders) {
    for (const [key, value] of Object.entries(upstream.httpHeaders)) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_REQUEST_HEADERS.has(lower)) continue;
      if (lower === 'authorization') continue;
      setHeaderCaseInsensitive(key, value);
    }
  }

  // Auth precedence:
  // 1) Explicit Authorization header in upstream httpHeaders (highest priority)
  // 2) Registered upstream apiKey (overrides any stale client Authorization)
  // 3) Incoming client Authorization only when route explicitly enables client passthrough
  // 4) Otherwise omit Authorization (fail-closed so stale CLI env keys never leak)
  const configuredAuth = findConfiguredAuthHeader();
  if (configuredAuth) {
    setHeaderCaseInsensitive(configuredAuth.name, configuredAuth.value);
  } else if (upstream.apiKey) {
    setHeaderCaseInsensitive('authorization', `Bearer ${upstream.apiKey}`);
  } else if (upstream.allowClientAuthPassthrough === true && incoming.authorization !== undefined) {
    const clientAuth = Array.isArray(incoming.authorization)
      ? incoming.authorization.join(', ')
      : incoming.authorization;
    if (clientAuth) {
      setHeaderCaseInsensitive('authorization', clientAuth);
    }
  }

  if (forceJsonContentType) {
    setHeaderCaseInsensitive('content-type', 'application/json');
  }

  return out;
}

function copyUpstreamResponseHeaders(
  upstreamHeaders: Headers,
  res: ServerResponse,
  overrideContentType?: string,
): void {
  upstreamHeaders.forEach((value, key) => {
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) return;
    res.setHeader(key, value);
  });
  if (overrideContentType) {
    res.setHeader('content-type', overrideContentType);
  }
}

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body exceeded ${MAX_REQUEST_BODY_BYTES} bytes`);
  }
}

class UpstreamRedirectError extends Error {
  constructor(message: string) {
    super(message);
  }
}

function isAllowedSameOriginRedirect(nextUrl: URL, registeredBase: URL): boolean {
  if (nextUrl.origin !== registeredBase.origin) return false;
  if (nextUrl.username || nextUrl.password) return false;
  const basePrefix = registeredBase.pathname.replace(/\/+$/, '');
  if (!basePrefix || basePrefix === '/') return true;
  return nextUrl.pathname === basePrefix || nextUrl.pathname.startsWith(`${basePrefix}/`);
}

function stripHeadersForGetRedirect(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === 'content-type' || lower === 'content-length') continue;
    out[k] = v;
  }
  return out;
}

async function fetchWithBoundedSameOriginRedirects(params: {
  initialUrl: string;
  registeredBaseUrl: string;
  method: string;
  headers: Record<string, string>;
  body: Uint8Array | undefined;
  signal: AbortSignal;
}): Promise<Response> {
  const registeredBase = new URL(params.registeredBaseUrl);
  let currentUrl = params.initialUrl;
  let currentMethod = params.method;
  let currentHeaders = params.headers;
  let currentBody = params.body;

  for (let hop = 0; hop <= MAX_UPSTREAM_REDIRECTS; hop += 1) {
    const upstreamRes = await fetch(currentUrl, {
      method: currentMethod,
      headers: currentHeaders,
      body: currentBody as BodyInit | undefined,
      signal: params.signal,
      redirect: 'manual',
    });

    if (!REDIRECT_STATUSES.has(upstreamRes.status)) {
      return upstreamRes;
    }

    const location = upstreamRes.headers.get('location');
    if (!location) {
      return upstreamRes;
    }

    await upstreamRes.body?.cancel().catch(() => {});

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw new UpstreamRedirectError('Upstream redirect location is invalid');
    }

    if (!isAllowedSameOriginRedirect(nextUrl, registeredBase)) {
      throw new UpstreamRedirectError('Upstream redirect outside registered origin is not allowed');
    }

    if (hop >= MAX_UPSTREAM_REDIRECTS) {
      throw new UpstreamRedirectError('Upstream redirect limit exceeded');
    }

    currentUrl = nextUrl.toString();
    if (upstreamRes.status === 301 || upstreamRes.status === 302 || upstreamRes.status === 303) {
      if (currentMethod !== 'GET' && currentMethod !== 'HEAD') {
        currentMethod = 'GET';
        currentBody = undefined;
        currentHeaders = stripHeadersForGetRedirect(currentHeaders);
      }
    }
  }

  throw new UpstreamRedirectError('Upstream redirect limit exceeded');
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

function writeJsonError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify({ error: { message } });
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

function isResponsesPostSuffix(suffix: string): boolean {
  return /(?:^|\/)responses$/i.test(suffix);
}

async function handleProxyRequest(req: IncomingMessage, res: ServerResponse, boundPort: number): Promise<void> {
  const rawUrl = req.url ?? '/';
  const parsedReqUrl = new URL(rawUrl, 'http://127.0.0.1');
  const match = ROUTE_PATH_RE.exec(parsedReqUrl.pathname);
  if (!match) {
    writeJsonError(res, 404, 'Unknown proxy route');
    return;
  }

  const routeId = match[1]!;
  const suffix = match[2] || '/';
  const route = routes.get(routeId);
  if (!route || route.boundPort !== boundPort) {
    writeJsonError(res, 404, 'Unknown proxy route');
    return;
  }

  const method = (req.method ?? 'GET').toUpperCase();
  let rawBody: Buffer;
  try {
    rawBody = await readRequestBody(req);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      writeJsonError(res, 413, err.message);
      return;
    }
    writeJsonError(res, 400, 'Failed to read request body');
    return;
  }

  let outboundBody: Buffer = rawBody;
  let adapterContext: ResponsesAdapterContext | null = null;
  let adaptedOutbound = false;

  if (method === 'POST' && isResponsesPostSuffix(suffix) && rawBody.byteLength > 0) {
    const contentType = String(req.headers['content-type'] ?? '');
    const trimmedStart = rawBody.subarray(0, 16).toString('utf8').trimStart();
    if (contentType.toLowerCase().includes('json') || trimmedStart.startsWith('{')) {
      try {
        const parsedJson = JSON.parse(rawBody.toString('utf8'));
        const adapted = adaptOutboundResponsesRequest(parsedJson, route.wireState);
        if (adapted.modified) {
          outboundBody = Buffer.from(JSON.stringify(adapted.body), 'utf8');
          adapterContext = adapted.adapterContext;
          adaptedOutbound = true;
        }
      } catch {
        // Non-JSON or malformed JSON: pass raw bytes through unmodified so upstream returns its normal error.
      }
    }
  }

  const targetUrl = buildUpstreamTargetUrl(route.upstream.baseUrl, suffix, parsedReqUrl.search);
  const headers = buildUpstreamHeaders(req.headers, route.upstream, adaptedOutbound);

  const abortController = new AbortController();
  const onResponseClose = (): void => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  };
  res.on('close', onResponseClose);

  try {
    const upstreamRes = await fetchWithBoundedSameOriginRedirects({
      initialUrl: targetUrl,
      registeredBaseUrl: route.upstream.baseUrl,
      method,
      headers,
      body: (method === 'GET' || method === 'HEAD') ? undefined : new Uint8Array(outboundBody),
      signal: abortController.signal,
    });

    const upstreamContentType = (upstreamRes.headers.get('content-type') ?? '').toLowerCase();

    if (
      adapterContext
      && upstreamRes.ok
      && upstreamContentType.includes('text/event-stream')
      && upstreamRes.body
    ) {
      copyUpstreamResponseHeaders(upstreamRes.headers, res);
      res.statusCode = upstreamRes.status;
      const translator = createInboundSseTranslator(adapterContext, route.wireState);
      const reader = upstreamRes.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (abortController.signal.aborted) break;
          const events = translator.push(value);
          for (const ev of events) {
            if (!res.write(ev)) {
              await new Promise<void>((resolve) => res.once('drain', resolve));
            }
          }
        }
        if (!abortController.signal.aborted) {
          for (const ev of translator.flush()) {
            res.write(ev);
          }
          res.end();
        }
      } finally {
        reader.releaseLock();
      }
      return;
    }

    if (
      adapterContext
      && upstreamRes.ok
      && upstreamContentType.includes('application/json')
    ) {
      const rawResponseText = await upstreamRes.text();
      let finalPayload = rawResponseText;
      try {
        const parsedRes = JSON.parse(rawResponseText);
        const adaptedRes = adaptInboundResponsesJson(parsedRes, adapterContext, route.wireState);
        finalPayload = JSON.stringify(adaptedRes);
      } catch {
        // Keep raw upstream text if response was not valid JSON.
      }
      copyUpstreamResponseHeaders(upstreamRes.headers, res, 'application/json');
      res.statusCode = upstreamRes.status;
      res.end(finalPayload);
      return;
    }

    // Pass-through for non-adapted responses, non-JSON/non-SSE bodies, and upstream errors.
    copyUpstreamResponseHeaders(upstreamRes.headers, res);
    res.statusCode = upstreamRes.status;
    if (!upstreamRes.body) {
      res.end();
      return;
    }
    const reader = upstreamRes.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (abortController.signal.aborted) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise<void>((resolve) => res.once('drain', resolve));
        }
      }
      if (!abortController.signal.aborted) {
        res.end();
      }
    } finally {
      reader.releaseLock();
    }
  } catch (err) {
    if (abortController.signal.aborted || res.destroyed) return;
    const safeMsg = sanitizeProxyErrorMessage(err);
    const fingerprint = routeFingerprint(routeId);
    logger.warn({ err: safeMsg, route: fingerprint }, 'codex-responses-proxy upstream request failed');
    if (!res.headersSent) {
      writeJsonError(res, 502, `Upstream request failed: ${safeMsg}`);
    } else if (!res.writableEnded) {
      res.destroy();
    }
  } finally {
    res.off('close', onResponseClose);
  }
}

async function closeHttpServer(server: http.Server | null): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      server.close(() => finish());
      server.closeAllConnections?.();
    } catch {
      finish();
    }
  });
}

async function listenOnLoopbackPort(
  portToBind: number,
  expectedLifecycleGen: number,
): Promise<{ server: http.Server; port: number }> {
  assertLifecycleActive(expectedLifecycleGen);
  return await new Promise((resolve, reject) => {
    let settled = false;
    const server = http.createServer((req, res) => {
      const addr = server.address();
      const boundPort = addr && typeof addr !== 'string' ? addr.port : portToBind;
      void handleProxyRequest(req, res, boundPort).catch((err) => {
        logger.warn({ err: sanitizeProxyErrorMessage(err) }, 'codex-responses-proxy unhandled request error');
        writeJsonError(res, 500, 'Internal proxy error');
      });
    });

    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      try {
        server.close();
      } catch {
        // ignore close errors during failed startup
      }
      reject(err);
    };

    server.once('error', onError);
    server.listen(portToBind, '127.0.0.1', () => {
      server.off('error', onError);
      if (settled) return;
      if (proxyLifecycleGeneration !== expectedLifecycleGen) {
        settled = true;
        void closeHttpServer(server).finally(() => {
          reject(new Error('Codex responses proxy shut down'));
        });
        return;
      }
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        settled = true;
        void closeHttpServer(server).finally(() => {
          reject(new Error('codex-responses-proxy failed to bind loopback port'));
        });
        return;
      }
      settled = true;
      server.on('error', (runtimeErr) => {
        logger.warn({ err: sanitizeProxyErrorMessage(runtimeErr) }, 'codex-responses-proxy server error');
      });
      server.unref();
      resolve({ server, port: addr.port });
    });
  });
}

async function ensureProxyListening(expectedLifecycleGen: number): Promise<number> {
  assertLifecycleActive(expectedLifecycleGen);
  if (proxyPort !== null && proxyServer?.listening) return proxyPort;
  if (startPromise) {
    const port = await startPromise;
    assertLifecycleActive(expectedLifecycleGen);
    return port;
  }

  const pendingStart = (async () => {
    const bound = await listenOnLoopbackPort(0, expectedLifecycleGen);
    if (proxyLifecycleGeneration !== expectedLifecycleGen) {
      await closeHttpServer(bound.server);
      throw new Error('Codex responses proxy shut down');
    }
    proxyServer = bound.server;
    proxyPort = bound.port;
    return bound.port;
  })();

  startPromise = pendingStart;
  try {
    return await pendingStart;
  } finally {
    if (startPromise === pendingStart) {
      startPromise = null;
    }
  }
}

async function ensureExactPortListening(exactPort: number, expectedLifecycleGen: number): Promise<number> {
  assertLifecycleActive(expectedLifecycleGen);
  if (proxyServer?.listening && proxyPort === exactPort) return exactPort;
  const existingRecovery = recoveryServers.get(exactPort);
  if (existingRecovery?.listening) return exactPort;

  const existingStart = recoveryStartPromises.get(exactPort);
  if (existingStart) {
    const port = await existingStart;
    assertLifecycleActive(expectedLifecycleGen);
    return port;
  }

  // If no primary server exists yet (cold daemon boot before new sessions), bind primary proxyServer directly on exactPort.
  if (!proxyServer && !startPromise) {
    const pendingPrimary = (async () => {
      const bound = await listenOnLoopbackPort(exactPort, expectedLifecycleGen);
      if (proxyLifecycleGeneration !== expectedLifecycleGen) {
        await closeHttpServer(bound.server);
        throw new Error('Codex responses proxy shut down');
      }
      proxyServer = bound.server;
      proxyPort = bound.port;
      return bound.port;
    })();
    startPromise = pendingPrimary;
    recoveryStartPromises.set(exactPort, pendingPrimary);
    try {
      return await pendingPrimary;
    } finally {
      if (startPromise === pendingPrimary) startPromise = null;
      if (recoveryStartPromises.get(exactPort) === pendingPrimary) recoveryStartPromises.delete(exactPort);
    }
  }

  // Primary proxyServer is already listening on a different port: attach a dedicated exact-port recovery listener without falling back to port 0.
  const pendingRecovery = (async () => {
    const bound = await listenOnLoopbackPort(exactPort, expectedLifecycleGen);
    if (proxyLifecycleGeneration !== expectedLifecycleGen) {
      await closeHttpServer(bound.server);
      throw new Error('Codex responses proxy shut down');
    }
    recoveryServers.set(exactPort, bound.server);
    return bound.port;
  })();
  recoveryStartPromises.set(exactPort, pendingRecovery);
  try {
    return await pendingRecovery;
  } finally {
    if (recoveryStartPromises.get(exactPort) === pendingRecovery) recoveryStartPromises.delete(exactPort);
  }
}

function normalizeUpstream(upstream: CodexResponsesProxyUpstream): CodexResponsesProxyUpstream {
  return {
    baseUrl: upstream.baseUrl.trim(),
    ...(upstream.apiKey ? { apiKey: upstream.apiKey } : {}),
    ...(upstream.httpHeaders ? { httpHeaders: { ...upstream.httpHeaders } } : {}),
    ...(upstream.allowClientAuthPassthrough ? { allowClientAuthPassthrough: true } : {}),
  };
}

function addRouteWithId(
  routeId: string,
  port: number,
  upstream: CodexResponsesProxyUpstream,
  ownerToken?: string,
): RegisteredCodexResponsesProxyRoute {
  const normalizedUpstream = normalizeUpstream(upstream);
  routes.set(routeId, {
    routeId,
    boundPort: port,
    ...(ownerToken !== undefined ? { ownerToken } : {}),
    upstream: normalizedUpstream,
    wireState: new CodexResponsesWireState(),
  });
  return {
    routeId,
    proxyBaseUrl: `http://127.0.0.1:${port}/r/${routeId}`,
    upstreamKey: buildCodexProxyUpstreamKey(normalizedUpstream),
    ...(ownerToken !== undefined ? { ownerToken } : {}),
    unregister: () => {
      routes.delete(routeId);
    },
  };
}

function detachInMemorySessionRoute(
  sessionName: string,
  expectedOwnerToken?: string,
  expectedRouteId?: string,
  requireExactOwnerMatch = false,
): boolean {
  const existing = sessionRoutes.get(sessionName);
  if (existing) {
    if (expectedRouteId !== undefined && existing.routeId !== expectedRouteId) {
      const orphan = routes.get(expectedRouteId);
      if (orphan && ownersMatch(expectedOwnerToken, orphan.ownerToken, requireExactOwnerMatch)) {
        routes.delete(expectedRouteId);
      }
      return false;
    }
    if (!ownersMatch(expectedOwnerToken, existing.ownerToken, requireExactOwnerMatch)) {
      return false;
    }
    routes.delete(existing.routeId);
    sessionRoutes.delete(sessionName);
    return true;
  }
  if (expectedRouteId !== undefined) {
    const orphan = routes.get(expectedRouteId);
    if (orphan && ownersMatch(expectedOwnerToken, orphan.ownerToken, requireExactOwnerMatch)) {
      routes.delete(expectedRouteId);
      return true;
    }
  }
  return false;
}

function revokeSessionRouteCompletely(
  sessionName: string,
  expectedOwnerToken?: string,
  expectedRouteId?: string,
  requireExactOwnerMatch = false,
): void {
  detachInMemorySessionRoute(sessionName, expectedOwnerToken, expectedRouteId, requireExactOwnerMatch);
  deletePersistedSessionRoute(sessionName, expectedOwnerToken, expectedRouteId, requireExactOwnerMatch);
}

export async function registerCodexResponsesProxyRoute(
  upstream: CodexResponsesProxyUpstream,
): Promise<RegisteredCodexResponsesProxyRoute> {
  return await trackLifecycleOp(async (enteredLifecycleGen) => {
    const port = await ensureProxyListening(enteredLifecycleGen);
    assertLifecycleActive(enteredLifecycleGen);
    const routeId = randomBytes(16).toString('hex');
    return addRouteWithId(routeId, port, upstream);
  });
}

export async function registerSessionCodexProxyRoute(
  sessionName: string,
  upstream: CodexResponsesProxyUpstream,
  options: RegisterSessionProxyOptions = {},
): Promise<RegisteredCodexResponsesProxyRoute> {
  activeSessionRegisterCounts.set(sessionName, (activeSessionRegisterCounts.get(sessionName) ?? 0) + 1);
  try {
    return await trackLifecycleOp(async (enteredLifecycleGen) => {
      const enteredSeq = nextActionSeq();
      return await withSessionLock(sessionName, async () => {
        assertLifecycleActive(enteredLifecycleGen);
        const nextKey = buildCodexProxyUpstreamKey(upstream);
        const ownerToken = options.ownerToken;
        const existing = sessionRoutes.get(sessionName);
        if (
          existing
          && existing.upstreamKey === nextKey
          && existing.ownerToken === ownerToken
          && routes.has(existing.routeId)
        ) {
          const routeEntry = routes.get(existing.routeId)!;
          const listenerAlive = (proxyServer?.listening && proxyPort === routeEntry.boundPort)
            || Boolean(recoveryServers.get(routeEntry.boundPort)?.listening);
          if (listenerAlive) {
            if (options.persistForProcessRestart) {
              savePersistedSessionRoute(sessionName, {
                routeId: existing.routeId,
                port: routeEntry.boundPort,
                targetFingerprint: buildUpstreamTargetFingerprint(upstream.baseUrl),
                ...(ownerToken !== undefined ? { ownerToken } : {}),
                ...(options.ccPreset ? { ccPreset: options.ccPreset } : {}),
                ...(options.requestedModel ? { requestedModel: options.requestedModel } : {}),
                ...(options.ccSessionId ? { ccSessionId: options.ccSessionId } : {}),
                updatedAt: Date.now(),
              });
            }
            return existing;
          }
        }

        const port = await ensureProxyListening(enteredLifecycleGen);
        assertLifecycleActive(enteredLifecycleGen);
        if (wasSessionRegisterRevoked(sessionName, enteredSeq, ownerToken)) {
          throw new Error(`Session proxy registration superseded or revoked for ${sessionName}`);
        }

        const prev = sessionRoutes.get(sessionName);
        if (prev) {
          detachInMemorySessionRoute(sessionName, prev.ownerToken, prev.routeId, true);
          if (prev.persisted && !options.persistForProcessRestart) {
            deletePersistedSessionRoute(sessionName, prev.ownerToken, prev.routeId, true);
          }
        }

        const routeId = randomBytes(16).toString('hex');
        const registered = addRouteWithId(routeId, port, upstream, ownerToken);
        const wrapped: SessionProxyEntry = {
          ...registered,
          persisted: options.persistForProcessRestart === true,
          unregister: () => {
            detachInMemorySessionRoute(sessionName, ownerToken, registered.routeId, true);
            if (options.persistForProcessRestart) {
              deletePersistedSessionRoute(sessionName, ownerToken, registered.routeId, true);
            }
          },
        };
        sessionRoutes.set(sessionName, wrapped);
        if (options.persistForProcessRestart) {
          savePersistedSessionRoute(sessionName, {
            routeId,
            port,
            targetFingerprint: buildUpstreamTargetFingerprint(upstream.baseUrl),
            ...(ownerToken !== undefined ? { ownerToken } : {}),
            ...(options.ccPreset ? { ccPreset: options.ccPreset } : {}),
            ...(options.requestedModel ? { requestedModel: options.requestedModel } : {}),
            ...(options.ccSessionId ? { ccSessionId: options.ccSessionId } : {}),
            updatedAt: Date.now(),
          });
        }
        return wrapped;
      });
    });
  } finally {
    const nextRegCount = (activeSessionRegisterCounts.get(sessionName) ?? 1) - 1;
    if (nextRegCount <= 0) {
      activeSessionRegisterCounts.delete(sessionName);
    } else {
      activeSessionRegisterCounts.set(sessionName, nextRegCount);
    }
  }
}

export async function restorePersistedSessionCodexProxyRoute(
  options: RestoreSessionProxyOptions,
): Promise<RegisteredCodexResponsesProxyRoute | null> {
  const { sessionName, upstream, expectedOwnerToken, expectedRouteId } = options;
  return await trackLifecycleOp(async (enteredLifecycleGen) => {
    const enteredSeq = nextActionSeq();
    return await withSessionLock(sessionName, async () => {
      assertLifecycleActive(enteredLifecycleGen);
      if (isSessionCodexProxyLaunchActive(sessionName, { excludingOwnerToken: expectedOwnerToken })) {
        return null;
      }
      const state = readPersistedRoutesState();
      const persisted = state.sessions[sessionName];
      if (!persisted) return null;
      if (expectedRouteId !== undefined && persisted.routeId !== expectedRouteId) {
        return null;
      }
      if (persisted.ownerToken !== expectedOwnerToken) {
        return null;
      }

      const currentFingerprint = buildUpstreamTargetFingerprint(upstream.baseUrl);
      if (persisted.targetFingerprint !== currentFingerprint) {
        logger.warn(
          { session: sessionName, route: routeFingerprint(persisted.routeId) },
          'codex-responses-proxy refused cross-target restore for surviving process session',
        );
        revokeSessionRouteCompletely(sessionName, persisted.ownerToken, persisted.routeId, true);
        return null;
      }

      const existing = sessionRoutes.get(sessionName);
      const nextKey = buildCodexProxyUpstreamKey(upstream);
      if (
        existing
        && existing.routeId === persisted.routeId
        && existing.ownerToken === persisted.ownerToken
        && existing.upstreamKey === nextKey
        && routes.get(existing.routeId)?.boundPort === persisted.port
      ) {
        const listenerAlive = (proxyServer?.listening && proxyPort === persisted.port)
          || Boolean(recoveryServers.get(persisted.port)?.listening);
        if (listenerAlive) return existing;
      }

      try {
        await ensureExactPortListening(persisted.port, enteredLifecycleGen);
      } catch (err) {
        assertLifecycleActive(enteredLifecycleGen);
        logger.warn(
          { session: sessionName, port: persisted.port, route: routeFingerprint(persisted.routeId), err: sanitizeProxyErrorMessage(err) },
          'codex-responses-proxy could not bind exact recovery port; preserving recovery metadata for retry',
        );
        return null;
      }
      assertLifecycleActive(enteredLifecycleGen);
      if (wasSessionRegisterRevoked(sessionName, enteredSeq, persisted.ownerToken)) {
        return null;
      }
      if (isSessionCodexProxyLaunchActive(sessionName, { excludingOwnerToken: expectedOwnerToken })) {
        return null;
      }
      const latestPersisted = readPersistedRoutesState().sessions[sessionName];
      if (
        !latestPersisted
        || latestPersisted.routeId !== persisted.routeId
        || latestPersisted.ownerToken !== persisted.ownerToken
        || latestPersisted.targetFingerprint !== currentFingerprint
      ) {
        return null;
      }

      // In-place refresh: replace only the in-memory route entry while preserving persisted disk metadata
      // (and preserve existing wireState if the same routeId is being refreshed in memory for key/header rotation).
      const prevWireState = (existing?.routeId === persisted.routeId)
        ? routes.get(persisted.routeId)?.wireState
        : undefined;
      if (existing) {
        detachInMemorySessionRoute(sessionName, existing.ownerToken, existing.routeId, true);
      }

      const registered = addRouteWithId(persisted.routeId, persisted.port, upstream, persisted.ownerToken);
      if (prevWireState) {
        const liveEntry = routes.get(persisted.routeId);
        if (liveEntry) liveEntry.wireState = prevWireState;
      }
      const wrapped: SessionProxyEntry = {
        ...registered,
        persisted: true,
        unregister: () => {
          detachInMemorySessionRoute(sessionName, persisted.ownerToken, persisted.routeId, true);
          deletePersistedSessionRoute(sessionName, persisted.ownerToken, persisted.routeId, true);
        },
      };
      sessionRoutes.set(sessionName, wrapped);
      savePersistedSessionRoute(sessionName, {
        ...persisted,
        updatedAt: Date.now(),
      });
      return wrapped;
    });
  });
}

export function getPersistedSessionCodexProxyMeta(sessionName: string): PersistedSessionProxyEntry | undefined {
  return readPersistedRoutesState().sessions[sessionName];
}

export function capturePersistedCodexProxySnapshot(): Map<string, PersistedSessionProxyCandidate> {
  const state = readPersistedRoutesState();
  const snapshot = new Map<string, PersistedSessionProxyCandidate>();
  for (const [name, entry] of Object.entries(state.sessions)) {
    if (isSessionCodexProxyLaunchActive(name)) continue;
    snapshot.set(name, {
      routeId: entry.routeId,
      ...(entry.ownerToken !== undefined ? { ownerToken: entry.ownerToken } : {}),
    });
  }
  return snapshot;
}

export function reconcilePersistedCodexProxyRoutes(
  activeOwnerTokensBySession: ReadonlyMap<string, string | undefined>,
  options: ReconcilePersistedProxyOptions = {},
): void {
  const state = readPersistedRoutesState();
  const candidates = options.candidateRoutes;
  let changed = false;

  const processCandidate = (name: string, expectedRouteId: string, expectedOwnerToken: string | undefined): void => {
    const current = state.sessions[name];
    if (!current) return;
    if (current.routeId !== expectedRouteId || current.ownerToken !== expectedOwnerToken) {
      return;
    }
    if (isSessionCodexProxyLaunchActive(name) || (activeSessionRegisterCounts.get(name) ?? 0) > 0) {
      return;
    }
    const isActive = activeOwnerTokensBySession.has(name);
    const activeOwner = activeOwnerTokensBySession.get(name);
    if (isActive && activeOwner === current.ownerToken) {
      return;
    }
    detachInMemorySessionRoute(name, current.ownerToken, current.routeId, true);
    delete state.sessions[name];
    changed = true;
  };

  if (candidates) {
    for (const [name, candidate] of candidates) {
      processCandidate(name, candidate.routeId, candidate.ownerToken);
    }
  } else {
    for (const [name, entry] of Object.entries(state.sessions)) {
      processCandidate(name, entry.routeId, entry.ownerToken);
    }
  }
  if (changed) {
    writePersistedRoutesState(state);
  }
}

export function unregisterSessionCodexProxyRoute(
  sessionName: string,
  expectedOwnerOrOptions?: string | UnregisterSessionProxyOptions,
): void {
  const opts: UnregisterSessionProxyOptions = typeof expectedOwnerOrOptions === 'string'
    ? { expectedOwnerToken: expectedOwnerOrOptions, requireExactOwnerMatch: true }
    : (expectedOwnerOrOptions ?? {});
  const { expectedOwnerToken, expectedRouteId, requireExactOwnerMatch = false } = opts;

  if (expectedRouteId === undefined) {
    recordSessionRevocation(sessionName, expectedOwnerToken, requireExactOwnerMatch);
  }
  const existing = sessionRoutes.get(sessionName);
  if (existing) {
    if (expectedRouteId !== undefined && existing.routeId !== expectedRouteId) {
      deletePersistedSessionRoute(sessionName, expectedOwnerToken, expectedRouteId, requireExactOwnerMatch);
      return;
    }
    if (!ownersMatch(expectedOwnerToken, existing.ownerToken, requireExactOwnerMatch)) {
      return;
    }
    existing.unregister();
    sessionRoutes.delete(sessionName);
    return;
  }
  deletePersistedSessionRoute(sessionName, expectedOwnerToken, expectedRouteId, requireExactOwnerMatch);
}

export function getCodexResponsesProxyPort(): number | null {
  return proxyServer?.listening ? proxyPort : null;
}

export function getCodexResponsesProxyRouteCount(): number {
  return routes.size;
}

export function getCodexResponsesProxyConcurrencyTrackerCount(): number {
  return sessionRevocations.size + activeSessionOpCounts.size + activeSessionLaunches.size;
}

export async function shutdownCodexResponsesProxy(options: { clearPersisted?: boolean } = {}): Promise<void> {
  proxyLifecycleGeneration += 1;
  routes.clear();
  sessionRoutes.clear();
  if (options.clearPersisted) {
    try {
      rmSync(persistedRoutesFile(), { force: true });
    } catch {
      // ignore cleanup failures
    }
  }
  const server = proxyServer;
  proxyServer = null;
  proxyPort = null;
  startPromise = null;
  const extraServers = [...recoveryServers.values()];
  recoveryServers.clear();
  recoveryStartPromises.clear();

  await Promise.all([
    closeHttpServer(server),
    ...extraServers.map(closeHttpServer),
  ]);

  while (inFlightLifecycleOps.size > 0) {
    await Promise.allSettled([...inFlightLifecycleOps]);
  }
  sessionRevocations.clear();
  activeSessionOpCounts.clear();
  activeSessionRegisterCounts.clear();
  activeSessionLaunches.clear();
}
