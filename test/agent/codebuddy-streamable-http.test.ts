import http from 'node:http';
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyCaseInsensitiveEnvEntries,
  CODEBUDDY_ACP_API_PATH,
  CODEBUDDY_ACP_CONNECT_PATH,
  CODEBUDDY_ACP_MAX_CONNECTIONS_ENV,
  CODEBUDDY_ACP_TOKEN_TTL_MS_ENV,
  CODEBUDDY_CONNECTION_ID_HEADER,
  CODEBUDDY_GATEWAY_AUTH_ENV,
  CODEBUDDY_GATEWAY_PASSWORD_ENV,
  CODEBUDDY_REQUEST_HEADER,
  CODEBUDDY_SESSION_TOKEN_HEADER,
  CODEBUDDY_STREAMABLE_HTTP_ARGS,
  CodeBuddyStreamableHttpServer,
  createSseEventParser,
  isStreamableHttpUnsupportedOutput,
  parseStreamableHttpEndpoint,
  redactStreamableHttpSecrets,
  StreamableHttpUnsupportedError,
} from '../../src/agent/providers/codebuddy-streamable-http.js';
import { CodeBuddyChinaProvider, CodeBuddyInternationalProvider } from '../../src/agent/providers/codebuddy.js';
import { PROVIDER_ERROR_CODES, type ProviderError } from '../../src/agent/transport-provider.js';
import { CODEBUDDY_ENVIRONMENT_VARIABLE, CODEBUDDY_REGIONS } from '../../shared/codebuddy.js';
import { CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE } from '../../src/agent/providers/codebuddy.js';

interface MockConnectionState {
  connectionId: string;
  sessionToken: string;
  sseRes: http.ServerResponse | null;
  deleted: boolean;
  sessionIds: Set<string>;
}

interface MockAcpServer {
  url: string;
  password: string;
  connections: Map<string, MockConnectionState>;
  deletedConnectionIds: string[];
  postLog: Array<{ connectionId: string; method?: string; id?: string | number; params?: Record<string, unknown>; result?: unknown }>;
  close: () => Promise<void>;
  pushSse: (connectionId: string, payload: unknown, opts?: { chunkSize?: number; crlf?: boolean; multiline?: boolean }) => void;
}

interface MockHandlers {
  onPost?: (ctx: {
    conn: MockConnectionState;
    msg: Record<string, unknown>;
    res: http.ServerResponse;
    server: MockAcpServer;
    sendJson: (status: number, body: unknown) => void;
    startSse: () => { send: (payload: unknown) => void; end: () => void };
  }) => Promise<boolean> | boolean;
  onConnect?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean;
}

async function createMockAcpHttpServer(password: string, handlers: MockHandlers = {}): Promise<MockAcpServer> {
  const connections = new Map<string, MockConnectionState>();
  const deletedConnectionIds: string[] = [];
  const postLog: MockAcpServer['postLog'] = [];

  const checkAuth = (req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    const auth = req.headers.authorization;
    const reqHdr = req.headers[CODEBUDDY_REQUEST_HEADER];
    if (auth !== `Bearer ${password}` || reqHdr !== '1') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `unauthorized: ${password}` }));
      return false;
    }
    return true;
  };

  const getConn = (req: http.IncomingMessage, res: http.ServerResponse): MockConnectionState | null => {
    const cid = String(req.headers[CODEBUDDY_CONNECTION_ID_HEADER] ?? '');
    const tok = String(req.headers[CODEBUDDY_SESSION_TOKEN_HEADER] ?? '');
    const conn = connections.get(cid);
    if (!conn || conn.deleted || conn.sessionToken !== tok) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'ACP_CONNECTION_NOT_FOUND' }));
      return null;
    }
    return conn;
  };

  const readBody = async (req: http.IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8');
  };

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? '').split('?')[0];
    if (!checkAuth(req, res)) return;

    if (req.method === 'POST' && urlPath === CODEBUDDY_ACP_CONNECT_PATH) {
      if (handlers.onConnect?.(req, res)) return;
      const connectionId = `conn-${randomUUID().slice(0, 8)}`;
      const sessionToken = `tok-${randomUUID()}`;
      connections.set(connectionId, {
        connectionId,
        sessionToken,
        sseRes: null,
        deleted: false,
        sessionIds: new Set(),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ connectionId, sessionToken }));
      return;
    }

    if (urlPath === CODEBUDDY_ACP_API_PATH && req.method === 'GET') {
      const conn = getConn(req, res);
      if (!conn) return;
      conn.sseRes = res;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(':ok\n\n: heartbeat\n\n');
      req.on('close', () => {
        if (conn.sseRes === res) conn.sseRes = null;
      });
      return;
    }

    if (urlPath === CODEBUDDY_ACP_API_PATH && req.method === 'DELETE') {
      const conn = getConn(req, res);
      if (!conn) return;
      conn.deleted = true;
      deletedConnectionIds.push(conn.connectionId);
      conn.sseRes?.end();
      conn.sseRes = null;
      res.writeHead(204);
      res.end();
      return;
    }

    if (urlPath === CODEBUDDY_ACP_API_PATH && req.method === 'POST') {
      const conn = getConn(req, res);
      if (!conn) return;
      const raw = await readBody(req);
      const msg = JSON.parse(raw) as Record<string, unknown>;
      postLog.push({
        connectionId: conn.connectionId,
        method: typeof msg.method === 'string' ? msg.method : undefined,
        id: (typeof msg.id === 'string' || typeof msg.id === 'number') ? msg.id : undefined,
        params: msg.params && typeof msg.params === 'object' ? (msg.params as Record<string, unknown>) : undefined,
        result: msg.result,
      });

      const sendJson = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const startSse = () => {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(':ok\n\n');
        return {
          send: (payload: unknown) => {
            res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          },
          end: () => {
            res.end();
          },
        };
      };

      if (handlers.onPost) {
        const handled = await handlers.onPost({ conn, msg, res, server: api, sendJson, startSse });
        if (handled) return;
      }

      if (typeof msg.method !== 'string') {
        res.writeHead(202);
        res.end();
        return;
      }

      const id = msg.id;
      if (id === undefined || id === null) {
        res.writeHead(202);
        res.end();
        return;
      }

      if (msg.method === 'initialize') {
        sendJson(200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'mock-codebuddy', version: '1.0.0' },
            agentCapabilities: { sessionCapabilities: { list: {} } },
          },
        });
        return;
      }
      if (msg.method === 'session/new') {
        const sid = `sess-${conn.connectionId}-${conn.sessionIds.size + 1}`;
        conn.sessionIds.add(sid);
        sendJson(200, {
          jsonrpc: '2.0',
          id,
          result: {
            sessionId: sid,
            models: {
              currentModelId: 'hy4std',
              availableModels: [
                { modelId: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
                { modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits' },
              ],
            },
          },
        });
        return;
      }
      if (msg.method === 'session/load') {
        const sid = String((msg.params as { sessionId?: unknown })?.sessionId ?? '');
        conn.sessionIds.add(sid);
        sendJson(200, {
          jsonrpc: '2.0',
          id,
          result: { sessionId: sid },
        });
        return;
      }
      if (msg.method === 'session/set_model' || msg.method === 'session/close') {
        sendJson(200, { jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (msg.method === 'session/prompt') {
        sendJson(200, { jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
        return;
      }
      sendJson(200, { jsonrpc: '2.0', id, result: {} });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const url = `http://127.0.0.1:${addr.port}`;

  const api: MockAcpServer = {
    url,
    password,
    connections,
    deletedConnectionIds,
    postLog,
    pushSse(connectionId, payload, opts) {
      const conn = connections.get(connectionId);
      if (!conn?.sseRes) return;
      const eol = opts?.crlf ? '\r\n' : '\n';
      const json = JSON.stringify(payload);
      const body = opts?.multiline
        ? `event: message${eol}data: ${json.slice(0, Math.floor(json.length / 2))}${eol}data: ${json.slice(Math.floor(json.length / 2))}${eol}${eol}`
        : `event: message${eol}data: ${json}${eol}${eol}`;
      const buf = Buffer.from(body, 'utf8');
      if (opts?.chunkSize && opts.chunkSize > 0) {
        for (let i = 0; i < buf.length; i += opts.chunkSize) {
          conn.sseRes.write(buf.subarray(i, i + opts.chunkSize));
        }
      } else {
        conn.sseRes.write(buf);
      }
    },
    async close() {
      for (const conn of connections.values()) {
        conn.sseRes?.end();
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  return api;
}

const tempDirs: string[] = [];
async function writeFakeCliScript(name: string, scriptBody: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'imcodes-cb-http-'));
  tempDirs.push(dir);
  const filePath = path.join(dir, name);
  await writeFile(filePath, scriptBody, 'utf8');
  await chmod(filePath, 0o755);
  return filePath;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('CodeBuddy streamable-http helpers', () => {
  it('parses ANSI-colored loopback endpoints with CRLF and rejects non-loopback or https', () => {
    expect(parseStreamableHttpEndpoint('\x1b[32mEndpoint\x1b[0m    \x1b[36mhttp://127.0.0.1:43210\x1b[0m\r\n')).toBe('http://127.0.0.1:43210');
    expect(parseStreamableHttpEndpoint('Endpoint http://localhost:8080\n')).toBe('http://localhost:8080');
    expect(parseStreamableHttpEndpoint('Endpoint http://[::1]:9090\r\n')).toBe('http://[::1]:9090');
    expect(parseStreamableHttpEndpoint('Endpoint http://0.0.0.0:9090\n')).toBeNull();
    expect(parseStreamableHttpEndpoint('Endpoint https://127.0.0.1:9090\n')).toBeNull();
    expect(parseStreamableHttpEndpoint('Endpoint http://example.com:9090\n')).toBeNull();
  });

  it('detects unsupported CLI flags, redacts secrets, and deduplicates Windows case-variant env vars', () => {
    expect(isStreamableHttpUnsupportedOutput("error: unknown option '--acp-transport'")).toBe(true);
    expect(isStreamableHttpUnsupportedOutput('unrecognized flag: --serve')).toBe(true);
    expect(isStreamableHttpUnsupportedOutput('connection refused')).toBe(false);

    const secret = 'super-secret-password-value-12345';
    const token = 'tok-xyz-987654321';
    expect(redactStreamableHttpSecrets(`Authorization: Bearer ${secret} failed with ${token}`, [secret, token]))
      .toBe('Authorization: Bearer [REDACTED] failed with [REDACTED]');

    const deduped = applyCaseInsensitiveEnvEntries(
      {
        codebuddy_gateway_auth: 'none',
        CODEBUDDY_GATEWAY_PASSWORD: 'old',
        KEEP_ME: '1',
      },
      {
        [CODEBUDDY_GATEWAY_AUTH_ENV]: 'password',
        [CODEBUDDY_GATEWAY_PASSWORD_ENV]: 'new',
      },
      'win32',
    );
    expect(deduped).toEqual({
      KEEP_ME: '1',
      [CODEBUDDY_GATEWAY_AUTH_ENV]: 'password',
      [CODEBUDDY_GATEWAY_PASSWORD_ENV]: 'new',
    });
  });

  it('parses SSE frames with split multi-byte UTF-8, split CRLF, multi-line data, comments, and >64KB payloads', () => {
    const events: string[] = [];
    const parser = createSseEventParser((data) => events.push(data));

    const largeText = '中文测试🚀'.repeat(8_000); // > 96KB UTF-8
    const msg1 = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { text: '你好世界🎉' } });
    const msg2 = JSON.stringify({ jsonrpc: '2.0', id: 2, result: { text: largeText } });
    const raw = Buffer.from(
      `:ok\r\n\r\n: heartbeat\n\nevent: message\r\ndata: ${msg1}\r\n\r\nevent: message\ndata: ${msg2.slice(0, 100)}\ndata: ${msg2.slice(100)}\n\n`,
      'utf8',
    );

    // Feed 1 byte at a time across the first event to stress UTF-8 + CRLF splits.
    for (let i = 0; i < 120; i += 1) {
      parser.push(raw.subarray(i, i + 1));
    }
    // Feed remaining in varied chunks.
    for (let i = 120; i < raw.length; i += 1021) {
      parser.push(raw.subarray(i, Math.min(i + 1021, raw.length)));
    }
    parser.end();

    expect(events).toHaveLength(2);
    expect(JSON.parse(events[0]!)).toEqual({ jsonrpc: '2.0', id: 1, result: { text: '你好世界🎉' } });
    expect(JSON.parse(events[1]!.replace(/\n/g, ''))).toEqual({ jsonrpc: '2.0', id: 2, result: { text: largeText } });
  });
});

describe('CodeBuddyStreamableHttpServer & multiplexed provider integration', () => {
  it('spawns ONE process with ephemeral auth across concurrent start, 2 sessions, and listModels without leaking secrets', async () => {
    const spawnLogPath = path.join(tmpdir(), `imcodes-cb-spawn-${randomUUID()}.log`);
    const fakeCli = await writeFakeCliScript('fake-codebuddy.mjs', `#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

fs.appendFileSync(${JSON.stringify(spawnLogPath)}, JSON.stringify({
  pid: process.pid,
  argv: process.argv.slice(2),
  envKeys: {
    auth: process.env.${CODEBUDDY_GATEWAY_AUTH_ENV},
    hasPassword: Boolean(process.env.${CODEBUDDY_GATEWAY_PASSWORD_ENV} && process.env.${CODEBUDDY_GATEWAY_PASSWORD_ENV}.length >= 32),
    maxConn: process.env.${CODEBUDDY_ACP_MAX_CONNECTIONS_ENV},
    ttl: process.env.${CODEBUDDY_ACP_TOKEN_TTL_MS_ENV},
    region: process.env.${CODEBUDDY_ENVIRONMENT_VARIABLE},
    deferred: process.env.${CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE},
  },
}) + '\\n');

const password = process.env.${CODEBUDDY_GATEWAY_PASSWORD_ENV};
const conns = new Map();
const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '').split('?')[0];
  if (req.headers.authorization !== 'Bearer ' + password || req.headers['x-codebuddy-request'] !== '1') {
    res.writeHead(401);
    res.end('unauthorized');
    return;
  }
  if (req.method === 'POST' && urlPath === '${CODEBUDDY_ACP_CONNECT_PATH}') {
    const connectionId = 'c-' + randomUUID().slice(0, 8);
    const sessionToken = 't-' + randomUUID();
    conns.set(connectionId, { connectionId, sessionToken, sse: null, seq: 0 });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ connectionId, sessionToken }));
    return;
  }
  const cid = String(req.headers['${CODEBUDDY_CONNECTION_ID_HEADER}'] || '');
  const tok = String(req.headers['${CODEBUDDY_SESSION_TOKEN_HEADER}'] || '');
  const conn = conns.get(cid);
  if (!conn || conn.sessionToken !== tok) {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'ACP_CONNECTION_NOT_FOUND' }));
    return;
  }
  if (req.method === 'GET' && urlPath === '${CODEBUDDY_ACP_API_PATH}') {
    conn.sse = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(':ok\\r\\n\\r\\n');
    return;
  }
  if (req.method === 'DELETE' && urlPath === '${CODEBUDDY_ACP_API_PATH}') {
    conns.delete(cid);
    conn.sse?.end();
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === 'POST' && urlPath === '${CODEBUDDY_ACP_API_PATH}') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof msg.method !== 'string' || msg.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    const reply = (result) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    };
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentInfo: { name: 'fake-cb' }, agentCapabilities: { sessionCapabilities: { list: {} } } });
      return;
    }
    if (msg.method === 'session/new') {
      conn.seq += 1;
      reply({
        sessionId: cid + '-s' + conn.seq,
        models: {
          currentModelId: 'hy4std',
          availableModels: [{ modelId: 'hy4std', name: 'Hy4' }],
        },
      });
      return;
    }
    if (msg.method === 'session/prompt') {
      const text = msg.params?.prompt?.[0]?.text || '';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(':ok\\n\\n');
      res.write('event: message\\ndata: ' + JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[' + cid + ']' + text } } },
      }) + '\\n\\n');
      setTimeout(() => {
        res.write('event: message\\ndata: ' + JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn' },
        }) + '\\n\\n');
        res.end();
      }, 30);
      return;
    }
    reply({});
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  process.stdout.write('\\x1b[32mEndpoint\\x1b[0m    \\x1b[36mhttp://127.0.0.1:' + port + '\\x1b[0m\\r\\n');
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`);

    const provider = new CodeBuddyChinaProvider();
    const deltas: Array<{ sid: string; text: string }> = [];
    const completes: Array<{ sid: string; text: string }> = [];
    provider.onDelta((sid, d) => { if (d.type === 'text') deltas.push({ sid, text: d.delta }); });
    provider.onComplete((sid, m) => completes.push({ sid, text: m.content }));

    try {
      await provider.connect({ binaryPath: fakeCli });
      const [models] = await Promise.all([
        provider.listModels(true),
        provider.createSession({ sessionKey: 's1', cwd: tmpdir(), fresh: true }),
        provider.createSession({ sessionKey: 's2', cwd: tmpdir(), fresh: true }),
      ]);
      expect(models.models.map((m) => m.id)).toEqual(['hy4std']);

      // Stream 2 sessions concurrently on the SINGLE process!
      await Promise.all([
        provider.send('s1', 'alpha'),
        provider.send('s2', 'beta'),
      ]);
      await vi.waitFor(() => expect(completes).toHaveLength(2));

      const s1Complete = completes.find((c) => c.sid === 's1')!;
      const s2Complete = completes.find((c) => c.sid === 's2')!;
      expect(s1Complete.text).toContain('alpha');
      expect(s1Complete.text).not.toContain('beta');
      expect(s2Complete.text).toContain('beta');
      expect(s2Complete.text).not.toContain('alpha');
      expect(s1Complete.text).not.toBe(s2Complete.text);

      // Verify exactly ONE process was spawned with expected args & pinned env.
      const { readFile } = await import('node:fs/promises');
      const lines = (await readFile(spawnLogPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
      expect(lines).toHaveLength(1);
      expect(lines[0].argv).toEqual([...CODEBUDDY_STREAMABLE_HTTP_ARGS]);
      expect(lines[0].envKeys).toEqual({
        auth: 'password',
        hasPassword: true,
        maxConn: '64',
        ttl: '86400000',
        region: CODEBUDDY_REGIONS.CHINA,
        deferred: 'false',
      });
    } finally {
      await provider.disconnect();
      await rm(spawnLogPath, { force: true });
    }
  });

  it('delivers mid-turn requestPermission (via GET SSE and POST SSE) and concurrent session/cancel without blocking on open prompt stream', async () => {
    const password = 'test-password-32-chars-minimum-xxxx';
    let prompt1Sse: { send: (p: unknown) => void; end: () => void } | null = null;
    let prompt2Sse: { send: (p: unknown) => void; end: () => void } | null = null;
    let prompt2Id: string | number | undefined;
    let permResponses: Array<{ connectionId: string; id: unknown; result: unknown }> = [];
    let cancels: string[] = [];
    const completes: Array<{ sid: string; text: string }> = [];

    const mock = await createMockAcpHttpServer(password, {
      onPost: async ({ conn, msg, server, startSse }) => {
        if (typeof msg.method !== 'string' && msg.id !== undefined && msg.result) {
          permResponses.push({ connectionId: conn.connectionId, id: msg.id, result: msg.result });
          return false; // 202
        }
        if (msg.method === 'session/cancel') {
          cancels.push(conn.connectionId);
          prompt1Sse?.end();
          return false; // 202
        }
        if (msg.method === 'session/prompt') {
          const text = String((msg.params as { prompt?: Array<{ text?: string }> })?.prompt?.[0]?.text ?? '');
          const sse = startSse();
          if (text === 'via-get') {
            prompt1Sse = sse;
            // Send server-initiated requestPermission over standalone GET SSE while prompt POST stays open!
            server.pushSse(conn.connectionId, {
              jsonrpc: '2.0',
              id: 'perm-get-1',
              method: 'session/request_permission',
              params: {
                sessionId: (msg.params as { sessionId: string }).sessionId,
                toolCall: { toolCallId: 'tc-1', title: 'Edit file' },
                options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
              },
            });
          } else {
            prompt2Sse = sse;
            prompt2Id = (typeof msg.id === 'string' || typeof msg.id === 'number') ? msg.id : undefined;
            // Send server-initiated requestPermission inline on the open prompt POST SSE stream!
            sse.send({
              jsonrpc: '2.0',
              id: 'perm-post-1',
              method: 'session/request_permission',
              params: {
                sessionId: (msg.params as { sessionId: string }).sessionId,
                toolCall: { toolCallId: 'tc-2', title: 'Read file' },
                options: [{ optionId: 'allow_always', name: 'Always', kind: 'allow_always' }],
              },
            });
          }
          return true;
        }
        return false;
      },
    });

    const server = new CodeBuddyStreamableHttpServer({
      resolveExecutable: () => ({ executable: 'unused', prependArgs: [] }),
      resolveEnv: () => ({}),
    });
    // Point directly at our live mock HTTP+SSE server.
    const internals = server as unknown as {
      endpoint: string;
      password: string;
      child: { killed: boolean; exitCode: number | null };
      isAlive: () => boolean;
      knownSecrets: Set<string>;
    };
    internals.endpoint = mock.url;
    internals.password = password;
    internals.child = { killed: false, exitCode: null };
    internals.knownSecrets.add(password);
    vi.spyOn(server, 'isAlive').mockReturnValue(true);

    const provider = new CodeBuddyChinaProvider();
    (provider as unknown as { streamableHttpServer: CodeBuddyStreamableHttpServer }).streamableHttpServer = server;
    const mux = (provider as unknown as { getMultiplexedTransport: () => { ensureServer: () => Promise<boolean> } }).getMultiplexedTransport();
    vi.spyOn(mux, 'ensureServer').mockResolvedValue(true);
    const errors: Array<{ sid: string; err: ProviderError }> = [];
    provider.onError((sid, e) => errors.push({ sid, err: e }));
    provider.onComplete((sid, m) => completes.push({ sid, text: m.content }));

    try {
      await provider.connect({ binaryPath: '/fake/codebuddy' });
      await provider.createSession({ sessionKey: 's1', cwd: tmpdir(), fresh: true });
      await provider.createSession({ sessionKey: 's2', cwd: tmpdir(), fresh: true });

      await Promise.all([
        provider.send('s1', 'via-get'),
        provider.send('s2', 'via-post'),
      ]);

      // Both mid-turn permission requests MUST be answered concurrently while prompt SSE stays open!
      await vi.waitFor(() => {
        expect(permResponses.some((p) => p.id === 'perm-get-1')).toBe(true);
        expect(permResponses.some((p) => p.id === 'perm-post-1')).toBe(true);
      });

      // Concurrent session/cancel must dispatch immediately without blocking on open prompt stream.
      await provider.cancel('s1');
      await vi.waitFor(() => expect(cancels).toHaveLength(1));

      // Closing s1 sends DELETE ONLY for s1; s2 completes cleanly with its real prompt id and zero errors!
      await provider.endSession('s1');
      expect(mock.deletedConnectionIds).toHaveLength(1);
      expect(prompt1Sse).not.toBeNull();
      expect(prompt2Id).toBeDefined();
      prompt2Sse!.send({ jsonrpc: '2.0', id: prompt2Id, result: { stopReason: 'end_turn' } });
      prompt2Sse!.end();
      await vi.waitFor(() => expect(completes.some((c) => c.sid === 's2')).toBe(true));
      expect(errors.filter((e) => e.sid === 's2')).toEqual([]);
    } finally {
      await provider.disconnect();
      await mock.close();
    }
  });

  it('handles 409, 503, 401/403, mid-prompt stream drop, and unexpected child exit cleanly without hanging or leaking secrets', async () => {
    const password = 'secret-gateway-pw-never-leak-987654';
    const mock = await createMockAcpHttpServer(password, {
      onPost: async ({ msg, sendJson, startSse }) => {
        if (msg.method === 'session/prompt') {
          const text = String((msg.params as { prompt?: Array<{ text?: string }> })?.prompt?.[0]?.text ?? '');
          if (text === 'err-409') {
            sendJson(409, { error: 'ACP_CONNECTION_NOT_FOUND' });
            return true;
          }
          if (text === 'err-503') {
            sendJson(503, { error: 'connection limit' });
            return true;
          }
          if (text === 'err-401') {
            sendJson(401, { error: `bad password ${password}` });
            return true;
          }
          if (text === 'drop-sse') {
            const sse = startSse();
            sse.end(); // Closes before sending JSON-RPC response matching msg.id!
            return true;
          }
        }
        return false;
      },
    });

    const server = new CodeBuddyStreamableHttpServer({
      resolveExecutable: () => ({ executable: 'unused', prependArgs: [] }),
      resolveEnv: () => ({}),
    });
    const internals = server as unknown as {
      endpoint: string;
      password: string;
      knownSecrets: Set<string>;
    };
    internals.endpoint = mock.url;
    internals.password = password;
    internals.knownSecrets.add(password);
    vi.spyOn(server, 'isAlive').mockReturnValue(true);

    try {
      for (const promptText of ['err-409', 'err-503', 'err-401', 'drop-sse']) {
        const handle = await server.openSessionStream();
        const reader = handle.stream.readable.getReader();
        const writer = handle.stream.writable.getWriter();

        await writer.write({
          jsonrpc: '2.0',
          id: `req-${promptText}`,
          method: 'session/prompt',
          params: { sessionId: 's1', prompt: [{ type: 'text', text: promptText }] },
        } as never);

        const { value } = await reader.read();
        const msg = value as { id?: string; error?: { code: number; message: string } };
        expect(msg.id).toBe(`req-${promptText}`);
        expect(msg.error).toBeDefined();
        expect(msg.error!.message).not.toContain(password);
        reader.releaseLock();
        writer.releaseLock();
        await handle.close();
      }

      // Unexpected child exit notifies all open sessions immediately so neither hangs.
      const fakeCli = await writeFakeCliScript('crash-cli.mjs', `#!/usr/bin/env node
import http from 'node:http';
import { randomUUID } from 'node:crypto';
const pw = process.env.${CODEBUDDY_GATEWAY_PASSWORD_ENV};
const conns = new Map();
const s = http.createServer((req, res) => {
  if (req.url === '${CODEBUDDY_ACP_CONNECT_PATH}') {
    const cid = 'c-' + randomUUID().slice(0, 6);
    const tok = 't-' + randomUUID();
    conns.set(cid, tok);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ connectionId: cid, sessionToken: tok }));
    return;
  }
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(':ok\\n\\n');
    return;
  }
  res.writeHead(202);
  res.end();
});
s.listen(0, '127.0.0.1', () => {
  process.stdout.write('Endpoint http://127.0.0.1:' + s.address().port + '\\n');
});
`);
      const crashServer = new CodeBuddyStreamableHttpServer({
        resolveExecutable: () => ({ executable: process.execPath, prependArgs: [fakeCli] }),
        resolveEnv: () => ({ PATH: process.env.PATH }),
      });
      await crashServer.start();
      const [h1, h2] = await Promise.all([crashServer.openSessionStream(), crashServer.openSessionStream()]);
      const exits: string[] = [];
      h1.onServerExit(() => exits.push('h1'));
      h2.onServerExit(() => exits.push('h2'));
      crashServer.getChild()!.kill('SIGKILL');
      await vi.waitFor(() => expect(exits.sort()).toEqual(['h1', 'h2']));
      expect(crashServer.isAlive()).toBe(false);
      await crashServer.dispose();
    } finally {
      await server.dispose();
      await mock.close();
    }
  });

  it('fences multiplexed AUTH_FAILED, ignores stale pre-send 401 after detach, defers recycle while sibling is busy, and recovers after login', async () => {
    const password = 'test-auth-fence-pw-98765432101234';
    let releaseSiblingPrompt: (() => void) | undefined;
    let rejectDetachedSetModel: (() => void) | undefined;
    let blockSetModelForConn: string | null = null;
    let authFailActive = false;
    let recycleGen = 0;

    const mock = await createMockAcpHttpServer(password, {
      onPost: async ({ conn, msg, sendJson, startSse }) => {
        if (msg.method === 'session/set_model') {
          if (blockSetModelForConn === conn.connectionId) {
            await new Promise<void>((resolve) => { rejectDetachedSetModel = resolve; });
            sendJson(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: '401 Unauthorized' } });
            return true;
          }
          if (authFailActive) {
            sendJson(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: '401 Unauthorized' } });
            return true;
          }
        }
        if (msg.method === 'session/prompt') {
          const text = String((msg.params as { prompt?: Array<{ text?: string }> })?.prompt?.[0]?.text ?? '');
          if (text === 'busy-sibling') {
            const sse = startSse();
            await new Promise<void>((resolve) => { releaseSiblingPrompt = resolve; });
            sse.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            sse.end();
            return true;
          }
        }
        return false;
      },
    });

    const createServerInstance = () => {
      recycleGen += 1;
      const srv = new CodeBuddyStreamableHttpServer({
        resolveExecutable: () => ({ executable: 'unused', prependArgs: [] }),
        resolveEnv: () => ({}),
      });
      const internals = srv as unknown as {
        endpoint: string;
        password: string;
        serverToken: object;
        child: { killed: boolean; exitCode: number | null };
        knownSecrets: Set<string>;
      };
      internals.endpoint = mock.url;
      internals.password = password;
      internals.serverToken = { gen: recycleGen };
      internals.child = { killed: false, exitCode: null };
      internals.knownSecrets.add(password);
      vi.spyOn(srv, 'isAlive').mockReturnValue(true);
      return srv;
    };

    let activeSrv = createServerInstance();
    const provider = new CodeBuddyChinaProvider();
    const mux = (provider as unknown as {
      getMultiplexedTransport: () => {
        ensureServer: () => Promise<boolean>;
        openSessionStream: () => Promise<unknown>;
        teardownServer: () => Promise<void>;
        isServerAlive: () => boolean;
        getServerToken: () => object;
      };
    }).getMultiplexedTransport();

    let teardownCount = 0;
    let startCount = 0;
    vi.spyOn(mux, 'ensureServer').mockImplementation(async () => {
      startCount += 1;
      if (startCount > 1 && teardownCount >= startCount - 1) {
        activeSrv = createServerInstance();
      }
      return true;
    });
    vi.spyOn(mux, 'openSessionStream').mockImplementation(() => activeSrv.openSessionStream());
    vi.spyOn(mux, 'teardownServer').mockImplementation(async () => {
      teardownCount += 1;
      await activeSrv.dispose();
    });
    vi.spyOn(mux, 'isServerAlive').mockImplementation(() => activeSrv.isAlive());
    vi.spyOn(mux, 'getServerToken').mockImplementation(() => activeSrv.getServerToken());

    const errors: Array<{ sid: string; err: ProviderError }> = [];
    const completes: string[] = [];
    provider.onError((sid, err) => errors.push({ sid, err }));
    provider.onComplete((sid) => completes.push(sid));

    try {
      await provider.connect({ binaryPath: '/fake/codebuddy' });
      await provider.createSession({ sessionKey: 'A', cwd: tmpdir(), fresh: true });
      await provider.createSession({ sessionKey: 'B', cwd: tmpdir(), fresh: true });
      await provider.send('A', 'warm A');
      await provider.send('B', 'warm B');
      await vi.waitFor(() => {
        expect(completes.filter((s) => s === 'A')).toHaveLength(1);
        expect(completes.filter((s) => s === 'B')).toHaveLength(1);
      });

      // 1. Stale pre-send 401 from detached session A must NOT poison healthy sibling B.
      const aConnId = (provider as unknown as {
        sessions: Map<string, { isolatedTransport?: { multiplexedHandle?: { connectionId: string } } }>;
      }).sessions.get('A')!.isolatedTransport!.multiplexedHandle!.connectionId;
      blockSetModelForConn = aConnId;
      const aSend = provider.send('A', 'detached turn').then(() => undefined, () => undefined);
      await vi.waitFor(() => expect(rejectDetachedSetModel).toBeTypeOf('function'));
      await provider.detachSession('A');
      rejectDetachedSetModel!();
      await aSend;
      blockSetModelForConn = null;

      await expect(provider.send('B', 'still healthy')).resolves.toBeUndefined();
      await vi.waitFor(() => expect(completes.filter((s) => s === 'B')).toHaveLength(2));
      expect(errors.filter((e) => e.sid === 'B' && e.err.code === PROVIDER_ERROR_CODES.AUTH_FAILED)).toEqual([]);

      // 2. Genuine AUTH_FAILED + busy sibling defers recycle until sibling drains.
      await provider.createSession({ sessionKey: 'C', cwd: tmpdir(), fresh: true });
      await provider.send('B', 'busy-sibling');
      await vi.waitFor(() => expect(releaseSiblingPrompt).toBeTypeOf('function'));

      authFailActive = true;
      await expect(provider.send('C', 'fails auth')).rejects.toMatchObject({ code: PROVIDER_ERROR_CODES.AUTH_FAILED });
      await provider.refreshAuthAfterLogin({ source: 'retry' });
      expect(teardownCount).toBe(0); // Deferred while B is busy!

      // Drain sibling B -> deferred recycle tears down gen 1 and starts gen 2.
      releaseSiblingPrompt!();
      await vi.waitFor(() => expect(teardownCount).toBe(1));
      await vi.waitFor(() => expect(startCount).toBe(2));

      // Fresh credentials succeed on gen 2!
      authFailActive = false;
      await expect(provider.send('C', 'recovered after login')).resolves.toBeUndefined();
      await vi.waitFor(() => {
        const cPrompts = mock.postLog.filter((p) => p.method === 'session/prompt');
        expect(cPrompts.length).toBeGreaterThanOrEqual(5);
      });
    } finally {
      await provider.disconnect();
      await mock.close();
    }
  });

  it('falls back cleanly to shared stdio when CLI rejects streamable-http flags', async () => {
    const unsupportedCli = await writeFakeCliScript('old-cli.mjs', `#!/usr/bin/env node
process.stderr.write("error: unknown option '--acp-transport'\\n");
process.exit(2);
`);
    const directServer = new CodeBuddyStreamableHttpServer({
      resolveExecutable: () => ({ executable: process.execPath, prependArgs: [unsupportedCli] }),
      resolveEnv: () => ({ PATH: process.env.PATH }),
    });
    await expect(directServer.start()).rejects.toBeInstanceOf(StreamableHttpUnsupportedError);
    await directServer.dispose();

    const provider = new CodeBuddyInternationalProvider();
    const internals = provider as unknown as {
      startAcpServer: (config: Record<string, unknown>) => Promise<void>;
      getMultiplexedTransport: () => { getFallbackActive: () => boolean };
    };
    const startStdioSpy = vi.spyOn(internals, 'startAcpServer').mockResolvedValue();
    await provider.connect({ binaryPath: unsupportedCli });
    expect(internals.getMultiplexedTransport().getFallbackActive()).toBe(true);
    expect(startStdioSpy).toHaveBeenCalledTimes(1);
    await provider.disconnect();
  });
});
