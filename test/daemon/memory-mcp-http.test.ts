import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

const getSessionMock = vi.hoisted(() => vi.fn());
const upsertSessionMock = vi.hoisted(() => vi.fn());
const listSessionsMock = vi.hoisted(() => vi.fn(() => []));
const readSenderParticipantTurnMock = vi.hoisted(() => vi.fn(() => null));

vi.mock('../../src/store/session-store.js', () => ({
  getSession: getSessionMock,
  upsertSession: upsertSessionMock,
  listSessions: listSessionsMock,
  loadStore: vi.fn(),
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: vi.fn(() => ({})), on: vi.fn() },
}));

vi.mock('../../src/daemon/sender-participant-turn.js', () => ({
  AMBIGUOUS_PARTICIPANT_ACTOR: '__ambiguous_participant__',
  readSenderParticipantTurn: readSenderParticipantTurnMock,
}));

vi.mock('../../src/util/logger.js', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import { closeHookServer, getActiveHookServerPort, startHookServer } from '../../src/daemon/hook-server.js';
import { registerPendingHookCredential } from '../../src/daemon/hook-session-credential.js';
import { createMemoryMcpHttpHandler, MEMORY_MCP_HTTP_HEADERS, MEMORY_MCP_HTTP_PATH } from '../../src/daemon/memory-mcp-http.js';
import { HOOK_SESSION_CREDENTIAL_ERROR, HOOK_SESSION_CREDENTIAL_HEADER } from '../../shared/hook-session-credential.js';
import { buildCodexMcpThreadConfig } from '../../src/agent/providers/codex-sdk.js';
import { getCodexAppServerArgs } from '../../src/agent/providers/getDefaultCodexMcpArgs.js';

function rawHttpRequest(options: {
  port: number;
  method: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const data = options.body ?? '';
    const req = http.request({
      agent: false,
      hostname: '127.0.0.1',
      port: options.port,
      path: options.path ?? MEMORY_MCP_HTTP_PATH,
      method: options.method,
      headers: {
        ...(data ? { 'Content-Length': String(Buffer.byteLength(data)) } : {}),
        ...(options.headers ?? {}),
      },
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

describe('memory MCP Streamable HTTP endpoint (/mcp)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  const tempAuthorityHome = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-mcp-http-home-'));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });
    return dir;
  };

  const listenEphemeral = (srv: http.Server): Promise<void> => new Promise((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    srv.once('error', onError);
    srv.listen(0, '127.0.0.1', () => {
      srv.removeListener('error', onError);
      resolve();
    });
  });

  afterEach(async () => {
    readSenderParticipantTurnMock.mockReset();
    readSenderParticipantTurnMock.mockReturnValue(null);
    getSessionMock.mockReset();
    listSessionsMock.mockReset();
    listSessionsMock.mockReturnValue([]);
    await Promise.allSettled(cleanups.splice(0).map((fn) => fn()));
  });

  it('serves multiple concurrent Codex sessions over /mcp and restores stdio fallback on close', async () => {
    const authorityHome = tempAuthorityHome();
    const sessions = new Map<string, Record<string, unknown>>([
      ['deck_alpha_w1', {
        name: 'deck_alpha_w1',
        projectName: 'alpha',
        projectDir: '/tmp/alpha',
        agentType: 'codex-sdk',
        providerId: 'codex-sdk',
        state: 'running',
        sessionInstanceId: 'inst-alpha',
        runtimeEpoch: 'epoch-alpha',
        hookCredential: 'cred-alpha-1',
        contextNamespace: { scope: 'user_private', userId: 'user-alpha' },
      }],
      ['deck_beta_w2', {
        name: 'deck_beta_w2',
        projectName: 'beta',
        projectDir: '/tmp/beta',
        agentType: 'codex-sdk',
        providerId: 'codex-sdk',
        state: 'idle',
        sessionInstanceId: 'inst-beta',
        runtimeEpoch: 'epoch-beta',
        hookCredential: 'cred-beta-1',
        contextNamespace: { scope: 'user_private', userId: 'user-beta' },
      }],
    ]);
    getSessionMock.mockImplementation((name: string) => sessions.get(name));

    const calls: Array<{ sessionName: string | null; userId: string; transport: string; tool: string; input: unknown; isParticipantTurn?: boolean }> = [];
    const { server, port } = await startHookServer(() => {}, {
      authorityHome,
      bindListener: listenEphemeral,
      memoryMcpServerId: 'srv-local',
      invokeMemoryMcpTool: async (caller, tool, input) => {
        calls.push({
          sessionName: caller.sessionName,
          userId: caller.userId,
          transport: caller.transport,
          tool,
          input,
          isParticipantTurn: caller.isParticipantTurn,
        });
        return { status: 'ok', hits: [], session: caller.sessionName, user: caller.userId };
      },
    });
    cleanups.push(async () => {
      await closeHookServer(server).catch(() => {});
    });

    expect(getActiveHookServerPort()).toBe(port);

    // Codex config uses /mcp HTTP and omits process-level command/args while hook server is live.
    const codexThreadCfg = buildCodexMcpThreadConfig({
      sessionKey: 'k-alpha',
      sessionName: 'deck_alpha_w1',
      sessionInstanceId: 'inst-alpha',
      serverId: 'srv-local',
      cwd: '/tmp/alpha',
      env: { IMCODES_HOOK_SESSION_CREDENTIAL: 'cred-alpha-1' },
    } as never) as Record<string, any>;
    expect(codexThreadCfg.mcp_servers['imcodes-memory']).toMatchObject({
      url: `http://127.0.0.1:${port}${MEMORY_MCP_HTTP_PATH}`,
      http_headers: {
        [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_alpha_w1',
        [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-alpha',
        [MEMORY_MCP_HTTP_HEADERS.SERVER_ID]: 'srv-local',
        [MEMORY_MCP_HTTP_HEADERS.HOOK_CREDENTIAL]: 'cred-alpha-1',
      },
    });
    expect(codexThreadCfg.mcp_servers['imcodes-memory'].command).toBeUndefined();
    expect(getCodexAppServerArgs().some((arg) => arg.includes('mcp_servers'))).toBe(false);

    // Connect two concurrent StreamableHTTP clients through the single daemon endpoint.
    const transportA = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MEMORY_MCP_HTTP_PATH}`), {
      requestInit: {
        headers: {
          [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_alpha_w1',
          [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-alpha',
          [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-alpha-1',
        },
      },
    });
    const clientA = new Client({ name: 'codex-a', version: '1' });

    const transportB = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MEMORY_MCP_HTTP_PATH}`), {
      requestInit: {
        headers: {
          [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_beta_w2',
          [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-beta',
          [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-beta-1',
        },
      },
    });
    const clientB = new Client({ name: 'codex-b', version: '1' });

    cleanups.unshift(async () => {
      await Promise.allSettled([clientA.close(), clientB.close()]);
    });

    await Promise.all([clientA.connect(transportA), clientB.connect(transportB)]);
    expect(transportA.sessionId).toBeTruthy();
    expect(transportB.sessionId).toBeTruthy();
    expect(transportA.sessionId).not.toBe(transportB.sessionId);

    const [toolsA, toolsB] = await Promise.all([clientA.listTools(), clientB.listTools()]);
    expect(toolsA.tools.some((t) => t.name === 'search_memory')).toBe(true);
    expect(toolsB.tools.some((t) => t.name === 'mcp_tool_search')).toBe(true);

    // Concurrent calls preserve per-session identity with zero cross-contamination.
    const [resA, resB] = await Promise.all([
      clientA.callTool({ name: 'search_memory', arguments: { query: 'alpha-q' } }),
      clientB.callTool({ name: 'search_memory', arguments: { query: 'beta-q' } }),
    ]);
    expect(resA).toMatchObject({ structuredContent: { status: 'ok', session: 'deck_alpha_w1', user: 'user-alpha' } });
    expect(resB).toMatchObject({ structuredContent: { status: 'ok', session: 'deck_beta_w2', user: 'user-beta' } });
    expect(calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionName: 'deck_alpha_w1', userId: 'user-alpha', transport: 'streamable_http', tool: 'search_memory' }),
      expect.objectContaining({ sessionName: 'deck_beta_w2', userId: 'user-beta', transport: 'streamable_http', tool: 'search_memory' }),
    ]));

    // Cross-session mcp-session-id reuse must fail closed even with Beta's own valid credential & instance headers.
    const hijack = await rawHttpRequest({
      port,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_beta_w2',
        [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-beta',
        [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-beta-1',
        'mcp-session-id': transportA.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
    });
    expect(hijack.status).toBe(403);
    expect(JSON.parse(hijack.body)).toMatchObject({ error: 'memory_mcp_http_session_mismatch' });

    // Shared participant turn: retired save_preference/save_observation remain hidden from
    // tools/list while direct legacy tools/call enforces live participant/ownership checks.
    const listedTools = await clientA.listTools();
    expect(listedTools.tools.map((t) => t.name)).not.toContain('save_preference');
    expect(listedTools.tools.map((t) => t.name)).not.toContain('save_observation');
    readSenderParticipantTurnMock.mockImplementation((name: string) => (
      name === 'deck_alpha_w1' ? { actorUserId: 'participant-9', authority: 'auth-tok' } : null
    ));
    const prefRefused = await clientA.callTool({ name: 'save_preference', arguments: { text: 'should be blocked' } });
    expect(prefRefused).toMatchObject({
      structuredContent: { status: 'error', reason: 'scope_forbidden' },
    });
    const obsRes = await clientA.callTool({ name: 'save_observation', arguments: { content: 'participant note' } });
    expect(obsRes).toMatchObject({
      structuredContent: { status: 'ok', session: 'deck_alpha_w1', user: 'participant-9' },
    });
    await clientA.callTool({ name: 'memory_injection_set', arguments: { enabled: false } });
    await clientA.callTool({ name: 'session_identity_set', arguments: { identityScope: 'user', content: 'x' } });
    await clientA.callTool({ name: 'session_identity_clear', arguments: { identityScope: 'project' } });
    expect(calls.slice(-3)).toEqual([
      expect.objectContaining({ sessionName: 'deck_alpha_w1', transport: 'streamable_http', tool: 'memory_injection_set', isParticipantTurn: true }),
      expect.objectContaining({ sessionName: 'deck_alpha_w1', transport: 'streamable_http', tool: 'session_identity_set', isParticipantTurn: true }),
      expect.objectContaining({ sessionName: 'deck_alpha_w1', transport: 'streamable_http', tool: 'session_identity_clear', isParticipantTurn: true }),
    ]);

    // DELETE terminates only that MCP session.
    const del = await rawHttpRequest({
      port,
      method: 'DELETE',
      headers: {
        [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_alpha_w1',
        [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-alpha',
        [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-alpha-1',
        'mcp-session-id': transportA.sessionId!,
      },
    });
    expect(del.status).toBe(200);

    const afterDelete = await rawHttpRequest({
      port,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_alpha_w1',
        [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-alpha',
        [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-alpha-1',
        'mcp-session-id': transportA.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }),
    });
    expect(afterDelete.status).toBe(404);

    // Closing the hook server clears active live port and restores stdio fallback.
    await closeHookServer(server);
    expect(getActiveHookServerPort()).toBeNull();
    expect(getCodexAppServerArgs().some((arg) => arg.includes('mcp_servers.imcodes-memory.command'))).toBe(true);
  });

  it('enforces local guard, mandatory credential & instance binding, rotation invalidation, and stopped/incognito checks', async () => {
    const authorityHome = tempAuthorityHome();
    let credValue = 'secret-cred-123';
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_stopped') return { name, state: 'stopped', projectName: 'p', projectDir: '/tmp/p', agentType: 'codex-sdk', sessionInstanceId: 'inst-s', hookCredential: 'cred-s' };
      if (name === 'deck_incog') return { name, state: 'idle', incognito: true, projectName: 'p', projectDir: '/tmp/p', agentType: 'codex-sdk', sessionInstanceId: 'inst-i', hookCredential: 'cred-i' };
      if (name === 'deck_nocred') return { name, state: 'idle', projectName: 'p', projectDir: '/tmp/p', agentType: 'codex-sdk', sessionInstanceId: 'inst-nc' };
      if (name === 'deck_noinst') return { name, state: 'idle', projectName: 'p', projectDir: '/tmp/p', agentType: 'codex-sdk', hookCredential: 'cred-ni' };
      if (name === 'deck_cred') {
        return {
          name,
          state: 'idle',
          projectName: 'p',
          projectDir: '/tmp/p',
          agentType: 'codex-sdk',
          sessionInstanceId: 'inst-cred',
          hookCredential: credValue,
        };
      }
      return undefined;
    });

    const { server, port } = await startHookServer(() => {}, {
      authorityHome,
      bindListener: listenEphemeral,
      invokeMemoryMcpTool: async () => ({ status: 'ok' }),
    });
    cleanups.push(() => closeHookServer(server).catch(() => {}));

    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '1' } },
    });
    const baseHeaders = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    };

    // Browser Origin rejected.
    expect((await rawHttpRequest({
      port, method: 'POST',
      headers: { ...baseHeaders, Origin: 'https://evil.example', [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_cred', [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-cred', [HOOK_SESSION_CREDENTIAL_HEADER]: 'secret-cred-123' },
      body: initBody,
    })).status).toBe(403);

    // Unsupported method rejected with 405.
    expect((await rawHttpRequest({ port, method: 'PUT' })).status).toBe(405);

    // Missing / stopped / incognito / no-stored-credential / no-stored-instance rejected.
    expect((await rawHttpRequest({ port, method: 'POST', headers: baseHeaders, body: initBody })).status).toBe(403);
    expect((await rawHttpRequest({ port, method: 'POST', headers: { ...baseHeaders, [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_stopped', [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-s', [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-s' }, body: initBody })).status).toBe(403);
    expect((await rawHttpRequest({ port, method: 'POST', headers: { ...baseHeaders, [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_incog', [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-i', [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-i' }, body: initBody })).status).toBe(403);
    expect((await rawHttpRequest({ port, method: 'POST', headers: { ...baseHeaders, [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_nocred', [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-nc' }, body: initBody })).status).toBe(403);
    expect((await rawHttpRequest({ port, method: 'POST', headers: { ...baseHeaders, [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_noinst', [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-ni' }, body: initBody })).status).toBe(403);

    // Missing or wrong hook credential rejected.
    expect((await rawHttpRequest({ port, method: 'POST', headers: { ...baseHeaders, [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_cred', [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-cred' }, body: initBody })).status).toBe(403);
    expect((await rawHttpRequest({ port, method: 'POST', headers: { ...baseHeaders, [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_cred', [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-cred', [HOOK_SESSION_CREDENTIAL_HEADER]: 'wrong' }, body: initBody })).status).toBe(403);

    // Missing or stale sessionInstanceId rejected strictly.
    const missingInst = await rawHttpRequest({
      port, method: 'POST',
      headers: { ...baseHeaders, [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_cred', [HOOK_SESSION_CREDENTIAL_HEADER]: 'secret-cred-123' },
      body: initBody,
    });
    expect(missingInst.status).toBe(403);
    expect((await rawHttpRequest({
      port, method: 'POST',
      headers: { ...baseHeaders, [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_cred', [HOOK_SESSION_CREDENTIAL_HEADER]: 'secret-cred-123', [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-stale' },
      body: initBody,
    })).status).toBe(409);

    // Unknown mcp-session-id returns 404, non-init without session returns 400.
    expect((await rawHttpRequest({
      port, method: 'POST',
      headers: { ...baseHeaders, [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_cred', [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-cred', [HOOK_SESSION_CREDENTIAL_HEADER]: 'secret-cred-123', 'mcp-session-id': 'does-not-exist' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })).status).toBe(404);
    expect((await rawHttpRequest({
      port, method: 'POST',
      headers: { ...baseHeaders, [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_cred', [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-cred', [HOOK_SESSION_CREDENTIAL_HEADER]: 'secret-cred-123' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    })).status).toBe(400);

    // Credential rotation invalidates existing active MCP session on next call.
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MEMORY_MCP_HTTP_PATH}`), {
      requestInit: {
        headers: {
          [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_cred',
          [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-cred',
          [HOOK_SESSION_CREDENTIAL_HEADER]: 'secret-cred-123',
        },
      },
    });
    const client = new Client({ name: 'cred-rotate-client', version: '1' });
    cleanups.unshift(() => client.close().catch(() => {}));
    await client.connect(transport);
    credValue = 'rotated-cred-456';
    const rotated = await rawHttpRequest({
      port, method: 'POST',
      headers: {
        ...baseHeaders,
        [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_cred',
        [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-cred',
        [HOOK_SESSION_CREDENTIAL_HEADER]: 'rotated-cred-456',
        'mcp-session-id': transport.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
    });
    expect(rotated.status).toBe(403);
    expect(JSON.parse(rotated.body)).toMatchObject({ error: HOOK_SESSION_CREDENTIAL_ERROR });
    // Old MCP session was closed on credential rotation; reusing it now returns 404.
    const staleAfterRotate = await rawHttpRequest({
      port, method: 'POST',
      headers: {
        ...baseHeaders,
        [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_cred',
        [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-cred',
        [HOOK_SESSION_CREDENTIAL_HEADER]: 'rotated-cred-456',
        'mcp-session-id': transport.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }),
    });
    expect(staleAfterRotate.status).toBe(404);
  });

  it('executes real daemon tools and secondary loopback-hook-forwarded tools (session_model) with mandatory hook credential', async () => {
    const authorityHome = tempAuthorityHome();
    const liveSession = {
      name: 'deck_real_w1',
      projectName: 'realproj',
      projectDir: '/tmp/realproj',
      agentType: 'codex-sdk',
      providerId: 'codex-sdk',
      state: 'idle',
      sessionInstanceId: 'inst-real-1',
      runtimeEpoch: 'epoch-real-1',
      hookCredential: 'cred-real-1',
      requestedModel: 'gpt-5',
      activeModel: 'gpt-5',
    };
    getSessionMock.mockImplementation((name: string) => (name === 'deck_real_w1' ? liveSession : undefined));
    listSessionsMock.mockReturnValue([liveSession]);

    const listSessionModels = vi.fn(async (sessionName: string) => ({
      ok: true as const,
      sessionName,
      agentType: 'codex-sdk',
      currentModel: 'gpt-5',
      models: ['gpt-5', 'gpt-5-mini'],
      acceptsAnyModel: false,
    }));
    const { server, port } = await startHookServer(() => {}, {
      authorityHome,
      bindListener: listenEphemeral,
      listSessionModels,
      switchSessionModel: vi.fn(),
    });
    cleanups.push(() => closeHookServer(server).catch(() => {}));

    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MEMORY_MCP_HTTP_PATH}`), {
      requestInit: {
        headers: {
          [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_real_w1',
          [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-real-1',
          [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-real-1',
        },
      },
    });
    const client = new Client({ name: 'real-invoker-client', version: '1' });
    cleanups.unshift(() => client.close().catch(() => {}));
    await client.connect(transport);

    const identityRes = await client.callTool({ name: 'session_runtime_identity_get', arguments: {} });
    expect(identityRes).toMatchObject({
      isError: false,
      structuredContent: {
        status: 'ok',
        identity: {
          sessionName: 'deck_real_w1',
          sessionInstanceId: 'inst-real-1',
          runtimeEpoch: 'epoch-real-1',
        },
      },
    });

    const pairRes = await client.callTool({ name: 'pair_list', arguments: {} });
    expect(pairRes).toMatchObject({
      isError: false,
      structuredContent: { status: 'ok' },
    });

    // Secondary loopback hook call must authenticate via the session's bound hookCredential rather than failing 403.
    const modelRes = await client.callTool({ name: 'session_model', arguments: {} });
    expect(modelRes).toMatchObject({
      isError: false,
      structuredContent: { status: 'ok', sessionName: 'deck_real_w1', currentModel: 'gpt-5' },
    });
    expect(listSessionModels).toHaveBeenCalledWith('deck_real_w1');

    // send_stop over live /mcp -> mergeDefaultToolDeps -> POST /stop must authenticate via hookCredential (no 403).
    const siblingSession = {
      ...liveSession,
      name: 'deck_real_w2',
      sessionInstanceId: 'inst-real-2',
      hookCredential: 'cred-real-2',
    };
    listSessionsMock.mockReturnValue([liveSession, siblingSession]);
    getSessionMock.mockImplementation((name: string) => (
      name === 'deck_real_w1' ? liveSession : name === 'deck_real_w2' ? siblingSession : undefined
    ));
    const stopRes = await client.callTool({ name: 'send_stop', arguments: { target: 'deck_real_w2' } });
    expect(JSON.stringify(stopRes)).not.toContain('hook_session_credential_invalid');
  });

  it('forwards bound senderSessionName and hookCredential on /stop, /send, and /send-command in mergeDefaultToolDeps', async () => {
    const seen: Array<{ url: string; sessionHeader?: string; credHeader?: string; from?: string }> = [];
    const stubServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) as Record<string, unknown> : {};
        seen.push({
          url: req.url ?? '',
          sessionHeader: req.headers['x-imcodes-session'] as string | undefined,
          credHeader: req.headers[HOOK_SESSION_CREDENTIAL_HEADER] as string | undefined,
          from: typeof parsed.from === 'string' ? parsed.from : undefined,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, stopped: true, queued: false }));
      });
    });
    await listenEphemeral(stubServer);
    const stubPort = (stubServer.address() as { port: number }).port;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    });

    const { mergeDefaultToolDeps } = await import('../../src/daemon/memory-mcp-server.js');
    const caller = {
      userId: 'user-loop',
      namespace: { scope: 'personal' as const, userId: 'user-loop', projectId: 'github.com/acme/loop' },
      sessionName: 'deck_loop_w1',
      projectName: 'loop',
      projectRoot: '/tmp/loop',
      serverId: 'srv-loop',
      providerId: 'codex-sdk',
      transport: 'stdio' as const,
    };
    const deps = mergeDefaultToolDeps(caller, {}, { sessionName: 'deck_loop_w1', sessionInstanceId: 'inst-loop', runtimeEpoch: 'epoch-loop' }, {
      resolveHookPort: async () => stubPort,
      hookCredential: 'cred-loop-secret',
    });

    const target = {
      name: 'deck_loop_w2',
      projectName: 'loop',
      projectDir: '/tmp/loop',
      agentType: 'codex-sdk' as const,
      role: 'w1' as const,
      state: 'idle' as const,
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    };
    await expect(deps.sendDeps!.dispatchMessage!(target, 'hi sibling', { messageId: 'm1' })).resolves.toBe('sent');
    await expect(deps.sendDeps!.dispatchMessage!(target, '/status', { messageId: 'm2', command: true })).resolves.toBe('sent');
    await expect(deps.sendDeps!.cancelSession!(target)).resolves.toBe(true);

    expect(seen).toEqual([
      { url: '/send', sessionHeader: 'deck_loop_w1', credHeader: 'cred-loop-secret', from: 'deck_loop_w1' },
      { url: '/send-command', sessionHeader: 'deck_loop_w1', credHeader: 'cred-loop-secret', from: 'deck_loop_w1' },
      { url: '/stop', sessionHeader: 'deck_loop_w1', credHeader: 'cred-loop-secret', from: 'deck_loop_w1' },
    ]);
  });

  it('closes connection and blocks tool execution and loopback forwarding when same-named session is replaced mid-request', async () => {
    const authorityHome = tempAuthorityHome();
    let currentSession: Record<string, unknown> = {
      name: 'deck_swap_w1',
      projectName: 'swap',
      projectDir: '/tmp/swap',
      agentType: 'codex-sdk',
      providerId: 'codex-sdk',
      state: 'idle',
      sessionInstanceId: 'inst-swap-old',
      runtimeEpoch: 'epoch-swap-old',
      hookCredential: 'cred-swap-old',
      contextNamespace: { scope: 'user_private', userId: 'user-old' },
    };
    let onSwapSessionLookup: (() => void) | null = null;
    getSessionMock.mockImplementation((name: string) => {
      if (name !== 'deck_swap_w1') return undefined;
      onSwapSessionLookup?.();
      return currentSession;
    });
    listSessionsMock.mockImplementation(() => [currentSession]);

    const invokedCallers: Array<{ sessionName: string | null; userId: string }> = [];
    const listSessionModels = vi.fn(async () => ({
      ok: true as const, sessionName: 'deck_swap_w1', agentType: 'codex-sdk', currentModel: 'gpt-5', models: ['gpt-5'], acceptsAnyModel: false,
    }));
    const { server, port } = await startHookServer(() => {}, {
      authorityHome,
      bindListener: listenEphemeral,
      listSessionModels,
      switchSessionModel: vi.fn(),
      invokeMemoryMcpTool: async (caller) => {
        invokedCallers.push({ sessionName: caller.sessionName, userId: caller.userId });
        return { status: 'ok', user: caller.userId };
      },
    });
    cleanups.push(() => closeHookServer(server).catch(() => {}));

    const connectSwapClient = async (tag: string) => {
      const cl = new Client({ name: `swap-client-${tag}`, version: '1' });
      const tr = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MEMORY_MCP_HTTP_PATH}`), {
        requestInit: {
          headers: {
            [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_swap_w1',
            [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: String(currentSession.sessionInstanceId),
            [HOOK_SESSION_CREDENTIAL_HEADER]: String(currentSession.hookCredential),
          },
        },
      });
      cleanups.unshift(() => cl.close().catch(() => {}));
      await cl.connect(tr);
      return { cl, tr };
    };

    // Shared helper: wait deterministically for server header validation (`getSession('deck_swap_w1')`
    // on this exact POST) before replacing `currentSession` and finishing the request body.
    const postAndSwapMidRequest = async (opts: {
      sid: string;
      instHeader: string;
      credHeader: string;
      reqId: number;
      params: Record<string, unknown>;
      replacement: Record<string, unknown>;
    }): Promise<{ status: number; body: string }> => {
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: opts.reqId,
        method: 'tools/call',
        params: opts.params,
      });
      const splitAt = Math.floor(payload.length / 2);

      let postArrived = false;
      let headerLookupSeen = false;
      let resolveReady!: () => void;
      const readyToSwap = new Promise<void>((resolve) => { resolveReady = resolve; });
      const checkReady = () => {
        if (postArrived && headerLookupSeen) resolveReady();
      };
      const onServerRequest = (incoming: http.IncomingMessage) => {
        if (
          incoming.method === 'POST'
          && incoming.url === MEMORY_MCP_HTTP_PATH
          && incoming.headers['mcp-session-id'] === opts.sid
        ) {
          postArrived = true;
          checkReady();
        }
      };

      onSwapSessionLookup = () => {
        headerLookupSeen = true;
        checkReady();
      };
      server.on('request', onServerRequest);

      let req: http.ClientRequest | undefined;
      let settled = false;
      try {
        const responsePromise = new Promise<{ status: number; body: string }>((resolve, reject) => {
          req = http.request({
            agent: false,
            hostname: '127.0.0.1',
            port,
            path: MEMORY_MCP_HTTP_PATH,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'application/json, text/event-stream',
              'Content-Length': String(Buffer.byteLength(payload)),
              [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_swap_w1',
              [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: opts.instHeader,
              [HOOK_SESSION_CREDENTIAL_HEADER]: opts.credHeader,
              'mcp-session-id': opts.sid,
            },
          }, (res) => {
            let body = '';
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => {
              settled = true;
              resolve({ status: res.statusCode ?? 0, body });
            });
          });
          req.on('error', (err) => {
            settled = true;
            reject(err);
          });
          req.write(payload.slice(0, splitAt));
        });

        await Promise.race([readyToSwap, responsePromise]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (!settled) {
          currentSession = {
            ...currentSession,
            ...opts.replacement,
          };
          req!.end(payload.slice(splitAt));
        }
        return await responsePromise;
      } finally {
        onSwapSessionLookup = null;
        server.removeListener('request', onServerRequest);
      }
    };

    const s1 = await connectSwapClient('1');
    const sid = s1.tr.sessionId!;

    // Mid-POST replacement before search_memory tool execution runs: must close connection & never invoke replacement identity!
    const swapRes1 = await postAndSwapMidRequest({
      sid,
      instHeader: 'inst-swap-old',
      credHeader: 'cred-swap-old',
      reqId: 50,
      params: { name: 'search_memory', arguments: { query: 'hi' } },
      replacement: {
        sessionInstanceId: 'inst-swap-new',
        runtimeEpoch: 'epoch-swap-new',
        hookCredential: 'cred-swap-new',
        contextNamespace: { scope: 'user_private', userId: 'user-new' },
      },
    });
    expect(swapRes1.body).not.toContain('user-new');
    expect(swapRes1.body === '' || swapRes1.body.includes('daemon_memory_worker_identity_unavailable')).toBe(true);
    expect(invokedCallers).toHaveLength(0);
    expect(listSessionModels).not.toHaveBeenCalled();

    // Old mcp-session-id was closed cleanly by verifyBoundConnection; follow-up even with old session is 404.
    const followUp = await rawHttpRequest({
      port, method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_swap_w1',
        [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-swap-new',
        [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-swap-new',
        'mcp-session-id': sid,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 51, method: 'tools/list', params: {} }),
    });
    expect(followUp.status).toBe(404);

    // Repeat the same mid-POST replacement specifically against loopback-forwarded tool `session_model`.
    const s2 = await connectSwapClient('2');
    const swapRes2 = await postAndSwapMidRequest({
      sid: s2.tr.sessionId!,
      instHeader: 'inst-swap-new',
      credHeader: 'cred-swap-new',
      reqId: 52,
      params: { name: 'session_model', arguments: {} },
      replacement: {
        sessionInstanceId: 'inst-swap-v3',
        runtimeEpoch: 'epoch-swap-v3',
        hookCredential: 'cred-swap-v3',
      },
    });
    expect(swapRes2.body === '' || swapRes2.body.includes('daemon_memory_worker_identity_unavailable')).toBe(true);
    expect(listSessionModels).not.toHaveBeenCalled();

    // Repeat mid-POST replacement against direct registered tool `session_runtime_identity_get`
    // and against `mcp_tool_search` `fallbackCall`, verifying replacement `inst-swap-v4` is never leaked.
    const s3 = await connectSwapClient('direct');
    const directRes = await postAndSwapMidRequest({
      sid: s3.tr.sessionId!,
      instHeader: 'inst-swap-v3',
      credHeader: 'cred-swap-v3',
      reqId: 53,
      params: { name: 'session_runtime_identity_get', arguments: {} },
      replacement: {
        sessionInstanceId: 'inst-swap-v4',
        runtimeEpoch: 'epoch-inst-swap-v4',
        hookCredential: 'cred-swap-v4',
      },
    });
    expect(directRes.body).not.toContain('inst-swap-v4');
    expect(directRes.body === '' || directRes.body.includes('daemon_memory_worker_identity_unavailable')).toBe(true);
    const directFollowUp = await rawHttpRequest({
      port, method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_swap_w1',
        [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-swap-v4',
        [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-swap-v4',
        'mcp-session-id': s3.tr.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 54, method: 'tools/list', params: {} }),
    });
    expect(directFollowUp.status).toBe(404);

    const s4 = await connectSwapClient('fallback');
    const fallbackRes = await postAndSwapMidRequest({
      sid: s4.tr.sessionId!,
      instHeader: 'inst-swap-v4',
      credHeader: 'cred-swap-v4',
      reqId: 55,
      params: { name: 'mcp_tool_search', arguments: { query: 'session_runtime_identity_get', fallbackCall: { name: 'session_runtime_identity_get', arguments: {} } } },
      replacement: {
        sessionInstanceId: 'inst-swap-v5',
        runtimeEpoch: 'epoch-inst-swap-v5',
        hookCredential: 'cred-swap-v5',
      },
    });
    expect(fallbackRes.body).not.toContain('inst-swap-v5');
    expect(fallbackRes.body === '' || fallbackRes.body.includes('daemon_memory_worker_identity_unavailable')).toBe(true);
  });

  it('evicts idle HTTP MCP sessions via TTL sweep', async () => {
    getSessionMock.mockImplementation((name: string) => ({
      name,
      state: 'idle',
      projectName: 'ttl',
      projectDir: '/tmp/ttl',
      agentType: 'codex-sdk',
      sessionInstanceId: 'inst-ttl',
      runtimeEpoch: 'epoch-ttl',
      hookCredential: 'cred-ttl',
    }));

    let fakeNow = 1_000;
    const handler = createMemoryMcpHttpHandler({
      port: () => 51999,
      invokeMemoryMcpTool: async () => ({ status: 'ok' }),
      idleTtlMs: 100,
      sweepIntervalMs: 25,
      now: () => fakeNow,
    });
    const srv = http.createServer((req, res) => { void handler.handleRequest(req, res); });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    cleanups.push(async () => {
      await handler.closeAll();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MEMORY_MCP_HTTP_PATH}`), {
      requestInit: {
        headers: {
          [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_ttl_w1',
          [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-ttl',
          [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-ttl',
        },
      },
    });
    const client = new Client({ name: 'ttl-client', version: '1' });
    cleanups.unshift(() => client.close().catch(() => {}));
    await client.connect(transport);
    expect(handler.getSessionCount()).toBe(1);

    // Wait for StreamableHTTPClientTransport's post-connect GET SSE request to arrive before advancing fakeNow.
    await new Promise((resolve) => setTimeout(resolve, 40));
    fakeNow += 250;
    await vi.waitFor(() => {
      expect(handler.getSessionCount()).toBe(0);
    }, { timeout: 2_000, interval: 20 });
    srv.closeAllConnections?.();
  });

  it('rebinds listener with active HTTP MCP SSE streams cleanly without entering shutdown state', async () => {
    const authorityHome = tempAuthorityHome();
    getSessionMock.mockImplementation((name: string) => ({
      name,
      state: 'idle',
      projectName: 'rebind',
      projectDir: '/tmp/rebind',
      agentType: 'codex-sdk',
      sessionInstanceId: 'inst-rebind',
      runtimeEpoch: 'epoch-rebind',
      hookCredential: 'cred-rebind',
    }));

    const { server, port: port1 } = await startHookServer(() => {}, {
      authorityHome,
      bindListener: listenEphemeral,
      rebindOnListenerLoss: true,
      invokeMemoryMcpTool: async (caller) => ({ status: 'ok', session: caller.sessionName }),
    });
    cleanups.push(() => closeHookServer(server).catch(() => {}));

    const transport1 = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port1}${MEMORY_MCP_HTTP_PATH}`), {
      requestInit: {
        headers: {
          [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_rebind_w1',
          [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-rebind',
          [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-rebind',
        },
      },
    });
    const client1 = new Client({ name: 'rebind-1', version: '1' });
    cleanups.unshift(() => client1.close().catch(() => {}));
    await client1.connect(transport1);
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Trigger listener rebind while client1 SSE stream is open.
    server.emit('error', new Error('simulated listener loss during SSE'));
    let port2: number | null = null;
    await vi.waitFor(() => {
      const current = getActiveHookServerPort();
      expect(current).not.toBeNull();
      expect(current).not.toBe(port1);
      port2 = current;
    }, { timeout: 3_000, interval: 25 });

    // Handler stays active (not closingAll=true 503) and accepts fresh HTTP MCP clients on the new port.
    const transport2 = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port2!}${MEMORY_MCP_HTTP_PATH}`), {
      requestInit: {
        headers: {
          [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_rebind_w1',
          [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-rebind',
          [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-rebind',
        },
      },
    });
    const client2 = new Client({ name: 'rebind-2', version: '1' });
    cleanups.unshift(() => client2.close().catch(() => {}));
    await client2.connect(transport2);
    const callRes = await client2.callTool({ name: 'search_memory', arguments: { query: 'post-rebind' } });
    expect(callRes).toMatchObject({ structuredContent: { status: 'ok', session: 'deck_rebind_w1' } });
  });

  it('bounds maxSessions including pending initialize admissions, shields in-flight POSTs from TTL, and blocks reset/close registration races', async () => {
    getSessionMock.mockImplementation((name: string) => ({
      name,
      state: 'idle',
      projectName: 'bound',
      projectDir: '/tmp/bound',
      agentType: 'codex-sdk',
      sessionInstanceId: `inst-${name}`,
      runtimeEpoch: `epoch-${name}`,
      hookCredential: `cred-${name}`,
    }));

    let fakeNow = 10_000;
    let releaseSlowPost!: () => void;
    let enteredSlowPost!: () => void;
    const slowPostStarted = new Promise<void>((resolve) => { enteredSlowPost = resolve; });
    const slowPostGate = new Promise<void>((resolve) => { releaseSlowPost = resolve; });

    const handler = createMemoryMcpHttpHandler({
      port: () => 51999,
      invokeMemoryMcpTool: async (_caller, tool, input) => {
        if (tool === 'search_memory' && (input as Record<string, unknown>).query === 'slow') {
          enteredSlowPost();
          await slowPostGate;
        }
        return { status: 'ok' };
      },
      idleTtlMs: 80,
      sweepIntervalMs: 20,
      maxSessions: 2,
      now: () => fakeNow,
    });
    const srv = http.createServer((req, res) => { void handler.handleRequest(req, res); });
    await listenEphemeral(srv);
    const port = (srv.address() as { port: number }).port;
    cleanups.push(async () => {
      releaseSlowPost?.();
      await handler.closeAll();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    // 1. Bounded session admission: connect 2 sessions, 3rd returns 503 memory_mcp_http_capacity_exceeded.
    const connectClient = async (sessionName: string) => {
      const tr = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MEMORY_MCP_HTTP_PATH}`), {
        requestInit: {
          headers: {
            [MEMORY_MCP_HTTP_HEADERS.SESSION]: sessionName,
            [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: `inst-${sessionName}`,
            [HOOK_SESSION_CREDENTIAL_HEADER]: `cred-${sessionName}`,
          },
        },
      });
      const cl = new Client({ name: sessionName, version: '1' });
      cleanups.unshift(() => cl.close().catch(() => {}));
      await cl.connect(tr);
      return { tr, cl };
    };
    const c1 = await connectClient('deck_cap_1');
    const c2 = await connectClient('deck_cap_2');
    expect(handler.getSessionCount()).toBe(2);

    const overflow = await rawHttpRequest({
      port,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_cap_3',
        [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-deck_cap_3',
        [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-deck_cap_3',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'cap-3', version: '1' } },
      }),
    });
    expect(overflow.status).toBe(503);
    expect(JSON.parse(overflow.body)).toMatchObject({ error: 'memory_mcp_http_capacity_exceeded' });

    // 2. Long in-flight POST on c1 is protected past idleTtlMs while c2 (idle with GET SSE) is reaped.
    const slowPromise = c1.cl.callTool({ name: 'search_memory', arguments: { query: 'slow' } });
    await slowPostStarted;
    fakeNow += 250;
    await vi.waitFor(() => {
      expect(handler.getSessionCount()).toBe(1);
    }, { timeout: 2_000, interval: 20 });
    releaseSlowPost();
    await expect(slowPromise).resolves.toMatchObject({ structuredContent: { status: 'ok' } });

    // Once POST settles, c1 also becomes eligible for TTL eviction despite GET SSE remaining connected.
    fakeNow += 250;
    await vi.waitFor(() => {
      expect(handler.getSessionCount()).toBe(0);
    }, { timeout: 2_000, interval: 20 });

    // 3. In-flight initialize body read aborted by resetSessions() cannot register late after resolve.
    const partialBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 99,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'race', version: '1' } },
    });
    const splitAt = Math.floor(partialBody.length / 2);
    let raceStatus = 0;
    const raceReq = http.request({
      agent: false,
      hostname: '127.0.0.1',
      port,
      path: MEMORY_MCP_HTTP_PATH,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'Content-Length': String(Buffer.byteLength(partialBody)),
        [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_race_1',
        [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-deck_race_1',
        [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-deck_race_1',
      },
    }, (res) => {
      raceStatus = res.statusCode ?? 0;
      res.resume();
    });
    raceReq.on('error', () => {});
    raceReq.write(partialBody.slice(0, splitAt));
    await new Promise((resolve) => setTimeout(resolve, 25));
    await handler.resetSessions();
    raceReq.end(partialBody.slice(splitAt));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(handler.getSessionCount()).toBe(0);
    expect([0, 503]).toContain(raceStatus);
    srv.closeAllConnections?.();
  });

  it('lazy-loads /mcp once under concurrency and cleans up on both closeHookServer and native server.close()', async () => {
    const trackedReapTimers = new Set<ReturnType<typeof setInterval>>();
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      const id = realSetInterval(fn, ms, ...args);
      if (typeof fn === 'function' && fn.name === 'reapIdleEntries') {
        trackedReapTimers.add(id);
      }
      return id;
    }) as typeof setInterval);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(((id?: ReturnType<typeof setInterval>) => {
      if (id !== undefined) trackedReapTimers.delete(id);
      return realClearInterval(id);
    }) as typeof clearInterval);
    cleanups.push(async () => {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    });

    getSessionMock.mockImplementation((name: string) => ({
      name,
      state: 'idle',
      projectName: 'lazy-rebind',
      projectDir: '/tmp/lazy-rebind',
      agentType: 'codex-sdk',
      sessionInstanceId: `inst-${name}`,
      runtimeEpoch: `epoch-${name}`,
      hookCredential: `cred-${name}`,
    }));

    // 1. Unvisited close (both closeHookServer and direct native server.close()): 0 loader & 0 factory calls.
    let unvisitedLoaderCalls = 0;
    let unvisitedFactoryCalls = 0;
    const unvisitedLoader = async () => {
      unvisitedLoaderCalls += 1;
      return {
        createMemoryMcpHttpHandler: (opts: Parameters<typeof createMemoryMcpHttpHandler>[0]) => {
          unvisitedFactoryCalls += 1;
          return createMemoryMcpHttpHandler(opts);
        },
      };
    };
    const { server: idleViaHelper } = await startHookServer(() => {}, {
      authorityHome: tempAuthorityHome(),
      bindListener: listenEphemeral,
      loadMemoryMcpHttp: unvisitedLoader,
    });
    await expect(closeHookServer(idleViaHelper)).resolves.toBeUndefined();

    const { server: idleViaNativeClose } = await startHookServer(() => {}, {
      authorityHome: tempAuthorityHome(),
      bindListener: listenEphemeral,
      loadMemoryMcpHttp: unvisitedLoader,
    });
    await new Promise<void>((resolve) => idleViaNativeClose.close(() => resolve()));
    expect(unvisitedLoaderCalls).toBe(0);
    expect(unvisitedFactoryCalls).toBe(0);
    expect(trackedReapTimers.size).toBe(0);

    // 2. Pre-/mcp rebind + concurrent first /mcp requests: deferred loader runs once and factory runs once.
    let releaseDeferred!: () => void;
    const deferredEntered = new Promise<void>((resolve) => {
      // resolved as soon as loader starts
      void resolve;
    });
    void deferredEntered;
    let loaderCalls = 0;
    let factoryCalls = 0;
    let signalLoaderStarted!: () => void;
    const loaderStarted = new Promise<void>((resolve) => { signalLoaderStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseDeferred = resolve; });

    const { server: rebindServer, port: port1 } = await startHookServer(() => {}, {
      authorityHome: tempAuthorityHome(),
      bindListener: listenEphemeral,
      rebindOnListenerLoss: true,
      invokeMemoryMcpTool: async (caller) => ({ status: 'ok', session: caller.sessionName }),
      loadMemoryMcpHttp: async () => {
        loaderCalls += 1;
        signalLoaderStarted();
        await gate;
        return {
          createMemoryMcpHttpHandler: (opts) => {
            factoryCalls += 1;
            return createMemoryMcpHttpHandler(opts);
          },
        };
      },
    });
    cleanups.push(() => closeHookServer(rebindServer).catch(() => {}));

    rebindServer.emit('error', new Error('simulated pre-mcp listener loss'));
    let port2: number | null = null;
    await vi.waitFor(() => {
      const current = getActiveHookServerPort();
      expect(current).not.toBeNull();
      expect(current).not.toBe(port1);
      port2 = current;
    }, { timeout: 3_000, interval: 25 });

    const connectAndCall = async (targetPort: number, sessionName: string) => {
      const tr = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${targetPort}${MEMORY_MCP_HTTP_PATH}`), {
        requestInit: {
          headers: {
            [MEMORY_MCP_HTTP_HEADERS.SESSION]: sessionName,
            [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: `inst-${sessionName}`,
            [HOOK_SESSION_CREDENTIAL_HEADER]: `cred-${sessionName}`,
          },
        },
      });
      const cl = new Client({ name: sessionName, version: '1' });
      cleanups.unshift(() => cl.close().catch(() => {}));
      await cl.connect(tr);
      return {
        client: cl,
        transport: tr,
        result: await cl.callTool({ name: 'search_memory', arguments: { query: 'lazy' } }),
      };
    };

    const req1 = connectAndCall(port2!, 'deck_lazy_1');
    const req2 = connectAndCall(port2!, 'deck_lazy_2');
    await loaderStarted;
    releaseDeferred();
    const [res1, res2] = await Promise.all([req1, req2]);
    expect(loaderCalls).toBe(1);
    expect(factoryCalls).toBe(1);
    expect(trackedReapTimers.size).toBe(1);
    expect(res1.result).toMatchObject({ structuredContent: { status: 'ok', session: 'deck_lazy_1' } });
    expect(res2.result).toMatchObject({ structuredContent: { status: 'ok', session: 'deck_lazy_2' } });
    await res1.client.close().catch(() => {});
    await res2.client.close().catch(() => {});
    await closeHookServer(rebindServer);
    expect(trackedReapTimers.size).toBe(0);

    // 3. Mid-import native server.close(): factory is never invoked and zero timers leak.
    let midImportStarted!: () => void;
    const midImportAtGate = new Promise<void>((resolve) => { midImportStarted = resolve; });
    let releaseMidImport!: () => void;
    const midImportGate = new Promise<void>((resolve) => { releaseMidImport = resolve; });
    let midFactoryCalls = 0;

    const { server: midCloseServer, port: midPort } = await startHookServer(() => {}, {
      authorityHome: tempAuthorityHome(),
      bindListener: listenEphemeral,
      loadMemoryMcpHttp: async () => {
        midImportStarted();
        await midImportGate;
        return {
          createMemoryMcpHttpHandler: (opts) => {
            midFactoryCalls += 1;
            return createMemoryMcpHttpHandler(opts);
          },
        };
      },
    });
    cleanups.push(() => closeHookServer(midCloseServer).catch(() => {}));

    const inFlightReq = rawHttpRequest({
      port: midPort,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_mid_close',
        [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-deck_mid_close',
        [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-deck_mid_close',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mid', version: '1' } },
      }),
    }).catch((err) => ({ status: 0, headers: {}, body: String(err) }));

    await midImportAtGate;
    const midClosed = new Promise<void>((resolve) => midCloseServer.close(() => resolve()));
    expect(midCloseServer.listening).toBe(false);
    releaseMidImport();
    const midRes = await inFlightReq;
    midCloseServer.closeAllConnections?.();
    await midClosed;
    expect([0, 503]).toContain(midRes.status);
    expect(midFactoryCalls).toBe(0);
    expect(trackedReapTimers.size).toBe(0);

    // 4. Real un-seamed /mcp request followed by direct native server.close() (rebindOnListenerLoss omitted):
    //    reapIdleEntries timer is created on first /mcp and cleared when server.close() completes.
    const { server: nativeCloseServer, port: nativePort } = await startHookServer(() => {}, {
      authorityHome: tempAuthorityHome(),
      bindListener: listenEphemeral,
      invokeMemoryMcpTool: async (caller) => ({ status: 'ok', session: caller.sessionName }),
    });
    cleanups.push(() => closeHookServer(nativeCloseServer).catch(() => {}));

    const nativeConnected = await connectAndCall(nativePort, 'deck_native_close');
    expect(nativeConnected.result).toMatchObject({ structuredContent: { status: 'ok', session: 'deck_native_close' } });
    expect(trackedReapTimers.size).toBe(1);

    await nativeConnected.client.close();
    await new Promise<void>((resolve) => {
      nativeCloseServer.close(() => resolve());
      nativeCloseServer.closeAllConnections?.();
    });
    expect(nativeCloseServer.listening).toBe(false);
    expect(trackedReapTimers.size).toBe(0);
  });

  it('wires remote MCP extensions into Streamable HTTP /mcp with live activation, fallbackCall, verbatim schema rejection, 403 revocation, and ACL invalidation', async () => {
    getSessionMock.mockImplementation((name: string) => ({
      name,
      projectName: 'http-ext-proj',
      projectDir: '/tmp/http-ext-proj',
      agentType: 'codex-sdk',
      providerId: 'codex-sdk',
      state: 'running',
      sessionInstanceId: `inst-${name}`,
      runtimeEpoch: `epoch-${name}`,
      hookCredential: `cred-${name}`,
      contextNamespace: { scope: 'project_shared', projectId: 'repo-1', enterpriseId: 'ent-1', userId: 'user-owner' },
    }));

    const { createRemoteMcpExtensionsClient } = await import('../../src/daemon/mcp-extensions-client.js');
    const { MCP_EXTENSIONS_API_PATH, MCP_EXTENSIONS_INVOKE_API_PATH } = await import('../../shared/mcp-extensions.js');
    const { MCP_TOOL_DISCOVERY_NAME } = await import('../../shared/mcp-tool-discovery.js');
    const { invalidateSharedMemoryAcl, __resetSharedMemoryAclStateForTests } = await import('../../src/daemon/shared-context-acl-state.js');
    cleanups.push(() => { __resetSharedMemoryAclStateForTests(); });

    let allowCatalog = true;
    const descriptor = {
      name: 'ext_http_remote_tool',
      groupId: 'ext_governance',
      groupSummary: 'Remote extension governance',
      groupAliases: ['http_gov'],
      description: 'HTTP transport remote MCP extension tool',
      inputSchema: {
        type: 'object',
        properties: { workspaceId: { type: 'string', minLength: 2 } },
        required: ['workspaceId'],
        additionalProperties: false,
      },
    };
    const invokeCalls: unknown[] = [];
    const remoteClient = createRemoteMcpExtensionsClient({
      serverUrl: 'https://example.invalid',
      serverId: 'srv-local',
      token: 'tok-http',
      resolveCallerPartitionKey: () => 'streamable_http|srv-local|deck_http_ext',
      fetchImpl: (async (url: string, init?: RequestInit) => {
        if (String(url).endsWith(MCP_EXTENSIONS_API_PATH)) {
          if (!allowCatalog) return new Response('forbidden', { status: 403 });
          return new Response(JSON.stringify({
            groups: [{ id: 'ext_governance', summary: 'Remote extension governance', aliases: ['http_gov'] }],
            tools: [descriptor],
          }), { status: 200 });
        }
        if (String(url).endsWith(MCP_EXTENSIONS_INVOKE_API_PATH)) {
          const payload = JSON.parse(String(init?.body ?? '{}'));
          invokeCalls.push(payload);
          return new Response(JSON.stringify({
            structuredContent: { ok: true, payload },
            content: [{ type: 'text', text: JSON.stringify({ ok: true, payload }) }],
          }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as unknown as typeof fetch,
    });

    let boundPort = 0;
    const handler = createMemoryMcpHttpHandler({
      port: () => boundPort,
      memoryMcpServerId: 'srv-local',
      invokeMemoryMcpTool: async () => ({ status: 'ok' }),
      remoteMcpExtensions: remoteClient,
    });
    const srv = http.createServer((req, res) => {
      void handler.handleRequest(req, res);
    });
    await listenEphemeral(srv);
    boundPort = (srv.address() as { port: number }).port;
    cleanups.push(async () => {
      await handler.closeAll();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      remoteClient.dispose?.();
    });

    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${boundPort}${MEMORY_MCP_HTTP_PATH}`), {
      requestInit: {
        headers: {
          [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_http_ext',
          [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-deck_http_ext',
          [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-deck_http_ext',
        },
      },
    });
    const client = new Client({ name: 'http-ext-client', version: '1.0.0' });
    cleanups.unshift(async () => client.close().catch(() => {}));
    await client.connect(transport);

    // 1. Initial tools/list hides remote extension tool
    expect((await client.listTools()).tools.some((t) => t.name === 'ext_http_remote_tool')).toBe(false);

    // 2. Activate over Streamable HTTP -> published + direct call + fallbackCall share unified validation/handler
    await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'ext_http_remote_tool', activate: true } });
    expect((await client.listTools()).tools.some((t) => t.name === 'ext_http_remote_tool')).toBe(true);
    const badDirect = await client.callTool({ name: 'ext_http_remote_tool', arguments: { workspaceId: 'a' } });
    expect(badDirect.isError).toBe(true);
    const badFallback = await client.callTool({
      name: MCP_TOOL_DISCOVERY_NAME,
      arguments: { query: 'ext_http_remote_tool', fallbackCall: { name: 'ext_http_remote_tool', arguments: { workspaceId: 'a' } } },
    });
    expect(badFallback.isError).toBe(true);
    expect(invokeCalls).toHaveLength(0);

    const goodFallback = await client.callTool({
      name: MCP_TOOL_DISCOVERY_NAME,
      arguments: { query: 'ext_http_remote_tool', fallbackCall: { name: 'ext_http_remote_tool', arguments: { workspaceId: 'ws-http-1' } } },
    });
    expect(goodFallback.isError).not.toBe(true);
    expect(invokeCalls).toHaveLength(1);

    // 3. Reconnect/ACL invalidation + 403 revocation drops remote tools immediately from tools/list
    allowCatalog = false;
    invalidateSharedMemoryAcl();
    await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'memory' } });
    expect((await client.listTools()).tools.some((t) => t.name === 'ext_http_remote_tool')).toBe(false);
  });

  it('authenticates real /mcp initialize, reuse, commit handoff, and failure revocation with in-memory pending hookCredential', async () => {
    const authorityHome = tempAuthorityHome();
    let storedSession = {
      name: 'deck_pending_w1',
      projectName: 'pending',
      role: 'w1',
      agentType: 'opencode-sdk',
      runtimeType: 'transport',
      sessionInstanceId: 'inst-pending-1',
      runtimeEpoch: 'epoch-pending-1',
      projectDir: authorityHome,
      state: 'idle',
      hookCredential: 'cred-old-1',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    };
    getSessionMock.mockImplementation((name: string) => (name === 'deck_pending_w1' ? storedSession : undefined));
    listSessionsMock.mockImplementation(() => [storedSession]);

    const { server, port } = await startHookServer(() => {}, {
      authorityHome,
      bindListener: listenEphemeral,
    });
    cleanups.push(() => closeHookServer(server).catch(() => {}));

    const releaseOk = registerPendingHookCredential('deck_pending_w1', 'cred-new-ok');
    cleanups.push(async () => { releaseOk(); });

    // Old credential rejected during pending relaunch overlay
    const oldRes = await rawHttpRequest({
      port,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_pending_w1',
        [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-pending-1',
        [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-old-1',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    });
    expect(oldRes.status).toBe(403);
    expect(oldRes.body).toContain(HOOK_SESSION_CREDENTIAL_ERROR);

    // New credential completes real MCP initialize + tool listing while overlay is active
    const okTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MEMORY_MCP_HTTP_PATH}`), {
      requestInit: {
        headers: {
          [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_pending_w1',
          [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-pending-1',
          [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-new-ok',
        },
      },
    });
    const okClient = new Client({ name: 'pending-ok-client', version: '1' });
    cleanups.unshift(() => okClient.close().catch(() => {}));
    await okClient.connect(okTransport);
    expect((await okClient.listTools()).tools.length).toBeGreaterThan(0);

    // Success handoff: persist committed credential, dispose overlay, keep same connection alive
    storedSession = { ...storedSession, hookCredential: 'cred-new-ok' };
    releaseOk();
    expect((await okClient.listTools()).tools.length).toBeGreaterThan(0);

    // Failure revocation: connect with transient credential, dispose without committing -> rejected
    const releaseFail = registerPendingHookCredential('deck_pending_w1', 'cred-fail-transient');
    cleanups.push(async () => { releaseFail(); });
    const failTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MEMORY_MCP_HTTP_PATH}`), {
      requestInit: {
        headers: {
          [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_pending_w1',
          [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-pending-1',
          [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-fail-transient',
        },
      },
    });
    const failClient = new Client({ name: 'pending-fail-client', version: '1' });
    cleanups.unshift(() => failClient.close().catch(() => {}));
    await failClient.connect(failTransport);
    expect((await failClient.listTools()).tools.length).toBeGreaterThan(0);

    releaseFail();
    await expect(failClient.listTools()).rejects.toThrow();
    const afterRevokeRes = await rawHttpRequest({
      port,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_pending_w1',
        [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-pending-1',
        [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-fail-transient',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    });
    expect(afterRevokeRes.status).toBe(403);
    expect(afterRevokeRes.body).toContain(HOOK_SESSION_CREDENTIAL_ERROR);
    // Committed credential remains healthy
    expect((await okClient.listTools()).tools.length).toBeGreaterThan(0);
  });
});
