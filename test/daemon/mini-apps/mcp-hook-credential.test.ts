import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOOK_SESSION_CREDENTIAL_ENV,
  HOOK_SESSION_CREDENTIAL_ERROR,
  HOOK_SESSION_CREDENTIAL_HEADER,
} from '../../../shared/hook-session-credential.js';
import { MCP_ERROR_REASONS } from '../../../shared/memory-mcp-errors.js';
import { MINI_APPS_MCP_TOOL } from '../../../shared/mini-apps.js';
import { startHookServer, type HookServerOptions } from '../../../src/daemon/hook-server.js';
import { registerPendingHookCredential } from '../../../src/daemon/hook-session-credential.js';
import {
  createMemoryMcpServerFromEnv,
  mergeDefaultToolDeps,
} from '../../../src/daemon/memory-mcp-server.js';
import {
  callMiniAppsHookRpc,
  handleMiniAppsHookRequest,
} from '../../../src/daemon/mini-apps/local-ipc.js';
import { createMiniAppsMcpToolHandler } from '../../../src/daemon/mini-apps/mcp-tools.js';

const execFileAsync = promisify(execFile);

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function startTestHookServer(
  authorityHome: string,
  token: string,
  manageMiniApps: HookServerOptions['manageMiniApps'] = async () => ({ ok: true as const, apps: [] }),
) {
  const hook = await startHookServer(() => undefined, {
    authorityHome,
    sessionIdentityReportToken: token,
    bindListener: (server, _port) => new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    }),
    manageMiniApps,
  });
  return {
    port: hook.port,
    close: () => new Promise<void>((resolve) => hook.server.close(() => resolve())),
  };
}

async function runInChildProcess(
  script: string,
  env: Record<string, string>,
): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? '',
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        ...env,
      },
      timeout: 30_000,
    },
  );
  const lines = stdout.trim().split('\n').filter(Boolean);
  return JSON.parse(lines[lines.length - 1] ?? '{}') as Record<string, unknown>;
}

describe('mini_apps_manage local hook credential forwarding', () => {
  let tempHome = '';
  let closeHooks: Array<() => Promise<void>> = [];
  let disposeCreds: Array<() => void> = [];
  let savedAmbientCred: string | undefined;
  let savedImcodesHome: string | undefined;

  beforeEach(() => {
    tempHome = makeTempDir('imcodes-miniapp-cred-');
    closeHooks = [];
    disposeCreds = [];
    savedAmbientCred = process.env[HOOK_SESSION_CREDENTIAL_ENV];
    savedImcodesHome = process.env.IMCODES_HOME;
    delete process.env[HOOK_SESSION_CREDENTIAL_ENV];
    process.env.IMCODES_HOME = tempHome;
  });

  afterEach(async () => {
    for (const dispose of disposeCreds.splice(0)) dispose();
    for (const close of closeHooks.splice(0)) await close();
    if (savedAmbientCred === undefined) {
      delete process.env[HOOK_SESSION_CREDENTIAL_ENV];
    } else {
      process.env[HOOK_SESSION_CREDENTIAL_ENV] = savedAmbientCred;
    }
    if (savedImcodesHome === undefined) {
      delete process.env.IMCODES_HOME;
    } else {
      process.env.IMCODES_HOME = savedImcodesHome;
    }
    rmSync(tempHome, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('AC1: succeeds from an isolated stdio MCP child process carrying IMCODES_HOOK_CREDENTIAL with no session-store record', async () => {
    const token = 'daemon-token-ac1';
    const sessionName = 'deck_transport_ac1';
    const cred = 'cred_transport_ac1_secret';
    writeFileSync(join(tempHome, 'server.json'), JSON.stringify({ token }), 'utf8');
    disposeCreds.push(registerPendingHookCredential(sessionName, cred));
    const hook = await startTestHookServer(tempHome, token, async () => ({
      ok: true as const,
      apps: [{ id: 'demo-app' }],
    }));
    closeHooks.push(hook.close);

    // Child process has zero in-memory pendingLaunchCredentials and zero SQLite hookCredential.
    const result = await runInChildProcess(
      `
        import { mergeDefaultToolDeps } from './src/daemon/memory-mcp-server.js';
        import { createMiniAppsMcpToolHandler } from './src/daemon/mini-apps/mcp-tools.js';
        const caller = { sessionName: ${JSON.stringify(sessionName)}, transport: 'stdio', isParticipantTurn: false };
        const merged = mergeDefaultToolDeps(caller, {}, null, { env: process.env });
        const handler = createMiniAppsMcpToolHandler(caller, merged.miniAppsToolDeps);
        const out = await handler({ action: 'list' });
        console.log(JSON.stringify(out));
      `,
      {
        IMCODES_HOME: tempHome,
        [HOOK_SESSION_CREDENTIAL_ENV]: cred,
      },
    );

    expect(result).toMatchObject({
      status: 'ok',
      apps: [{ id: 'demo-app' }],
    });
  });

  it('AC2: succeeds across daemon restart and hook-port rotation for both persisted C1 and rotated C2 sessions', async () => {
    const token = 'daemon-token-ac2';
    writeFileSync(join(tempHome, 'server.json'), JSON.stringify({ token }), 'utf8');

    const persistedSession = 'deck_tmux_persist_ac2';
    const c1 = 'cred_persist_c1';
    const transportSession = 'deck_transport_rot_ac2';
    const c2Initial = 'cred_transport_c2_old';
    const c2Rotated = 'cred_transport_c2_new';

    disposeCreds.push(registerPendingHookCredential(persistedSession, c1));
    let disposeTransport = registerPendingHookCredential(transportSession, c2Initial);
    disposeCreds.push(() => disposeTransport());

    const hook1 = await startTestHookServer(tempHome, token, async () => ({
      ok: true as const,
      gen: 1,
    }));

    const childCallScript = (session: string) => `
      import { mergeDefaultToolDeps } from './src/daemon/memory-mcp-server.js';
      import { createMiniAppsMcpToolHandler } from './src/daemon/mini-apps/mcp-tools.js';
      const caller = { sessionName: ${JSON.stringify(session)}, transport: 'stdio', isParticipantTurn: false };
      const merged = mergeDefaultToolDeps(caller, {}, null, { env: process.env });
      const handler = createMiniAppsMcpToolHandler(caller, merged.miniAppsToolDeps);
      console.log(JSON.stringify(await handler({ action: 'list' })));
    `;

    expect(await runInChildProcess(childCallScript(persistedSession), {
      IMCODES_HOME: tempHome,
      [HOOK_SESSION_CREDENTIAL_ENV]: c1,
    })).toMatchObject({ status: 'ok', gen: 1 });

    expect(await runInChildProcess(childCallScript(transportSession), {
      IMCODES_HOME: tempHome,
      [HOOK_SESSION_CREDENTIAL_ENV]: c2Initial,
    })).toMatchObject({ status: 'ok', gen: 1 });

    // Simulate daemon restart: close hook-server #1, rotate transport credential C2, start hook-server #2 on new port P2.
    await hook1.close();
    disposeTransport();
    disposeTransport = registerPendingHookCredential(transportSession, c2Rotated);

    const hook2 = await startTestHookServer(tempHome, token, async () => ({
      ok: true as const,
      gen: 2,
    }));
    closeHooks.push(hook2.close);
    expect(hook2.port).not.toBe(hook1.port);

    // (a) Process/tmux session keeps persisted C1 across port rotation.
    expect(await runInChildProcess(childCallScript(persistedSession), {
      IMCODES_HOME: tempHome,
      [HOOK_SESSION_CREDENTIAL_ENV]: c1,
    })).toMatchObject({ status: 'ok', gen: 2 });

    // (b) Relaunched transport session with rotated C2 succeeds on P2.
    expect(await runInChildProcess(childCallScript(transportSession), {
      IMCODES_HOME: tempHome,
      [HOOK_SESSION_CREDENTIAL_ENV]: c2Rotated,
    })).toMatchObject({ status: 'ok', gen: 2 });

    // Stale C2 from before rotation is rejected cleanly as identity_rejected.
    expect(await runInChildProcess(childCallScript(transportSession), {
      IMCODES_HOME: tempHome,
      [HOOK_SESSION_CREDENTIAL_ENV]: c2Initial,
    })).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      code: HOOK_SESSION_CREDENTIAL_ERROR,
    });
  });

  it('AC3: forwards dynamic HTTP MCP bridgeDeps.hookCredential and resolveHookPort, and fails closed when disconnected', async () => {
    const token = 'daemon-token-ac3';
    const sessionName = 'deck_http_bridge_ac3';
    const boundCred = 'cred_http_bound_ac3';
    writeFileSync(join(tempHome, 'server.json'), JSON.stringify({ token }), 'utf8');
    disposeCreds.push(registerPendingHookCredential(sessionName, boundCred));

    // Pollute ambient process.env with a decoy credential to prove HTTP MCP never relies on it.
    process.env[HOOK_SESSION_CREDENTIAL_ENV] = 'cred_decoy_ambient';

    const hook = await startTestHookServer(tempHome, token, async () => ({
      ok: true as const,
      via: 'http-bridge',
    }));
    closeHooks.push(hook.close);

    let connected = true;
    const hookCredentialSpy = vi.fn(() => {
      if (!connected) throw new Error('daemon_memory_worker_identity_unavailable');
      return boundCred;
    });
    const resolveHookPortSpy = vi.fn(async () => {
      if (!connected) throw new Error('daemon_memory_worker_identity_unavailable');
      return hook.port;
    });

    const caller = { sessionName, transport: 'http' as const, isParticipantTurn: false };
    const merged = mergeDefaultToolDeps(caller, {}, null, {
      hookCredential: hookCredentialSpy,
      resolveHookPort: resolveHookPortSpy,
    });
    const handler = createMiniAppsMcpToolHandler(caller, merged.miniAppsToolDeps);

    const credCallsBefore = hookCredentialSpy.mock.calls.length;
    const portCallsBefore = resolveHookPortSpy.mock.calls.length;
    const okRes = await handler({ action: 'list' });
    expect(okRes).toMatchObject({ status: 'ok', via: 'http-bridge' });
    expect(hookCredentialSpy).toHaveBeenCalledTimes(credCallsBefore + 1);
    expect(resolveHookPortSpy).toHaveBeenCalledTimes(portCallsBefore + 1);

    // Disconnect: bridgeDeps.hookCredential() throws -> fails closed with zero HTTP request sent.
    connected = false;
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    const disconnectedHandler = createMiniAppsMcpToolHandler(caller, {
      ...merged.miniAppsToolDeps,
      fetchImpl: fetchSpy,
    });
    const failRes = await disconnectedHandler({ action: 'list' });
    expect(failRes).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
      message: 'daemon_memory_worker_identity_unavailable',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('AC4: preserves missing/mismatched credential rejection, participant denial, unverified hook-port block, and standalone CLI bearer auth', async () => {
    const token = 'daemon-token-ac4';
    const sessionName = 'deck_cred_ac4';
    const validCred = 'cred_valid_ac4';
    writeFileSync(join(tempHome, 'server.json'), JSON.stringify({ token }), 'utf8');
    disposeCreds.push(registerPendingHookCredential(sessionName, validCred));

    // Ambient decoy must never leak when explicit env: {} is supplied.
    process.env[HOOK_SESSION_CREDENTIAL_ENV] = validCred;

    const hook = await startTestHookServer(tempHome, token, async () => ({
      ok: true as const,
      apps: [],
    }));
    closeHooks.push(hook.close);

    // (a) Missing credential with explicit env: {} must NOT leak process.env or daemon in-memory credential.
    const missingHandler = createMiniAppsMcpToolHandler(
      { sessionName, transport: 'stdio', isParticipantTurn: false },
      { authorityHome: tempHome, env: {} },
    );
    expect(await missingHandler({ action: 'list' })).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      code: HOOK_SESSION_CREDENTIAL_ERROR,
    });

    // (a2) Mismatched credential rejected 403 -> identity_rejected + HOOK_SESSION_CREDENTIAL_ERROR.
    const wrongHandler = createMiniAppsMcpToolHandler(
      { sessionName, transport: 'stdio', isParticipantTurn: false },
      { authorityHome: tempHome, env: { [HOOK_SESSION_CREDENTIAL_ENV]: 'wrong-cred' } },
    );
    expect(await wrongHandler({ action: 'list' })).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      code: HOOK_SESSION_CREDENTIAL_ERROR,
    });

    // (a3) Whitespace-only credential is ignored (still rejected as missing credential).
    const whitespaceHandler = createMiniAppsMcpToolHandler(
      { sessionName, transport: 'stdio', isParticipantTurn: false },
      { authorityHome: tempHome, env: { [HOOK_SESSION_CREDENTIAL_ENV]: '   ' } },
    );
    expect(await whitespaceHandler({ action: 'list' })).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      code: HOOK_SESSION_CREDENTIAL_ERROR,
    });

    // (b) Active participant turn rejected at both MCP and /mini-apps/rpc layers.
    const mcpPartHandler = createMiniAppsMcpToolHandler(
      { sessionName, transport: 'stdio', isParticipantTurn: false },
      {
        authorityHome: tempHome,
        env: { [HOOK_SESSION_CREDENTIAL_ENV]: validCred },
        participantTurnRequired: async () => true,
      },
    );
    expect(await mcpPartHandler({ action: 'list' })).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
    });

    const rpcPartOut: { status?: number; body?: string } = {};
    await handleMiniAppsHookRequest(
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-imcodes-session': sessionName,
          [HOOK_SESSION_CREDENTIAL_HEADER]: validCred,
        },
      } as never,
      {
        writeHead: (code: number) => { rpcPartOut.status = code; },
        end: (payload: string) => { rpcPartOut.body = payload; },
      } as never,
      {
        authorityHome: tempHome,
        expectedToken: token,
        readBody: async () => JSON.stringify({ action: 'list' }),
        readToken: () => null,
        isParticipantTurn: (s) => s === sessionName,
        manageMiniApps: async () => ({ ok: true as const }),
      },
    );
    expect(rpcPartOut.status).toBe(403);
    expect(JSON.parse(rpcPartOut.body ?? '{}')).toMatchObject({ ok: false, code: 'scope_forbidden' });

    // (c) Unverified legacy hook-port without owner sidecar fails closed with zero fetch / credential sent.
    const legacyHome = makeTempDir('imcodes-unverified-hook-');
    try {
      const dummy = net.createServer();
      await new Promise<void>((resolve) => dummy.listen(0, '127.0.0.1', () => resolve()));
      const dummyPort = (dummy.address() as net.AddressInfo).port;
      writeFileSync(join(legacyHome, 'hook-port'), `${dummyPort}\n`, 'utf8');
      writeFileSync(join(legacyHome, 'server.json'), JSON.stringify({ token }), 'utf8');
      const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
      try {
        const res = await callMiniAppsHookRpc(
          { action: 'list' },
          {
            home: legacyHome,
            sessionName,
            env: { [HOOK_SESSION_CREDENTIAL_ENV]: validCred },
            fetchImpl: fetchSpy,
          },
        );
        expect(res).toMatchObject({ ok: false, code: 'daemon_unavailable' });
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        await new Promise<void>((resolve) => dummy.close(() => resolve()));
      }
    } finally {
      rmSync(legacyHome, { recursive: true, force: true });
    }

    // (d) Standalone CLI (no sessionName) ignores ambient IMCODES_HOOK_CREDENTIAL and uses Bearer token only.
    const observedHeaders: Array<Record<string, string>> = [];
    const cliRes = await callMiniAppsHookRpc(
      { action: 'list' },
      {
        home: tempHome,
        fetchImpl: async (url, init) => {
          observedHeaders.push(Object.fromEntries(
            Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
          ));
          return fetch(url, init);
        },
      },
    );
    expect(cliRes).toMatchObject({ ok: true });
    expect(observedHeaders[0]?.authorization).toBe(`Bearer ${token}`);
    expect(observedHeaders[0]?.['x-imcodes-session']).toBeUndefined();
    expect(observedHeaders[0]?.[HOOK_SESSION_CREDENTIAL_HEADER]).toBeUndefined();

    // (e) Legacy session without daemon-side hookCredential keeps working via Bearer token + x-imcodes-session.
    const legacySession = 'deck_legacy_no_cred_ac4';
    const legacyHeaders: Array<Record<string, string>> = [];
    const legacyRes = await callMiniAppsHookRpc(
      { action: 'list' },
      {
        home: tempHome,
        sessionName: legacySession,
        env: {},
        fetchImpl: async (url, init) => {
          legacyHeaders.push(Object.fromEntries(
            Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
          ));
          return fetch(url, init);
        },
      },
    );
    expect(legacyRes).toMatchObject({ ok: true });
    expect(legacyHeaders[0]?.authorization).toBe(`Bearer ${token}`);
    expect(legacyHeaders[0]?.['x-imcodes-session']).toBe(legacySession);
    expect(legacyHeaders[0]?.[HOOK_SESSION_CREDENTIAL_HEADER]).toBeUndefined();
  });

  it('AC1 (end-to-end MCP server): createMemoryMcpServerFromEnv wires mini_apps_manage with env credential', async () => {
    const token = 'daemon-token-e2e';
    const sessionName = 'deck_e2e_mcp_cred';
    const cred = 'cred_e2e_mcp_secret';
    writeFileSync(join(tempHome, 'server.json'), JSON.stringify({ token }), 'utf8');
    disposeCreds.push(registerPendingHookCredential(sessionName, cred));
    const hook = await startTestHookServer(tempHome, token, async () => ({
      ok: true as const,
      apps: [{ id: 'e2e-app' }],
    }));
    closeHooks.push(hook.close);

    // Deliberately put a wrong credential in process.env to prove options.env is authoritative.
    process.env[HOOK_SESSION_CREDENTIAL_ENV] = 'wrong-ambient-cred';

    const server = createMemoryMcpServerFromEnv({
      env: {
        IMCODES_HOME: tempHome,
        IMCODES_SESSION: sessionName,
        [HOOK_SESSION_CREDENTIAL_ENV]: cred,
      },
    });
    const client = new Client({ name: 'mini-apps-cred-e2e', version: '1' });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(c), server.connect(s)]);
    try {
      const searchRes = await client.callTool({
        name: 'mcp_tool_search',
        arguments: { query: 'group:mini-apps' },
      });
      expect(JSON.stringify(searchRes)).toContain(MINI_APPS_MCP_TOOL);
      const callRes = await client.callTool({
        name: 'mcp_tool_search',
        arguments: {
          query: MINI_APPS_MCP_TOOL,
          fallbackCall: {
            name: MINI_APPS_MCP_TOOL,
            arguments: { action: 'list' },
          },
        },
      });
      expect(JSON.stringify(callRes)).toContain('e2e-app');
    } finally {
      await client.close();
    }
  });
});
