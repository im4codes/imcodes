import { randomBytes } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { AnyMessage, Stream } from '@agentclientprotocol/sdk/unstable';
import { stripAnsi } from '../../daemon/terminal-parser.js';
import { killProcessTree } from '../../util/kill-process-tree.js';
import { gateChildStream } from '../../util/event-loop-backpressure.js';
import logger from '../../util/logger.js';
import { spawnWithLinuxOomProtection } from '../../util/linux-oom-score.js';
import { prepareSpawnCommand, type ResolvedExecutable } from '../transport-paths.js';

export const CODEBUDDY_GATEWAY_AUTH_ENV = 'CODEBUDDY_GATEWAY_AUTH';
export const CODEBUDDY_GATEWAY_PASSWORD_ENV = 'CODEBUDDY_GATEWAY_PASSWORD';
export const CODEBUDDY_ACP_MAX_CONNECTIONS_ENV = 'CODEBUDDY_ACP_MAX_CONNECTIONS';
export const CODEBUDDY_ACP_TOKEN_TTL_MS_ENV = 'CODEBUDDY_ACP_TOKEN_TTL_MS';

export const CODEBUDDY_ACP_API_PATH = '/api/v1/acp';
export const CODEBUDDY_ACP_CONNECT_PATH = '/api/v1/acp/connect';
export const CODEBUDDY_REQUEST_HEADER = 'x-codebuddy-request';
export const CODEBUDDY_WEB_UI_HEADER = 'x-codebuddy-web-ui';
export const CODEBUDDY_CONNECTION_ID_HEADER = 'acp-connection-id';
export const CODEBUDDY_SESSION_TOKEN_HEADER = 'acp-session-token';

export const CODEBUDDY_STREAMABLE_HTTP_ARGS = [
  '--serve',
  '--acp',
  '--acp-transport',
  'streamable-http',
  '--host',
  '127.0.0.1',
  '--port',
  '0',
  '--auth',
  'password',
] as const;

export const CODEBUDDY_DEFAULT_MAX_CONNECTIONS = '64';
export const CODEBUDDY_DEFAULT_TOKEN_TTL_MS = '86400000';

const DEFAULT_START_TIMEOUT_MS = 20_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_DELETE_TIMEOUT_MS = 2_000;
const STDERR_TAIL_MAX_CHARS = 8_192;
const STDOUT_SCAN_MAX_CHARS = 8_192;

const ENDPOINT_RE = /Endpoint\s+(http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+)\b/;
const UNSUPPORTED_CLI_FLAG_RE =
  /unknown\s+(?:option|flag|argument)|unrecognized\s+(?:option|flag|argument)|invalid\s+value\b[^\n]*(?:acp-transport|streamable-http)|option\s+['"]?--(?:serve|acp-transport|host|port|auth)['"]?\s+(?:not\s+found|is\s+unknown|unsupported)|streamable-http[^\n]*(?:unsupported|not\s+supported)/i;

export class StreamableHttpUnsupportedError extends Error {
  readonly code = 'STREAMABLE_HTTP_UNSUPPORTED';
  constructor(message: string) {
    super(message);
    this.name = 'StreamableHttpUnsupportedError';
  }
}

export class StreamableHttpTransportError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly recoverable: boolean;

  constructor(
    message: string,
    opts?: { status?: number; code?: string; recoverable?: boolean },
  ) {
    super(message);
    this.name = 'StreamableHttpTransportError';
    this.status = opts?.status;
    this.code = opts?.code;
    this.recoverable = opts?.recoverable ?? true;
  }
}

export interface StreamableHttpSessionStream {
  readonly connectionId: string;
  readonly stream: Stream;
  readonly child: ChildProcessWithoutNullStreams | null;
  readonly serverToken: object;
  close(): Promise<void>;
  onServerExit(cb: (err: Error) => void): () => void;
}

export interface CodeBuddyStreamableHttpServerOptions {
  resolveExecutable: () => ResolvedExecutable;
  resolveEnv: () => Record<string, string | undefined>;
  resolveCwd?: () => string | undefined;
  platform?: NodeJS.Platform;
  startTimeoutMs?: number;
  connectTimeoutMs?: number;
  deleteTimeoutMs?: number;
  maxConnections?: string;
  tokenTtlMs?: string;
  fetchImpl?: typeof fetch;
  loggerProvider?: string;
  loggerDisplayName?: string;
}

export function applyCaseInsensitiveEnvEntries(
  base: Record<string, string | undefined>,
  entries: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...base };
  if (platform === 'win32') {
    const uppers = new Set(Object.keys(entries).map((k) => k.toUpperCase()));
    for (const key of Object.keys(out)) {
      if (uppers.has(key.toUpperCase())) {
        delete out[key];
      }
    }
  }
  for (const [key, value] of Object.entries(entries)) {
    out[key] = value;
  }
  return out;
}

export function redactStreamableHttpSecrets(
  text: string,
  secrets: Iterable<string>,
): string {
  if (!text) return '';
  let out = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  for (const secret of secrets) {
    if (secret && secret.length >= 4 && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

export function parseStreamableHttpEndpoint(raw: string): string | null {
  if (!raw) return null;
  const cleaned = stripAnsi(raw).replace(/\r\n/g, '\n');
  const match = ENDPOINT_RE.exec(cleaned);
  if (!match?.[1]) return null;
  try {
    const url = new URL(match[1]);
    if (url.protocol !== 'http:') return null;
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.hostname !== '[::1]') {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function isStreamableHttpUnsupportedOutput(raw: string): boolean {
  if (!raw) return false;
  return UNSUPPORTED_CLI_FLAG_RE.test(stripAnsi(raw));
}

export interface SseEventParser {
  push(chunk: Uint8Array | string): void;
  end(): void;
}

/**
 * Incremental UTF-8 SSE parser handling split multi-byte characters across TCP
 * chunks, both `\r\n` and `\n` delimiters (including `\r` / `\n` split across
 * chunk boundaries), multi-line `data:` payloads, and comment lines (`:ok`).
 */
function createLineSplitter(onLine: (line: string) => void): {
  pushText(text: string): void;
  flush(): void;
} {
  let lineBuffer = '';
  let sawTrailingCr = false;

  return {
    pushText(text: string) {
      if (!text) return;
      let normalized = text;
      if (sawTrailingCr) {
        sawTrailingCr = false;
        if (normalized.startsWith('\n')) {
          normalized = normalized.slice(1);
        }
      }
      if (normalized.endsWith('\r')) {
        sawTrailingCr = true;
        normalized = normalized.slice(0, -1);
        lineBuffer += normalized;
        const lines = lineBuffer.split(/\r\n|\n|\r/);
        lineBuffer = '';
        for (const line of lines) {
          onLine(line);
        }
        return;
      }
      lineBuffer += normalized;
      const parts = lineBuffer.split(/\r\n|\n|\r/);
      lineBuffer = parts.pop() ?? '';
      for (const line of parts) {
        onLine(line);
      }
    },
    flush() {
      if (lineBuffer.length > 0) {
        onLine(lineBuffer);
        lineBuffer = '';
      }
      sawTrailingCr = false;
    },
  };
}

export function createSseEventParser(
  onMessage: (data: string) => void,
): SseEventParser {
  const decoder = new StringDecoder('utf8');
  let dataLines: string[] = [];

  const processLine = (line: string): void => {
    if (line.length === 0) {
      if (dataLines.length > 0) {
        const payload = dataLines.join('\n');
        dataLines = [];
        if (payload && payload !== '[DONE]') {
          onMessage(payload);
        }
      }
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      let value = line.slice(5);
      if (value.startsWith(' ')) value = value.slice(1);
      dataLines.push(value);
    }
  };

  const splitter = createLineSplitter(processLine);

  return {
    push(chunk) {
      const text = typeof chunk === 'string'
        ? chunk
        : decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      splitter.pushText(text);
    },
    end() {
      const flushed = decoder.end();
      if (flushed) splitter.pushText(flushed);
      splitter.flush();
      processLine('');
    },
  };
}

function isJsonRpcRequest(message: unknown): message is { id: string | number; method: string } {
  if (!message || typeof message !== 'object') return false;
  const candidate = message as { id?: unknown; method?: unknown };
  return (
    (typeof candidate.id === 'string' || typeof candidate.id === 'number')
    && typeof candidate.method === 'string'
  );
}

function isJsonRpcReply(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const candidate = message as { id?: unknown; method?: unknown };
  return (
    (typeof candidate.id === 'string' || typeof candidate.id === 'number')
    && typeof candidate.method !== 'string'
  );
}

function isJsonRpcCancelNotification(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const candidate = message as { id?: unknown; method?: unknown };
  return candidate.method === 'session/cancel' && candidate.id === undefined;
}

function isJsonRpcResponseForId(message: unknown, targetId: string | number): boolean {
  if (!message || typeof message !== 'object') return false;
  const candidate = message as { id?: unknown; method?: unknown };
  return candidate.id === targetId && !('method' in candidate);
}

function makeJsonRpcErrorResponse(
  id: string | number,
  code: number,
  message: string,
): AnyMessage {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message },
  } as unknown as AnyMessage;
}

function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const externalSignal = init.signal;
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort(new StreamableHttpTransportError(`HTTP request timed out after ${timeoutMs}ms`, {
      code: 'TIMEOUT',
      recoverable: true,
    }));
  }, timeoutMs);
  timer.unref?.();
  return fetchImpl(url, { ...init, signal: controller.signal }).finally(() => {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  });
}

async function consumeSseBody(
  body: ReadableStream<Uint8Array>,
  onJson: (message: AnyMessage) => void,
  onParseError: (err: unknown) => void,
  onReader?: (reader: ReadableStreamDefaultReader<Uint8Array> | null) => void,
): Promise<void> {
  const reader = body.getReader();
  onReader?.(reader);
  const parser = createSseEventParser((data) => {
    try {
      const parsed = JSON.parse(data) as AnyMessage;
      if (parsed && typeof parsed === 'object') {
        onJson(parsed);
      }
    } catch (err) {
      onParseError(err);
    }
  });
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        parser.push(value);
      }
    }
    parser.end();
  } finally {
    onReader?.(null);
    try { reader.releaseLock(); } catch { /* noop */ }
  }
}

export class CodeBuddyStreamableHttpServer {
  private readonly options: CodeBuddyStreamableHttpServerOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly platform: NodeJS.Platform;
  private readonly loggerProvider: string;
  private readonly loggerDisplayName: string;

  private child: ChildProcessWithoutNullStreams | null = null;
  private endpoint: string | null = null;
  private password: string | null = null;
  private serverToken: object = {};
  private startPromise: Promise<void> | null = null;
  private disposePromise: Promise<void> | null = null;
  private disposed = false;
  private dead = false;
  private stderrTail = '';
  private stderrTruncated = false;
  private readonly knownSecrets = new Set<string>();
  private readonly openSessions = new Set<{
    handle: StreamableHttpSessionStream;
    notifyServerExit: (err: Error) => void;
    forceClose: () => Promise<void>;
  }>();

  constructor(options: CodeBuddyStreamableHttpServerOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.platform = options.platform ?? process.platform;
    this.loggerProvider = options.loggerProvider ?? 'codebuddy';
    this.loggerDisplayName = options.loggerDisplayName ?? 'CodeBuddy';
  }

  isAlive(): boolean {
    return Boolean(
      this.child
      && this.endpoint
      && !this.disposed
      && !this.dead
      && !this.child.killed
      && this.child.exitCode === null,
    );
  }

  getChild(): ChildProcessWithoutNullStreams | null {
    return this.isAlive() ? this.child : null;
  }

  getEndpoint(): string | null {
    return this.isAlive() ? this.endpoint : null;
  }

  getServerToken(): object {
    return this.serverToken;
  }

  getStderrTail(): { tail: string; truncated: boolean } {
    return {
      tail: redactStreamableHttpSecrets(this.stderrTail, this.knownSecrets),
      truncated: this.stderrTruncated,
    };
  }

  private redact(text: string): string {
    return redactStreamableHttpSecrets(text, this.knownSecrets);
  }

  private appendStderr(chunk: string): void {
    const safe = this.redact(chunk);
    if (!safe) return;
    if (safe.length >= STDERR_TAIL_MAX_CHARS) {
      this.stderrTruncated = true;
      this.stderrTail = safe.slice(-STDERR_TAIL_MAX_CHARS);
      return;
    }
    const combined = `${this.stderrTail}${safe}`;
    if (combined.length > STDERR_TAIL_MAX_CHARS) {
      this.stderrTruncated = true;
      this.stderrTail = combined.slice(-STDERR_TAIL_MAX_CHARS);
    } else {
      this.stderrTail = combined;
    }
  }

  async start(): Promise<void> {
    if (this.isAlive()) return;
    if (this.startPromise) {
      await this.startPromise;
      return;
    }
    this.disposed = false;
    this.disposePromise = null;
    this.dead = false;
    const run = this.doStart().finally(() => {
      if (this.startPromise === run) {
        this.startPromise = null;
      }
    });
    this.startPromise = run;
    await run;
  }

  private async doStart(): Promise<void> {
    const resolved = this.options.resolveExecutable();
    const cwd = this.options.resolveCwd?.();
    const password = randomBytes(32).toString('base64url');
    this.password = password;
    this.knownSecrets.clear();
    this.knownSecrets.add(password);
    this.stderrTail = '';
    this.stderrTruncated = false;
    this.endpoint = null;
    this.serverToken = {};

    const gatewayEnv = applyCaseInsensitiveEnvEntries(
      this.options.resolveEnv(),
      {
        [CODEBUDDY_GATEWAY_AUTH_ENV]: 'password',
        [CODEBUDDY_GATEWAY_PASSWORD_ENV]: password,
        [CODEBUDDY_ACP_MAX_CONNECTIONS_ENV]: this.options.maxConnections ?? CODEBUDDY_DEFAULT_MAX_CONNECTIONS,
        [CODEBUDDY_ACP_TOKEN_TTL_MS_ENV]: this.options.tokenTtlMs ?? CODEBUDDY_DEFAULT_TOKEN_TTL_MS,
      },
      this.platform,
    );
    if (cwd) {
      gatewayEnv.PWD = cwd;
    }

    const prepared = prepareSpawnCommand(resolved, [...CODEBUDDY_STREAMABLE_HTTP_ARGS], gatewayEnv);
    const child = spawnWithLinuxOomProtection(prepared.command, prepared.args, {
      detached: this.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(cwd ? { cwd } : {}),
      env: gatewayEnv,
      shell: false,
      ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    this.child = child;
    const serverToken = this.serverToken;

    const startTimeoutMs = this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdoutScan = '';
    let settled = false;
    let resolveReady!: (endpoint: string) => void;
    let rejectReady!: (err: Error) => void;

    const readyPromise = new Promise<string>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectReady(new StreamableHttpTransportError(
        `${this.loggerDisplayName} streamable-http ACP server did not emit endpoint within ${startTimeoutMs}ms`,
        { code: 'TIMEOUT', recoverable: true },
      ));
    }, startTimeoutMs);
    timeout.unref?.();

    const failAllOpenSessions = (err: Error): void => {
      const entries = [...this.openSessions];
      this.openSessions.clear();
      for (const entry of entries) {
        entry.notifyServerExit(err);
      }
    };

    const tryResolveEndpointLine = (line: string): void => {
      if (settled) return;
      const endpoint = parseStreamableHttpEndpoint(line);
      if (endpoint) {
        settled = true;
        clearTimeout(timeout);
        resolveReady(endpoint);
      }
    };
    const stdoutLineSplitter = createLineSplitter((line) => {
      tryResolveEndpointLine(line);
    });

    const handleStdoutChunk = (chunk: Buffer | string): void => {
      const decoded = typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
      if (!decoded) return;
      const safe = this.redact(decoded);
      stdoutScan = `${stdoutScan}${safe}`.slice(-STDOUT_SCAN_MAX_CHARS);
      // Parse complete newline-terminated lines only so a TCP/pipe chunk split
      // mid-port (e.g. "Endpoint http://127.0.0.1:43" + "210\r\n") can never
      // lock onto a truncated port number.
      stdoutLineSplitter.pushText(safe);
    };

    const handleStderrChunk = (chunk: Buffer | string): void => {
      const decoded = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      if (!decoded) return;
      this.appendStderr(decoded);
      logger.debug(
        { provider: this.loggerProvider, stderrBytes: Buffer.byteLength(chunk) },
        `${this.loggerDisplayName} streamable-http ACP stderr`,
      );
    };

    let stdoutEnded!: () => void;
    let stderrEnded!: () => void;
    const stdoutClosed = new Promise<void>((resolve) => { stdoutEnded = resolve; });
    const stderrClosed = new Promise<void>((resolve) => { stderrEnded = resolve; });

    gateChildStream(child.stdout).on('data', handleStdoutChunk);
    child.stdout.once('end', () => {
      const flushed = stdoutDecoder.end();
      if (flushed) handleStdoutChunk(flushed);
      stdoutLineSplitter.flush();
      stdoutEnded();
    });
    child.stdout.once('close', stdoutEnded);
    gateChildStream(child.stderr).on('data', handleStderrChunk);
    child.stderr.once('end', () => {
      const flushed = stderrDecoder.end();
      if (flushed) handleStderrChunk(flushed);
      stderrEnded();
    });
    child.stderr.once('close', stderrEnded);

    const handleProcessGone = (exitErr: Error, waitForStreams: boolean): void => {
      clearTimeout(timeout);
      const isCurrent = this.child === child && this.serverToken === serverToken;
      const finalizeReject = () => {
        if (settled) return;
        settled = true;
        const combined = `${stdoutScan}\n${this.stderrTail}`;
        if (isStreamableHttpUnsupportedOutput(combined)) {
          rejectReady(new StreamableHttpUnsupportedError(
            `${this.loggerDisplayName} CLI does not support --serve --acp --acp-transport streamable-http`,
          ));
        } else {
          rejectReady(new StreamableHttpTransportError(this.redact(exitErr.message), {
            code: (exitErr as NodeJS.ErrnoException).code ?? 'EXIT_BEFORE_READY',
            recoverable: true,
          }));
        }
      };
      if (!settled) {
        if (waitForStreams) {
          // Wait briefly for buffered stdout/stderr chunks to flush before
          // classifying unknown-option/unsupported CLI exit output.
          void Promise.race([
            Promise.all([stdoutClosed, stderrClosed]),
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 250);
              t.unref?.();
            }),
          ]).finally(finalizeReject);
        } else {
          finalizeReject();
        }
      }
      if (isCurrent) {
        this.dead = true;
        this.endpoint = null;
        this.child = null;
        if (!this.disposed) {
          failAllOpenSessions(new StreamableHttpTransportError(this.redact(exitErr.message), {
            code: 'CONNECTION_LOST',
            recoverable: true,
          }));
        }
      }
    };

    child.once('error', (err) => {
      handleProcessGone(err, false);
    });
    child.once('exit', (code, signal) => {
      handleProcessGone(new Error(
        `${this.loggerDisplayName} streamable-http ACP server exited with code=${code} signal=${signal}`,
      ), true);
    });

    try {
      const endpoint = await readyPromise;
      if (this.disposed || this.child !== child || this.serverToken !== serverToken) {
        throw new StreamableHttpTransportError(`${this.loggerDisplayName} streamable-http server disposed during startup`, {
          code: 'DISPOSED',
          recoverable: true,
        });
      }
      this.endpoint = endpoint;
      logger.info(
        { provider: this.loggerProvider, pid: child.pid, endpoint },
        `${this.loggerDisplayName} streamable-http ACP server ready`,
      );
    } catch (err) {
      if (this.child === child) {
        this.child = null;
        this.endpoint = null;
        this.dead = true;
      }
      if (!child.killed && child.exitCode === null) {
        await killProcessTree(child, { ownsProcessGroup: true, gracefulMs: 200 }).catch(() => {});
      }
      throw err;
    }
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    if (!this.password) {
      throw new StreamableHttpTransportError(`${this.loggerDisplayName} gateway credentials unavailable`, {
        code: 'NO_CREDENTIALS',
        recoverable: true,
      });
    }
    const headers: Record<string, string> = {};
    if (extra) {
      for (const [key, value] of Object.entries(extra)) {
        const lower = key.toLowerCase();
        if (
          lower === 'authorization'
          || lower === CODEBUDDY_REQUEST_HEADER
          || lower === CODEBUDDY_WEB_UI_HEADER
        ) {
          continue;
        }
        headers[key] = value;
      }
    }
    headers.Authorization = `Bearer ${this.password}`;
    headers[CODEBUDDY_REQUEST_HEADER] = '1';
    // Both x-codebuddy-request: 1 and x-codebuddy-web-ui: 1 are required by
    // CodeBuddy CLI 2.192.0+ so /api/v1/acp/connect grants webUiAcp: true;
    // otherwise SessionManager.setCurrent() tears down sibling sessions'
    // resultSubscriptions when 2+ sessions run concurrently.
    headers[CODEBUDDY_WEB_UI_HEADER] = '1';
    return headers;
  }

  async openSessionStream(): Promise<StreamableHttpSessionStream> {
    if (!this.isAlive()) {
      await this.start();
    }
    if (!this.isAlive() || !this.endpoint || !this.password) {
      throw new StreamableHttpTransportError(`${this.loggerDisplayName} streamable-http ACP server unavailable`, {
        code: 'CONNECTION_LOST',
        recoverable: true,
      });
    }
    const endpoint = this.endpoint;
    const child = this.child;
    const serverToken = this.serverToken;
    const connectTimeoutMs = this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const deleteTimeoutMs = this.options.deleteTimeoutMs ?? DEFAULT_DELETE_TIMEOUT_MS;

    const connectRes = await fetchWithTimeout(
      this.fetchImpl,
      `${endpoint}${CODEBUDDY_ACP_CONNECT_PATH}`,
      {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      },
      connectTimeoutMs,
    ).catch((err: unknown) => {
      throw new StreamableHttpTransportError(
        this.redact(`${this.loggerDisplayName} ACP /connect failed: ${err instanceof Error ? err.message : String(err)}`),
        { code: 'CONNECT_FAILED', recoverable: true },
      );
    });

    if (!connectRes.ok) {
      const status = connectRes.status;
      throw new StreamableHttpTransportError(
        `${this.loggerDisplayName} ACP /connect failed with HTTP ${status}`,
        { status, code: status === 503 ? 'CONNECTION_LIMIT' : `HTTP_${status}`, recoverable: true },
      );
    }

    const connectPayload = (await connectRes.json()) as { connectionId?: unknown; sessionToken?: unknown };
    const connectionId = typeof connectPayload.connectionId === 'string' && connectPayload.connectionId.trim()
      ? connectPayload.connectionId.trim()
      : '';
    const sessionToken = typeof connectPayload.sessionToken === 'string' && connectPayload.sessionToken.trim()
      ? connectPayload.sessionToken.trim()
      : '';
    if (!connectionId || !sessionToken) {
      throw new StreamableHttpTransportError(`${this.loggerDisplayName} ACP /connect returned invalid credentials`, {
        code: 'INVALID_CONNECT_RESPONSE',
        recoverable: true,
      });
    }
    this.knownSecrets.add(sessionToken);

    const sessionHeaders = (extra?: Record<string, string>): Record<string, string> => this.authHeaders({
      [CODEBUDDY_CONNECTION_ID_HEADER]: connectionId,
      [CODEBUDDY_SESSION_TOKEN_HEADER]: sessionToken,
      ...extra,
    });

    const sseAbort = new AbortController();
    const inFlightPosts = new Set<AbortController>();
    const exitCallbacks = new Set<(err: Error) => void>();
    let closed = false;
    let closePromise: Promise<void> | null = null;
    let readableController: ReadableStreamDefaultController<AnyMessage> | null = null;
    let readableClosed = false;
    let sseReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

    const sendBestEffortDelete = async (): Promise<void> => {
      if (this.serverToken !== serverToken || !this.password) return;
      try {
        await fetchWithTimeout(
          this.fetchImpl,
          `${endpoint}${CODEBUDDY_ACP_API_PATH}`,
          {
            method: 'DELETE',
            headers: sessionHeaders(),
          },
          deleteTimeoutMs,
        );
      } catch {
        // Best-effort cleanup; ignore disconnect/timeout errors.
      }
    };

    // Keep sseAbort.signal bound directly to the GET SSE fetch for the full
    // stream lifetime (only clear the connect timer once headers return), so
    // closing this session immediately aborts the underlying GET stream even
    // when DELETE fails or does not close the server side.
    const sseConnectTimer = setTimeout(() => {
      sseAbort.abort(new StreamableHttpTransportError(
        `${this.loggerDisplayName} ACP SSE connect timed out after ${connectTimeoutMs}ms`,
        { code: 'TIMEOUT', recoverable: true },
      ));
    }, connectTimeoutMs);
    sseConnectTimer.unref?.();

    const sseRes = await this.fetchImpl(
      `${endpoint}${CODEBUDDY_ACP_API_PATH}`,
      {
        method: 'GET',
        headers: sessionHeaders({ Accept: 'text/event-stream' }),
        signal: sseAbort.signal,
      },
    ).catch(async (err: unknown) => {
      clearTimeout(sseConnectTimer);
      await sendBestEffortDelete();
      throw new StreamableHttpTransportError(
        this.redact(`${this.loggerDisplayName} ACP SSE connect failed: ${err instanceof Error ? err.message : String(err)}`),
        { code: 'SSE_CONNECT_FAILED', recoverable: true },
      );
    });
    clearTimeout(sseConnectTimer);

    if (!sseRes.ok || !sseRes.body) {
      const status = sseRes.status;
      await sendBestEffortDelete();
      throw new StreamableHttpTransportError(
        `${this.loggerDisplayName} ACP SSE connect failed with HTTP ${status}`,
        { status, code: `HTTP_${status}`, recoverable: true },
      );
    }

    const safeEnqueue = (msg: AnyMessage): void => {
      if (readableClosed || !readableController) return;
      try {
        readableController.enqueue(msg);
      } catch {
        readableClosed = true;
      }
    };

    const safeCloseReadable = (): void => {
      if (readableClosed || !readableController) return;
      readableClosed = true;
      try {
        readableController.close();
      } catch {
        /* already closed/errored */
      }
    };

    const shutdown = async (sendDelete: boolean, exitErr?: Error): Promise<void> => {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => {
        this.openSessions.delete(registryEntry);
        sseAbort.abort(exitErr);
        void sseReader?.cancel(exitErr).catch(() => {});
        sseReader = null;
        for (const ctrl of [...inFlightPosts]) {
          ctrl.abort(exitErr);
        }
        inFlightPosts.clear();
        safeCloseReadable();
        if (exitErr) {
          for (const cb of [...exitCallbacks]) {
            try { cb(exitErr); } catch { /* noop */ }
          }
          exitCallbacks.clear();
        }
        if (sendDelete) {
          await sendBestEffortDelete();
        }
      })();
      await closePromise;
    };

    const dispatchPost = (message: AnyMessage): void => {
      const isReq = isJsonRpcRequest(message);
      const isControlCritical = isJsonRpcReply(message) || isJsonRpcCancelNotification(message);
      const reqId = isReq ? message.id : undefined;
      const postAbort = new AbortController();
      inFlightPosts.add(postAbort);
      let sawResponse = false;

      const failPendingRequest = (errMsg: string, code = -32001): void => {
        if (isReq && reqId !== undefined && !sawResponse) {
          sawResponse = true;
          safeEnqueue(makeJsonRpcErrorResponse(reqId, code, this.redact(errMsg)));
        }
      };

      const failControlDelivery = (errMsg: string, status?: number): void => {
        if (!isControlCritical || closed) return;
        const redacted = this.redact(errMsg);
        void shutdown(false, new StreamableHttpTransportError(redacted, {
          status,
          code: status === 409 ? 'ACP_CONNECTION_NOT_FOUND' : status ? `HTTP_${status}` : 'CONTROL_DELIVERY_FAILED',
          recoverable: true,
        }));
      };

      void (async () => {
        let res: Response;
        try {
          res = await this.fetchImpl(`${endpoint}${CODEBUDDY_ACP_API_PATH}`, {
            method: 'POST',
            headers: sessionHeaders({
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
            }),
            body: JSON.stringify(message),
            signal: postAbort.signal,
          });
        } catch (err) {
          if (closed) return;
          const detail = err instanceof Error ? err.message : String(err);
          const msg = `${this.loggerDisplayName} ACP POST failed: ${detail}`;
          failPendingRequest(msg);
          failControlDelivery(msg);
          return;
        }

        if (closed) return;

        if (res.status === 202) {
          return;
        }

        if (!res.ok) {
          const status = res.status;
          const safeDetail = status === 409
            ? 'ACP connection not found (HTTP 409)'
            : status === 503
              ? `${this.loggerDisplayName} ACP connection limit reached (HTTP 503)`
              : `${this.loggerDisplayName} gateway request failed (HTTP ${status})`;
          failPendingRequest(safeDetail, -32001);
          if (isControlCritical || status === 409 || status === 401 || status === 403) {
            void shutdown(false, new StreamableHttpTransportError(safeDetail, {
              status,
              code: status === 409 ? 'ACP_CONNECTION_NOT_FOUND' : `HTTP_${status}`,
              recoverable: true,
            }));
          }
          return;
        }

        const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
        if (contentType.includes('text/event-stream') && res.body) {
          try {
            await consumeSseBody(
              res.body,
              (parsed) => {
                if (reqId !== undefined && isJsonRpcResponseForId(parsed, reqId)) {
                  sawResponse = true;
                }
                safeEnqueue(parsed);
              },
              (err) => {
                logger.debug(
                  { provider: this.loggerProvider, connectionId, err: this.redact(err instanceof Error ? err.message : String(err)) },
                  `${this.loggerDisplayName} ACP POST SSE JSON parse error`,
                );
              },
            );
          } catch (err) {
            if (!closed) {
              failPendingRequest(`${this.loggerDisplayName} ACP response stream dropped: ${err instanceof Error ? err.message : String(err)}`);
            }
            return;
          }
          if (!closed && isReq && !sawResponse) {
            failPendingRequest(`${this.loggerDisplayName} ACP response stream closed before completion`);
          }
          return;
        }

        if (contentType.includes('application/json')) {
          try {
            const parsed = (await res.json()) as AnyMessage;
            if (parsed && typeof parsed === 'object') {
              if (reqId !== undefined && isJsonRpcResponseForId(parsed, reqId)) {
                sawResponse = true;
              }
              safeEnqueue(parsed);
            }
          } catch (err) {
            if (!closed) {
              failPendingRequest(`${this.loggerDisplayName} ACP JSON response error: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          if (!closed && isReq && !sawResponse) {
            failPendingRequest(`${this.loggerDisplayName} ACP empty JSON response`);
          }
          return;
        }

        if (isReq && !sawResponse) {
          failPendingRequest(`${this.loggerDisplayName} ACP unexpected response content-type`);
        }
      })().finally(() => {
        inFlightPosts.delete(postAbort);
      });
    };

    const readable = new ReadableStream<AnyMessage>({
      start: (controller) => {
        readableController = controller;
      },
      cancel: () => {
        readableClosed = true;
        void shutdown(true);
      },
    });

    const writable = new WritableStream<AnyMessage>({
      write: (message) => {
        if (closed) {
          throw new StreamableHttpTransportError(`${this.loggerDisplayName} ACP stream is closed`, {
            code: 'STREAM_CLOSED',
            recoverable: true,
          });
        }
        // Dispatch POST concurrently without awaiting long-running SSE response
        // streams so session/cancel and requestPermission replies never block.
        dispatchPost(message);
      },
      close: () => shutdown(true),
      abort: (reason) => shutdown(true, reason instanceof Error ? reason : undefined),
    });

    const handle: StreamableHttpSessionStream = {
      connectionId,
      stream: { readable, writable },
      child,
      serverToken,
      close: () => shutdown(true),
      onServerExit: (cb) => {
        if (closed) return () => {};
        exitCallbacks.add(cb);
        return () => { exitCallbacks.delete(cb); };
      },
    };

    const registryEntry = {
      handle,
      notifyServerExit: (err: Error) => {
        void shutdown(false, err);
      },
      forceClose: () => shutdown(false),
    };
    this.openSessions.add(registryEntry);

    // Start background reader for standalone GET SSE stream.
    void consumeSseBody(
      sseRes.body,
      (parsed) => safeEnqueue(parsed),
      (err) => {
        logger.debug(
          { provider: this.loggerProvider, connectionId, err: this.redact(err instanceof Error ? err.message : String(err)) },
          `${this.loggerDisplayName} ACP SSE JSON parse error`,
        );
      },
      (reader) => { sseReader = reader; },
    ).then(
      () => {
        if (!closed) {
          const shouldDelete = this.isAlive() && this.serverToken === serverToken;
          void shutdown(
            shouldDelete,
            new StreamableHttpTransportError(`${this.loggerDisplayName} ACP SSE stream closed unexpectedly`, {
              code: 'CONNECTION_LOST',
              recoverable: true,
            }),
          );
        }
      },
      (err: unknown) => {
        if (!closed) {
          const shouldDelete = this.isAlive() && this.serverToken === serverToken;
          void shutdown(
            shouldDelete,
            new StreamableHttpTransportError(
              this.redact(`${this.loggerDisplayName} ACP SSE stream error: ${err instanceof Error ? err.message : String(err)}`),
              { code: 'CONNECTION_LOST', recoverable: true },
            ),
          );
        }
      },
    );

    return handle;
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) {
      await this.disposePromise;
      return;
    }
    this.disposed = true;
    this.dead = true;
    this.disposePromise = (async () => {
      const entries = [...this.openSessions];
      this.openSessions.clear();
      await Promise.allSettled(entries.map((entry) => entry.handle.close()));

      const child = this.child;
      this.child = null;
      this.endpoint = null;
      this.password = null;
      this.knownSecrets.clear();
      if (child && !child.killed && child.exitCode === null) {
        await killProcessTree(child, { ownsProcessGroup: true, gracefulMs: 300 }).catch(() => {});
      }
      // Wait for any in-flight start() to settle after child kill.
      if (this.startPromise) {
        await this.startPromise.catch(() => {});
      }
    })();
    await this.disposePromise;
  }
}
