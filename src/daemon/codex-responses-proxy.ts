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
}

interface InternalProxyRoute {
  routeId: string;
  upstream: CodexResponsesProxyUpstream;
  wireState: CodexResponsesWireState;
}

interface SessionProxyEntry extends RegisteredCodexResponsesProxyRoute {
  persisted: boolean;
}

interface PersistedSessionProxyEntry {
  routeId: string;
  ownerToken?: string;
  ccPreset?: string;
  requestedModel?: string;
  ccSessionId?: string;
  updatedAt: number;
}

interface PersistedProxyRoutesState {
  port?: number;
  sessions: Record<string, PersistedSessionProxyEntry>;
}

interface RevocationRecord {
  seq: number;
  ownerToken?: string;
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

let proxyServer: http.Server | null = null;
let proxyPort: number | null = null;
let startPromise: Promise<number> | null = null;
const routes = new Map<string, InternalProxyRoute>();
const sessionRoutes = new Map<string, SessionProxyEntry>();
const sessionLockTails = new Map<string, Promise<void>>();
let actionSeqCounter = 0;
const sessionRevocations = new Map<string, RevocationRecord[]>();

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

function persistedRoutesFile(): string {
  return join(resolveImcodesHome(), PERSISTED_ROUTES_FILENAME);
}

function readPersistedRoutesState(): PersistedProxyRoutesState {
  const filePath = persistedRoutesFile();
  try {
    if (!existsSync(filePath)) return { sessions: {} };
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedProxyRoutesState>;
    const port = typeof parsed?.port === 'number' && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535
      ? parsed.port
      : undefined;
    const rawSessions = parsed?.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)
      ? parsed.sessions
      : {};
    const sessions: Record<string, PersistedSessionProxyEntry> = {};
    for (const [name, entry] of Object.entries(rawSessions)) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.routeId !== 'string' || !/^[0-9a-f]{32}$/.test(entry.routeId)) continue;
      sessions[name] = {
        routeId: entry.routeId,
        ...(typeof entry.ownerToken === 'string' && entry.ownerToken ? { ownerToken: entry.ownerToken } : {}),
        ...(typeof entry.ccPreset === 'string' && entry.ccPreset ? { ccPreset: entry.ccPreset } : {}),
        ...(typeof entry.requestedModel === 'string' && entry.requestedModel ? { requestedModel: entry.requestedModel } : {}),
        ...(typeof entry.ccSessionId === 'string' && entry.ccSessionId ? { ccSessionId: entry.ccSessionId } : {}),
        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now(),
      };
    }
    return { ...(port !== undefined ? { port } : {}), sessions };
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
  port: number,
  entry: PersistedSessionProxyEntry,
): void {
  const state = readPersistedRoutesState();
  state.port = port;
  state.sessions[sessionName] = entry;
  writePersistedRoutesState(state);
}

function deletePersistedSessionRoute(
  sessionName: string,
  expectedOwnerToken?: string,
  expectedRouteId?: string,
): void {
  const state = readPersistedRoutesState();
  const existing = state.sessions[sessionName];
  if (!existing) return;
  if (expectedRouteId !== undefined && existing.routeId !== expectedRouteId) {
    return;
  }
  if (expectedOwnerToken !== undefined && existing.ownerToken !== undefined && existing.ownerToken !== expectedOwnerToken) {
    return;
  }
  delete state.sessions[sessionName];
  writePersistedRoutesState(state);
}

async function withSessionLock<T>(sessionName: string, fn: () => Promise<T>): Promise<T> {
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
  }
}

function recordSessionRevocation(sessionName: string, ownerToken?: string): void {
  const seq = nextActionSeq();
  const list = sessionRevocations.get(sessionName) ?? [];
  list.push({ seq, ...(ownerToken !== undefined ? { ownerToken } : {}) });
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

function buildUpstreamHeaders(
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

  for (const [key, rawValue] of Object.entries(incoming)) {
    if (rawValue === undefined) continue;
    if (HOP_BY_HOP_REQUEST_HEADERS.has(key.toLowerCase())) continue;
    const value = Array.isArray(rawValue) ? rawValue.join(', ') : rawValue;
    setHeaderCaseInsensitive(key, value);
  }

  if (upstream.httpHeaders) {
    for (const [key, value] of Object.entries(upstream.httpHeaders)) {
      if (HOP_BY_HOP_REQUEST_HEADERS.has(key.toLowerCase())) continue;
      setHeaderCaseInsensitive(key, value);
    }
  }

  if (upstream.apiKey) {
    const hasAuth = Object.keys(out).some((k) => k.toLowerCase() === 'authorization');
    if (!hasAuth) {
      out['authorization'] = `Bearer ${upstream.apiKey}`;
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

async function handleProxyRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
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
  if (!route) {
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

async function listenOnLoopbackPort(portToBind: number): Promise<{ server: http.Server; port: number }> {
  return await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      void handleProxyRequest(req, res).catch((err) => {
        logger.warn({ err: sanitizeProxyErrorMessage(err) }, 'codex-responses-proxy unhandled request error');
        writeJsonError(res, 500, 'Internal proxy error');
      });
    });

    const onError = (err: Error): void => {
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
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('codex-responses-proxy failed to bind loopback port'));
        return;
      }
      server.on('error', (runtimeErr) => {
        logger.warn({ err: sanitizeProxyErrorMessage(runtimeErr) }, 'codex-responses-proxy server error');
      });
      server.unref();
      resolve({ server, port: addr.port });
    });
  });
}

async function ensureProxyListening(preferredPort?: number): Promise<number> {
  if (proxyPort !== null && proxyServer?.listening) return proxyPort;
  if (startPromise) return startPromise;

  const candidatePort = preferredPort
    ?? (() => {
      const persisted = readPersistedRoutesState();
      return Object.keys(persisted.sessions).length > 0 ? persisted.port : undefined;
    })();

  startPromise = (async () => {
    let bound: { server: http.Server; port: number };
    if (candidatePort !== undefined && candidatePort > 0) {
      try {
        bound = await listenOnLoopbackPort(candidatePort);
      } catch {
        bound = await listenOnLoopbackPort(0);
      }
    } else {
      bound = await listenOnLoopbackPort(0);
    }
    proxyServer = bound.server;
    proxyPort = bound.port;
    return bound.port;
  })();

  try {
    return await startPromise;
  } catch (err) {
    startPromise = null;
    throw err;
  }
}

function normalizeUpstream(upstream: CodexResponsesProxyUpstream): CodexResponsesProxyUpstream {
  return {
    baseUrl: upstream.baseUrl.trim(),
    ...(upstream.apiKey ? { apiKey: upstream.apiKey } : {}),
    ...(upstream.httpHeaders ? { httpHeaders: { ...upstream.httpHeaders } } : {}),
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

export async function registerCodexResponsesProxyRoute(
  upstream: CodexResponsesProxyUpstream,
): Promise<RegisteredCodexResponsesProxyRoute> {
  const port = await ensureProxyListening();
  const routeId = randomBytes(16).toString('hex');
  return addRouteWithId(routeId, port, upstream);
}

export async function registerSessionCodexProxyRoute(
  sessionName: string,
  upstream: CodexResponsesProxyUpstream,
  options: RegisterSessionProxyOptions = {},
): Promise<RegisteredCodexResponsesProxyRoute> {
  const enteredSeq = nextActionSeq();
  return await withSessionLock(sessionName, async () => {
    const nextKey = buildCodexProxyUpstreamKey(upstream);
    const ownerToken = options.ownerToken;
    const existing = sessionRoutes.get(sessionName);
    if (
      existing
      && existing.upstreamKey === nextKey
      && existing.ownerToken === ownerToken
      && routes.has(existing.routeId)
      && proxyServer?.listening
    ) {
      if (options.persistForProcessRestart && proxyPort !== null) {
        savePersistedSessionRoute(sessionName, proxyPort, {
          routeId: existing.routeId,
          ...(ownerToken !== undefined ? { ownerToken } : {}),
          ...(options.ccPreset ? { ccPreset: options.ccPreset } : {}),
          ...(options.requestedModel ? { requestedModel: options.requestedModel } : {}),
          ...(options.ccSessionId ? { ccSessionId: options.ccSessionId } : {}),
          updatedAt: Date.now(),
        });
      }
      return existing;
    }

    const port = await ensureProxyListening();
    if (wasSessionRegisterRevoked(sessionName, enteredSeq, ownerToken)) {
      throw new Error(`Session proxy registration superseded or revoked for ${sessionName}`);
    }

    const prev = sessionRoutes.get(sessionName);
    if (prev) {
      prev.unregister();
      sessionRoutes.delete(sessionName);
      if (prev.persisted && !options.persistForProcessRestart) {
        deletePersistedSessionRoute(sessionName, prev.ownerToken);
      }
    }

    const routeId = randomBytes(16).toString('hex');
    const registered = addRouteWithId(routeId, port, upstream, ownerToken);
    const wrapped: SessionProxyEntry = {
      ...registered,
      persisted: options.persistForProcessRestart === true,
      unregister: () => {
        registered.unregister();
        const current = sessionRoutes.get(sessionName);
        if (current?.routeId === registered.routeId) {
          sessionRoutes.delete(sessionName);
        }
        if (options.persistForProcessRestart) {
          deletePersistedSessionRoute(sessionName, ownerToken, registered.routeId);
        }
      },
    };
    sessionRoutes.set(sessionName, wrapped);
    if (options.persistForProcessRestart) {
      savePersistedSessionRoute(sessionName, port, {
        routeId,
        ...(ownerToken !== undefined ? { ownerToken } : {}),
        ...(options.ccPreset ? { ccPreset: options.ccPreset } : {}),
        ...(options.requestedModel ? { requestedModel: options.requestedModel } : {}),
        ...(options.ccSessionId ? { ccSessionId: options.ccSessionId } : {}),
        updatedAt: Date.now(),
      });
    }
    return wrapped;
  });
}

export async function restorePersistedSessionCodexProxyRoute(
  options: RestoreSessionProxyOptions,
): Promise<RegisteredCodexResponsesProxyRoute | null> {
  const { sessionName, upstream, expectedOwnerToken } = options;
  const enteredSeq = nextActionSeq();
  return await withSessionLock(sessionName, async () => {
    const state = readPersistedRoutesState();
    const persisted = state.sessions[sessionName];
    if (!persisted) return null;
    if (
      expectedOwnerToken !== undefined
      && persisted.ownerToken !== undefined
      && persisted.ownerToken !== expectedOwnerToken
    ) {
      deletePersistedSessionRoute(sessionName);
      return null;
    }
    const existing = sessionRoutes.get(sessionName);
    const nextKey = buildCodexProxyUpstreamKey(upstream);
    if (
      existing
      && existing.routeId === persisted.routeId
      && existing.upstreamKey === nextKey
      && routes.has(existing.routeId)
      && proxyServer?.listening
    ) {
      return existing;
    }

    const port = await ensureProxyListening(state.port);
    if (wasSessionRegisterRevoked(sessionName, enteredSeq, persisted.ownerToken)) {
      return null;
    }

    if (existing) {
      existing.unregister();
      sessionRoutes.delete(sessionName);
    }

    const registered = addRouteWithId(persisted.routeId, port, upstream, persisted.ownerToken);
    const wrapped: SessionProxyEntry = {
      ...registered,
      persisted: true,
      unregister: () => {
        registered.unregister();
        const current = sessionRoutes.get(sessionName);
        if (current?.routeId === persisted.routeId) {
          sessionRoutes.delete(sessionName);
        }
        deletePersistedSessionRoute(sessionName, persisted.ownerToken, persisted.routeId);
      },
    };
    sessionRoutes.set(sessionName, wrapped);
    if (state.port !== port) {
      savePersistedSessionRoute(sessionName, port, {
        ...persisted,
        updatedAt: Date.now(),
      });
    }
    return wrapped;
  });
}

export function getPersistedSessionCodexProxyMeta(sessionName: string): PersistedSessionProxyEntry | undefined {
  return readPersistedRoutesState().sessions[sessionName];
}

export function reconcilePersistedCodexProxyRoutes(
  activeOwnerTokensBySession: ReadonlyMap<string, string | undefined>,
): void {
  const state = readPersistedRoutesState();
  let changed = false;
  for (const [name, entry] of Object.entries(state.sessions)) {
    if (!activeOwnerTokensBySession.has(name)) {
      delete state.sessions[name];
      changed = true;
      continue;
    }
    const activeOwner = activeOwnerTokensBySession.get(name);
    if (activeOwner !== undefined && entry.ownerToken !== undefined && entry.ownerToken !== activeOwner) {
      delete state.sessions[name];
      changed = true;
    }
  }
  if (changed) {
    writePersistedRoutesState(state);
  }
}

export function unregisterSessionCodexProxyRoute(sessionName: string, expectedOwnerToken?: string): void {
  recordSessionRevocation(sessionName, expectedOwnerToken);
  const existing = sessionRoutes.get(sessionName);
  if (existing) {
    if (
      expectedOwnerToken !== undefined
      && existing.ownerToken !== undefined
      && existing.ownerToken !== expectedOwnerToken
    ) {
      return;
    }
    existing.unregister();
    sessionRoutes.delete(sessionName);
    return;
  }
  deletePersistedSessionRoute(sessionName, expectedOwnerToken);
}

export function getCodexResponsesProxyPort(): number | null {
  return proxyServer?.listening ? proxyPort : null;
}

export function getCodexResponsesProxyRouteCount(): number {
  return routes.size;
}

export async function shutdownCodexResponsesProxy(options: { clearPersisted?: boolean } = {}): Promise<void> {
  routes.clear();
  sessionRoutes.clear();
  sessionRevocations.clear();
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
  if (!server) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}
