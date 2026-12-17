import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import { SHARED_MACHINE_AUTHORITY_HOOK_PATH } from '../../shared/shared-machine-authority.js';
import { MEMORY_MCP_DAEMON_RPC_PATH } from '../../shared/memory-mcp-daemon-rpc.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { EXECUTION_POOL_DAEMON_RPC_PATH, EXECUTION_POOL_MCP_TOOLS } from '../../shared/execution-pool-mcp.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';

const participantTurns = new Map<string, { actorUserId: string; authority: string | null; pureExternalCli?: boolean }>();
const sessionsMap = new Map<string, {
  name: string;
  projectName: string;
  state: string;
  sessionInstanceId?: string;
  runtimeEpoch?: string;
  hookCredential?: string;
}>();

vi.mock('../../src/daemon/sender-participant-turn.js', () => ({
  AMBIGUOUS_PARTICIPANT_ACTOR: '__ambiguous_participant__',
  readSenderParticipantTurn: vi.fn((name: string) => participantTurns.get(name) ?? null),
}));

vi.mock('../../src/store/session-store.js', () => ({
  getSession: vi.fn((name: string) => sessionsMap.get(name) ?? null),
  upsertSession: vi.fn(),
  listSessions: vi.fn(() => Array.from(sessionsMap.values())),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  getTransportRuntime: vi.fn(() => undefined),
}));

const mockDispatchMessage = vi.fn(async () => 'sent' as const);
vi.mock('../../src/daemon/session-dispatch.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/daemon/session-dispatch.js')>('../../src/daemon/session-dispatch.js');
  return {
    ...actual,
    dispatchSessionMessage: (...args: unknown[]) => mockDispatchMessage(...args as []),
  };
});

vi.mock('../../src/daemon/timeline-emitter.js', () => ({ timelineEmitter: { emit: vi.fn(), on: vi.fn() } }));
vi.mock('../../src/daemon/watcher-controls.js', () => ({ refreshSessionWatcher: vi.fn() }));
vi.mock('../../src/util/logger.js', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import {
  CLI_CONTROL_POSITIVE_CACHE_TTL_MS,
  CLI_CONTROL_RECOVERY_BACKOFF_MS,
  getDaemonCliControlRuntimeStatus,
  isCliControlExternalTurnBypassable,
  isDaemonCliControlEnabled,
  isDaemonCliControlNeedsRecovery,
  isDaemonHostShared,
  isUnsharedHostCliBypassActive,
  refreshDaemonCliControlState,
  resetDaemonCliControlState,
  setDaemonCliControlEnabled,
  verifyCliControlExternalTurnBypassable,
  verifyDaemonCliControlEnabledForExternalTurn,
} from '../../src/daemon/cli-control-state.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { dispatchHookSend } from '../../src/daemon/send-tool.js';
import { clearQueues, startHookServer } from '../../src/daemon/hook-server.js';
import { createMemoryMcpHttpHandler } from '../../src/daemon/memory-mcp-http.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import {
  bindProcessSharedMachineActivity,
  bindSdkTurnOriginsAuthority,
  clearProcessSharedMachineAuthoritiesForTests,
  resolveSessionEffectiveSharedMachineAuthority,
} from '../../src/daemon/shared-machine-authority-context.js';
import { SHARED_MACHINE_ACTIVITY_KIND } from '../../shared/shared-machine-authority.js';

function postHook(port: number, path: string, body: unknown, sessionHeader?: string) {
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      agent: false,
      headers: {
        Connection: 'close',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        ...(sessionHeader ? { 'x-imcodes-session': sessionHeader } : {}),
      },
    }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) as Record<string, unknown> : {} }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

describe('daemon host CLI control runtime unlocking & participant isolation', () => {
  let server: http.Server;
  let port: number;
  let authoritativeCliControl = false;
  const verifyCliControl = vi.fn(async () => authoritativeCliControl);
  const invokeMemoryMcpTool = vi.fn(async () => ({ status: 'ok' }));
  const invokeExecutionPoolMcpTool = vi.fn(async () => ({ status: 'ok' }));

  beforeEach(async () => {
    vi.clearAllMocks();
    authoritativeCliControl = false;
    resetDaemonCliControlState();
    clearQueues();
    clearProcessSharedMachineAuthoritiesForTests();
    participantTurns.clear();
    sessionsMap.clear();
    sessionsMap.set('deck_main', {
      name: 'deck_main',
      projectName: 'proj',
      state: 'idle',
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'epoch-1',
    });
    const started = await startHookServer(vi.fn(), {
      invokeMemoryMcpTool,
      invokeExecutionPoolMcpTool,
      verifyCliControl,
    });
    server = started.server;
    port = started.port;
  });

  afterEach(async () => {
    resetDaemonCliControlState();
    clearProcessSharedMachineAuthoritiesForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('starts disabled, syncs from authoritative daemon policy endpoint, and fails closed on spoofed/disconnect', async () => {
    expect(isDaemonCliControlEnabled()).toBe(false);

    const enabled = await refreshDaemonCliControlState({
      loadCreds: async () => ({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 }),
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, serverId: 'srv-1', enabled: true }), { status: 200 }),
    });
    expect(enabled).toBe(true);
    expect(isDaemonCliControlEnabled()).toBe(true);

    // Reset on disconnect clears back to false
    resetDaemonCliControlState();
    expect(isDaemonCliControlEnabled()).toBe(false);

    // Server ID mismatch in payload fails closed back to false
    setDaemonCliControlEnabled(true);
    expect(isDaemonCliControlEnabled()).toBe(true);
    await refreshDaemonCliControlState({
      loadCreds: async () => ({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 }),
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, serverId: 'srv-other', enabled: true }), { status: 200 }),
    });
    expect(isDaemonCliControlEnabled()).toBe(false);

    // Network/HTTP 500 failure immediately tightens previously positive cache to false (fail-closed)
    setDaemonCliControlEnabled(true);
    expect(isDaemonCliControlEnabled()).toBe(true);
    const failedHttp = await refreshDaemonCliControlState({
      loadCreds: async () => ({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 }),
      fetchImpl: async () => new Response('upstream error', { status: 500 }),
    });
    expect(failedHttp).toBe(false);
    expect(isDaemonCliControlEnabled()).toBe(false);

    setDaemonCliControlEnabled(true);
    const failedNet = await refreshDaemonCliControlState({
      loadCreds: async () => ({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 }),
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    expect(failedNet).toBe(false);
    expect(isDaemonCliControlEnabled()).toBe(false);

    // Positive cache cannot stay valid past TTL without fresh server confirmation
    setDaemonCliControlEnabled(true, { now: 1_000 });
    expect(isDaemonCliControlEnabled(1_000 + CLI_CONTROL_POSITIVE_CACHE_TTL_MS)).toBe(true);
    expect(isDaemonCliControlEnabled(1_000 + CLI_CONTROL_POSITIVE_CACHE_TTL_MS + 1)).toBe(false);
    expect(getDaemonCliControlRuntimeStatus(1_000 + CLI_CONTROL_POSITIVE_CACHE_TTL_MS + 1)).toBe('stale');
  });

  it('unlocks external imcodes send and MCP authority hooks when enabled, preserves provenance across queuing/revocation, and blocks participant contamination', async () => {
    const target = {
      name: 'deck_main',
      projectName: 'proj',
      role: 'brain',
      agentType: 'claude-code',
      state: 'idle',
      projectDir: '/tmp/proj',
    } as never;

    // 1. Disabled by default: external send stamps participant IMCODES_EXTERNAL_CLI_SENDER
    await dispatchHookSend({
      from: IMCODES_EXTERNAL_CLI_SENDER,
      targetRecords: [target],
      message: 'hello while disabled',
      senderRecord: null,
    }, {
      listSessions: () => [target],
      getSession: () => null,
    });
    expect(mockDispatchMessage.mock.calls.at(-1)?.[2]).toMatchObject({
      sharedActor: { actorUserId: IMCODES_EXTERNAL_CLI_SENDER, effectiveActorRole: 'participant' },
    });

    // 2. Enabled: external send STILL preserves IMCODES_EXTERNAL_CLI_SENDER provenance across queuing & dispatch (never stripped to owner)
    authoritativeCliControl = true;
    setDaemonCliControlEnabled(true);
    mockDispatchMessage.mockClear();
    await dispatchHookSend({
      from: IMCODES_EXTERNAL_CLI_SENDER,
      targetRecords: [target],
      message: 'hello while enabled',
      senderRecord: null,
    }, {
      listSessions: () => [target],
      getSession: () => null,
    });
    expect(mockDispatchMessage.mock.calls.at(-1)?.[2]).toMatchObject({
      sharedActor: { actorUserId: IMCODES_EXTERNAL_CLI_SENDER, effectiveActorRole: 'participant' },
    });

    // 3. Even if session carries pure IMCODES_EXTERNAL_CLI_SENDER taint, hooks lift restriction when cliControlEnabled=true and no real participant is active
    participantTurns.set('deck_main', { actorUserId: IMCODES_EXTERNAL_CLI_SENDER, authority: null, pureExternalCli: true });
    bindProcessSharedMachineActivity(
      'deck_main',
      { sessionInstanceId: 'inst-1', runtimeEpoch: 'epoch-1' },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: IMCODES_EXTERNAL_CLI_SENDER },
    );
    const authRes = await postHook(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'epoch-1',
    }, 'deck_main');
    expect(authRes).toEqual({
      status: 200,
      body: { ok: true, required: false, isParticipantScoped: false, authority: null },
    });

    const prefRes = await postHook(port, MEMORY_MCP_DAEMON_RPC_PATH, {
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'epoch-1',
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
      input: { text: 'prefer concise output' },
    }, 'deck_main');
    expect(prefRes).toEqual({ status: 200, body: { ok: true, result: { status: 'ok' } } });

    const poolRes = await postHook(port, EXECUTION_POOL_DAEMON_RPC_PATH, {
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'epoch-1',
      tool: EXECUTION_POOL_MCP_TOOLS.GET,
      input: {},
    }, 'deck_main');
    expect(poolRes).toEqual({ status: 200, body: { ok: true, result: { status: 'ok' } } });

    // 4. Real human participant active anywhere on host -> MCP participant isolation stays intact while ordinary external /send is not blocked
    sessionsMap.set('deck_shared', {
      name: 'deck_shared',
      projectName: 'proj-s',
      state: 'running',
      sessionInstanceId: 'inst-s',
      runtimeEpoch: 'epoch-s',
    });
    participantTurns.set('deck_shared', { actorUserId: 'human-part-1', authority: 'sma.part.1' });

    const allowedExternalSend = await postHook(port, '/send', {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_main',
      message: 'allowed during participant turn',
    });
    expect(allowedExternalSend.status).toBe(200);
    expect(allowedExternalSend.body).toMatchObject({ ok: true, delivered: true, target: 'deck_main' });
    expect(mockDispatchMessage.mock.calls.at(-1)?.[2]).toMatchObject({
      sharedActor: { actorUserId: IMCODES_EXTERNAL_CLI_SENDER, effectiveActorRole: 'participant' },
    });

    const blockedPrefForParticipant = await postHook(port, MEMORY_MCP_DAEMON_RPC_PATH, {
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'epoch-1',
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
      input: { text: 'hijack' },
    }, 'deck_main');
    expect(blockedPrefForParticipant).toMatchObject({
      status: 200,
      body: { ok: true, result: { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN } },
    });

    // 5. Revoking CLI control mid-turn (even on a previously allowed in-flight IMCODES_EXTERNAL_CLI_SENDER turn or comm error) immediately restricts
    participantTurns.delete('deck_shared');
    sessionsMap.delete('deck_shared');
    authoritativeCliControl = true;
    setDaemonCliControlEnabled(true);
    expect((await postHook(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'epoch-1',
    }, 'deck_main')).status).toBe(200);

    // Simulate server revocation or comms failure during authoritative check before next MCP call
    authoritativeCliControl = false;
    const revokedAuth = await postHook(port, SHARED_MACHINE_AUTHORITY_HOOK_PATH, {
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'epoch-1',
    }, 'deck_main');
    expect(revokedAuth).toEqual({
      status: 403,
      body: { ok: false, error: 'shared_machine_authority_unavailable' },
    });
    expect(isDaemonCliControlEnabled()).toBe(false);

    const revokedPref = await postHook(port, MEMORY_MCP_DAEMON_RPC_PATH, {
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'epoch-1',
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
      input: { text: 'post-revoke write' },
    }, 'deck_main');
    expect(revokedPref).toMatchObject({
      status: 200,
      body: { ok: true, result: { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN } },
    });

    // 6. Real human participant turn via /memory-mcp/tool MUST carry isParticipantTurn to MEMORY_INJECTION_SET
    //    and SESSION_IDENTITY_SET/CLEAR (blocking user/canonical project end-to-end).
    sessionsMap.set('deck_main', {
      name: 'deck_main',
      projectName: 'proj',
      role: 'brain',
      state: 'running',
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'epoch-1',
    } as typeof sessionsMap extends Map<string, infer V> ? V : never);
    participantTurns.set('deck_main', { actorUserId: 'human-part-1', authority: 'sma.part.1' });

    for (const [tool, input] of [
      [MEMORY_MCP_TOOL_NAMES.MEMORY_INJECTION_SET, { enabled: false }],
      [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET, { identityScope: 'user', content: 'hijack user' }],
      [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR, { identityScope: 'project' }],
    ] as const) {
      invokeMemoryMcpTool.mockClear();
      const hookRes = await postHook(port, MEMORY_MCP_DAEMON_RPC_PATH, {
        sessionInstanceId: 'inst-1',
        runtimeEpoch: 'epoch-1',
        tool,
        input,
      }, 'deck_main');
      expect(hookRes.status).toBe(200);
      expect(invokeMemoryMcpTool).toHaveBeenCalledTimes(1);
      const [forwardedCaller, forwardedTool, forwardedInput] = invokeMemoryMcpTool.mock.calls[0] as unknown as [
        McpRuntimeCaller,
        typeof tool,
        Record<string, unknown>,
      ];
      expect(forwardedCaller.isParticipantTurn).toBe(true);
      expect(forwardedTool).toBe(tool);
      const realHandlers = createMemoryMcpToolHandlers(forwardedCaller, {
        sendDeps: { listSessions: () => [sessionsMap.get('deck_main') as never] },
      });
      await expect(realHandlers[tool](forwardedInput)).resolves.toMatchObject({
        status: 'error',
        reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      });
    }
  });

  it('denies elevation when external CLI mixes with real participant or owner turn in same session or tree', async () => {
    clearProcessSharedMachineAuthoritiesForTests();
    sessionsMap.set('deck_tree_sub', {
      name: 'deck_tree_sub',
      projectName: 'proj',
      state: 'running',
      sessionInstanceId: 'inst-sub',
      runtimeEpoch: 'epoch-sub',
      ...({ parentSession: 'deck_main' } as Record<string, unknown>),
    });
    // Sub-session receives pure external CLI turn
    bindSdkTurnOriginsAuthority('deck_tree_sub', [{
      sharedActor: { effectiveActorRole: 'participant', actorUserId: IMCODES_EXTERNAL_CLI_SENDER },
    }]);
    const pureResolved = resolveSessionEffectiveSharedMachineAuthority({
      sessionName: 'deck_tree_sub',
      identity: { sessionInstanceId: 'inst-sub', runtimeEpoch: 'epoch-sub' },
    });
    expect(pureResolved.pureExternalCli).toBe(true);

    // Mixing with a real participant on the parent session drops pureExternalCli -> fail closed even if cliControl=true!
    authoritativeCliControl = true;
    setDaemonCliControlEnabled(true);
    bindProcessSharedMachineActivity(
      'deck_main',
      { sessionInstanceId: 'inst-1', runtimeEpoch: 'epoch-1' },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: 'real-part-9', authority: 'sma.part.9' },
    );
    const mixedResolved = resolveSessionEffectiveSharedMachineAuthority({
      sessionName: 'deck_tree_sub',
      identity: { sessionInstanceId: 'inst-sub', runtimeEpoch: 'epoch-sub' },
    });
    expect(mixedResolved.pureExternalCli).toBeFalsy();
    expect(mixedResolved.authority).toBeNull();
  });

  it('fails closed in HTTP MCP immediately when server CLI control check fails or returns revoked', async () => {
    let allowServer = true;
    const handler = createMemoryMcpHttpHandler({
      port: () => port,
      invokeMemoryMcpTool,
      verifyCliControl: async () => allowServer,
    });
    expect(typeof handler.handleRequest).toBe('function');
    // Verify verifyCliControl tightening affects live state directly; missing pureExternalCli also stays fail-closed
    setDaemonCliControlEnabled(true);
    allowServer = false;
    authoritativeCliControl = false;
    participantTurns.set('deck_main', { actorUserId: IMCODES_EXTERNAL_CLI_SENDER, authority: null, pureExternalCli: true });
    const prefBlocked = await postHook(port, MEMORY_MCP_DAEMON_RPC_PATH, {
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'epoch-1',
      tool: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
      input: { text: 'should block' },
    }, 'deck_main');
    expect(prefBlocked).toMatchObject({
      status: 200,
      body: { ok: true, result: { status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN } },
    });
    await handler.closeAll();
  });

  it('handles WS CLI_CONTROL_POLICY command sharedHost forward/backward compatibility safely', async () => {
    const { handleWebCommand } = await import('../../src/daemon/command-handler.js');
    const mockLink = { trySend: () => true, isConnected: () => true } as never;

    handleWebCommand({ type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY, enabled: false, sharedHost: false }, mockLink);
    expect(isDaemonHostShared()).toBe(false);
    expect(isUnsharedHostCliBypassActive()).toBe(true);
    expect(getDaemonCliControlRuntimeStatus()).toBe('disabled');

    handleWebCommand({ type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY, enabled: false, sharedHost: true }, mockLink);
    expect(isDaemonHostShared()).toBe(true);
    expect(isUnsharedHostCliBypassActive()).toBe(false);

    // Legacy server omitting sharedHost must default fail-closed to sharedHost=true
    handleWebCommand({ type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY, enabled: false, sharedHost: false }, mockLink);
    expect(isUnsharedHostCliBypassActive()).toBe(true);
    handleWebCommand({ type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY, enabled: false }, mockLink);
    expect(isDaemonHostShared()).toBe(true);
    expect(isUnsharedHostCliBypassActive()).toBe(false);
  });

  it('treats non-human external-CLI turns (hasHumanParticipant=false) as bypassable under CLI control even on shared hosts while failing closed on unconfirmed/disabled/human turns', async () => {
    const { handleWebCommand } = await import('../../src/daemon/command-handler.js');
    const mockLink = { trySend: () => true, isConnected: () => true } as never;

    // Shared host with CLI control enabled: hasHumanParticipant=false is bypassable (both local & verified), even without pureExternalCli=true
    handleWebCommand({ type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY, enabled: true, sharedHost: true }, mockLink);
    const mixedNonHumanTurn = {
      actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
      authority: null,
      hasHumanParticipant: false,
    };
    expect(isCliControlExternalTurnBypassable(mixedNonHumanTurn, [], () => null)).toBe(true);
    expect(await verifyCliControlExternalTurnBypassable(
      mixedNonHumanTurn,
      () => [],
      () => null,
      { verifyCliControl: async () => ({ enabled: true, sharedHost: true }) },
    )).toBe(true);

    // Real human collaborator or missing hasHumanParticipant=false must still fail closed
    expect(isCliControlExternalTurnBypassable({
      actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
      authority: null,
      hasHumanParticipant: true,
    }, [], () => null)).toBe(false);
    expect(await verifyCliControlExternalTurnBypassable({
      actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
      authority: null,
    }, () => [], () => null, { verifyCliControl: async () => ({ enabled: true, sharedHost: true }) })).toBe(false);

    // Disabled policy on shared host must fail closed for mixed non-human turns
    handleWebCommand({ type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY, enabled: false, sharedHost: true }, mockLink);
    expect(isCliControlExternalTurnBypassable(mixedNonHumanTurn, [], () => null)).toBe(false);
    expect(await verifyCliControlExternalTurnBypassable(
      mixedNonHumanTurn,
      () => [],
      () => null,
      { verifyCliControl: async () => ({ enabled: true, sharedHost: true }) },
    )).toBe(false);

    // Unconfirmed policy (previously enabled, refresh fails) must fail closed
    handleWebCommand({ type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY, enabled: true, sharedHost: true }, mockLink);
    await refreshDaemonCliControlState({ loadCreds: async () => null });
    expect(getDaemonCliControlRuntimeStatus()).toBe('unconfirmed');
    expect(isCliControlExternalTurnBypassable(mixedNonHumanTurn, [], () => null)).toBe(false);
    expect(await verifyCliControlExternalTurnBypassable(
      mixedNonHumanTurn,
      () => [],
      () => null,
      { verifyCliControl: async () => ({ enabled: true, sharedHost: true }) },
    )).toBe(false);
  });

  it('auto-recovers from transient unconfirmed HTTP failure via bounded retry, cancels on 401/403 revocation, and awaits in-flight reconnect refresh', async () => {
    const creds = { serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 };

    // 1. Bounded retry recovers from transient 502 while keeping sync unconfirmed fail-closed beforehand
    vi.useFakeTimers();
    try {
      setDaemonCliControlEnabled(true);
      let callCount = 0;
      const fetchTransientThenOk = vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) return new Response('bad gateway', { status: 502 });
        return new Response(JSON.stringify({ ok: true, serverId: 'srv-1', enabled: true, sharedHost: false }), { status: 200 });
      });
      const firstTry = await refreshDaemonCliControlState({
        loadCreds: async () => creds,
        fetchImpl: fetchTransientThenOk,
      });
      expect(firstTry).toBe(false);
      expect(getDaemonCliControlRuntimeStatus()).toBe('unconfirmed');
      expect(isDaemonCliControlEnabled()).toBe(false);
      expect(isDaemonCliControlNeedsRecovery()).toBe(true);

      await vi.advanceTimersByTimeAsync(CLI_CONTROL_RECOVERY_BACKOFF_MS[0]);
      expect(fetchTransientThenOk).toHaveBeenCalledTimes(2);
      expect(getDaemonCliControlRuntimeStatus()).toBe('active');
      expect(isDaemonCliControlEnabled()).toBe(true);
      expect(isUnsharedHostCliBypassActive()).toBe(true);
      expect(isDaemonCliControlNeedsRecovery()).toBe(false);

      // 2. Explicit 403 revocation immediately cancels retry timer and stops recovery
      let revCalls = 0;
      const fetch502Then403 = vi.fn(async () => {
        revCalls += 1;
        if (revCalls === 1) return new Response('err', { status: 502 });
        return new Response('forbidden', { status: 403 });
      });
      await refreshDaemonCliControlState({ loadCreds: async () => creds, fetchImpl: fetch502Then403 });
      expect(getDaemonCliControlRuntimeStatus()).toBe('unconfirmed');
      await vi.advanceTimersByTimeAsync(CLI_CONTROL_RECOVERY_BACKOFF_MS[0]);
      expect(getDaemonCliControlRuntimeStatus()).toBe('disabled');
      expect(isDaemonCliControlNeedsRecovery()).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch502Then403).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }

    // 3. Reconnect inflightRefresh race: verifyDaemonCliControlEnabledForExternalTurn awaits live connect refresh instead of failing disabled
    resetDaemonCliControlState();
    let releaseConnectFetch: ((res: Response) => void) | undefined;
    const pendingConnectRefresh = refreshDaemonCliControlState({
      loadCreds: async () => creds,
      fetchImpl: () => new Promise<Response>((resolve) => { releaseConnectFetch = resolve; }),
    });
    await vi.waitFor(() => expect(releaseConnectFetch).toBeTypeOf('function'));
    const verifyPromise = verifyDaemonCliControlEnabledForExternalTurn();
    releaseConnectFetch!(new Response(JSON.stringify({ ok: true, serverId: 'srv-1', enabled: true, sharedHost: true }), { status: 200 }));
    await pendingConnectRefresh;
    expect(await verifyPromise).toBe(true);
    expect(getDaemonCliControlRuntimeStatus()).toBe('active');
  });
});
