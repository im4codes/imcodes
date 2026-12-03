import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { appendFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { getSessionMock, sendKeysDelayedEnterMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  sendKeysDelayedEnterMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/store/session-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/store/session-store.js')>();
  return {
    ...actual,
    getSession: getSessionMock,
  };
});

vi.mock('../../src/agent/tmux.js', () => ({
  sendKeysDelayedEnter: sendKeysDelayedEnterMock,
  sendKeys: vi.fn().mockResolvedValue(undefined),
  capturePane: vi.fn().mockResolvedValue(['$']),
  sendKey: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/agent/detect.js', () => ({
  detectStatus: vi.fn().mockReturnValue('idle'),
  detectStatusAsync: vi.fn().mockResolvedValue('idle'),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  getTransportRuntime: vi.fn().mockReturnValue(undefined),
  launchTransportSession: vi.fn().mockResolvedValue(undefined),
  stopTransportRuntimeSession: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/daemon/command-handler.js', () => ({
  sendProcessSessionMessageForAutomation: vi.fn(async (session: string, prompt: string) => {
    await sendKeysDelayedEnterMock(session, prompt);
    return 'sent';
  }),
}));

import { MCP_TOOL_DISCOVERY_NAME } from '../../shared/mcp-tool-discovery.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { P2P_MCP_TOOLS } from '../../shared/p2p-mcp-tools.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import type { P2pMcpToolDeps } from '../../src/daemon/p2p-mcp-tools.js';
import {
  __resetRecentTerminalP2pRunsForTests,
  _setFileSettleCycles,
  _setGracePeriodMs,
  _setIdlePollMs,
  _setMinProcessingMs,
  cancelP2pRun,
  getP2pRun,
  listP2pRuns,
  notifySessionIdle,
  type P2pRun,
} from '../../src/daemon/p2p-orchestrator.js';
import type { SessionRecord } from '../../src/store/session-store.js';

function makeSession(overrides: Partial<SessionRecord> & { name: string }): SessionRecord {
  return {
    projectName: 'proj',
    role: 'w1',
    agentType: 'codex-sdk',
    projectDir: '/tmp/proj',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    runtimeType: 'transport',
    ...overrides,
  };
}

function makeFakeRun(overrides: Partial<P2pRun> = {}): P2pRun {
  return {
    id: 'run_proj_1',
    discussionId: 'dsc_proj_1',
    mainSession: 'deck_proj',
    initiatorSession: 'deck_proj_brain',
    currentTargetSession: null,
    finalReturnSession: 'deck_proj_brain',
    remainingTargets: [],
    totalTargets: 1,
    mode: 'audit',
    status: 'running',
    runPhase: 'round_execution',
    summaryPhase: null,
    activePhase: 'hop',
    contextFilePath: '/tmp/proj/.imc/discussions/run_proj_1.md',
    userText: 'audit the auth flow',
    timeoutMs: 300_000,
    resultSummary: null,
    strictAuthoritativeResult: null,
    completedHops: [],
    skippedHops: [],
    error: null,
    createdAt: '2026-12-03T08:00:00.000Z',
    updatedAt: '2026-12-03T08:01:00.000Z',
    completedAt: null,
    rounds: 1,
    currentRound: 1,
    allTargets: [{ session: 'deck_sub_w1', mode: 'audit' }],
    extraPrompt: '',
    hopStartedAt: Date.now(),
    hopStates: [],
    activeTargetSessions: [],
    advancedP2pEnabled: false,
    helperEligibleSnapshot: [],
    currentExecutionStep: 0,
    currentRoundAttempt: 1,
    roundAttemptCounts: {},
    roundJumpCounts: {},
    routingHistory: [],
    helperDiagnostics: [],
    _cancelled: false,
    ...overrides,
  };
}

function brainCaller(overrides: Partial<McpRuntimeCaller> = {}): McpRuntimeCaller {
  return {
    transport: 'in_process',
    userId: 'user-1',
    namespace: { scope: 'user_private', userId: 'user-1', projectId: 'proj-1' },
    sessionName: 'deck_proj_brain',
    projectName: 'proj',
    projectRoot: '/tmp/proj',
    serverId: 'srv-1',
    ...overrides,
  };
}

async function connectP2pMcp(caller: McpRuntimeCaller, p2pDeps: P2pMcpToolDeps) {
  const server = createMemoryMcpServer(caller, {}, {}, {}, {}, {}, p2pDeps);
  const client = new Client({ name: 'p2p-mcp-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  return { server, client };
}

describe('Team P2P MCP tools & discovery', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'imc-p2p-mcp-'));
  });

  afterEach(async () => {
    await Promise.allSettled(listP2pRuns().map((r) => cancelP2pRun(r.id, null)));
    __resetRecentTerminalP2pRunsForTests();
    getSessionMock.mockReset();
    sendKeysDelayedEnterMock.mockReset().mockResolvedValue(undefined);
    _setIdlePollMs(1000);
    _setGracePeriodMs(45000);
    _setMinProcessingMs(8000);
    _setFileSettleCycles(2);
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('discovers p2p_* tools via group:p2p, team, discussion, and p2p search without displacing port-forwarding', async () => {
    const { client } = await connectP2pMcp(brainCaller(), {
      isProjectBrain: () => true,
      listSessions: () => [],
    });
    try {
      const p2pMatchesRes = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'p2p' },
      });
      const p2pMatchesJson = p2pMatchesRes.structuredContent as {
        matches: Array<{ name: string }>;
        groups: Array<{ id: string; tools: string[] }>;
        published: string[];
      };
      expect(p2pMatchesJson.matches.map((m) => m.name)).toEqual(expect.arrayContaining([
        P2P_MCP_TOOLS.START,
        P2P_MCP_TOOLS.STATUS,
        P2P_MCP_TOOLS.LIST,
        P2P_MCP_TOOLS.CANCEL,
      ]));
      expect(p2pMatchesJson.groups.map((g) => g.id)).toEqual(expect.arrayContaining(['p2p', 'port-forwarding']));
      expect(p2pMatchesJson.published).toContain(MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN);

      for (const query of ['group:p2p', 'team', 'discussion', '团队讨论']) {
        const res = await client.callTool({
          name: MCP_TOOL_DISCOVERY_NAME,
          arguments: { query },
        });
        expect(res.isError).not.toBe(true);
        const structured = res.structuredContent as { published: string[]; publishedGroups: string[] };
        expect(structured.publishedGroups).toEqual(['p2p']);
        expect(structured.published).toEqual(expect.arrayContaining([
          P2P_MCP_TOOLS.START,
          P2P_MCP_TOOLS.STATUS,
          P2P_MCP_TOOLS.LIST,
          P2P_MCP_TOOLS.CANCEL,
        ]));
      }
    } finally {
      await client.close();
    }
  });

  it('auto-selects idle free same-project sub-sessions when targets omitted and starts a multi-round run', async () => {
    const startRun = vi.fn(async (opts) => makeFakeRun({
      id: 'run_auto_1',
      mode: opts.modeOverride ?? 'audit',
      rounds: opts.rounds ?? 1,
      allTargets: opts.targets,
      contextFilePath: join(tempDir, '.imc', 'discussions', 'run_auto_1.md'),
    }));
    const priorFile = join(tempDir, 'prev-round.md');
    writeFileSync(priorFile, '# Prior Findings\n- Fixed item 1\n', 'utf8');

    const sessions: SessionRecord[] = [
      makeSession({ name: 'deck_proj_brain', role: 'brain', projectDir: tempDir }),
      makeSession({ name: 'deck_sub_busy_pair', parentSession: 'deck_proj_brain', state: 'idle' }),
      makeSession({ name: 'deck_sub_stopped', parentSession: 'deck_proj_brain', state: 'stopped' }),
      makeSession({ name: 'deck_sub_shell', parentSession: 'deck_proj_brain', state: 'idle', agentType: 'shell' }),
      makeSession({ name: 'deck_sub_free_a', parentSession: 'deck_proj_brain', state: 'idle' }),
      makeSession({ name: 'deck_sub_free_b', parentSession: 'deck_proj_brain', state: 'idle', agentType: 'claude-code-sdk' }),
      makeSession({ name: 'deck_other_sub', projectName: 'other', parentSession: 'deck_other_brain', state: 'idle' }),
    ];

    const { client } = await connectP2pMcp(brainCaller({ projectRoot: tempDir }), {
      isProjectBrain: () => true,
      listSessions: () => sessions,
      listRuns: () => [],
      startRun,
      isOpenPairParticipant: (name) => name === 'deck_sub_busy_pair',
    });

    try {
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'group:p2p' } });
      const res = await client.callTool({
        name: P2P_MCP_TOOLS.START,
        arguments: {
          userText: 'Re-audit merged pair fixes',
          mode: 'audit>plan',
          rounds: 2,
          contextSummary: 'Merged commits: abc123',
          priorDiscussionFile: 'prev-round.md',
        },
      });
      expect(res.isError).not.toBe(true);
      expect(res.structuredContent).toMatchObject({
        status: 'ok',
        runId: 'run_auto_1',
        mode: 'audit>plan',
        rounds: 2,
        targets: [
          { sessionName: 'deck_sub_free_a', mode: 'audit>plan' },
          { sessionName: 'deck_sub_free_b', mode: 'audit>plan' },
        ],
      });
      expect(startRun).toHaveBeenCalledWith(expect.objectContaining({
        initiatorSession: 'deck_proj_brain',
        modeOverride: 'audit>plan',
        rounds: 2,
        targets: [
          { session: 'deck_sub_free_a', mode: 'audit>plan' },
          { session: 'deck_sub_free_b', mode: 'audit>plan' },
        ],
        fileContents: [
          { path: 'context-summary.md', content: 'Merged commits: abc123' },
          { path: 'prev-round.md', content: '# Prior Findings\n- Fixed item 1\n' },
        ],
      }));
    } finally {
      await client.close();
    }
  });

  it('rejects non-Brain callers, cross-project targets, and path traversal on priorDiscussionFile', async () => {
    const sessions: SessionRecord[] = [
      makeSession({ name: 'deck_proj_brain', role: 'brain', projectDir: tempDir }),
      makeSession({ name: 'deck_sub_local', parentSession: 'deck_proj_brain', state: 'idle' }),
      makeSession({ name: 'deck_other_w1', projectName: 'other', parentSession: 'deck_other_brain', state: 'idle' }),
    ];

    const nonBrain = await connectP2pMcp(
      brainCaller({ sessionName: 'deck_sub_local' }),
      { isProjectBrain: () => false, listSessions: () => sessions },
    );
    try {
      await nonBrain.client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'group:p2p' } });
      const denied = await nonBrain.client.callTool({
        name: P2P_MCP_TOOLS.START,
        arguments: { userText: 'hi' },
      });
      expect(denied.isError).toBe(true);
      expect(denied.structuredContent).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    } finally {
      await nonBrain.client.close();
    }

    const startRun = vi.fn();
    const brain = await connectP2pMcp(brainCaller({ projectRoot: tempDir }), {
      isProjectBrain: () => true,
      listSessions: () => sessions,
      listRuns: () => [],
      startRun,
    });
    try {
      await brain.client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'group:p2p' } });
      const crossTarget = await brain.client.callTool({
        name: P2P_MCP_TOOLS.START,
        arguments: {
          userText: 'cross project attempt',
          targets: [{ sessionName: 'deck_other_w1' }],
        },
      });
      expect(crossTarget.isError).toBe(true);
      expect(crossTarget.structuredContent).toMatchObject({ status: 'error', reason: 'scope_forbidden' });

      const traversal = await brain.client.callTool({
        name: P2P_MCP_TOOLS.START,
        arguments: {
          userText: 'escape project dir',
          targets: [{ sessionName: 'deck_sub_local' }],
          priorDiscussionFile: '../../etc/passwd',
        },
      });
      expect(traversal.isError).toBe(true);
      expect(traversal.structuredContent).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
      expect(startRun).not.toHaveBeenCalled();
    } finally {
      await brain.client.close();
    }
  });

  it('scopes p2p_status, p2p_list, and p2p_cancel strictly to the caller project', async () => {
    const sessions: SessionRecord[] = [
      makeSession({ name: 'deck_proj_brain', role: 'brain' }),
      makeSession({ name: 'deck_other_brain', projectName: 'other', role: 'brain' }),
    ];
    const ownRun = makeFakeRun({
      id: 'run_own',
      initiatorSession: 'deck_proj_brain',
      mainSession: 'deck_proj',
      executionMode: 'task_pairs',
      executionPairTaskIds: ['tsk_1'],
    });
    const otherRun = makeFakeRun({
      id: 'run_other',
      initiatorSession: 'deck_other_brain',
      mainSession: 'deck_other',
    });
    const cancelRun = vi.fn(async () => true);

    const { client } = await connectP2pMcp(brainCaller(), {
      isProjectBrain: () => true,
      listSessions: () => sessions,
      listRuns: () => [ownRun, otherRun],
      getRun: (id) => (id === 'run_own' ? ownRun : id === 'run_other' ? otherRun : undefined),
      cancelRun,
    });

    try {
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'group:p2p' } });

      const listed = await client.callTool({ name: P2P_MCP_TOOLS.LIST, arguments: {} });
      expect(listed.isError).not.toBe(true);
      expect((listed.structuredContent as { runs: Array<{ id: string }> }).runs.map((r) => r.id)).toEqual(['run_own']);

      const ownStatus = await client.callTool({ name: P2P_MCP_TOOLS.STATUS, arguments: { runId: 'run_own' } });
      expect(ownStatus.isError).not.toBe(true);
      expect(ownStatus.structuredContent).toMatchObject({
        status: 'ok',
        run: { id: 'run_own', executionMode: 'task_pairs', executionPairTaskIds: ['tsk_1'] },
      });

      const otherStatus = await client.callTool({ name: P2P_MCP_TOOLS.STATUS, arguments: { runId: 'run_other' } });
      expect(otherStatus.isError).toBe(true);
      expect(otherStatus.structuredContent).toMatchObject({ status: 'error', reason: 'scope_forbidden' });

      const otherCancel = await client.callTool({ name: P2P_MCP_TOOLS.CANCEL, arguments: { runId: 'run_other' } });
      expect(otherCancel.isError).toBe(true);
      expect(otherCancel.structuredContent).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
      expect(cancelRun).not.toHaveBeenCalled();

      const ownCancel = await client.callTool({ name: P2P_MCP_TOOLS.CANCEL, arguments: { runId: 'run_own' } });
      expect(ownCancel.isError).not.toBe(true);
      expect(ownCancel.structuredContent).toMatchObject({ status: 'ok', runId: 'run_own', cancelled: true });
      expect(cancelRun).toHaveBeenCalledOnce();
    } finally {
      await client.close();
    }
  });

  it('proxies stdio p2p_* calls through invokeDaemonTool when configured and fails closed if daemon is unreachable', async () => {
    const invokeDaemonTool = vi.fn(async (name: string) => ({ status: 'ok', proxied: name, runs: [] }));
    const { client } = await connectP2pMcp(brainCaller(), {
      isProjectBrain: () => true,
      listSessions: () => [],
      invokeDaemonTool,
    });
    try {
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'group:p2p' } });
      const res = await client.callTool({ name: P2P_MCP_TOOLS.LIST, arguments: {} });
      expect(res.isError).not.toBe(true);
      expect(res.structuredContent).toEqual({ status: 'ok', proxied: P2P_MCP_TOOLS.LIST, runs: [] });
      expect(invokeDaemonTool).toHaveBeenCalledWith(P2P_MCP_TOOLS.LIST, {});
    } finally {
      await client.close();
    }

    const unreachable = await connectP2pMcp(brainCaller(), {
      isProjectBrain: () => true,
      listSessions: () => [],
      invokeDaemonTool: async () => { throw new Error('daemon hook server is unavailable'); },
    });
    try {
      await unreachable.client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'group:p2p' } });
      const res = await unreachable.client.callTool({ name: P2P_MCP_TOOLS.STATUS, arguments: { runId: 'run_1' } });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({ status: 'error', reason: 'control_plane_unavailable' });
    } finally {
      await unreachable.client.close();
    }
  });

  it('auto-selects only real Brain sub-sessions, aligns explicit domain bounds with startP2pRun, and retains recent cancelled runs for status/list', async () => {
    const sessions: SessionRecord[] = [
      makeSession({ name: 'deck_proj_brain', role: 'brain', projectName: 'proj', projectDir: tempDir }),
      // Standalone same-project idle session: must NOT steal auto-selection slots.
      makeSession({ name: 'deck_proj_standalone', role: 'w1', projectName: 'proj', projectDir: tempDir, state: 'idle' }),
      // Non-standard name outside Brain domain even though projectName matches: must NOT pass explicit domain check.
      makeSession({ name: 'custom_same_project_session', role: 'w2', projectName: 'proj', projectDir: tempDir, state: 'idle' }),
      // Orphan sub-session with no parentSession: must NOT pass auto or explicit checks.
      makeSession({ name: 'deck_sub_orphan', projectName: 'proj', projectDir: tempDir, state: 'idle' }),
      // Sub-session belonging to another project's Brain: must NOT be selected.
      makeSession({ name: 'deck_sub_other', projectName: 'other', parentSession: 'deck_other_brain', projectDir: '/tmp/other', state: 'idle' }),
      // Busy open-pair sub-session: must NOT be auto-selected.
      makeSession({ name: 'deck_sub_busy_pair', projectName: 'proj', parentSession: 'deck_proj_brain', projectDir: tempDir, state: 'idle' }),
      // Real eligible idle sub-sessions under deck_proj_brain.
      makeSession({ name: 'deck_sub_real_1', projectName: 'proj', parentSession: 'deck_proj_brain', projectDir: tempDir, state: 'idle' }),
      makeSession({ name: 'deck_sub_real_2', projectName: 'proj', parentSession: 'deck_proj_brain', projectDir: tempDir, state: 'idle' }),
      makeSession({ name: 'deck_other_brain', role: 'brain', projectName: 'other', projectDir: '/tmp/other', state: 'idle' }),
    ];
    getSessionMock.mockImplementation((name: string) => sessions.find((s) => s.name === name) ?? null);

    // Real orchestrator wiring (NO mock startRun / cancelRun / getRun / listRuns!)
    const projClient = await connectP2pMcp(brainCaller({ projectRoot: tempDir }), {
      isProjectBrain: () => true,
      listSessions: () => sessions,
      getServerLink: () => null,
      isOpenPairParticipant: (name) => name === 'deck_sub_busy_pair',
    });
    let mutableSessions = [...sessions];
    const otherClient = await connectP2pMcp(brainCaller({ sessionName: 'deck_other_brain', projectName: 'other', projectRoot: '/tmp/other' }), {
      isProjectBrain: () => true,
      listSessions: () => mutableSessions,
      getServerLink: () => null,
    });

    try {
      await projClient.client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'group:p2p' } });
      await otherClient.client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'group:p2p' } });

      // Explicit target with non-domain custom name is rejected consistently by MCP before startP2pRun.
      const nonDomainExplicit = await projClient.client.callTool({
        name: P2P_MCP_TOOLS.START,
        arguments: { userText: 'explicit domain check', targets: [{ sessionName: 'custom_same_project_session' }] },
      });
      expect(nonDomainExplicit.isError).toBe(true);
      expect(nonDomainExplicit.structuredContent).toMatchObject({ status: 'error', reason: 'scope_forbidden' });

      // Auto-select picks ONLY real idle Brain sub-sessions and succeeds with the real orchestrator.
      const started = await projClient.client.callTool({
        name: P2P_MCP_TOOLS.START,
        arguments: { userText: 'real auto-select and cancel retention test', mode: 'audit' },
      });
      expect(started.isError).not.toBe(true);
      const startedPayload = started.structuredContent as { status: string; runId: string; targets: Array<{ sessionName: string }> };
      expect(startedPayload.status).toBe('ok');
      expect(startedPayload.targets.map((t) => t.sessionName)).toEqual(['deck_sub_real_1', 'deck_sub_real_2']);
      const runId = startedPayload.runId;
      expect(getP2pRun(runId)).toBeDefined();

      // Cancel via MCP: removes from activeRuns immediately, but recent terminal summary remains queryable.
      const cancelled = await projClient.client.callTool({
        name: P2P_MCP_TOOLS.CANCEL,
        arguments: { runId },
      });
      expect(cancelled.isError).not.toBe(true);
      expect(cancelled.structuredContent).toEqual({ status: 'ok', runId, cancelled: true });
      expect(getP2pRun(runId)).toBeUndefined();

      const afterCancelStatus = await projClient.client.callTool({
        name: P2P_MCP_TOOLS.STATUS,
        arguments: { runId },
      });
      expect(afterCancelStatus.isError).not.toBe(true);
      expect(afterCancelStatus.structuredContent).toMatchObject({
        status: 'ok',
        run: { id: runId, status: 'cancelled', runPhase: 'cancelled' },
      });

      const afterCancelList = await projClient.client.callTool({
        name: P2P_MCP_TOOLS.LIST,
        arguments: {},
      });
      expect(afterCancelList.isError).not.toBe(true);
      expect((afterCancelList.structuredContent as { runs: Array<{ id: string; status: string }> }).runs).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: runId, status: 'cancelled' })]),
      );

      // Re-cancelling an already cleaned/cancelled run returns cancelled:false and never resurrects activeRuns.
      const secondCancel = await projClient.client.callTool({
        name: P2P_MCP_TOOLS.CANCEL,
        arguments: { runId },
      });
      expect(secondCancel.isError).not.toBe(true);
      expect(secondCancel.structuredContent).toEqual({ status: 'ok', runId, cancelled: false });
      expect(getP2pRun(runId)).toBeUndefined();

      // Cross-project Brain remains blocked by frozen projectName even if initiator session disappears from listSessions!
      mutableSessions = mutableSessions.filter((s) => s.name !== 'deck_proj_brain');
      const crossStatus = await otherClient.client.callTool({
        name: P2P_MCP_TOOLS.STATUS,
        arguments: { runId },
      });
      expect(crossStatus.isError).toBe(true);
      expect(crossStatus.structuredContent).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
      const crossList = await otherClient.client.callTool({
        name: P2P_MCP_TOOLS.LIST,
        arguments: {},
      });
      expect((crossList.structuredContent as { runs: Array<{ id: string }> }).runs).toEqual([]);

      // Starting a new run succeeds right after cancel (recent cancelled run does NOT trigger active-run conflict).
      const restarted = await projClient.client.callTool({
        name: P2P_MCP_TOOLS.START,
        arguments: { userText: 'second run after cancel', targets: [{ sessionName: 'deck_sub_real_1' }] },
      });
      expect(restarted.isError).not.toBe(true);
    } finally {
      await projClient.client.close();
      await otherClient.client.close();
    }
  });

  it('does not mutate or cancel an already-completed run via p2p_cancel and preserves completion phase in status/list', async () => {
    _setIdlePollMs(20);
    _setGracePeriodMs(80);
    _setMinProcessingMs(0);
    _setFileSettleCycles(1);

    const sessions: SessionRecord[] = [
      makeSession({ name: 'deck_proj_brain', role: 'brain', projectName: 'proj', projectDir: tempDir, runtimeType: 'process' }),
      makeSession({ name: 'deck_sub_real_1', projectName: 'proj', parentSession: 'deck_proj_brain', projectDir: tempDir, state: 'idle', runtimeType: 'process' }),
    ];
    getSessionMock.mockImplementation((name: string) => sessions.find((s) => s.name === name) ?? null);
    sendKeysDelayedEnterMock.mockImplementation(async (session: string, prompt: string) => {
      const filePath = prompt.match(/\/\S+?\.md/)?.[0];
      const heading = prompt.match(/Add a new heading "## ([^"]+)"/)?.[1]
        ?? prompt.match(/under "?## ([^"\n]+)"?/)?.[1]
        ?? 'Section';
      if (filePath) {
        await appendFile(filePath, `\n## ${heading}\n\nOutput from ${session}.\n`, 'utf8');
      }
      if (prompt.includes('Execution proof required')) {
        const markerPath = prompt.match(/write this exact JSON marker to: ([^\n]+)/)?.[1]?.trim()!;
        const markerBody = JSON.parse(prompt.match(/Review-only completed marker:\n```json\n([\s\S]*?)\n```/)?.[1]!) as Record<string, unknown>;
        await writeFile(markerPath, `${JSON.stringify(markerBody, null, 2)}\n`, 'utf8');
      }
      setTimeout(() => notifySessionIdle(session), 15);
    });

    const { client } = await connectP2pMcp(brainCaller({ projectRoot: tempDir }), {
      isProjectBrain: () => true,
      listSessions: () => sessions,
      getServerLink: () => null,
    });
    try {
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'group:p2p' } });
      const started = await client.callTool({
        name: P2P_MCP_TOOLS.START,
        arguments: { userText: 'review only quick completion', targets: [{ sessionName: 'deck_sub_real_1' }] },
      });
      expect(started.isError).not.toBe(true);
      const runId = (started.structuredContent as { runId: string }).runId;

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && getP2pRun(runId)?.status !== 'completed') {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(getP2pRun(runId)?.status).toBe('completed');
      expect(getP2pRun(runId)?.runPhase).toBe('completed');

      // Immediately cancel while run is still in activeRuns 60s retention window -> must return cancelled=false and NEVER mutate phase!
      const cancelRes = await client.callTool({
        name: P2P_MCP_TOOLS.CANCEL,
        arguments: { runId },
      });
      expect(cancelRes.isError).not.toBe(true);
      expect(cancelRes.structuredContent).toEqual({ status: 'ok', runId, cancelled: false });

      const statusRes = await client.callTool({
        name: P2P_MCP_TOOLS.STATUS,
        arguments: { runId },
      });
      expect(statusRes.isError).not.toBe(true);
      expect(statusRes.structuredContent).toMatchObject({
        status: 'ok',
        run: { id: runId, status: 'completed', runPhase: 'completed' },
      });

      const listRes = await client.callTool({
        name: P2P_MCP_TOOLS.LIST,
        arguments: {},
      });
      expect(listRes.isError).not.toBe(true);
      expect((listRes.structuredContent as { runs: Array<{ id: string; status: string; runPhase: string }> }).runs).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: runId, status: 'completed', runPhase: 'completed' })]),
      );
      expect(getP2pRun(runId)?.status).toBe('completed');
      expect(getP2pRun(runId)?.runPhase).toBe('completed');
    } finally {
      await client.close();
    }
  });
});
