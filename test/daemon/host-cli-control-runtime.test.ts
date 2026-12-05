import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import { SHARED_MACHINE_AUTHORITY_HOOK_PATH } from '../../shared/shared-machine-authority.js';
import { MEMORY_MCP_DAEMON_RPC_PATH } from '../../shared/memory-mcp-daemon-rpc.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { EXECUTION_POOL_DAEMON_RPC_PATH, EXECUTION_POOL_MCP_TOOLS } from '../../shared/execution-pool-mcp.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';

const participantTurns = new Map<string, { actorUserId: string; authority: string | null }>();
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
  isDaemonCliControlEnabled,
  refreshDaemonCliControlState,
  resetDaemonCliControlState,
  setDaemonCliControlEnabled,
} from '../../src/daemon/cli-control-state.js';
import { dispatchHookSend } from '../../src/daemon/send-tool.js';
import { clearQueues, startHookServer } from '../../src/daemon/hook-server.js';
import {
  bindProcessSharedMachineActivity,
  clearProcessSharedMachineAuthoritiesForTests,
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
  const invokeMemoryMcpTool = vi.fn(async () => ({ status: 'ok' }));
  const invokeExecutionPoolMcpTool = vi.fn(async () => ({ status: 'ok' }));

  beforeEach(async () => {
    vi.clearAllMocks();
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

    // Server ID mismatch in payload is rejected
    await refreshDaemonCliControlState({
      loadCreds: async () => ({ serverId: 'srv-1', token: 'tok-1', workerUrl: 'https://app.im.codes', serverName: 'h', boundAt: 1 }),
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, serverId: 'srv-other', enabled: true }), { status: 200 }),
    });
    expect(isDaemonCliControlEnabled()).toBe(false);
  });

  it('unlocks external imcodes send and MCP authority hooks when enabled, while blocking real participant contamination', async () => {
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

    // 2. Enabled: external send has NO participant taint (owner-level LLM turn)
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
    const enabledDispatchOpts = mockDispatchMessage.mock.calls.at(-1)?.[2] as Record<string, unknown>;
    expect(enabledDispatchOpts.sharedActor).toBeUndefined();

    // 3. Even if session carries IMCODES_EXTERNAL_CLI_SENDER taint, hooks lift restriction when cliControlEnabled=true and no real participant is active
    participantTurns.set('deck_main', { actorUserId: IMCODES_EXTERNAL_CLI_SENDER, authority: null });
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

    // 4. Real human participant active anywhere on host -> external send is STILL blocked & participant turn stays isolated
    sessionsMap.set('deck_shared', {
      name: 'deck_shared',
      projectName: 'proj-s',
      state: 'running',
      sessionInstanceId: 'inst-s',
      runtimeEpoch: 'epoch-s',
    });
    participantTurns.set('deck_shared', { actorUserId: 'human-part-1', authority: 'sma.part.1' });

    const blockedExternalSend = await postHook(port, '/send', {
      from: IMCODES_EXTERNAL_CLI_SENDER,
      to: 'deck_main',
      message: 'should fail during participant turn',
    });
    expect(blockedExternalSend).toEqual({
      status: 403,
      body: { ok: false, error: 'external_send_blocked_during_participant_turn' },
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
  });
});
