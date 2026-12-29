import http from 'node:http';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CODEBUDDY_ACP_API_PATH,
  CODEBUDDY_ACP_CONNECT_PATH,
  CODEBUDDY_CONNECTION_ID_HEADER,
  CODEBUDDY_GATEWAY_PASSWORD_ENV,
  CODEBUDDY_REQUEST_HEADER,
  CODEBUDDY_SESSION_TOKEN_HEADER,
  CODEBUDDY_WEB_UI_HEADER,
  CodeBuddyStreamableHttpServer,
} from '../../src/agent/providers/codebuddy-streamable-http.js';
import { CodeBuddyChinaProvider } from '../../src/agent/providers/codebuddy.js';
import { PROVIDER_ERROR_CODES, type ProviderError } from '../../src/agent/transport-provider.js';

const tempDirs: string[] = [];

async function writeFakeCli(name: string, content: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'imcodes-cb-r2-'));
  tempDirs.push(dir);
  const fullPath = path.join(dir, name);
  await writeFile(fullPath, content, 'utf8');
  await chmod(fullPath, 0o755);
  return fullPath;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTestMuxServer(opts: {
  endpoint: string;
  password: string;
  fetchImpl?: typeof fetch;
  serverToken?: object;
}): CodeBuddyStreamableHttpServer {
  const srv = new CodeBuddyStreamableHttpServer({
    resolveExecutable: () => ({ executable: 'unused', prependArgs: [] }),
    resolveEnv: () => ({}),
    fetchImpl: opts.fetchImpl,
  });
  const internals = srv as unknown as {
    endpoint: string;
    password: string;
    serverToken: object;
    child: { killed: boolean; exitCode: number | null };
    knownSecrets: Set<string>;
  };
  internals.endpoint = opts.endpoint;
  internals.password = opts.password;
  internals.serverToken = opts.serverToken ?? {};
  internals.child = { killed: false, exitCode: null };
  internals.knownSecrets.add(opts.password);
  vi.spyOn(srv, 'isAlive').mockReturnValue(true);
  return srv;
}

function attachMuxServer(
  provider: CodeBuddyChinaProvider,
  getSrv: () => CodeBuddyStreamableHttpServer,
  hooks?: {
    onEnsure?: () => Promise<boolean>;
    onTeardown?: () => Promise<void>;
  },
) {
  const mux = (provider as unknown as {
    getMultiplexedTransport: () => {
      ensureServer: () => Promise<boolean>;
      openSessionStream: () => Promise<unknown>;
      teardownServer: () => Promise<void>;
      isServerAlive: () => boolean;
      getServerToken: () => object;
    };
  }).getMultiplexedTransport();
  vi.spyOn(mux, 'ensureServer').mockImplementation(async () => (hooks?.onEnsure ? hooks.onEnsure() : true));
  vi.spyOn(mux, 'openSessionStream').mockImplementation(() => getSrv().openSessionStream());
  vi.spyOn(mux, 'teardownServer').mockImplementation(async () => {
    if (hooks?.onTeardown) await hooks.onTeardown();
    else await getSrv().dispose();
  });
  vi.spyOn(mux, 'isServerAlive').mockImplementation(() => getSrv().isAlive());
  vi.spyOn(mux, 'getServerToken').mockImplementation(() => getSrv().getServerToken());
  return mux;
}

function makeMemoryMuxFetch(handlers: {
  onConnect?: (n: number) => Response | Promise<Response>;
  onGet?: (connId: string, signal: AbortSignal | null | undefined) => Response | Promise<Response>;
  onPost?: (connId: string, msg: Record<string, unknown>, signal: AbortSignal | null | undefined) => Response | Promise<Response>;
  onDelete?: (connId: string) => Response | Promise<Response>;
}): typeof fetch {
  let seq = 0;
  return (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const urlPath = new URL(url).pathname;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const connId = headers[CODEBUDDY_CONNECTION_ID_HEADER] ?? '';

    if (method === 'POST' && urlPath === CODEBUDDY_ACP_CONNECT_PATH) {
      seq += 1;
      if (handlers.onConnect) return handlers.onConnect(seq);
      return new Response(JSON.stringify({ connectionId: `c-${seq}`, sessionToken: `tok-${seq}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (method === 'GET' && urlPath === CODEBUDDY_ACP_API_PATH) {
      if (handlers.onGet) return handlers.onGet(connId, init?.signal);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(':ok\n\n'));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (method === 'DELETE' && urlPath === CODEBUDDY_ACP_API_PATH) {
      if (handlers.onDelete) return handlers.onDelete(connId);
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' && urlPath === CODEBUDDY_ACP_API_PATH) {
      const msg = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (handlers.onPost) return handlers.onPost(connId, msg, init?.signal);
      if (typeof msg.method !== 'string' || msg.id === undefined) {
        return new Response(null, { status: 202 });
      }
      if (msg.method === 'initialize') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (msg.method === 'session/load') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: String((msg.params as { sessionId?: string })?.sessionId ?? 'loaded') },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (msg.method === 'session/new') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: `new-${connId}` },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('CodeBuddy streamable-http Round 2 rework counterexamples', () => {
  it('P0-1: isolates interleaved deltas, tool calls, and approvals when two connections load the same resumeId', async () => {
    const sharedResumeId = 'shared-resume-id-123';
    const approvals: Array<{ sid: string; title?: string }> = [];
    const deltas: Array<{ sid: string; text: string }> = [];
    const completes: Array<{ sid: string; text: string }> = [];

    const fetchImpl = makeMemoryMuxFetch({
      onPost: async (connId, msg) => {
        if (typeof msg.method !== 'string' || msg.id === undefined) {
          return new Response(null, { status: 202 });
        }
        if (msg.method === 'initialize') {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: {} },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (msg.method === 'session/load') {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: sharedResumeId },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (msg.method === 'session/prompt') {
          const tag = connId === 'c-1' ? 'fromA' : 'fromB';
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const emit = (payload: unknown) => {
                controller.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify(payload)}\n\n`));
              };
              emit({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: sharedResumeId,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: tag } },
                },
              });
              emit({
                jsonrpc: '2.0',
                id: `perm-${tag}`,
                method: 'session/request_permission',
                params: {
                  sessionId: sharedResumeId,
                  toolCall: { toolCallId: `tc-${tag}`, title: `tool-${tag}` },
                  options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
                },
              });
              setTimeout(() => {
                emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
                controller.close();
              }, 20);
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const srv = createTestMuxServer({ endpoint: 'http://127.0.0.1:45555', password: 'pw-1234567890-1234567890', fetchImpl });
    const provider = new CodeBuddyChinaProvider();
    attachMuxServer(provider, () => srv);
    provider.onDelta((sid, d) => { if (d.type === 'text') deltas.push({ sid, text: d.delta }); });
    provider.onComplete((sid, m) => completes.push({ sid, text: m.content }));
    provider.onApprovalRequest!((sid, req) => {
      approvals.push({ sid, title: req.tool });
      provider.respondToApproval!(req.id, { approved: true });
    });

    try {
      await provider.connect({ binaryPath: '/fake/cb', dangerouslySkipPermissions: false } as never);
      await provider.createSession({ sessionKey: 'A', cwd: tmpdir(), resumeId: sharedResumeId });
      await provider.createSession({ sessionKey: 'B', cwd: tmpdir(), resumeId: sharedResumeId });
      await Promise.all([provider.send('A', 'hi A'), provider.send('B', 'hi B')]);
      await vi.waitFor(() => expect(completes).toHaveLength(2));

      expect(completes.find((c) => c.sid === 'A')!.text).toBe('fromA');
      expect(completes.find((c) => c.sid === 'B')!.text).toBe('fromB');
      expect(deltas.filter((d) => d.sid === 'A').map((d) => d.text).join('')).toBe('fromA');
      expect(deltas.filter((d) => d.sid === 'B').map((d) => d.text).join('')).toBe('fromB');
      expect(approvals.find((a) => a.sid === 'A')?.title).toBe('tool-fromA');
      expect(approvals.find((a) => a.sid === 'B')?.title).toBe('tool-fromB');
    } finally {
      await provider.disconnect();
    }
  });

  it('P0-2: releases sharedSessionReadyInFlight after /connect 503 so refreshAuthAfterLogin recycles without retrying E', async () => {
    const fetchImpl = makeMemoryMuxFetch({
      onConnect: () => new Response(JSON.stringify({ error: 'limit' }), { status: 503 }),
    });
    const srv = createTestMuxServer({ endpoint: 'http://127.0.0.1:45556', password: 'pw-1234567890-1234567890', fetchImpl });
    const provider = new CodeBuddyChinaProvider();
    let teardownCalls = 0;
    attachMuxServer(provider, () => srv, {
      onTeardown: async () => {
        teardownCalls += 1;
        await srv.dispose();
      },
    });

    try {
      await provider.connect({ binaryPath: '/fake/cb' });
      await provider.createSession({ sessionKey: 'E', cwd: tmpdir(), fresh: true });
      await expect(provider.send('E', 'hit 503')).rejects.toThrow(/503/);

      const internals = provider as unknown as {
        sharedSessionReadyInFlight: Set<string>;
        pendingSharedRecycle: boolean;
      };
      expect(internals.sharedSessionReadyInFlight.has('E')).toBe(false);
      await provider.refreshAuthAfterLogin({ source: 'login' });
      expect(teardownCalls).toBe(1);
      expect(internals.pendingSharedRecycle).toBe(false);
    } finally {
      await provider.disconnect();
    }
  });

  it('P0-3: poisons shared server token on genuine prompt/new/load AUTH_FAILED so stale generation blocks new prompts', async () => {
    const runAuthCase = async (failMethod: 'session/prompt' | 'session/new' | 'session/load') => {
      let gen = 0;
      let serverPromptsOnGen1 = 0;
      let failAuth = true;
      const makeSrv = () => {
        gen += 1;
        const myGen = gen;
        return createTestMuxServer({
          endpoint: 'http://127.0.0.1:45557',
          password: 'pw-1234567890-1234567890',
          serverToken: { gen: myGen },
          fetchImpl: makeMemoryMuxFetch({
            onPost: async (connId, msg) => {
              if (typeof msg.method !== 'string' || msg.id === undefined) {
                return new Response(null, { status: 202 });
              }
              if (msg.method === 'initialize') {
                return new Response(JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { protocolVersion: 1, agentCapabilities: {} },
                }), { status: 200, headers: { 'content-type': 'application/json' } });
              }
              if (failAuth && msg.method === failMethod) {
                return new Response(JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32000, message: '401 Unauthorized' },
                }), { status: 200, headers: { 'content-type': 'application/json' } });
              }
              if (msg.method === 'session/prompt') {
                if (myGen === 1) serverPromptsOnGen1 += 1;
                return new Response(JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: { stopReason: 'end_turn' },
                }), { status: 200, headers: { 'content-type': 'application/json' } });
              }
              return new Response(JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: `s-${connId}-${myGen}` },
              }), { status: 200, headers: { 'content-type': 'application/json' } });
            },
          }),
        });
      };

      let active = makeSrv();
      const provider = new CodeBuddyChinaProvider();
      let teardowns = 0;
      let starts = 0;
      attachMuxServer(provider, () => active, {
        onEnsure: async () => {
          starts += 1;
          if (starts > 1) active = makeSrv();
          return true;
        },
        onTeardown: async () => {
          teardowns += 1;
          await active.dispose();
        },
      });
      const errors: Array<{ sid: string; code: string }> = [];
      provider.onError((sid, e) => errors.push({ sid, code: e.code }));

      try {
        await provider.connect({ binaryPath: '/fake/cb' });
        await provider.createSession({
          sessionKey: 'C',
          cwd: tmpdir(),
          ...(failMethod === 'session/load' ? { resumeId: 'prev-c' } : { fresh: true }),
        });
        await provider.createSession({ sessionKey: 'D', cwd: tmpdir(), fresh: true });

        if (failMethod === 'session/prompt') {
          await provider.send('C', 'trigger auth fail');
          await vi.waitFor(() => expect(errors.some((e) => e.sid === 'C' && e.code === PROVIDER_ERROR_CODES.AUTH_FAILED)).toBe(true));
        } else {
          await expect(provider.send('C', 'trigger auth fail')).rejects.toMatchObject({
            code: PROVIDER_ERROR_CODES.AUTH_FAILED,
          });
        }

        // Deferred recycle runs once C finishes; no extra prompt ever lands on poisoned gen 1!
        await vi.waitFor(() => expect(teardowns).toBe(1));
        expect(serverPromptsOnGen1).toBe(0);

        failAuth = false;
        await expect(provider.send('D', 'after auth recovery')).resolves.toBeUndefined();
      } finally {
        await provider.disconnect();
      }
    };

    await runAuthCase('session/prompt');
    await runAuthCase('session/new');
    await runAuthCase('session/load');
  });

  it('P0-4: aborts active GET SSE signal on endSession even when DELETE returns 500 or leaves GET open', async () => {
    const getSignals: AbortSignal[] = [];
    const deleted: string[] = [];
    const fetchImpl = makeMemoryMuxFetch({
      onGet: (_connId, signal) => {
        if (signal) getSignals.push(signal);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(':ok\n\n'));
            signal?.addEventListener('abort', () => {
              try { controller.close(); } catch { /* noop */ }
            }, { once: true });
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
      onDelete: (connId) => {
        deleted.push(connId);
        // Simulate DELETE failing (500) and NOT closing server GET stream.
        return new Response('boom', { status: 500 });
      },
    });

    const srv = createTestMuxServer({ endpoint: 'http://127.0.0.1:45558', password: 'pw-1234567890-1234567890', fetchImpl });
    const provider = new CodeBuddyChinaProvider();
    attachMuxServer(provider, () => srv);

    try {
      await provider.connect({ binaryPath: '/fake/cb' });
      await provider.createSession({ sessionKey: 's1', cwd: tmpdir(), fresh: true });
      await provider.send('s1', 'open get sse');
      expect(getSignals).toHaveLength(1);
      expect(getSignals[0]!.aborted).toBe(false);

      await provider.endSession('s1');
      expect(deleted).toHaveLength(1);
      expect(getSignals[0]!.aborted).toBe(true);
    } finally {
      await provider.disconnect();
    }
  });

  it('P0-5: fails only the affected session cleanly when requestPermission reply or session/cancel POST fails', async () => {
    const errors: Array<{ sid: string; code: string }> = [];
    const completes: string[] = [];
    let releaseB: (() => void) | undefined;

    const fetchImpl = makeMemoryMuxFetch({
      onPost: async (connId, msg) => {
        if (typeof msg.method !== 'string' && msg.id === 'perm-fail') {
          return new Response(JSON.stringify({ error: 'limit' }), { status: 503 });
        }
        if (msg.method === 'session/cancel' && connId === 'c-2') {
          throw new Error('cancel network failure');
        }
        if (msg.method === 'initialize') {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: {} },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (msg.method === 'session/new') {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: `s-${connId}` },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (msg.method === 'session/set_model') {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {},
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (msg.method === 'session/prompt') {
          const text = String((msg.params as { prompt?: Array<{ text?: string }> })?.prompt?.[0]?.text ?? '');
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              if (text === 'perm-reply-fail') {
                controller.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify({
                  jsonrpc: '2.0',
                  id: 'perm-fail',
                  method: 'session/request_permission',
                  params: {
                    sessionId: (msg.params as { sessionId: string }).sessionId,
                    toolCall: { toolCallId: 'tc-1', title: 'Edit' },
                    options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
                  },
                })}\n\n`));
              } else if (text === 'healthy-sibling') {
                releaseB = () => {
                  controller.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: { stopReason: 'end_turn' },
                  })}\n\n`));
                  controller.close();
                };
              }
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response(null, { status: 202 });
      },
    });

    const srv = createTestMuxServer({ endpoint: 'http://127.0.0.1:45559', password: 'pw-1234567890-1234567890', fetchImpl });
    const provider = new CodeBuddyChinaProvider();
    attachMuxServer(provider, () => srv);
    provider.onError((sid, e) => errors.push({ sid, code: e.code }));
    provider.onComplete((sid) => completes.push(sid));

    try {
      await provider.connect({ binaryPath: '/fake/cb' });
      await provider.createSession({ sessionKey: 'A', cwd: tmpdir(), fresh: true });
      await provider.createSession({ sessionKey: 'B', cwd: tmpdir(), fresh: true });

      await provider.send('A', 'perm-reply-fail');
      await provider.send('B', 'healthy-sibling');
      await vi.waitFor(() => expect(errors.some((e) => e.sid === 'A' && e.code === PROVIDER_ERROR_CODES.CONNECTION_LOST)).toBe(true));

      // Sibling B must still be healthy and complete cleanly!
      expect(releaseB).toBeTypeOf('function');
      releaseB!();
      await vi.waitFor(() => expect(completes).toContain('B'));
      expect(errors.filter((e) => e.sid === 'B')).toEqual([]);

      // Also verify session/cancel POST network failure settles cleanly on B without hanging.
      await provider.send('B', 'cancel-fail-turn');
      await provider.cancel('B');
      await vi.waitFor(() => expect(errors.some((e) => e.sid === 'B' && e.code === PROVIDER_ERROR_CODES.CONNECTION_LOST)).toBe(true));
    } finally {
      await provider.disconnect();
    }
  });

  it('P0-6: keeps peak PID count at 1 when upgrading from fallback stdio to streamable-http', async () => {
    const cli = await writeFakeCli('upgrade-cli.mjs', `#!/usr/bin/env node
process.stderr.write("error: unknown option '--acp-transport'\\n");
process.exit(2);
`);
    const pidLog: string[] = [];
    let activePids = 0;
    let peakPids = 0;
    const provider = new CodeBuddyChinaProvider();
    const internals = provider as unknown as {
      startAcpServer: () => Promise<void>;
      teardownChild: () => Promise<void>;
      child: { killed: boolean; exitCode: number | null; signalCode: null } | null;
      connection: { newSession: () => Promise<unknown>; closeSession: () => Promise<unknown> } | null;
      initPromise: Promise<void> | null;
      hasExecutableFingerprintChangedForHost: () => boolean;
      getMultiplexedTransport: () => {
        ensureServer: (cfg: unknown, opts?: { refreshExecutable?: boolean }) => Promise<boolean>;
        getFallbackActive: () => boolean;
        hasServerExecutableChanged: () => boolean;
        isServerAlive: () => boolean;
        getServerToken: () => object;
      };
    };

    let upgraded = false;
    vi.spyOn(internals, 'hasExecutableFingerprintChangedForHost').mockImplementation(() => upgraded);
    vi.spyOn(internals, 'startAcpServer').mockImplementation(async () => {
      activePids += 1;
      peakPids = Math.max(peakPids, activePids);
      pidLog.push(`stdio-start:${activePids}`);
      internals.child = { killed: false, exitCode: null, signalCode: null };
      internals.connection = {
        newSession: vi.fn(async () => ({
          sessionId: 'stdio-probe',
          models: { currentModelId: 'hy4std', availableModels: [{ modelId: 'hy4std', name: 'Hy4' }] },
        })),
        closeSession: vi.fn(async () => ({})),
      };
      internals.initPromise = Promise.resolve();
    });
    vi.spyOn(internals, 'teardownChild').mockImplementation(async () => {
      if (internals.child) {
        activePids -= 1;
        pidLog.push(`stdio-stop:${activePids}`);
      }
      internals.child = null;
      internals.connection = null;
      internals.initPromise = null;
    });

    const mux = internals.getMultiplexedTransport();
    const srvInternals = (provider as unknown as { streamableHttpServer: CodeBuddyStreamableHttpServer }).streamableHttpServer;
    vi.spyOn(srvInternals, 'start').mockImplementation(async () => {
      if (!upgraded) {
        const { StreamableHttpUnsupportedError } = await import('../../src/agent/providers/codebuddy-streamable-http.js');
        throw new StreamableHttpUnsupportedError('old binary');
      }
      activePids += 1;
      peakPids = Math.max(peakPids, activePids);
      pidLog.push(`http-start:${activePids}`);
    });
    vi.spyOn(srvInternals, 'dispose').mockImplementation(async () => {
      if (upgraded && activePids > 0 && !internals.child) {
        activePids -= 1;
        pidLog.push(`http-stop:${activePids}`);
      }
    });
    vi.spyOn(srvInternals, 'isAlive').mockImplementation(() => upgraded && activePids > 0 && !internals.child);

    try {
      // 1. Old binary falls back to stdio (PID count = 1).
      await provider.connect({ binaryPath: cli });
      expect(mux.getFallbackActive()).toBe(true);
      expect(peakPids).toBe(1);

      // 2. Binary upgrades on disk: fallback stays active until clean teardown!
      upgraded = true;
      expect(mux.getFallbackActive()).toBe(true);
      expect(mux.hasServerExecutableChanged()).toBe(true);

      // 3. listModels() tears down stdio BEFORE starting HTTP — peak PID stays strictly 1!
      vi.spyOn(srvInternals, 'openSessionStream').mockResolvedValue({
        connectionId: 'up-1',
        stream: {
          readable: new ReadableStream({ start(c) { c.close(); } }),
          writable: new WritableStream({ write() {} }),
        },
        child: null,
        serverToken: {},
        close: async () => {},
        onServerExit: () => () => {},
      });
      await provider.listModels(true);
      expect(peakPids).toBe(1);
      expect(pidLog).toEqual(['stdio-start:1', 'stdio-stop:0', 'http-start:1']);
    } finally {
      await provider.disconnect();
    }
  });

  it('P0-7: lists paginated sessions on cold start and after last session closes, sending DELETE afterward', async () => {
    const deleted: string[] = [];
    const fetchImpl = makeMemoryMuxFetch({
      onPost: async (_connId, msg) => {
        if (msg.method === 'initialize') {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (msg.method === 'session/list') {
          const cursor = (msg.params as { cursor?: string })?.cursor;
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: cursor === 'p2'
              ? { sessions: [{ sessionId: 'hist-2', cwd: '/tmp/proj', title: 'Second' }] }
              : { sessions: [{ sessionId: 'hist-1', cwd: '/tmp/proj', title: 'First' }], nextCursor: 'p2' },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      onDelete: (connId) => {
        deleted.push(connId);
        return new Response(null, { status: 204 });
      },
    });

    const srv = createTestMuxServer({ endpoint: 'http://127.0.0.1:45560', password: 'pw-1234567890-1234567890', fetchImpl });
    const provider = new CodeBuddyChinaProvider();
    attachMuxServer(provider, () => srv);

    try {
      await provider.connect({ binaryPath: '/fake/cb' });
      const coldList = await provider.listSessions({ directory: '/tmp/proj' });
      expect(coldList.map((s) => s.key)).toEqual(['hist-1', 'hist-2']);
      expect(deleted).toHaveLength(1);

      await provider.createSession({ sessionKey: 'temp', cwd: '/tmp/proj', fresh: true });
      await provider.endSession('temp');
      const afterCloseList = await provider.listSessions({ directory: '/tmp/proj' });
      expect(afterCloseList.map((s) => s.key)).toEqual(['hist-1', 'hist-2']);
      expect(deleted).toHaveLength(2);
    } finally {
      await provider.disconnect();
    }
  });

  it('P0-8: waits for complete line before parsing endpoint so split port digits never leak credentials to truncated port', async () => {
    const cli = await writeFakeCli('split-port-cli.mjs', `#!/usr/bin/env node
import http from 'node:http';
const pw = process.env.${CODEBUDDY_GATEWAY_PASSWORD_ENV};
const s = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: req.headers.authorization === 'Bearer ' + pw }));
});
s.listen(0, '127.0.0.1', () => {
  const port = String(s.address().port);
  const split = Math.max(1, Math.floor(port.length / 2));
  process.stdout.write('\\x1b[32mEndpoint\\x1b[0m    http://127.0.0.1:' + port.slice(0, split));
  setTimeout(() => {
    process.stdout.write(port.slice(split) + '\\r\\n');
  }, 40);
});
process.on('SIGTERM', () => s.close(() => process.exit(0)));
`);

    const srv = new CodeBuddyStreamableHttpServer({
      resolveExecutable: () => ({ executable: process.execPath, prependArgs: [cli] }),
      resolveEnv: () => ({ PATH: process.env.PATH }),
    });
    try {
      await srv.start();
      const ep = srv.getEndpoint()!;
      expect(ep).toMatch(/^http:\/\/127\.0\.0\.1:\d{4,5}$/);
    } finally {
      await srv.dispose();
    }
  });

  it('SIGKILL during 2 actively in-flight prompts settles both cleanly and recovers on a single fresh server', async () => {
    const cli = await writeFakeCli('inflight-crash-cli.mjs', `#!/usr/bin/env node
import http from 'node:http';
import { randomUUID } from 'node:crypto';
const conns = new Map();
const s = http.createServer(async (req, res) => {
  const urlPath = (req.url || '').split('?')[0];
  if (req.method === 'POST' && urlPath === '${CODEBUDDY_ACP_CONNECT_PATH}') {
    const cid = 'c-' + randomUUID().slice(0, 6);
    const tok = 't-' + randomUUID();
    conns.set(cid, { tok, sse: null });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ connectionId: cid, sessionToken: tok }));
    return;
  }
  const cid = String(req.headers['${CODEBUDDY_CONNECTION_ID_HEADER}'] || '');
  const conn = conns.get(cid);
  if (!conn) {
    res.writeHead(409); res.end(); return;
  }
  if (req.method === 'GET') {
    conn.sse = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(':ok\\n\\n');
    return;
  }
  if (req.method === 'DELETE') {
    conns.delete(cid);
    res.writeHead(204); res.end(); return;
  }
  if (req.method === 'POST' && urlPath === '${CODEBUDDY_ACP_API_PATH}') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof msg.method !== 'string' || msg.id === undefined) {
      res.writeHead(202); res.end(); return;
    }
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }));
      return;
    }
    if (msg.method === 'session/new' || msg.method === 'session/load') {
      const sid = msg.params?.sessionId || ('s-' + cid);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } }));
      return;
    }
    if (msg.method === 'session/prompt') {
      const text = msg.params?.prompt?.[0]?.text || '';
      if (text === 'recover') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
        return;
      }
      // Keep SSE open in-flight until SIGKILL!
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(':ok\\n\\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
    return;
  }
  res.writeHead(404); res.end();
});
s.listen(0, '127.0.0.1', () => {
  process.stdout.write('Endpoint http://127.0.0.1:' + s.address().port + '\\n');
});
`);

    const provider = new CodeBuddyChinaProvider();
    const errors: Array<{ sid: string; code: string }> = [];
    const completes: string[] = [];
    provider.onError((sid, e) => errors.push({ sid, code: e.code }));
    provider.onComplete((sid) => completes.push(sid));

    try {
      await provider.connect({ binaryPath: cli });
      await provider.createSession({ sessionKey: 's1', cwd: tmpdir(), fresh: true });
      await provider.createSession({ sessionKey: 's2', cwd: tmpdir(), fresh: true });
      await Promise.all([
        provider.send('s1', 'hang-1'),
        provider.send('s2', 'hang-2'),
      ]);

      const srv = (provider as unknown as { streamableHttpServer: CodeBuddyStreamableHttpServer }).streamableHttpServer;
      const firstPid = srv.getChild()!.pid!;
      srv.getChild()!.kill('SIGKILL');

      await vi.waitFor(() => {
        expect(errors.some((e) => e.sid === 's1')).toBe(true);
        expect(errors.some((e) => e.sid === 's2')).toBe(true);
      });

      // Recovery on ONE fresh server process!
      await provider.send('s1', 'recover');
      await vi.waitFor(() => expect(completes).toContain('s1'));
      const secondPid = srv.getChild()!.pid!;
      expect(secondPid).not.toBe(firstPid);
    } finally {
      await provider.disconnect();
    }
  });

  it('R2-P0-1: non-fresh rebind on same route disposes old mux handle while preserving resumeId so new state receives deltas and approvals cleanly', async () => {
    const sharedResumeId = 'rebind-resume-id-456';
    const approvals: Array<{ sid: string; title?: string }> = [];
    const deltas: Array<{ sid: string; text: string }> = [];
    const completes: Array<{ sid: string; text: string }> = [];
    const deleted: string[] = [];
    let connectCount = 0;

    const fetchImpl = makeMemoryMuxFetch({
      onConnect: () => {
        connectCount += 1;
        return new Response(JSON.stringify({ connectionId: `c-${connectCount}`, sessionToken: `tok-${connectCount}` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      onDelete: (connId) => {
        deleted.push(connId);
        return new Response(null, { status: 204 });
      },
      onPost: async (connId, msg) => {
        if (typeof msg.method !== 'string' || msg.id === undefined) {
          return new Response(null, { status: 202 });
        }
        if (msg.method === 'initialize') {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: {} },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (msg.method === 'session/load') {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: sharedResumeId },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (msg.method === 'session/prompt') {
          const text = String((msg.params as { prompt?: Array<{ text?: string }> })?.prompt?.[0]?.text ?? '');
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const emit = (payload: unknown) => {
                controller.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify(payload)}\n\n`));
              };
              emit({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: sharedResumeId,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
                },
              });
              if (text === 'A-after-rebind') {
                emit({
                  jsonrpc: '2.0',
                  id: 'perm-after-rebind',
                  method: 'session/request_permission',
                  params: {
                    sessionId: sharedResumeId,
                    toolCall: { toolCallId: 'tc-rebind', title: 'tool-rebind' },
                    options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
                  },
                });
              }
              setTimeout(() => {
                emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
                controller.close();
              }, 20);
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' } });
      },
    });

    const srv = createTestMuxServer({ endpoint: 'http://127.0.0.1:45561', password: 'pw-1234567890-1234567890', fetchImpl });
    const provider = new CodeBuddyChinaProvider();
    attachMuxServer(provider, () => srv);
    provider.onDelta((sid, d) => { if (d.type === 'text') deltas.push({ sid, text: d.delta }); });
    provider.onComplete((sid, m) => completes.push({ sid, text: m.content }));
    provider.onApprovalRequest!((sid, req) => {
      approvals.push({ sid, title: req.tool });
      provider.respondToApproval!(req.id, { approved: true });
    });

    try {
      await provider.connect({ binaryPath: '/fake/cb', dangerouslySkipPermissions: false } as never);
      await provider.createSession({ sessionKey: 'A', cwd: tmpdir(), resumeId: sharedResumeId });
      await provider.createSession({ sessionKey: 'B', cwd: tmpdir(), resumeId: sharedResumeId });
      await Promise.all([provider.send('A', 'fromA'), provider.send('B', 'fromB')]);
      await vi.waitFor(() => expect(completes).toHaveLength(2));

      // Non-fresh rebind on A must close A's old handle (c-1) and open a fresh handle (c-3) bound to the new state!
      await provider.createSession({ sessionKey: 'A', cwd: tmpdir(), resumeId: sharedResumeId, fresh: false });
      expect(deleted).toEqual(['c-1']);

      completes.length = 0;
      deltas.length = 0;
      await Promise.all([provider.send('A', 'A-after-rebind'), provider.send('B', 'B-stable')]);
      await vi.waitFor(() => expect(completes).toHaveLength(2));

      expect(connectCount).toBe(3);
      expect(completes.find((c) => c.sid === 'A')!.text).toBe('A-after-rebind');
      expect(completes.find((c) => c.sid === 'B')!.text).toBe('B-stable');
      expect(deltas.filter((d) => d.sid === 'A').map((d) => d.text).join('')).toBe('A-after-rebind');
      expect(approvals.some((a) => a.sid === 'A' && a.title === 'tool-rebind')).toBe(true);
    } finally {
      await provider.disconnect();
    }
  });

  it('R2-P0-2: late 401 from cancelled new/load/prompt never poisons healthy sibling or blocks new session C', async () => {
    const runCase = async (phase: 'session/new' | 'session/load' | 'session/prompt') => {
      let releaseB: (() => void) | undefined;
      let rejectCancelledA: (() => void) | undefined;
      const completes: string[] = [];
      const errors: Array<{ sid: string; code: string }> = [];

      const fetchImpl = makeMemoryMuxFetch({
        onPost: async (connId, msg) => {
          if (typeof msg.method !== 'string' || msg.id === undefined) {
            return new Response(null, { status: 202 });
          }
          if (msg.method === 'initialize') {
            return new Response(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: {} },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (msg.method === phase && connId === 'c-2') {
            await new Promise<void>((resolve) => { rejectCancelledA = resolve; });
            return new Response(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32000, message: '401 Unauthorized late after cancel' },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (msg.method === 'session/prompt') {
            const text = String((msg.params as { prompt?: Array<{ text?: string }> })?.prompt?.[0]?.text ?? '');
            if (text === 'busy-B') {
              const enc = new TextEncoder();
              const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                  releaseB = () => {
                    controller.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify({
                      jsonrpc: '2.0',
                      id: msg.id,
                      result: { stopReason: 'end_turn' },
                    })}\n\n`));
                    controller.close();
                  };
                },
              });
              return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
            }
          }
          if (msg.method === 'session/new' || msg.method === 'session/load') {
            return new Response(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: String((msg.params as { sessionId?: string })?.sessionId ?? `s-${connId}`) },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn' },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      });

      const srv = createTestMuxServer({ endpoint: 'http://127.0.0.1:45562', password: 'pw-1234567890-1234567890', fetchImpl });
      const provider = new CodeBuddyChinaProvider();
      attachMuxServer(provider, () => srv);
      provider.onComplete((sid) => completes.push(sid));
      provider.onError((sid, e) => errors.push({ sid, code: e.code }));

      try {
        await provider.connect({ binaryPath: '/fake/cb' });
        await provider.createSession({ sessionKey: 'B', cwd: tmpdir(), fresh: true });
        await provider.createSession({
          sessionKey: 'A',
          cwd: tmpdir(),
          ...(phase === 'session/load' ? { resumeId: 'prev-a' } : { fresh: true }),
        });
        await provider.createSession({ sessionKey: 'C', cwd: tmpdir(), fresh: true });

        await provider.send('B', 'busy-B');
        await vi.waitFor(() => expect(releaseB).toBeTypeOf('function'));

        let aSendError: { code?: string } | undefined;
        const aSend = provider.send('A', 'trigger-A').then(
          () => undefined,
          (err: unknown) => { aSendError = err as { code?: string }; },
        );
        await vi.waitFor(() => expect(rejectCancelledA).toBeTypeOf('function'));

        await provider.cancel('A');
        rejectCancelledA!();
        await aSend;
        await vi.waitFor(() => expect(errors.some((e) => e.sid === 'A')).toBe(true));

        // Cancelled A's late 401 MUST settle as CANCELLED (never AUTH_FAILED)
        // and MUST NOT poison the shared server token or block C!
        if (phase === 'session/prompt') {
          expect(aSendError).toBeUndefined();
        } else {
          expect(aSendError?.code).toBe(PROVIDER_ERROR_CODES.CANCELLED);
        }
        expect(errors.filter((e) => e.sid === 'A')).toEqual([{ sid: 'A', code: PROVIDER_ERROR_CODES.CANCELLED }]);
        expect(errors.some((e) => e.code === PROVIDER_ERROR_CODES.AUTH_FAILED)).toBe(false);
        const internals = provider as unknown as {
          sharedAuthFailedServerToken: object | null;
          pendingSharedRecycle: boolean;
        };
        expect(internals.sharedAuthFailedServerToken).toBeNull();
        expect(internals.pendingSharedRecycle).toBe(false);

        await expect(provider.send('C', 'after-cancel-A')).resolves.toBeUndefined();
        await vi.waitFor(() => expect(completes).toContain('C'));
        expect(errors.filter((e) => e.sid === 'C')).toEqual([]);

        releaseB!();
        await vi.waitFor(() => expect(completes).toContain('B'));
        expect(errors.filter((e) => e.sid === 'B')).toEqual([]);
        expect(errors.some((e) => e.code === PROVIDER_ERROR_CODES.AUTH_FAILED)).toBe(false);
      } finally {
        await provider.disconnect();
      }
    };

    await runCase('session/new');
    await runCase('session/load');
    await runCase('session/prompt');
  });

  it('sends x-codebuddy-request and x-codebuddy-web-ui headers across connect, GET, POST, and DELETE and keeps 3 concurrent sessions alive', async () => {
    const encoder = new TextEncoder();
    const seenHeaders: Array<{ method: string; path: string; headers: Headers }> = [];
    const webUiCapable = new Map<string, boolean>();
    const sseControllers = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    const tornDown = new Set<string>();
    const connToSession = new Map<string, string>();
    const pendingPrompts = new Map<string, { id: unknown; connId: string; sessionId: string; text: string }>();
    let currentConnId: string | null = null;
    let seq = 0;

    const sendSse = (connId: string, payload: Record<string, unknown>) => {
      if (tornDown.has(connId)) return;
      const ctrl = sseControllers.get(connId);
      if (!ctrl) return;
      try {
        ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      } catch {
        // stream closed
      }
    };

    const fetchImpl: typeof fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const urlPath = new URL(url).pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      seenHeaders.push({ method, path: urlPath, headers });

      const connId = headers.get(CODEBUDDY_CONNECTION_ID_HEADER) ?? '';

      if (method === 'POST' && urlPath === CODEBUDDY_ACP_CONNECT_PATH) {
        seq += 1;
        const id = `c-wu-${seq}`;
        const hasBoth = headers.get(CODEBUDDY_REQUEST_HEADER) === '1'
          && headers.get(CODEBUDDY_WEB_UI_HEADER) === '1';
        webUiCapable.set(id, hasBoth);
        return new Response(JSON.stringify({ connectionId: id, sessionToken: `tok-wu-${seq}` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'GET' && urlPath === CODEBUDDY_ACP_API_PATH) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            sseControllers.set(connId, controller);
            controller.enqueue(encoder.encode(':ok\n\n'));
          },
          cancel() {
            sseControllers.delete(connId);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }

      if (method === 'DELETE' && urlPath === CODEBUDDY_ACP_API_PATH) {
        sseControllers.delete(connId);
        return new Response(null, { status: 204 });
      }

      if (method === 'POST' && urlPath === CODEBUDDY_ACP_API_PATH) {
        const msg = JSON.parse(String(init?.body ?? '{}')) as {
          id?: unknown;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (msg.method === 'initialize') {
          sendSse(connId, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          const sid = `sid-${connId}`;
          connToSession.set(connId, sid);
          // Mirror CodeBuddy SessionManager.setCurrent(): tear down any previous
          // session's result subscription unless it was granted webUiAcp: true.
          if (currentConnId && currentConnId !== connId && !webUiCapable.get(currentConnId)) {
            tornDown.add(currentConnId);
          }
          currentConnId = connId;
          sendSse(connId, { jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } });
        } else if (msg.method === 'session/prompt') {
          const prompt = msg.params?.prompt as Array<{ text?: string }> | undefined;
          const text = prompt?.map((p) => p.text ?? '').join('') ?? '';
          const sessionId = connToSession.get(connId) ?? String(msg.params?.sessionId ?? '');
          const key = `${connId}:${String(msg.id)}`;
          pendingPrompts.set(key, { id: msg.id, connId, sessionId, text });
          if (pendingPrompts.size >= 3 || text.startsWith('ALT_')) {
            const batch = [...pendingPrompts.entries()];
            pendingPrompts.clear();
            queueMicrotask(() => {
              for (const [, p] of batch) {
                sendSse(p.connId, {
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: p.sessionId,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: `ECHO:${p.text}` },
                    },
                  },
                });
                sendSse(p.connId, { jsonrpc: '2.0', id: p.id, result: { stopReason: 'end_turn' } });
              }
            });
          }
        } else if (msg.id !== undefined) {
          sendSse(connId, { jsonrpc: '2.0', id: msg.id, result: {} });
        }
        return new Response(null, { status: 202 });
      }

      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const srv = createTestMuxServer({
      endpoint: 'http://127.0.0.1:45570',
      password: 'pw-webui-1234567890',
      fetchImpl,
    });
    const provider = new CodeBuddyChinaProvider();
    attachMuxServer(provider, () => srv);
    const texts = new Map<string, string>();
    const completes: string[] = [];
    const errors: Array<{ sid: string; code: string }> = [];
    provider.onDelta((sid, delta) => {
      if (delta.type === 'text') texts.set(sid, (texts.get(sid) ?? '') + delta.delta);
    });
    provider.onComplete((sid) => completes.push(sid));
    provider.onError((sid, err) => errors.push({ sid, code: err.code }));

    const completeCount = (sid: string): number => completes.filter((s) => s === sid).length;

    try {
      await provider.connect({ binaryPath: '/fake/cb' });
      await Promise.all([
        provider.createSession({ sessionKey: 's1', cwd: tmpdir(), fresh: true }),
        provider.createSession({ sessionKey: 's2', cwd: tmpdir(), fresh: true }),
        provider.createSession({ sessionKey: 's3', cwd: tmpdir(), fresh: true }),
      ]);

      // 3 concurrent prompts across all 3 sessions over one shared server.
      await Promise.all([
        provider.send('s1', 'CONC_A'),
        provider.send('s2', 'CONC_B'),
        provider.send('s3', 'CONC_C'),
      ]);
      await vi.waitFor(() => {
        expect(texts.get('s1')).toContain('ECHO:CONC_A');
        expect(texts.get('s2')).toContain('ECHO:CONC_B');
        expect(texts.get('s3')).toContain('ECHO:CONC_C');
        expect(completeCount('s1')).toBe(1);
        expect(completeCount('s2')).toBe(1);
        expect(completeCount('s3')).toBe(1);
      });
      expect(errors).toEqual([]);

      // Follow-up alternating turns keep all 3 sessions responsive and finish with onComplete.
      for (const [sid, tag] of [['s2', 'ALT_2'], ['s1', 'ALT_1'], ['s3', 'ALT_3']] as const) {
        const before = completeCount(sid);
        await provider.send(sid, tag);
        await vi.waitFor(() => {
          expect(texts.get(sid)).toContain(`ECHO:${tag}`);
          expect(completeCount(sid)).toBe(before + 1);
        });
      }
      expect(completeCount('s1')).toBe(2);
      expect(completeCount('s2')).toBe(2);
      expect(completeCount('s3')).toBe(2);
      expect(errors).toEqual([]);
      expect(tornDown.size).toBe(0);

      // Verify extra headers (including mixed/duplicate casing) cannot override or merge into
      // Authorization, x-codebuddy-request, or x-codebuddy-web-ui when parsed by native Headers.
      const protectedRaw = (srv as unknown as {
        authHeaders: (extra?: Record<string, string>) => Record<string, string>;
      }).authHeaders({
        Authorization: 'Bearer spoofed-exact',
        authorization: 'Bearer spoofed-lower',
        AUTHORIZATION: 'Bearer spoofed-upper',
        [CODEBUDDY_REQUEST_HEADER]: '0',
        'X-CodeBuddy-Request': '0',
        [CODEBUDDY_WEB_UI_HEADER]: '0',
        'X-CodeBuddy-Web-UI': '0',
        'X-Custom': 'kept',
      });
      const protectedHeaders = new Headers(protectedRaw);
      expect(protectedHeaders.get('authorization')).toBe('Bearer pw-webui-1234567890');
      expect(protectedHeaders.get(CODEBUDDY_REQUEST_HEADER)).toBe('1');
      expect(protectedHeaders.get(CODEBUDDY_WEB_UI_HEADER)).toBe('1');
      expect(protectedHeaders.get('x-custom')).toBe('kept');
      expect(Object.keys(protectedRaw).filter((k) => k.toLowerCase() === 'authorization')).toEqual(['Authorization']);
      expect(Object.keys(protectedRaw).filter((k) => k.toLowerCase() === CODEBUDDY_REQUEST_HEADER)).toEqual([CODEBUDDY_REQUEST_HEADER]);
      expect(Object.keys(protectedRaw).filter((k) => k.toLowerCase() === CODEBUDDY_WEB_UI_HEADER)).toEqual([CODEBUDDY_WEB_UI_HEADER]);
    } finally {
      await provider.disconnect();
    }

    // Verify both required headers were sent cleanly (no comma merging) on connect, GET, POST, and DELETE.
    for (const [method, urlPath] of [
      ['POST', CODEBUDDY_ACP_CONNECT_PATH],
      ['GET', CODEBUDDY_ACP_API_PATH],
      ['POST', CODEBUDDY_ACP_API_PATH],
      ['DELETE', CODEBUDDY_ACP_API_PATH],
    ] as const) {
      const matching = seenHeaders.filter((h) => h.method === method && h.path === urlPath);
      expect(matching.length, `expected ${method} ${urlPath} calls`).toBeGreaterThan(0);
      for (const call of matching) {
        expect(call.headers.get(CODEBUDDY_REQUEST_HEADER)).toBe('1');
        expect(call.headers.get(CODEBUDDY_WEB_UI_HEADER)).toBe('1');
        expect(call.headers.get('authorization')).toBe('Bearer pw-webui-1234567890');
      }
    }
  });
});
