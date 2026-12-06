import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import { SHARED_MACHINE_ACTIVITY_KIND, SHARED_MACHINE_AUTHORITY_HOOK_PATH } from '../../shared/shared-machine-authority.js';
import { HOOK_SESSION_CREDENTIAL_HEADER } from '../../shared/hook-session-credential.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';

const sessionsMap = new Map<string, {
  name: string;
  projectName: string;
  projectDir?: string;
  state: string;
  parentSession?: string;
  sessionInstanceId?: string;
  runtimeEpoch?: string;
  hookCredential?: string;
  contextNamespace?: { scope: 'user_private'; userId: string };
}>();

vi.mock('../../src/store/session-store.js', () => ({
  getSession: vi.fn((name: string) => sessionsMap.get(name) ?? null),
  upsertSession: vi.fn(),
  listSessions: vi.fn(() => Array.from(sessionsMap.values())),
  loadStore: vi.fn(),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  getTransportRuntime: vi.fn(() => undefined),
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: vi.fn(() => ({})), on: vi.fn() },
}));

vi.mock('../../src/daemon/watcher-controls.js', () => ({
  refreshSessionWatcher: vi.fn(),
}));

vi.mock('../../src/util/logger.js', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import { setActiveServerLink } from '../../src/daemon/active-server-link.js';
import {
  CLI_CONTROL_POSITIVE_CACHE_TTL_MS,
  CLI_CONTROL_RECOVERY_BACKOFF_MS,
  getDaemonCliControlRuntimeStatus,
  isDaemonCliControlEnabled,
  isDaemonHostShared,
  isUnsharedHostCliBypassActive,
  refreshDaemonCliControlState,
  resetDaemonCliControlState,
  setDaemonCliControlEnabled,
  verifyDaemonCliControlEnabledForExternalTurn,
  type CliControlVerifyResult,
} from '../../src/daemon/cli-control-state.js';
import { clearQueues, closeHookServer, startHookServer } from '../../src/daemon/hook-server.js';
import { MEMORY_MCP_HTTP_HEADERS, MEMORY_MCP_HTTP_PATH } from '../../src/daemon/memory-mcp-http.js';
import { AMBIGUOUS_PARTICIPANT_ACTOR, readSenderParticipantTurn } from '../../src/daemon/sender-participant-turn.js';
import {
  bindProcessSharedMachineActivity,
  bindSdkTurnOriginsAuthority,
  clearProcessSharedMachineAuthoritiesForTests,
} from '../../src/daemon/shared-machine-authority-context.js';

function postJson(
  port: number,
  path: string,
  body: Record<string, unknown>,
  sessionName?: string,
  credential?: string,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify(body);
    const req = http.request({
      agent: false,
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(raw)),
        ...(sessionName ? { 'x-imcodes-session': sessionName } : {}),
        ...(credential ? { [HOOK_SESSION_CREDENTIAL_HEADER]: credential } : {}),
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) });
        } catch {
          resolve({ status: res.statusCode ?? 0, body: data });
        }
      });
    });
    req.on('error', reject);
    req.write(raw);
    req.end();
  });
}

function listenEphemeral(srv: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    srv.once('error', onError);
    srv.listen(0, '127.0.0.1', () => {
      srv.removeListener('error', onError);
      resolve();
    });
  });
}

describe('Host CLI control end-to-end (real resolver + hook-server + Streamable HTTP /mcp)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(() => {
    resetDaemonCliControlState();
    clearQueues();
    clearProcessSharedMachineAuthoritiesForTests();
    sessionsMap.clear();
  });

  afterEach(async () => {
    setActiveServerLink(null);
    resetDaemonCliControlState();
    clearQueues();
    clearProcessSharedMachineAuthoritiesForTests();
    sessionsMap.clear();
    await Promise.allSettled(cleanups.splice(0).map((fn) => fn()));
  });

  it('proves real pure vs mixed external CLI turns across real sender-participant-turn, hook-server, and Streamable HTTP /mcp', async () => {
    const authorityHome = mkdtempSync(join(tmpdir(), 'cli-ctrl-e2e-home-'));
    cleanups.push(async () => {
      rmSync(authorityHome, { recursive: true, force: true });
    });

    sessionsMap.set('deck_main', {
      name: 'deck_main',
      projectName: 'proj',
      projectDir: '/tmp/proj',
      state: 'running',
      sessionInstanceId: 'inst-main',
      runtimeEpoch: 'epoch-main',
      hookCredential: 'cred-main',
      contextNamespace: { scope: 'user_private', userId: 'owner-1' },
    });
    sessionsMap.set('deck_sub', {
      name: 'deck_sub',
      projectName: 'proj',
      projectDir: '/tmp/proj',
      parentSession: 'deck_main',
      state: 'running',
      sessionInstanceId: 'inst-sub',
      runtimeEpoch: 'epoch-sub',
      hookCredential: 'cred-sub',
      contextNamespace: { scope: 'user_private', userId: 'owner-1' },
    });

    let verifyImpl: () => Promise<CliControlVerifyResult> = async () => true;
    const mcpCalls: Array<{ sessionName: string | null; userId: string; tool: string }> = [];
    const { server, port } = await startHookServer(() => {}, {
      authorityHome,
      bindListener: listenEphemeral,
      memoryMcpServerId: 'srv-local',
      verifyCliControl: async () => verifyImpl(),
      invokeMemoryMcpTool: async (caller, tool) => {
        mcpCalls.push({ sessionName: caller.sessionName, userId: caller.userId, tool });
        return { status: 'ok', userId: caller.userId };
      },
    });
    cleanups.unshift(async () => {
      await closeHookServer(server).catch(() => {});
    });

    const connectClient = async (sessionName: string, instanceId: string, cred: string) => {
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MEMORY_MCP_HTTP_PATH}`), {
        requestInit: {
          headers: {
            [MEMORY_MCP_HTTP_HEADERS.SESSION]: sessionName,
            [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: instanceId,
            [HOOK_SESSION_CREDENTIAL_HEADER]: cred,
          },
        },
      });
      const client = new Client({ name: `e2e-${sessionName}`, version: '1' });
      await client.connect(transport);
      cleanups.unshift(async () => {
        await client.close().catch(() => {});
      });
      return { client, transport };
    };

    const { client: mainClient, transport: mainTransport } = await connectClient('deck_main', 'inst-main', 'cred-main');
    const { client: subClient } = await connectClient('deck_sub', 'inst-sub', 'cred-sub');

    // 1. Pure external CLI turn -> real readSenderParticipantTurn exposes pureExternalCli=true -> hook & HTTP /mcp elevate when enabled
    bindSdkTurnOriginsAuthority('deck_main', [{
      sharedActor: { effectiveActorRole: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER },
    }]);
    expect(readSenderParticipantTurn('deck_main')).toEqual({
      actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
      authority: null,
      pureExternalCli: true,
    });

    setDaemonCliControlEnabled(true);
    const pureHook = await postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-main',
      runtimeEpoch: 'epoch-main',
    }, 'deck_main', 'cred-main');
    expect(pureHook).toEqual({
      status: 200,
      body: { ok: true, required: false, isParticipantScoped: false, authority: null },
    });

    const pureMcp = await mainClient.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
      arguments: { text: 'pure cli owner pref' },
    });
    expect(pureMcp).toMatchObject({ structuredContent: { status: 'ok', userId: 'owner-1' } });

    // 2. Mixed parent/sub-session tree: parent has real human participant while child has pure external CLI ->
    // real readSenderParticipantTurn MUST keep pureExternalCli=false & NEVER leak IMCODES_EXTERNAL_CLI_SENDER ->
    // BOTH hook & HTTP /mcp fail closed!
    clearProcessSharedMachineAuthoritiesForTests();
    bindSdkTurnOriginsAuthority('deck_sub', [{
      sharedActor: { effectiveActorRole: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER },
    }]);
    bindProcessSharedMachineActivity(
      'deck_main',
      { sessionInstanceId: 'inst-main', runtimeEpoch: 'epoch-main' },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: 'human-part-1', authority: 'sma.human.1' },
    );
    const mixedTurn = readSenderParticipantTurn('deck_sub');
    expect(mixedTurn?.pureExternalCli).toBeUndefined();
    expect(mixedTurn?.actorUserId).toBe('human-part-1');
    expect(mixedTurn?.actorUserId).not.toBe(IMCODES_EXTERNAL_CLI_SENDER);

    const mixedHook = await postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-sub',
      runtimeEpoch: 'epoch-sub',
    }, 'deck_sub', 'cred-sub');
    expect(mixedHook).toEqual({
      status: 403,
      body: { ok: false, error: 'shared_machine_authority_unavailable' },
    });

    const mixedMcp = await subClient.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
      arguments: { text: 'mixed cli hijack attempt' },
    });
    expect(mixedMcp).toMatchObject({
      structuredContent: {
        status: 'error',
        reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      },
    });

    // Same-session mixed external CLI + real participant must NEVER expose IMCODES_EXTERNAL_CLI_SENDER or pureExternalCli
    clearProcessSharedMachineAuthoritiesForTests();
    bindSdkTurnOriginsAuthority('deck_main', [
      { sharedActor: { effectiveActorRole: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER } },
      { sharedActor: { effectiveActorRole: 'participant', actorUserId: 'human-part-3' } },
    ]);
    const sameSessionMixed = readSenderParticipantTurn('deck_main');
    expect(sameSessionMixed?.pureExternalCli).toBeUndefined();
    expect(sameSessionMixed?.actorUserId).toBe(AMBIGUOUS_PARTICIPANT_ACTOR);

    // 3. Mid-await race condition: pure external CLI begins verification, then during async verifyCliControl
    // a real human participant starts on another session (or runtimeEpoch rotates) -> post-await re-check fails closed!
    clearProcessSharedMachineAuthoritiesForTests();
    bindSdkTurnOriginsAuthority('deck_main', [{
      sharedActor: { effectiveActorRole: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER },
    }]);

    let releaseVerify!: (val: boolean) => void;
    let markVerifyStarted!: () => void;
    const verifyStarted = new Promise<void>((resolve) => { markVerifyStarted = resolve; });
    verifyImpl = () => {
      markVerifyStarted();
      return new Promise<boolean>((resolve) => {
        releaseVerify = resolve;
      });
    };

    const pendingHook = postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-main',
      runtimeEpoch: 'epoch-main',
    }, 'deck_main', 'cred-main');
    await verifyStarted;
    // Mid-await: human collaborator joins sibling session deck_sub
    bindProcessSharedMachineActivity(
      'deck_sub',
      { sessionInstanceId: 'inst-sub', runtimeEpoch: 'epoch-sub' },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: 'human-part-2', authority: 'sma.human.2' },
    );
    releaseVerify(true);
    expect(await pendingHook).toEqual({
      status: 403,
      body: { ok: false, error: 'shared_machine_authority_unavailable' },
    });

    // Mid-await human participant join on Streamable HTTP /mcp: must fail closed with SCOPE_FORBIDDEN
    clearProcessSharedMachineAuthoritiesForTests();
    bindSdkTurnOriginsAuthority('deck_main', [{
      sharedActor: { effectiveActorRole: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER },
    }]);
    let releaseMcpJoinVerify!: (val: boolean) => void;
    let markMcpJoinVerifyStarted!: () => void;
    const mcpJoinVerifyStarted = new Promise<void>((resolve) => { markMcpJoinVerifyStarted = resolve; });
    verifyImpl = () => {
      markMcpJoinVerifyStarted();
      return new Promise<boolean>((resolve) => {
        releaseMcpJoinVerify = resolve;
      });
    };
    const pendingJoinMcp = mainClient.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
      arguments: { text: 'race participant check' },
    });
    await mcpJoinVerifyStarted;
    bindProcessSharedMachineActivity(
      'deck_sub',
      { sessionInstanceId: 'inst-sub', runtimeEpoch: 'epoch-sub' },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: 'human-part-4', authority: 'sma.human.4' },
    );
    releaseMcpJoinVerify(true);
    expect(await pendingJoinMcp).toMatchObject({
      structuredContent: {
        status: 'error',
        reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      },
    });

    // And test runtimeEpoch / sessionInstanceId rotation mid-await over raw Streamable HTTP POST /mcp
    clearProcessSharedMachineAuthoritiesForTests();
    bindSdkTurnOriginsAuthority('deck_main', [{
      sharedActor: { effectiveActorRole: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER },
    }]);
    let releaseMcpVerify!: (val: boolean) => void;
    let markMcpVerifyStarted!: () => void;
    const mcpVerifyStarted = new Promise<void>((resolve) => { markMcpVerifyStarted = resolve; });
    verifyImpl = () => {
      markMcpVerifyStarted();
      return new Promise<boolean>((resolve) => {
        releaseMcpVerify = resolve;
      });
    };
    const callsBeforeRace = mcpCalls.length;
    const rpcPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE, arguments: { text: 'race epoch check' } },
    });
    const pendingRawMcp = new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({
        agent: false,
        hostname: '127.0.0.1',
        port,
        path: MEMORY_MCP_HTTP_PATH,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Content-Length': String(Buffer.byteLength(rpcPayload)),
          [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_main',
          [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-main',
          [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-main',
          'mcp-session-id': mainTransport.sessionId!,
        },
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      });
      req.on('error', reject);
      req.write(rpcPayload);
      req.end();
    });
    await mcpVerifyStarted;
    const currentMain = sessionsMap.get('deck_main')!;
    sessionsMap.set('deck_main', { ...currentMain, sessionInstanceId: 'inst-main-rotated' });
    releaseMcpVerify(true);
    const raceMcpResult = await pendingRawMcp;
    expect(raceMcpResult.body === '' || raceMcpResult.body.includes('daemon_memory_worker_identity_unavailable')).toBe(true);
    expect(mcpCalls).toHaveLength(callsBeforeRace);
  });

  it('distinguishes 15s idle stale lease (auto-recovers) from confirmation failure unconfirmed (fail-closed + UI status event)', async () => {
    const emitted: unknown[] = [];
    setActiveServerLink({
      trySend: (msg) => {
        emitted.push(msg);
        return true;
      },
      isConnected: () => true,
    });

    // Enable policy at t=1_000 -> active
    setDaemonCliControlEnabled(true, { now: 1_000 });
    expect(getDaemonCliControlRuntimeStatus(1_000)).toBe('active');
    expect(isDaemonCliControlEnabled(1_000)).toBe(true);
    expect(emitted).toContainEqual({ type: DAEMON_MSG.CLI_CONTROL_STATUS, status: 'active' });

    // After 15s idle -> stale; sync check MUST fail closed and emit 'stale' once, while live confirmation auto-recovers
    emitted.length = 0;
    const staleAt = 1_000 + CLI_CONTROL_POSITIVE_CACHE_TTL_MS + 1;
    expect(getDaemonCliControlRuntimeStatus(staleAt)).toBe('stale');
    expect(isDaemonCliControlEnabled(staleAt)).toBe(false);
    expect(emitted).toContainEqual({ type: DAEMON_MSG.CLI_CONTROL_STATUS, status: 'stale' });

    const recovered = await verifyDaemonCliControlEnabledForExternalTurn({
      now: () => staleAt,
      verifyCliControl: async () => true,
    });
    expect(recovered).toBe(true);
    expect(getDaemonCliControlRuntimeStatus(staleAt)).toBe('active');
    expect(isDaemonCliControlEnabled(staleAt)).toBe(true);

    // Server confirmation failure -> transitions to 'unconfirmed', emits status to server/UI,
    // and stays strictly fail-closed until explicit user/server re-confirmation!
    emitted.length = 0;
    const failedRefresh = await refreshDaemonCliControlState({
      now: () => staleAt + 20_000,
      loadCreds: async () => ({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 }),
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    expect(failedRefresh).toBe(false);
    expect(getDaemonCliControlRuntimeStatus(staleAt + 20_000)).toBe('unconfirmed');
    expect(isDaemonCliControlEnabled(staleAt + 20_000)).toBe(false);
    expect(emitted).toContainEqual({ type: DAEMON_MSG.CLI_CONTROL_STATUS, status: 'unconfirmed' });

    // Even if verifyCliControl later could return true, 'unconfirmed' MUST NOT silently auto-resume without explicit re-confirm!
    const stillBlocked = await verifyDaemonCliControlEnabledForExternalTurn({
      now: () => staleAt + 21_000,
      verifyCliControl: async () => true,
    });
    expect(stillBlocked).toBe(false);
    expect(getDaemonCliControlRuntimeStatus(staleAt + 21_000)).toBe('unconfirmed');

    // Explicit Web UI re-confirm / CLI_CONTROL_POLICY push restores 'active'
    emitted.length = 0;
    setDaemonCliControlEnabled(true, { now: staleAt + 22_000 });
    expect(getDaemonCliControlRuntimeStatus(staleAt + 22_000)).toBe('active');
    expect(isDaemonCliControlEnabled(staleAt + 22_000)).toBe(true);
    expect(emitted).toContainEqual({ type: DAEMON_MSG.CLI_CONTROL_STATUS, status: 'active' });
  });

  it('allows personal unshared devices (sharedHost=false) to run external CLI & local non-human mixed turns while tightening immediately on sharedHost=true or human participation', async () => {
    const authorityHome = mkdtempSync(join(tmpdir(), 'cli-ctrl-sharedhost-e2e-'));
    cleanups.push(async () => {
      rmSync(authorityHome, { recursive: true, force: true });
    });

    sessionsMap.set('deck_main', {
      name: 'deck_main',
      projectName: 'proj',
      projectDir: '/tmp/proj',
      state: 'running',
      sessionInstanceId: 'inst-main',
      runtimeEpoch: 'epoch-main',
      hookCredential: 'cred-main',
      contextNamespace: { scope: 'user_private', userId: 'owner-1' },
    });
    sessionsMap.set('deck_sub', {
      name: 'deck_sub',
      projectName: 'proj',
      projectDir: '/tmp/proj',
      parentSession: 'deck_main',
      state: 'running',
      sessionInstanceId: 'inst-sub',
      runtimeEpoch: 'epoch-sub',
      hookCredential: 'cred-sub',
      contextNamespace: { scope: 'user_private', userId: 'owner-1' },
    });

    let verifyResult: CliControlVerifyResult = { enabled: false, sharedHost: false };
    const { server, port } = await startHookServer(() => {}, {
      authorityHome,
      bindListener: listenEphemeral,
      memoryMcpServerId: 'srv-local',
      verifyCliControl: async () => verifyResult,
      invokeMemoryMcpTool: async (caller, tool) => ({ status: 'ok', userId: caller.userId, tool }),
    });
    cleanups.unshift(async () => {
      await closeHookServer(server).catch(() => {});
    });

    const mainTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MEMORY_MCP_HTTP_PATH}`), {
      requestInit: {
        headers: {
          [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_main',
          [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-main',
          [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-main',
        },
      },
    });
    const mainClient = new Client({ name: 'e2e-unshared-main', version: '1' });
    await mainClient.connect(mainTransport);
    cleanups.unshift(async () => {
      await mainClient.close().catch(() => {});
    });

    // 1. Before any server confirmation: default fail-closed (sharedHost=true)
    expect(isDaemonHostShared()).toBe(true);
    expect(isUnsharedHostCliBypassActive()).toBe(false);
    bindSdkTurnOriginsAuthority('deck_main', [{
      sharedActor: { effectiveActorRole: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER },
    }]);
    expect(await postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-main',
      runtimeEpoch: 'epoch-main',
    }, 'deck_main', 'cred-main')).toEqual({
      status: 403,
      body: { ok: false, error: 'shared_machine_authority_unavailable' },
    });

    // 2. Old server omits sharedHost in refresh/policy -> keeps fail-closed default sharedHost=true
    await refreshDaemonCliControlState({
      loadCreds: async () => ({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 }),
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, serverId: 'srv-1', enabled: false }), { status: 200 }),
    });
    expect(isDaemonHostShared()).toBe(true);
    expect(isUnsharedHostCliBypassActive()).toBe(false);

    // 3. Authoritative server confirms sharedHost=false (cli_control_enabled stays false / 'disabled')
    setDaemonCliControlEnabled(false, { sharedHost: false });
    expect(isDaemonHostShared()).toBe(false);
    expect(getDaemonCliControlRuntimeStatus()).toBe('disabled');
    expect(isUnsharedHostCliBypassActive()).toBe(true);

    // Pure external CLI bypasses cleanly with 200 & MCP owner tools succeed
    expect(await postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-main',
      runtimeEpoch: 'epoch-main',
    }, 'deck_main', 'cred-main')).toEqual({
      status: 200,
      body: { ok: true, required: false, isParticipantScoped: false, authority: null },
    });
    expect(await mainClient.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
      arguments: { text: 'unshared host allowed' },
    })).toMatchObject({ structuredContent: { status: 'ok', userId: 'owner-1' } });

    // Local non-human mixed turn (owner + __external_cli__ callback) also bypasses cleanly on confirmed unshared host
    clearProcessSharedMachineAuthoritiesForTests();
    bindSdkTurnOriginsAuthority('deck_main', [
      { ownerMachineAuthority: 'tok-owner-1' },
      { sharedActor: { effectiveActorRole: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER } },
    ]);
    expect(await postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-main',
      runtimeEpoch: 'epoch-main',
    }, 'deck_main', 'cred-main')).toEqual({
      status: 200,
      body: { ok: true, required: false, isParticipantScoped: false, authority: null },
    });
    // And non-human mixed state does NOT block external /send on unrelated sessions
    const nonHumanExternalSend = await postJson(port, '/send', {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_missing',
      message: 'probe',
    });
    expect(nonHumanExternalSend.status).toBe(404);

    // 4. Even when sharedHost=false, ANY real human collaborator active on tree fails closed on MCP authority while external /send keeps normal target resolution
    bindProcessSharedMachineActivity(
      'deck_sub',
      { sessionInstanceId: 'inst-sub', runtimeEpoch: 'epoch-sub' },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: 'human-part-1', authority: 'sma.human.1' },
    );
    expect(await postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-main',
      runtimeEpoch: 'epoch-main',
    }, 'deck_main', 'cred-main')).toEqual({
      status: 403,
      body: { ok: false, error: 'shared_machine_authority_unavailable' },
    });
    const probeMissingDuringHumanTurn = await postJson(port, '/send', {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_missing',
      message: 'normal target lookup during participant turn',
    });
    expect(probeMissingDuringHumanTurn.status).toBe(404);
    expect(probeMissingDuringHumanTurn.body.error).not.toBe('external_send_blocked_during_participant_turn');
    expect(await mainClient.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
      arguments: { text: 'blocked during human turn' },
    })).toMatchObject({ structuredContent: { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN } });

    // 5. Server dynamically flips host to sharedHost=true (or live check detects share added) -> fails closed immediately!
    clearProcessSharedMachineAuthoritiesForTests();
    bindSdkTurnOriginsAuthority('deck_main', [{
      sharedActor: { effectiveActorRole: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER },
    }]);
    verifyResult = { enabled: false, sharedHost: true };
    expect(await postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-main',
      runtimeEpoch: 'epoch-main',
    }, 'deck_main', 'cred-main')).toEqual({
      status: 403,
      body: { ok: false, error: 'shared_machine_authority_unavailable' },
    });
    expect(isDaemonHostShared()).toBe(true);
    expect(isUnsharedHostCliBypassActive()).toBe(false);

    // 6. Refresh TTL check: when sharedHost=false refreshes cleanly via /cli-control/daemon -> recovers; HTTP failure -> fails closed!
    await refreshDaemonCliControlState({
      loadCreds: async () => ({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 }),
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, serverId: 'srv-1', enabled: false, sharedHost: false }), { status: 200 }),
      now: () => 10_000,
    });
    expect(isUnsharedHostCliBypassActive(10_000 + CLI_CONTROL_POSITIVE_CACHE_TTL_MS)).toBe(true);
    expect(isUnsharedHostCliBypassActive(10_000 + CLI_CONTROL_POSITIVE_CACHE_TTL_MS + 1)).toBe(false);
    expect(await verifyDaemonCliControlEnabledForExternalTurn({
      now: () => 10_000 + CLI_CONTROL_POSITIVE_CACHE_TTL_MS + 2,
      loadCreds: async () => ({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 }),
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, serverId: 'srv-1', enabled: false, sharedHost: false }), { status: 200 }),
    })).toBe(true);
    expect(await refreshDaemonCliControlState({
      loadCreds: async () => ({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 }),
      fetchImpl: async () => { throw new Error('offline'); },
    })).toBe(false);
    expect(isUnsharedHostCliBypassActive()).toBe(false);
  });

  it('allows owner + external-CLI mixed tree (hasHumanParticipant=false) when cliControlEnabled=true on sharedHost=true, while failing closed on unconfirmed/disabled or real human mix', async () => {
    const authorityHome = mkdtempSync(join(tmpdir(), 'cli-ctrl-mixed-e2e-'));
    cleanups.push(async () => {
      rmSync(authorityHome, { recursive: true, force: true });
    });

    sessionsMap.set('deck_main', {
      name: 'deck_main',
      projectName: 'proj',
      projectDir: '/tmp/proj',
      state: 'running',
      sessionInstanceId: 'inst-main',
      runtimeEpoch: 'epoch-main',
      hookCredential: 'cred-main',
      contextNamespace: { scope: 'user_private', userId: 'owner-1' },
    });
    sessionsMap.set('deck_sub', {
      name: 'deck_sub',
      projectName: 'proj',
      projectDir: '/tmp/proj',
      parentSession: 'deck_main',
      state: 'running',
      sessionInstanceId: 'inst-sub',
      runtimeEpoch: 'epoch-sub',
      hookCredential: 'cred-sub',
      contextNamespace: { scope: 'user_private', userId: 'owner-1' },
    });

    let verifyResult: CliControlVerifyResult = { enabled: true, sharedHost: true };
    const { server, port } = await startHookServer(() => {}, {
      authorityHome,
      bindListener: listenEphemeral,
      memoryMcpServerId: 'srv-local',
      verifyCliControl: async () => verifyResult,
      invokeMemoryMcpTool: async (caller, tool) => ({ status: 'ok', userId: caller.userId, tool }),
    });
    cleanups.unshift(async () => {
      await closeHookServer(server).catch(() => {});
    });

    const connectSub = async () => {
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MEMORY_MCP_HTTP_PATH}`), {
        requestInit: {
          headers: {
            [MEMORY_MCP_HTTP_HEADERS.SESSION]: 'deck_sub',
            [MEMORY_MCP_HTTP_HEADERS.SESSION_INSTANCE_ID]: 'inst-sub',
            [HOOK_SESSION_CREDENTIAL_HEADER]: 'cred-sub',
          },
        },
      });
      const client = new Client({ name: 'e2e-mixed-sub', version: '1' });
      await client.connect(transport);
      cleanups.unshift(async () => {
        await client.close().catch(() => {});
      });
      return client;
    };
    const subClient = await connectSub();

    // 1. Owner + __imcodes_external_cli__ mixed tree on sharedHost=true with cliControlEnabled=true
    setDaemonCliControlEnabled(true, { sharedHost: true });
    expect(isDaemonHostShared()).toBe(true);
    bindProcessSharedMachineActivity(
      'deck_main',
      { sessionInstanceId: 'inst-main', runtimeEpoch: 'epoch-main' },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER, authority: 'tok-owner-1' },
    );
    bindProcessSharedMachineActivity(
      'deck_sub',
      { sessionInstanceId: 'inst-sub', runtimeEpoch: 'epoch-sub' },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: IMCODES_EXTERNAL_CLI_SENDER },
    );
    expect(readSenderParticipantTurn('deck_sub')).toMatchObject({
      actorUserId: AMBIGUOUS_PARTICIPANT_ACTOR,
      authority: null,
      hasHumanParticipant: false,
    });
    expect(await postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-sub',
      runtimeEpoch: 'epoch-sub',
    }, 'deck_sub', 'cred-sub')).toEqual({
      status: 200,
      body: { ok: true, required: false, isParticipantScoped: false, authority: null },
    });
    expect(await subClient.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
      arguments: { text: 'cli control mixed non-human ok' },
    })).toMatchObject({ structuredContent: { status: 'ok', userId: 'owner-1' } });

    // 2. Unconfirmed / disabled CLI control on sharedHost=true MUST fail closed
    verifyResult = { enabled: false, sharedHost: true };
    expect(await postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-sub',
      runtimeEpoch: 'epoch-sub',
    }, 'deck_sub', 'cred-sub')).toEqual({
      status: 403,
      body: { ok: false, error: 'shared_machine_authority_unavailable' },
    });
    expect(await subClient.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
      arguments: { text: 'blocked when disabled on shared host' },
    })).toMatchObject({ structuredContent: { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN } });

    await refreshDaemonCliControlState({
      loadCreds: async () => ({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 }),
      fetchImpl: async () => { throw new Error('offline'); },
    });
    setDaemonCliControlEnabled(true, { sharedHost: true });
    await refreshDaemonCliControlState({
      loadCreds: async () => ({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 }),
      fetchImpl: async () => new Response('err', { status: 503 }),
    });
    expect(getDaemonCliControlRuntimeStatus()).toBe('unconfirmed');
    expect(await postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-sub',
      runtimeEpoch: 'epoch-sub',
    }, 'deck_sub', 'cred-sub')).toEqual({
      status: 403,
      body: { ok: false, error: 'shared_machine_authority_unavailable' },
    });

    // 3. Real human collaborator combined with IMCODES_EXTERNAL_CLI_SENDER MUST fail closed even when cliControlEnabled=true & sharedHost=false
    setDaemonCliControlEnabled(true, { sharedHost: false });
    verifyResult = { enabled: true, sharedHost: false };
    clearProcessSharedMachineAuthoritiesForTests();
    bindSdkTurnOriginsAuthority('deck_sub', [
      { sharedActor: { effectiveActorRole: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER } },
      { sharedActor: { effectiveActorRole: 'participant', actorUserId: 'human-collab-1' }, sharedMachineAuthority: 'sma.human.1' },
    ]);
    expect(await postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-sub',
      runtimeEpoch: 'epoch-sub',
    }, 'deck_sub', 'cred-sub')).toEqual({
      status: 403,
      body: { ok: false, error: 'shared_machine_authority_unavailable' },
    });
    expect(await subClient.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
      arguments: { text: 'blocked on real human mix' },
    })).toMatchObject({ structuredContent: { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN } });

    // 4. End-to-end bounded auto-recovery from transient 503 -> 'unconfirmed' back to active hook & MCP access
    clearProcessSharedMachineAuthoritiesForTests();
    bindSdkTurnOriginsAuthority('deck_sub', [{
      sharedActor: { effectiveActorRole: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER },
    }]);
    vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['setTimeout', 'clearTimeout'] });
    try {
      setDaemonCliControlEnabled(true, { sharedHost: false });
      verifyResult = { enabled: true, sharedHost: false };
      let attempts = 0;
      const fail503ThenRecover = await refreshDaemonCliControlState({
        loadCreds: async () => ({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 }),
        fetchImpl: async () => {
          attempts += 1;
          if (attempts === 1) return new Response('transient 503', { status: 503 });
          return new Response(JSON.stringify({ ok: true, serverId: 'srv-1', enabled: true, sharedHost: false }), { status: 200 });
        },
      });
      expect(fail503ThenRecover).toBe(false);
      expect(getDaemonCliControlRuntimeStatus()).toBe('unconfirmed');
      expect(await postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
        sessionInstanceId: 'inst-sub',
        runtimeEpoch: 'epoch-sub',
      }, 'deck_sub', 'cred-sub')).toEqual({
        status: 403,
        body: { ok: false, error: 'shared_machine_authority_unavailable' },
      });

      await vi.advanceTimersByTimeAsync(CLI_CONTROL_RECOVERY_BACKOFF_MS[0]);
      expect(attempts).toBe(2);
      expect(getDaemonCliControlRuntimeStatus()).toBe('active');
      expect(await postJson(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
        sessionInstanceId: 'inst-sub',
        runtimeEpoch: 'epoch-sub',
      }, 'deck_sub', 'cred-sub')).toEqual({
        status: 200,
        body: { ok: true, required: false, isParticipantScoped: false, authority: null },
      });
      expect(await subClient.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
        arguments: { text: 'recovered after 503 retry' },
      })).toMatchObject({ structuredContent: { status: 'ok', userId: 'owner-1' } });
    } finally {
      vi.useRealTimers();
    }
  });
});
