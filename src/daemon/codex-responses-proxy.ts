import { randomBytes } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import {
  normalizeCcPresetCodexSupportsSearchTool,
  normalizeCcPresetCodexToolMode,
} from '../../shared/cc-presets.js';
import logger from '../util/logger.js';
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
  unregister: () => void;
}

interface InternalProxyRoute {
  routeId: string;
  upstream: CodexResponsesProxyUpstream;
  wireState: CodexResponsesWireState;
}

const ROUTE_PATH_RE = /^\/r\/([0-9a-f]{32})(\/.*)?$/;
const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;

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
const sessionRoutes = new Map<string, { routeId: string; upstreamKey: string; proxyBaseUrl: string; unregister: () => void }>();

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
  if (incomingSearch) {
    const incomingParams = new URLSearchParams(incomingSearch.startsWith('?') ? incomingSearch.slice(1) : incomingSearch);
    for (const [key, value] of incomingParams.entries()) {
      parsed.searchParams.set(key, value);
    }
  }
  return parsed.toString();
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
    const upstreamRes = await fetch(targetUrl, {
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
    const message = err instanceof Error ? err.message : String(err);
    logger.warn({ err: message, routeId }, 'codex-responses-proxy upstream request failed');
    if (!res.headersSent) {
      writeJsonError(res, 502, `Upstream request failed: ${message}`);
    } else if (!res.writableEnded) {
      res.destroy();
    }
  } finally {
    res.off('close', onResponseClose);
  }
}

async function ensureProxyListening(): Promise<number> {
  if (proxyPort !== null && proxyServer?.listening) return proxyPort;
  if (startPromise) return startPromise;

  startPromise = new Promise<number>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      void handleProxyRequest(req, res).catch((err) => {
        logger.warn({ err }, 'codex-responses-proxy unhandled request error');
        writeJsonError(res, 500, 'Internal proxy error');
      });
    });

    server.once('error', (err) => {
      if (proxyServer === server) {
        proxyServer = null;
        proxyPort = null;
      }
      startPromise = null;
      reject(err);
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        startPromise = null;
        reject(new Error('codex-responses-proxy failed to bind ephemeral loopback port'));
        return;
      }
      server.unref();
      proxyServer = server;
      proxyPort = addr.port;
      resolve(addr.port);
    });
  });

  try {
    return await startPromise;
  } catch (err) {
    startPromise = null;
    throw err;
  }
}

export async function registerCodexResponsesProxyRoute(
  upstream: CodexResponsesProxyUpstream,
): Promise<RegisteredCodexResponsesProxyRoute> {
  const port = await ensureProxyListening();
  const routeId = randomBytes(16).toString('hex');
  const normalizedUpstream: CodexResponsesProxyUpstream = {
    baseUrl: upstream.baseUrl.trim(),
    ...(upstream.apiKey ? { apiKey: upstream.apiKey } : {}),
    ...(upstream.httpHeaders ? { httpHeaders: { ...upstream.httpHeaders } } : {}),
  };
  routes.set(routeId, {
    routeId,
    upstream: normalizedUpstream,
    wireState: new CodexResponsesWireState(),
  });
  const proxyBaseUrl = `http://127.0.0.1:${port}/r/${routeId}`;
  return {
    routeId,
    proxyBaseUrl,
    upstreamKey: buildCodexProxyUpstreamKey(normalizedUpstream),
    unregister: () => {
      routes.delete(routeId);
    },
  };
}

export async function registerSessionCodexProxyRoute(
  sessionName: string,
  upstream: CodexResponsesProxyUpstream,
): Promise<RegisteredCodexResponsesProxyRoute> {
  const nextKey = buildCodexProxyUpstreamKey(upstream);
  const existing = sessionRoutes.get(sessionName);
  if (existing && existing.upstreamKey === nextKey && routes.has(existing.routeId) && proxyServer?.listening) {
    return existing;
  }
  if (existing) {
    existing.unregister();
    sessionRoutes.delete(sessionName);
  }
  const registered = await registerCodexResponsesProxyRoute(upstream);
  const wrapped: RegisteredCodexResponsesProxyRoute = {
    ...registered,
    unregister: () => {
      registered.unregister();
      const current = sessionRoutes.get(sessionName);
      if (current?.routeId === registered.routeId) {
        sessionRoutes.delete(sessionName);
      }
    },
  };
  sessionRoutes.set(sessionName, wrapped);
  return wrapped;
}

export function unregisterSessionCodexProxyRoute(sessionName: string): void {
  const existing = sessionRoutes.get(sessionName);
  if (!existing) return;
  existing.unregister();
  sessionRoutes.delete(sessionName);
}

export function getCodexResponsesProxyPort(): number | null {
  return proxyServer?.listening ? proxyPort : null;
}

export function getCodexResponsesProxyRouteCount(): number {
  return routes.size;
}

export async function shutdownCodexResponsesProxy(): Promise<void> {
  routes.clear();
  sessionRoutes.clear();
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
