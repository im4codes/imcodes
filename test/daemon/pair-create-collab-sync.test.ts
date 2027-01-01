import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IMPORTANT_MEMORY_MCP_TOOL } from '../../shared/important-memory.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import {
  IMCODES_COLLAB_TOPOLOGY_END,
  IMCODES_COLLAB_TOPOLOGY_START,
  SESSION_IDENTITY_PAIR_MAX_CHARS,
  SESSION_IDENTITY_SCOPES,
  sessionIdentityPairKey,
  sessionIdentityProjectKey,
} from '../../shared/session-identity.js';
import {
  buildBrainSupervisedWorkDelegationContract,
  BRAIN_PAIRS_SUPERVISED_WORK,
} from '../../src/daemon/supervision-prompts.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import {
  resetDaemonCliControlState,
  setDaemonCliControlEnabled,
} from '../../src/daemon/cli-control-state.js';
import { resetIdentityStoreCacheForTests, setSessionIdentityReportSender } from '../../src/daemon/session-identity-local-store.js';
import { SESSION_IDENTITY_WS } from '../../shared/session-identity-ws.js';
import {
  getSessionIdentityProfile,
  setSessionIdentityProfile,
} from '../../src/daemon/session-identity-mcp-client.js';
import { setTaskPairDeliveryDepsForTests } from '../../src/daemon/task-pairs/delivery.js';
import { setPairIdentityRefreshDepsForTests } from '../../src/daemon/task-pairs/pair-identity-refresh.js';
import { taskPairAutomation } from '../../src/daemon/task-pairs/scheduler.js';
import { getTaskPairStore, setTaskPairStoreForTests, TaskPairStore } from '../../src/daemon/task-pairs/store.js';
import { flushStore, removeSession, upsertSession, type SessionRecord } from '../../src/store/session-store.js';
import type { CollabListTargetsResponse } from '../../src/daemon/collab-client.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';

const PROJECT = 'collab-sync-proj';
const BRAIN = `deck_${PROJECT}_brain`;
const EXEC = `deck_${PROJECT}_w1`;
const EXEC2 = `deck_${PROJECT}_w2`;
const EXEC3 = `deck_${PROJECT}_w3`;
const EXEC4 = `deck_${PROJECT}_w4`;
const EXEC5 = `deck_${PROJECT}_w5`;
const ALL_EXECS = [EXEC, EXEC2, EXEC3, EXEC4, EXEC5];
const CONTEXT_NS = 'github.com/im4codes/test-collab-sync';

function makeSession(name: string, role: SessionRecord['role'], projectDir: string): SessionRecord {
  return {
    name,
    projectName: PROJECT,
    contextNamespace: CONTEXT_NS,
    role,
    agentType: 'claude-code-sdk',
    runtimeType: 'transport',
    state: 'idle',
    projectDir,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeCaller(serverId: string, projectDir: string): McpRuntimeCaller {
  return {
    sessionName: BRAIN,
    serverId,
    projectRoot: projectDir,
  };
}

function makeQuotaSummary(sevenDay: number | null, fiveHour: number | null = 10) {
  return {
    updatedAt: 1_000,
    providers: sevenDay === null && fiveHour === null
      ? []
      : [{
          agentType: 'codex-sdk',
          sevenDayUsedPercent: sevenDay,
          fiveHourUsedPercent: fiveHour,
        }],
  };
}

describe('pair_create peer scan, 7d quota sorting, project identity sync, and supervision contracts', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'imcodes-pair-collab-sync-'));
    vi.stubEnv('IMCODES_HOME', home);
    vi.stubEnv('IMCODES_TASK_PAIR_ENGINE', 'pairs');
    resetIdentityStoreCacheForTests();
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setTaskPairDeliveryDepsForTests({ send: vi.fn().mockResolvedValue(undefined) });
    upsertSession(makeSession(BRAIN, 'brain', '/srv-a/repo'));
    for (const ex of ALL_EXECS) upsertSession(makeSession(ex, 'w1', '/srv-a/repo'));
  });

  afterEach(async () => {
    setPairIdentityRefreshDepsForTests(undefined);
    setTaskPairDeliveryDepsForTests(undefined);
    setTaskPairStoreForTests(undefined);
    setSessionIdentityReportSender(null);
    resetDaemonCliControlState();
    for (const ex of ALL_EXECS) removeSession(ex);
    removeSession(BRAIN);
    await flushStore();
    resetIdentityStoreCacheForTests();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('publishes multi-machine 7d quota balancing, 4-scope preference hierarchy, pair whiteboard, and memory loop in supervision contracts', () => {
    expect(BRAIN_PAIRS_SUPERVISED_WORK.multiMachineQuotaBalance).toContain('7d');
    expect(BRAIN_PAIRS_SUPERVISED_WORK.multiMachineQuotaBalance).toContain('collab_send');
    expect(BRAIN_PAIRS_SUPERVISED_WORK.multiMachineQuotaBalance).toContain('send_im_message');
    expect(BRAIN_PAIRS_SUPERVISED_WORK.multiMachineQuotaBalance).toContain('require_user_authorization_for_cross_machine');
    expect(BRAIN_PAIRS_SUPERVISED_WORK.identityGuidance).toContain(`historical_events_debug_facts_decision_rationale_in_${IMPORTANT_MEMORY_MCP_TOOL}_search_memory_on_demand`);
    expect(BRAIN_PAIRS_SUPERVISED_WORK.identityGuidance).toContain('active_rules_always_injected_in_session_identity');
    expect(BRAIN_PAIRS_SUPERVISED_WORK.identityGuidance).toContain('proactively_explain_on_repeated_prefs_or_cross_machine_collab');
    expect(BRAIN_PAIRS_SUPERVISED_WORK.identityGuidance).toContain('no_append');
    expect(BRAIN_PAIRS_SUPERVISED_WORK.identityGuidance).not.toContain('append_true');
    expect(BRAIN_PAIRS_SUPERVISED_WORK.identityGuidance).toContain(IMPORTANT_MEMORY_MCP_TOOL);

    const contract = JSON.parse(buildBrainSupervisedWorkDelegationContract()) as {
      projectIdentityGovernance: Record<string, unknown>;
    };
    expect(contract.projectIdentityGovernance.scopes).toEqual(['user', 'project', 'session', 'pair']);
    expect(String(contract.projectIdentityGovernance.scopeSelectionRule)).toContain('project_inherited_by_brain_and_all_child_sub_sessions');
    expect(String(contract.projectIdentityGovernance.scopeSelectionRule)).toContain('never_brain_only_lead_owner_roles');
    expect(String(contract.projectIdentityGovernance.scopeSelectionRule)).toContain('session_is_this_single_window_only_not_inherited_by_sub_sessions');
    expect(String(contract.projectIdentityGovernance.pairSharedWhiteboard)).toContain('identityScope_pair');
    expect(String(contract.projectIdentityGovernance.complementaryMemoryLoop)).toContain('historical_events_debug_facts_and_decision_rationale');
    expect(String(contract.projectIdentityGovernance.complementaryMemoryLoop)).toContain('active_rules_always_injected');
    expect(String(contract.projectIdentityGovernance.complementaryMemoryLoop)).toContain(IMPORTANT_MEMORY_MCP_TOOL);
    expect(String(contract.projectIdentityGovernance.multiMachineQuotaPolicy)).toContain('7d');
    expect(String(contract.projectIdentityGovernance.multiMachineQuotaPolicy)).toContain('single_machine_authorized_by_default');
    expect(String(contract.projectIdentityGovernance.userGuidance)).toContain('auto_save_rules');
    expect(String(contract.projectIdentityGovernance.userGuidance)).toContain('proactively_explain_4_scope_identities_when_user_repeats_preferences_or_uses_cross_machine_collab');
  });

  it('scans matching online peers sorted ascending by 7d usage, preserves user rules in project identity, and skips redundant rewrites (idempotency)', async () => {
    const projectKey = sessionIdentityProjectKey({ contextNamespace: CONTEXT_NS, project: PROJECT });
    const seedRes = await setSessionIdentityProfile({
      scope: 'project',
      scopeKey: projectKey,
      content: 'User custom project rule: always run vitest before commit.',
    });
    expect(seedRes.status).toBe('ok');

    const identitySetSpy = vi.fn(setSessionIdentityProfile);
    const applyIdentitySpy = vi.fn().mockResolvedValue({ applied: true, runtimeType: 'transport' });

    const targetsResponse: CollabListTargetsResponse = {
      selfServer: {
        serverId: 'srv-a',
        serverName: 'mini',
        quotaSummary: makeQuotaSummary(65, 5),
      },
      servers: [
        {
          serverId: 'srv-high-7d',
          serverName: 'srv-high',
          online: true,
          matchesProject: true,
          quotaSummary: makeQuotaSummary(82, 2), // Lower 5h (2%), higher 7d (82%) -> must sort AFTER srv-low-7d
          sessions: [{ name: BRAIN, role: 'brain', state: 'idle', projectName: PROJECT, projectDir: '/srv-high/repo', matchesProject: true }],
        },
        {
          serverId: 'srv-low-7d',
          serverName: 'srv-low',
          online: true,
          matchesProject: true,
          quotaSummary: makeQuotaSummary(12, 95), // Higher 5h (95%), lower 7d (12%) -> must rank FIRST
          sessions: [{ name: BRAIN, role: 'brain', state: 'idle', projectName: PROJECT, projectDir: '/srv-low/repo', matchesProject: true }],
        },
        {
          serverId: 'srv-offline',
          serverName: 'srv-off',
          online: false,
          matchesProject: true,
          quotaSummary: makeQuotaSummary(1, 1),
          sessions: [{ name: BRAIN, role: 'brain', state: 'idle', projectName: PROJECT, projectDir: '/srv-off/repo', matchesProject: true }],
        },
        {
          serverId: 'srv-other-proj',
          serverName: 'srv-other',
          online: true,
          matchesProject: false,
          quotaSummary: makeQuotaSummary(0, 0),
          sessions: [{ name: 'deck_other_brain', role: 'brain', state: 'idle', projectName: 'other', projectDir: '/other', matchesProject: false }],
        },
      ],
    };

    const listTargets = vi.fn().mockResolvedValue(targetsResponse);
    const sessions = [makeSession(BRAIN, 'brain', '/srv-a/repo'), ...ALL_EXECS.map((ex) => makeSession(ex, 'w1', '/srv-a/repo'))];
    const handlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => sessions },
      collabDeps: { listTargets },
      setIdentityProfile: identitySetSpy,
      applyEffectiveIdentity: applyIdentitySpy,
      pairCollabScanCacheTtlMs: 0, // exercise live idempotent check against DB on 2nd call
    });

    const first = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Balance build work',
      brief: 'Verify multi-machine scan and identity sync.',
      executor: EXEC,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });

    expect(first.status).toBe('ok');
    expect(first.collabIdentitySync).toEqual({ synced: true, changed: true, peersCount: 2 });
    const collabPeers = first.collabPeers as {
      self: { serverId: string; sevenDayUsedPercent: number };
      peers: Array<{ serverId: string; sevenDayUsedPercent: number }>;
    };
    expect(collabPeers.self.serverId).toBe('srv-a');
    expect(collabPeers.self.sevenDayUsedPercent).toBe(65);
    expect(collabPeers.peers.map((p) => p.serverId)).toEqual(['srv-low-7d', 'srv-high-7d']);
    expect(identitySetSpy).toHaveBeenCalledTimes(1);
    expect(applyIdentitySpy).toHaveBeenCalled();

    const stored = await getSessionIdentityProfile('project', projectKey);
    expect(stored.status).toBe('ok');
    if (stored.status !== 'ok') throw new Error('expected ok');
    expect(stored.profile?.content).toContain('User custom project rule: always run vitest before commit.');
    expect(stored.profile?.content).toContain(IMCODES_COLLAB_TOPOLOGY_START);
    expect(stored.profile?.content).toContain(IMCODES_COLLAB_TOPOLOGY_END);
    expect(stored.profile?.content).not.toContain('srv-offline');
    expect(stored.profile?.content).not.toContain('srv-other-proj');
    expect(stored.profile?.content).not.toContain('82%');
    expect(stored.profile?.content).not.toContain('12%');

    // Second pair_create with unchanged topology must skip identitySet and refresh completely
    applyIdentitySpy.mockClear();
    const second = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Second unchanged task',
      brief: 'Verify unchanged topology is a no-op write.',
      executor: EXEC2,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(second.status).toBe('ok');
    expect(second.collabIdentitySync).toEqual({ synced: true, changed: false, peersCount: 2 });
    expect(identitySetSpy).toHaveBeenCalledTimes(1);
    expect(applyIdentitySpy).not.toHaveBeenCalled();
  });

  it('produces byte-for-byte identical topology from Machine A and Machine B (zero cross-machine ping-pong rewrites)', async () => {
    const projectKey = sessionIdentityProjectKey({ contextNamespace: CONTEXT_NS, project: PROJECT });
    const nodeAInfo = {
      serverId: 'srv-a',
      serverName: 'machine-a',
      online: true,
      matchesProject: true,
      quotaSummary: makeQuotaSummary(20, 10),
      sessions: [{ name: BRAIN, role: 'brain', state: 'idle', projectName: PROJECT, projectDir: '/path/on/a', matchesProject: true }],
    };
    const nodeBInfo = {
      serverId: 'srv-b',
      serverName: 'machine-b',
      online: true,
      matchesProject: true,
      quotaSummary: makeQuotaSummary(75, 10),
      sessions: [{ name: BRAIN, role: 'brain', state: 'idle', projectName: PROJECT, projectDir: '/path/on/b', matchesProject: true }],
    };

    const listTargetsA = vi.fn().mockResolvedValue({
      selfServer: { serverId: 'srv-a', serverName: 'machine-a', quotaSummary: nodeAInfo.quotaSummary },
      servers: [nodeBInfo],
    } satisfies CollabListTargetsResponse);
    const listTargetsB = vi.fn().mockResolvedValue({
      selfServer: { serverId: 'srv-b', serverName: 'machine-b', quotaSummary: nodeBInfo.quotaSummary },
      servers: [nodeAInfo],
    } satisfies CollabListTargetsResponse);

    // Run Machine A -> writes topology into shared project identity
    upsertSession(makeSession(BRAIN, 'brain', '/path/on/a'));
    const handlersA = createMemoryMcpToolHandlers(makeCaller('srv-a', '/path/on/a'), {
      sendDeps: { listSessions: () => [makeSession(BRAIN, 'brain', '/path/on/a'), makeSession(EXEC, 'w1', '/path/on/a')] },
      collabDeps: { listTargets: listTargetsA },
      applyEffectiveIdentity: vi.fn().mockResolvedValue({ applied: true }),
    });
    const resA = await handlersA[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'From Machine A',
      brief: 'Sync from A',
      executor: EXEC,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(resA.collabIdentitySync).toEqual({ synced: true, changed: true, peersCount: 1 });

    // Now Machine B reads that same project profile (simulating synced project identity) and runs pair_create
    upsertSession(makeSession(BRAIN, 'brain', '/path/on/b'));
    const identitySetB = vi.fn(setSessionIdentityProfile);
    const handlersB = createMemoryMcpToolHandlers(makeCaller('srv-b', '/path/on/b'), {
      sendDeps: { listSessions: () => [makeSession(BRAIN, 'brain', '/path/on/b'), makeSession(EXEC2, 'w1', '/path/on/b')] },
      collabDeps: { listTargets: listTargetsB },
      setIdentityProfile: identitySetB,
      applyEffectiveIdentity: vi.fn().mockResolvedValue({ applied: true }),
    });
    const resB = await handlersB[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'From Machine B',
      brief: 'Sync from B must see zero diff',
      executor: EXEC2,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(resB.status).toBe('ok');
    expect(resB.collabIdentitySync).toEqual({ synced: true, changed: false, peersCount: 1 });
    expect(identitySetB).not.toHaveBeenCalled();

    const stored = await getSessionIdentityProfile('project', projectKey);
    expect(stored.status).toBe('ok');
  });

  it('fails open on timeout, offline error, missing credentials, identity read error, and concurrent modification without clobbering user edits', async () => {
    const projectKey = sessionIdentityProjectKey({ contextNamespace: CONTEXT_NS, project: PROJECT });
    const baseSessions = [makeSession(BRAIN, 'brain', '/srv-a/repo'), ...ALL_EXECS.map((ex) => makeSession(ex, 'w1', '/srv-a/repo'))];

    // 1. No credentials and no collabDeps.listTargets -> instant skip, pair_create succeeds cleanly
    const noCredHandlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => baseSessions },
      collabDeps: {
        clientDeps: {
          loadCredential: async () => null,
        },
      },
    });
    const noCredRes = await noCredHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'No creds skip',
      brief: 'No credentials test',
      executor: EXEC,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(noCredRes.status).toBe('ok');
    expect(noCredRes.collabPeers).toBeUndefined();

    // 2. Timeout -> fail open cleanly without failing pair_create
    const timeoutHandlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => baseSessions },
      collabDeps: {
        listTargets: () => new Promise(() => { /* hang past timeout */ }),
      },
      pairCollabScanTimeoutMs: 25,
    });
    const timeoutRes = await timeoutHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Timeout fail-open',
      brief: 'Slow server must not block pair_create',
      executor: EXEC2,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(timeoutRes.status).toBe('ok');
    expect(timeoutRes.collabPeers).toBeUndefined();

    // 3. Network/offline error -> fail open cleanly
    const offlineHandlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => baseSessions },
      collabDeps: {
        listTargets: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      },
    });
    const offlineRes = await offlineHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Offline fail-open',
      brief: 'Offline control plane must not block pair_create',
      executor: EXEC3,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(offlineRes.status).toBe('ok');
    expect(offlineRes.collabPeers).toBeUndefined();

    // 4. Identity read error -> must NEVER treat DB error as empty profile and overwrite existing data
    const onePeerResponse: CollabListTargetsResponse = {
      selfServer: { serverId: 'srv-a', serverName: 'mini', quotaSummary: makeQuotaSummary(30, 10) },
      servers: [{
        serverId: 'srv-b',
        serverName: 'b',
        online: true,
        matchesProject: true,
        quotaSummary: makeQuotaSummary(10, 5),
        sessions: [{ name: BRAIN, role: 'brain', state: 'idle', projectName: PROJECT, projectDir: '/srv-b/repo', matchesProject: true }],
      }],
    };
    const setBlockedSpy = vi.fn();
    const readErrHandlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => baseSessions },
      collabDeps: { listTargets: vi.fn().mockResolvedValue(onePeerResponse) },
      getIdentityProfile: vi.fn().mockResolvedValue({
        status: 'error',
        reason: 'internal_error',
        message: 'sqlite locked or corrupted',
      }),
      setIdentityProfile: setBlockedSpy,
    });
    const readErrRes = await readErrHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Read error guard',
      brief: 'Read failure aborts sync cleanly',
      executor: EXEC4,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(readErrRes.status).toBe('ok');
    expect(readErrRes.collabIdentitySync).toEqual({
      synced: false,
      peersCount: 1,
      reason: 'identity_read_error',
    });
    expect(setBlockedSpy).not.toHaveBeenCalled();

    // 5. Real concurrent write racing between identityGet and CAS identitySet -> aborted safely, concurrent edit preserved!
    const concurrentHandlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => baseSessions },
      collabDeps: {
        listTargets: vi.fn().mockImplementation(async () => {
          // Concurrent user/agent writes project identity while collab scan is in flight
          await setSessionIdentityProfile({
            scope: 'project',
            scopeKey: projectKey,
            content: 'CONCURRENT_USER_EDIT_MUST_SURVIVE',
          });
          return onePeerResponse;
        }),
      },
      // Simulate snapshot read before concurrent edit completed:
      getIdentityProfile: vi.fn().mockResolvedValue({ status: 'ok', profile: null }),
    });
    const concurrentRes = await concurrentHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Concurrent CAS guard',
      brief: 'CAS conflict preserves concurrent user write',
      executor: EXEC5,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(concurrentRes.status).toBe('ok');
    expect(concurrentRes.collabIdentitySync).toEqual({
      synced: false,
      peersCount: 1,
      reason: 'concurrent_modification',
    });
    const finalStored = await getSessionIdentityProfile('project', projectKey);
    expect(finalStored).toMatchObject({
      status: 'ok',
      profile: { content: 'CONCURRENT_USER_EDIT_MUST_SURVIVE' },
    });
  });

  it('caches scan targets within pairCollabScanCacheTtlMs so rapid repeated pair_create calls avoid extra network scans', async () => {
    const listTargets = vi.fn().mockResolvedValue({
      selfServer: { serverId: 'srv-a', serverName: 'mini', quotaSummary: makeQuotaSummary(30, 10) },
      servers: [],
    } satisfies CollabListTargetsResponse);
    const sessions = [makeSession(BRAIN, 'brain', '/srv-a/repo'), makeSession(EXEC, 'w1', '/srv-a/repo'), makeSession(EXEC2, 'w1', '/srv-a/repo')];
    const handlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => sessions },
      collabDeps: { listTargets },
      pairCollabScanCacheTtlMs: 15_000,
    });

    const c1 = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Cache 1',
      brief: 'First call hits listTargets',
      executor: EXEC,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    const c2 = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Cache 2',
      brief: 'Second call hits TTL cache',
      executor: EXEC2,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(c1.status).toBe('ok');
    expect(c2.status).toBe('ok');

    expect(listTargets).toHaveBeenCalledTimes(1);
  });

  it('uses real DaemonCredential (serverUrl) through collabListTargets HTTP fetch, keeps second sync idempotent, and bypasses owner cache when actor switches', async () => {
    const projectKey = sessionIdentityProjectKey({ contextNamespace: CONTEXT_NS, project: PROJECT });
    let isOwnerTurn = true;
    let currentAuthority: string | null = null;
    const ownerResponse = {
      sameProjectOnly: true,
      filterProject: PROJECT,
      selfServer: { serverId: 'srv-a', serverName: 'mini', quotaSummary: makeQuotaSummary(50, 5) },
      servers: [
        {
          serverId: 'srv-peer-owner',
          serverName: 'owner-peer',
          online: true,
          matchesProject: true,
          quotaSummary: makeQuotaSummary(15, 5),
          sessions: [{ name: BRAIN, role: 'brain', state: 'idle', projectName: PROJECT, projectDir: '/peer/repo', matchesProject: true }],
        },
      ],
    };
    const participantResponse = {
      sameProjectOnly: true,
      filterProject: PROJECT,
      selfServer: { serverId: 'srv-a', serverName: 'mini', quotaSummary: makeQuotaSummary(50, 5) },
      servers: [
        {
          serverId: 'srv-peer-shared',
          serverName: 'shared-peer',
          online: true,
          matchesProject: true,
          quotaSummary: makeQuotaSummary(25, 5),
          sessions: [{ name: BRAIN, role: 'brain', state: 'idle', projectName: PROJECT, projectDir: '/shared/repo', matchesProject: true }],
        },
      ],
    };
    const fetchImpl = vi.fn().mockImplementation(async (_url: string, init?: { headers?: Record<string, string> }) => {
      const headers = new Headers(init?.headers);
      const hasSharedAuth = Boolean(headers.get(SHARED_MACHINE_AUTHORITY_HEADER));
      return new Response(JSON.stringify(hasSharedAuth ? participantResponse : ownerResponse), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const loadCredential = vi.fn().mockResolvedValue({
      serverId: 'srv-a',
      serverUrl: 'https://worker.example.test',
      token: 'tok-bound-daemon',
    });

    const sessions = [makeSession(BRAIN, 'brain', '/srv-a/repo'), ...ALL_EXECS.map((ex) => makeSession(ex, 'w1', '/srv-a/repo'))];
    const handlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => sessions },
      collabDeps: {
        isOwnerTurnAuthority: async () => isOwnerTurn,
        clientDeps: {
          loadCredential,
          loadSharedMachineAuthority: async () => currentAuthority,
          fetchImpl: fetchImpl as unknown as typeof fetch,
        },
      },
      applyEffectiveIdentity: vi.fn().mockResolvedValue({ applied: true }),
      pairCollabScanCacheTtlMs: 15_000,
    });

    // 1. Owner call hits real collabListTargets -> HTTP fetch using DaemonCredential.serverUrl
    const r1 = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Bound daemon scan',
      brief: 'Real DaemonCredential serverUrl scan',
      executor: EXEC,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(r1.status).toBe('ok');
    expect((r1.collabPeers as { peers: Array<{ serverId: string }> }).peers.map((p) => p.serverId)).toEqual(['srv-peer-owner']);
    expect(r1.collabIdentitySync).toEqual({ synced: true, changed: true, peersCount: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // 2. Second owner call within TTL uses owner cache and sees unchanged topology
    const r2 = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Owner TTL reuse',
      brief: 'Owner reuses cache cleanly',
      executor: EXEC2,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(r2.status).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(r2.collabIdentitySync).toEqual({ synced: true, changed: false, peersCount: 1 });

    // 3. Actor switches to shared participant -> MUST bypass owner cache and fetch participant's target set!
    isOwnerTurn = false;
    currentAuthority = 'participant-authority-jwt';
    const r3 = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Participant switch',
      brief: 'Participant must not hit owner cache',
      executor: EXEC3,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(r3.status).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((r3.collabPeers as { peers: Array<{ serverId: string }> }).peers.map((p) => p.serverId)).toEqual(['srv-peer-shared']);

    const stored = await getSessionIdentityProfile('project', projectKey);
    expect(stored).toMatchObject({ status: 'ok', profile: { content: expect.stringContaining('srv-peer-shared') } });
  });

  it('bounds non-query hang/failures (slow identityGet/refresh, throwing set/refresh, missing sessions) and leaves ambiguous/non-brain brainSession null', async () => {
    const baseSessions = [makeSession(BRAIN, 'brain', '/srv-a/repo'), ...ALL_EXECS.map((ex) => makeSession(ex, 'w1', '/srv-a/repo'))];
    const validPeer: CollabListTargetsResponse = {
      selfServer: { serverId: 'srv-a', serverName: 'mini', quotaSummary: makeQuotaSummary(30, 5) },
      servers: [{
        serverId: 'srv-b',
        serverName: 'b',
        online: true,
        matchesProject: true,
        quotaSummary: makeQuotaSummary(10, 5),
        sessions: [{ name: BRAIN, role: 'brain', state: 'idle', projectName: PROJECT, projectDir: '/srv-b/repo', matchesProject: true }],
      }],
    };

    // 1. Hanging identityGet must NOT block pair_create beyond pairCollabScanTimeoutMs OR execute late identitySet
    const lateWriteSpy = vi.fn(setSessionIdentityProfile);
    const hangGetHandlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => baseSessions },
      collabDeps: { listTargets: vi.fn().mockResolvedValue(validPeer) },
      getIdentityProfile: () => new Promise(() => { /* hang forever */ }),
      setIdentityProfile: lateWriteSpy,
      pairCollabScanTimeoutMs: 25,
    });
    const t0 = Date.now();
    const resHangGet = await hangGetHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Slow identityGet guard',
      brief: 'Bounded deadline aborts slow identityGet cleanly',
      executor: EXEC,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(resHangGet.status).toBe('ok');
    expect(resHangGet.collabPeers).toBeUndefined();
    expect(lateWriteSpy).not.toHaveBeenCalled();

    // 2. Slow refreshAffectedIdentities & throwing refresh still let pair_create succeed cleanly
    const hangRefreshHandlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => baseSessions },
      collabDeps: { listTargets: vi.fn().mockResolvedValue(validPeer) },
      applyEffectiveIdentity: () => new Promise(() => { /* hang forever */ }),
      pairCollabScanTimeoutMs: 25,
    });
    const t1 = Date.now();
    const resHangRefresh = await hangRefreshHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Slow refresh guard',
      brief: 'Bounded deadline aborts slow refresh cleanly',
      executor: EXEC2,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(Date.now() - t1).toBeLessThan(1_000);
    expect(resHangRefresh.status).toBe('ok');

    // 3. Throwing identitySet / loadCredential fails open cleanly
    const throwHandlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => baseSessions },
      collabDeps: {
        clientDeps: {
          loadCredential: vi.fn().mockRejectedValue(new Error('disk error')),
        },
      },
    });
    const resThrow = await throwHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Credential throw guard',
      brief: 'Throwing loadCredential fails open',
      executor: EXEC3,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(resThrow.status).toBe('ok');
    expect(resThrow.collabPeers).toBeUndefined();

    // 4. Malformed missing sessions array does not throw; main-only & dual-brain peers emit brainSession: null
    const ambiguousHandlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => baseSessions },
      collabDeps: {
        listTargets: vi.fn().mockResolvedValue({
          selfServer: { serverId: 'srv-a', serverName: 'mini', quotaSummary: makeQuotaSummary(60, 5) },
          servers: [
            {
              serverId: 'srv-main-only',
              serverName: 'main-only',
              online: true,
              matchesProject: true,
              quotaSummary: makeQuotaSummary(10, 5),
              sessions: [{ name: 'deck_p_main', role: 'main', state: 'idle', projectName: PROJECT, projectDir: '/main-only', matchesProject: true }],
            },
            {
              serverId: 'srv-dual-brain',
              serverName: 'dual-brain',
              online: true,
              matchesProject: true,
              quotaSummary: makeQuotaSummary(20, 5),
              sessions: [
                { name: 'deck_p1_brain', role: 'brain', state: 'idle', projectName: PROJECT, projectDir: '/dual-1', matchesProject: true },
                { name: 'deck_p2_brain', role: 'brain', state: 'idle', projectName: PROJECT, projectDir: '/dual-2', matchesProject: true },
              ],
            },
            {
              serverId: 'srv-malformed-no-sessions',
              serverName: 'malformed',
              online: true,
              matchesProject: true,
              quotaSummary: makeQuotaSummary(30, 5),
              sessions: undefined as unknown as [],
            },
          ],
        } satisfies CollabListTargetsResponse),
      },
      applyEffectiveIdentity: vi.fn().mockResolvedValue({ applied: true }),
    });
    const resAmbiguous = await ambiguousHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Brain ambiguity & malformed sessions',
      brief: 'Verify strict unique brain resolution',
      executor: EXEC4,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(resAmbiguous.status).toBe('ok');
    const peers = (resAmbiguous.collabPeers as { peers: Array<{ serverId: string; brainSession: string | null; sevenDayUsedPercent: number }> }).peers;
    expect(peers.map((p) => ({ serverId: p.serverId, brainSession: p.brainSession, sevenDayUsedPercent: p.sevenDayUsedPercent }))).toEqual([
      { serverId: 'srv-main-only', brainSession: null, sevenDayUsedPercent: 10 },
      { serverId: 'srv-dual-brain', brainSession: null, sevenDayUsedPercent: 20 },
      { serverId: 'srv-malformed-no-sessions', brainSession: null, sevenDayUsedPercent: 30 },
    ]);
  });

  it('seeds, validates, injects, and preserves pairIdentity on pair_create without clobbering replay or breaking omitted calls', async () => {
    const baseSessions = [makeSession(BRAIN, 'brain', '/srv-a/repo'), ...ALL_EXECS.map((ex) => makeSession(ex, 'w1', '/srv-a/repo'))];
    const applyIdentitySpy = vi.fn().mockResolvedValue({ applied: true, runtimeType: 'transport' });
    const setIdentitySpy = vi.fn(setSessionIdentityProfile);

    const handlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => baseSessions },
      setIdentityProfile: setIdentitySpy as never,
      applyEffectiveIdentity: applyIdentitySpy,
    });

    // 1. Valid pairIdentity persists under PAIR scope and refreshes both executor & auditor with <pair>
    const created = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_pair_id_ok',
      idempotencyKey: 'idem_pair_id_ok',
      title: 'Seed pair identity',
      brief: '- [ ][ ] Confirm pair identity injection',
      pairIdentity: '  Run tests against isolated 127.0.0.1 stack only.  ',
      executor: EXEC,
      auditor: EXEC2,
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(created.status).toBe('ok');
    expect(created.taskId).toBe('tsk_pair_id_ok');

    const stored = await getSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PAIR, sessionIdentityPairKey('tsk_pair_id_ok'));
    expect(stored.status).toBe('ok');
    expect(stored.profile?.content).toBe('Run tests against isolated 127.0.0.1 stack only.');

    const refreshedTargets = applyIdentitySpy.mock.calls.map(([target, prompt]) => ({ target, prompt: String(prompt) }));
    expect(refreshedTargets.filter((c) => c.target === EXEC && c.prompt.includes('<pair>\nRun tests against isolated 127.0.0.1 stack only.\n</pair>'))).toHaveLength(1);
    expect(refreshedTargets.filter((c) => c.target === EXEC2 && c.prompt.includes('<pair>\nRun tests against isolated 127.0.0.1 stack only.\n</pair>'))).toHaveLength(1);

    // 2. Subsequent participant overwrite + idempotent pair_create replay must NOT overwrite updated content
    const execHandlers = createMemoryMcpToolHandlers({ ...makeCaller('srv-a', '/srv-a/repo'), sessionName: EXEC }, {
      sendDeps: { listSessions: () => baseSessions },
      applyEffectiveIdentity: applyIdentitySpy,
    });
    const updated = await execHandlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'pair',
      taskId: 'tsk_pair_id_ok',
      content: 'Run tests against isolated 127.0.0.1 stack only.\n\nExecutor handoff: DB port 55432',
    });
    expect(updated.status).toBe('ok');

    const replay = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_pair_id_ok',
      idempotencyKey: 'idem_pair_id_ok',
      title: 'Seed pair identity',
      brief: '- [ ][ ] Confirm pair identity injection',
      pairIdentity: 'Run tests against isolated 127.0.0.1 stack only.',
      executor: EXEC,
      auditor: EXEC2,
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(replay).toMatchObject({ status: 'ok', idempotentReplay: true });
    const afterReplay = await getSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PAIR, sessionIdentityPairKey('tsk_pair_id_ok'));
    expect(afterReplay.profile?.content).toBe('Run tests against isolated 127.0.0.1 stack only.\n\nExecutor handoff: DB port 55432');

    // 3. Invalid pairIdentity (whitespace or > SESSION_IDENTITY_PAIR_MAX_CHARS) fails BEFORE creating a pair
    const emptyErr = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_pair_id_empty',
      title: 'Empty pair identity',
      brief: 'Should reject before creating',
      pairIdentity: '   ',
      executor: EXEC3,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(emptyErr).toMatchObject({ status: 'error', reason: 'validation_failed', message: 'identity_content_required' });
    expect(getTaskPairStore().getPair(PROJECT, 'tsk_pair_id_empty')).toBeUndefined();

    const tooLargeErr = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_pair_id_large',
      title: 'Oversized pair identity',
      brief: 'Should reject before creating',
      pairIdentity: 'x'.repeat(SESSION_IDENTITY_PAIR_MAX_CHARS + 1),
      executor: EXEC3,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(tooLargeErr).toMatchObject({ status: 'error', reason: 'validation_failed', message: 'identity_content_too_large' });
    expect(getTaskPairStore().getPair(PROJECT, 'tsk_pair_id_large')).toBeUndefined();

    // 4. Omitting pairIdentity preserves existing behavior with zero PAIR identity write
    const callsBeforeOmit = setIdentitySpy.mock.calls.length;
    const omitted = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_pair_id_omitted',
      title: 'Omitted pair identity',
      brief: 'No pair identity needed',
      executor: EXEC3,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(omitted.status).toBe('ok');
    expect(setIdentitySpy.mock.calls.length).toBe(callsBeforeOmit);
    const missingProfile = await getSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PAIR, sessionIdentityPairKey('tsk_pair_id_omitted'));
    expect(missingProfile.profile).toBeNull();
  });

  it('fails closed on pairIdentity persistence error/throw, prevents queued dependsOn clobber, refreshes before delayed/auto-pick/reassign delivery, and serializes concurrent replay', async () => {
    const baseSessions = [makeSession(BRAIN, 'brain', '/srv-a/repo'), ...ALL_EXECS.map((ex) => makeSession(ex, 'w1', '/srv-a/repo'))];
    const order: string[] = [];
    const sendSpy = vi.fn().mockImplementation(async (sessionName: string) => {
      order.push(`send:${sessionName}`);
    });
    setTaskPairDeliveryDepsForTests({ send: sendSpy });

    const applySpy = vi.fn().mockImplementation(async (sessionName: string, prompt: string | undefined) => {
      order.push(`apply:${sessionName}:${prompt ?? ''}`);
      return { applied: true, runtimeType: 'transport' as const };
    });
    setPairIdentityRefreshDepsForTests({ applyEffectiveIdentity: applySpy as never });

    // 1. Fail-closed on setIdentityProfile returning status !== 'ok' AND throwing; retry with same idempotencyKey works
    let failMode: 'status_error' | 'throw' | 'ok' = 'status_error';
    const conditionalSet = vi.fn(async (input: Parameters<typeof setSessionIdentityProfile>[0], opts?: Parameters<typeof setSessionIdentityProfile>[1]) => {
      if (failMode === 'status_error') {
        return { status: 'error' as const, reason: 'internal_error' as const, message: 'disk_full' };
      }
      if (failMode === 'throw') {
        throw new Error('sqlite busy');
      }
      return setSessionIdentityProfile(input, opts);
    });
    const failHandlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => baseSessions },
      setIdentityProfile: conditionalSet as never,
      applyEffectiveIdentity: applySpy as never,
    });

    const errStatus = await failHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_fail_id',
      idempotencyKey: 'idem_fail_id',
      title: 'Identity failure guard',
      brief: 'Should not create pair if identity write returns error',
      pairIdentity: 'Must persist cleanly',
      executor: EXEC,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(errStatus.status).toBe('error');
    expect(getTaskPairStore().getPair(PROJECT, 'tsk_fail_id')).toBeUndefined();
    expect(sendSpy).not.toHaveBeenCalled();

    failMode = 'throw';
    const errThrow = await failHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_fail_throw',
      idempotencyKey: 'idem_fail_throw',
      title: 'Identity throw guard',
      brief: 'Should not create pair if identity write throws',
      pairIdentity: 'Must not leak on throw',
      executor: EXEC,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(errThrow.status).toBe('error');
    expect(getTaskPairStore().getPair(PROJECT, 'tsk_fail_throw')).toBeUndefined();
    expect(sendSpy).not.toHaveBeenCalled();

    failMode = 'ok';
    const retryOk = await failHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_fail_id',
      idempotencyKey: 'idem_fail_id',
      title: 'Identity failure guard',
      brief: 'Retry succeeds after earlier fail-closed abort',
      pairIdentity: 'Must persist cleanly',
      executor: EXEC,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(retryOk.status).toBe('ok');
    expect(retryOk.idempotentReplay).toBe(false);

    // 2. Concurrent idempotent replay via Promise.all serializes setIdentityProfile to once
    let delayedCalls = 0;
    const delayedSet = vi.fn(async (input: Parameters<typeof setSessionIdentityProfile>[0], opts?: Parameters<typeof setSessionIdentityProfile>[1]) => {
      delayedCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return setSessionIdentityProfile(input, opts);
    });
    const concurrentHandlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: { listSessions: () => baseSessions },
      setIdentityProfile: delayedSet as never,
      applyEffectiveIdentity: applySpy as never,
    });
    const req = {
      taskId: 'tsk_concurrent_id',
      idempotencyKey: 'idem_concurrent_id',
      title: 'Concurrent create serialization',
      brief: 'Serialize concurrent identical pair_create calls',
      pairIdentity: 'Concurrent rule once only',
      executor: EXEC2,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    };
    const [r1, r2] = await Promise.all([
      concurrentHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE](req),
      concurrentHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE](req),
    ]);
    expect(r1.status).toBe('ok');
    expect(r2.status).toBe('ok');
    expect(delayedCalls).toBe(1);
    expect([r1.idempotentReplay, r2.idempotentReplay].sort()).toEqual([false, true]);

    // 3. Queued dependsOn downstream does NOT clobber upstream identity; delayed unblock refreshes before sending brief
    await concurrentHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
      taskId: 'tsk_fail_id',
      action: 'done',
      force: true,
    });
    const upstream = await concurrentHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_upstream_id',
      title: 'Upstream task',
      brief: 'Upstream task running on EXEC',
      pairIdentity: 'Upstream constraint ONLY',
      executor: EXEC,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(upstream).toMatchObject({ status: 'ok', state: 'working' });

    const appliesBeforeDownstream = applySpy.mock.calls.length;
    const downstream = await concurrentHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_downstream_id',
      dependsOn: ['tsk_upstream_id'],
      title: 'Downstream task',
      brief: 'Wait for upstream before taking EXEC',
      pairIdentity: 'Downstream constraint ONLY',
      executor: EXEC,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(downstream).toMatchObject({ status: 'ok', state: 'queued' });
    expect(applySpy.mock.calls.length).toBe(appliesBeforeDownstream);

    order.length = 0;
    await concurrentHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({
      taskId: 'tsk_upstream_id',
      action: 'done',
      force: true,
    });
    await taskPairAutomation.reconcileSuspensions();
    await taskPairAutomation.runQueue(PROJECT, BRAIN);

    const downstreamAfterUnblock = getTaskPairStore().getPair(PROJECT, 'tsk_downstream_id');
    expect(downstreamAfterUnblock?.state.status).toBe('working');
    const applyIdx = order.findIndex((entry) => entry.startsWith(`apply:${EXEC}:`) && entry.includes('Downstream constraint ONLY'));
    const sendIdx = order.findIndex((entry) => entry === `send:${EXEC}`);
    expect(applyIdx).toBeGreaterThanOrEqual(0);
    expect(sendIdx).toBeGreaterThan(applyIdx);

    // 4. Unsettled auto-picked auditor path + REASSIGN handoff path both refresh <pair> BEFORE sending brief/handoff
    await concurrentHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: 'tsk_concurrent_id', action: 'done', force: true });
    await concurrentHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: 'tsk_downstream_id', action: 'done', force: true });

    order.length = 0;
    const autoPicked = await concurrentHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_autopick_id',
      title: 'Auto-pick identity test',
      brief: '- [ ][ ] Verify auto-picked auditor gets pairIdentity before assignment brief',
      pairIdentity: 'Auto-picked constraint',
      executor: EXEC,
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(autoPicked.status).toBe('ok');
    const autoState = getTaskPairStore().getPair(PROJECT, 'tsk_autopick_id')?.state;
    expect(autoState?.auditor).toBeTruthy();
    const pickedAuditor = autoState!.auditor!;
    const auditorApplyIdx = order.findIndex((entry) => entry.startsWith(`apply:${pickedAuditor}:`) && entry.includes('Auto-picked constraint'));
    const auditorSendIdx = order.findIndex((entry) => entry === `send:${pickedAuditor}`);
    expect(auditorApplyIdx).toBeGreaterThanOrEqual(0);
    expect(auditorSendIdx).toBeGreaterThan(auditorApplyIdx);

    order.length = 0;
    const reassigned = await concurrentHandlers[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]({
      taskId: 'tsk_autopick_id',
      auditor: EXEC5,
    });
    expect(reassigned.status).toBe('ok');
    const reassignApplyIdx = order.findIndex((entry) => entry.startsWith(`apply:${EXEC5}:`) && entry.includes('Auto-picked constraint'));
    const reassignSendIdx = order.findIndex((entry) => entry === `send:${EXEC5}`);
    expect(reassignApplyIdx).toBeGreaterThanOrEqual(0);
    expect(reassignSendIdx).toBeGreaterThan(reassignApplyIdx);
  });

  it('skips canonical project topology write and PROJECT_REPORT on shared/contributed hosts while keeping collabPeers scan', async () => {
    const canonicalNs = { scope: 'user_private' as const, userId: 'user-1', projectId: CONTEXT_NS };
    const projectKey = sessionIdentityProjectKey({ contextNamespace: canonicalNs, project: PROJECT });
    const sentReports: Array<Record<string, unknown>> = [];
    setSessionIdentityReportSender((report) => {
      sentReports.push(report as unknown as Record<string, unknown>);
    });
    setDaemonCliControlEnabled(false, { sharedHost: true });

    const handlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: {
        listSessions: () => [
          { ...makeSession(BRAIN, 'brain', '/srv-a/repo'), contextNamespace: canonicalNs },
          ...ALL_EXECS.map((ex) => ({ ...makeSession(ex, 'w1', '/srv-a/repo'), contextNamespace: canonicalNs })),
        ],
      },
      collabDeps: {
        listTargets: vi.fn(async () => ({
          selfServer: { serverId: 'srv-a', serverName: 'shared-a', quotaSummary: makeQuotaSummary(50, 10) },
          servers: [{
            serverId: 'srv-b',
            serverName: 'peer-b',
            online: true,
            matchesProject: true,
            quotaSummary: makeQuotaSummary(10, 5),
            sessions: [{ name: `deck_${PROJECT}_brain`, role: 'brain', projectDir: '/srv-b/repo', matchesProject: true }],
          }],
        })),
      },
      applyEffectiveIdentity: vi.fn().mockResolvedValue({ applied: true }),
    });

    const result = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_shared_collab_no_sync',
      title: 'Shared host collab scan only',
      brief: 'Ensure pair_create does not write canonical project on shared host',
      executor: EXEC,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });

    expect(result.status).toBe('ok');
    expect((result.collabPeers as { peers: Array<{ serverId: string }> }).peers.map((p) => p.serverId)).toEqual(['srv-b']);
    expect(result.collabIdentitySync).toEqual({ synced: false, peersCount: 1, reason: 'shared_host' });
    await expect(getSessionIdentityProfile('project', projectKey)).resolves.toEqual({ status: 'ok', profile: null });
    expect(sentReports.filter((r) => r.type === SESSION_IDENTITY_WS.PROJECT_REPORT)).toEqual([]);
  });

  it('skips canonical project topology write during bound daemon startup before CLI_CONTROL_POLICY arrives, then unlocks once unshared is confirmed', async () => {
    const canonicalNs = { scope: 'user_private' as const, userId: 'user-1', projectId: CONTEXT_NS };
    const projectKey = sessionIdentityProjectKey({ contextNamespace: canonicalNs, project: PROJECT });
    upsertSession({ ...makeSession(BRAIN, 'brain', '/srv-a/repo'), contextNamespace: canonicalNs });
    writeFileSync(
      join(home, 'server.json'),
      JSON.stringify({ serverId: 'srv-a', token: 'tok-a', workerUrl: 'https://control.example.test' }),
      'utf8',
    );
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unavailable', { status: 503 })) as unknown as typeof fetch);

    const sentReports: Array<Record<string, unknown>> = [];
    setSessionIdentityReportSender((report) => {
      sentReports.push(report as unknown as Record<string, unknown>);
    });

    const handlers = createMemoryMcpToolHandlers(makeCaller('srv-a', '/srv-a/repo'), {
      sendDeps: {
        listSessions: () => [
          { ...makeSession(BRAIN, 'brain', '/srv-a/repo'), contextNamespace: canonicalNs },
          ...ALL_EXECS.map((ex) => ({ ...makeSession(ex, 'w1', '/srv-a/repo'), contextNamespace: canonicalNs })),
        ],
      },
      collabDeps: {
        listTargets: vi.fn(async () => ({
          selfServer: { serverId: 'srv-a', serverName: 'host-a', quotaSummary: makeQuotaSummary(50, 10) },
          servers: [{
            serverId: 'srv-b',
            serverName: 'peer-b',
            online: true,
            matchesProject: true,
            quotaSummary: makeQuotaSummary(10, 5),
            sessions: [{ name: `deck_${PROJECT}_brain`, role: 'brain', projectDir: '/srv-b/repo', matchesProject: true }],
          }],
        })),
      },
      applyEffectiveIdentity: vi.fn().mockResolvedValue({ applied: true }),
    });

    const startupRes = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_startup_unknown_policy',
      title: 'Startup unknown policy',
      brief: 'Verify pair_create does not write canonical project before policy confirms unshared',
      executor: EXEC,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(startupRes.status).toBe('ok');
    expect(startupRes.collabIdentitySync).toEqual({ synced: false, peersCount: 1, reason: 'shared_host_unconfirmed' });
    await expect(getSessionIdentityProfile('project', projectKey)).resolves.toEqual({ status: 'ok', profile: null });
    expect(sentReports.filter((r) => r.type === SESSION_IDENTITY_WS.PROJECT_REPORT)).toEqual([]);

    // Once CLI_CONTROL_POLICY confirms unshared, topology sync writes canonical project normally
    setDaemonCliControlEnabled(false, { sharedHost: false });
    const confirmedRes = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      taskId: 'tsk_confirmed_unshared_policy',
      title: 'Confirmed unshared policy',
      brief: 'Verify pair_create writes canonical project after sharedHost=false',
      executor: EXEC2,
      auditor: 'none',
      workspace: 'none',
      executionPoolHandled: true,
    });
    expect(confirmedRes.status).toBe('ok');
    expect(confirmedRes.collabIdentitySync).toEqual({ synced: true, changed: true, peersCount: 1 });
    await expect(getSessionIdentityProfile('project', projectKey)).resolves.toMatchObject({
      status: 'ok',
      profile: { content: expect.stringContaining('srv-b') },
    });
    expect(sentReports.some((r) => r.type === SESSION_IDENTITY_WS.PROJECT_REPORT)).toBe(true);
  });
});
