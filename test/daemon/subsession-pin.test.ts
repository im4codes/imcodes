import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContextNamespace } from '../../shared/context-types.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import {
  SESSION_PIN_ERROR,
  SUBSESSION_PIN_WIRE_MSG,
  isSubSessionPinned,
  normalizeSubSessionPinInput,
  patchTransportConfigPinned,
} from '../../shared/subsession-pin.js';
import {
  normalizeSessionSupervisionSnapshot,
  SUPERVISION_MODE,
} from '../../shared/supervision-config.js';
import { buildSupervisionExecutionCapabilityId } from '../../shared/supervision-execution-pool.js';
import { scanTaskPairMarkers } from '../../shared/task-pair.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import {
  acknowledgeSubSessionPinSync,
  flushPendingSubSessionPinSyncs,
  getPendingSubSessionPinSync,
  resetPendingSubSessionPinSyncsForTests,
  setSubSessionPinOnDaemon,
} from '../../src/daemon/subsession-pin.js';
import {
  describeLimitedProviderFamilies,
  isBrainIdenticalSession,
  isDefaultSecondarySession,
  listTaskPairCandidates,
  poolOfSession,
} from '../../src/daemon/task-pairs/pool.js';
import { switchMatchingPoolSubSessions } from '../../src/daemon/execution-pool-session-switch.js';
import {
  resolvePeerAuditCandidate,
  resolvePeerAuditCandidateList,
} from '../../src/daemon/peer-audit-candidates.js';
import {
  createPairSubSession,
  provisionSupervisionTarget,
} from '../../src/daemon/supervision-auto-provision.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { handleSubSessionTransportConfigUpdate } from '../../src/daemon/command-handler.js';
import { discardCreatedPairSessions } from '../../src/daemon/task-pairs/session-creation.js';
import { listSendTargets } from '../../src/daemon/send-tool.js';
import { getSession, listSessions, removeSession, upsertSession, type SessionRecord } from '../../src/store/session-store.js';
import { TaskPairService } from '../../src/daemon/task-pairs/service.js';
import { TaskPairStore, setTaskPairStoreForTests } from '../../src/daemon/task-pairs/store.js';

const PROJECT = 'pinproj';
const OTHER_PROJECT = 'pinother';
const BRAIN = `deck_${PROJECT}_brain`;
const WORKER_NO_PARENT = `deck_${PROJECT}_w1`;
const OTHER_BRAIN = `deck_${OTHER_PROJECT}_brain`;
const SUB_A = 'deck_sub_pina01';
const SUB_B = 'deck_sub_pinb02';
const SUB_PROC = 'deck_sub_pinproc';
const SUB_OTHER = 'deck_sub_pinoth';
const SUB_CLONE = 'deck_sub_pincln';

function makeSession(name: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name,
    projectName: PROJECT,
    role: name === BRAIN ? 'brain' : 'w1',
    agentType: 'claude-code-sdk',
    runtimeType: 'transport',
    projectDir: `/tmp/${PROJECT}`,
    state: 'idle',
    sessionInstanceId: `inst_${name}`,
    runtimeEpoch: `ep_${name}`,
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  } as SessionRecord;
}

function makeCaller(sessionName: string, projectName = PROJECT): McpRuntimeCaller {
  return {
    userId: 'u-pin',
    namespace: { scope: 'user_private', userId: 'u-pin', projectId: projectName } as ContextNamespace,
    sessionName,
    projectName,
    projectRoot: `/tmp/${projectName}`,
    serverId: 'srv-pin',
    transport: 'in_process',
  };
}

function makeConfiguredBrain(): SessionRecord {
  const primaryBase = {
    agentType: 'claude-code-sdk',
    providerFamily: 'anthropic',
    runtimeType: 'transport' as const,
    model: 'claude-sonnet-5',
    role: 'both' as const,
  };
  const economyBase = {
    agentType: 'claude-code-sdk',
    providerFamily: 'anthropic',
    runtimeType: 'transport' as const,
    model: 'claude-haiku-4-5',
    role: 'executor' as const,
  };
  const supervision = normalizeSessionSupervisionSnapshot({
    mode: SUPERVISION_MODE.SUPERVISED,
    executionPools: {
      state: 'configured',
      primaryDevelopmentPool: {
        configs: [{ ...primaryBase, capabilityId: buildSupervisionExecutionCapabilityId(primaryBase) }],
      },
      economyTaskPool: {
        configs: [{ ...economyBase, capabilityId: buildSupervisionExecutionCapabilityId(economyBase) }],
      },
    },
  });
  return makeSession(BRAIN, {
    role: 'brain',
    runtimeType: 'transport',
    activeModel: 'claude-opus-4-6',
    transportConfig: { supervision },
  });
}

describe('shared/subsession-pin helpers', () => {
  it('parses transportConfig, transport_config JSON string, and raw objects while preserving siblings', () => {
    expect(isSubSessionPinned({ transportConfig: { pinned: true, uiLocale: 'zh-CN' } })).toBe(true);
    expect(isSubSessionPinned({ transport_config: JSON.stringify({ pinned: true }) })).toBe(true);
    expect(isSubSessionPinned({ pinned: true })).toBe(true);
    expect(isSubSessionPinned({ transportConfig: { pinned: false } })).toBe(false);
    expect(isSubSessionPinned({ transportConfig: '{bad json' })).toBe(false);

    const pinned = patchTransportConfigPinned({ uiLocale: 'en', pinned: false }, true);
    expect(pinned).toEqual({ uiLocale: 'en', pinned: true });
    expect(patchTransportConfigPinned(pinned, false)).toEqual({ uiLocale: 'en' });
    expect(patchTransportConfigPinned({ pinned: true }, false)).toBeUndefined();
    expect(patchTransportConfigPinned({ pinned: true }, false, { emptyAsObject: true })).toEqual({});
    expect(normalizeSubSessionPinInput({ target: ` ${SUB_A} `, pinned: true })).toEqual({
      ok: true,
      value: { target: SUB_A, pinned: true },
    });
    expect(normalizeSubSessionPinInput({ pinned: 'yes' }).ok).toBe(false);
  });
});

describe('setSubSessionPinOnDaemon authorization, persistence & retry/ack sync', () => {
  afterEach(() => {
    resetPendingSubSessionPinSyncsForTests();
  });

  it('allows Brain and self sub-session, blocks non-Brain w1 worker without parentSession, clones, cross-project & main targets', async () => {
    const records = new Map<string, SessionRecord>([
      [BRAIN, makeSession(BRAIN, { role: 'brain' })],
      [WORKER_NO_PARENT, makeSession(WORKER_NO_PARENT, { role: 'w1' })],
      [SUB_A, makeSession(SUB_A, { parentSession: BRAIN, transportConfig: { uiLocale: 'zh-CN' } })],
      [SUB_B, makeSession(SUB_B, { parentSession: BRAIN })],
      [OTHER_BRAIN, makeSession(OTHER_BRAIN, { projectName: OTHER_PROJECT, role: 'brain' })],
      [SUB_OTHER, makeSession(SUB_OTHER, { projectName: OTHER_PROJECT, parentSession: OTHER_BRAIN })],
      [SUB_CLONE, makeSession(SUB_CLONE, {
        parentSession: BRAIN,
        executionCloneMetadata: { parentRunId: 'run-1' } as SessionRecord['executionCloneMetadata'],
      })],
    ]);
    const persisted: SessionRecord[] = [];
    const sent: Array<Record<string, unknown>> = [];
    const deps = {
      getSession: (name: string) => records.get(name),
      listSessions: () => [...records.values()],
      upsertSession: (rec: SessionRecord) => { records.set(rec.name, rec); },
      persistSession: (rec: SessionRecord) => { persisted.push(rec); },
      serverLink: { send: (frame: unknown) => { sent.push(frame as Record<string, unknown>); } } as never,
      getActivePairs: (name: string) => (name === SUB_A
        ? [{ taskId: 'tsk_open1', role: 'executor' as const, status: 'working' }]
        : []),
      now: () => 12345,
    };

    // P0-1: non-Brain worker without parentSession CANNOT pin/unpin other sub-sessions
    expect(await setSubSessionPinOnDaemon({ callerName: WORKER_NO_PARENT, target: SUB_A, pinned: true }, deps))
      .toMatchObject({ ok: false, error: SESSION_PIN_ERROR.SCOPE_FORBIDDEN });
    expect(persisted).toHaveLength(0);
    expect(sent).toHaveLength(0);

    // P0-1: execution clone caller rejected
    expect(await setSubSessionPinOnDaemon({ callerName: SUB_CLONE, target: SUB_CLONE, pinned: true }, deps))
      .toMatchObject({ ok: false, error: SESSION_PIN_ERROR.SCOPE_FORBIDDEN });

    // Pin by Brain succeeds, stays syncPending until matching echo
    const r1 = await setSubSessionPinOnDaemon({ callerName: BRAIN, target: SUB_A, pinned: true }, deps);
    expect(r1).toEqual({
      ok: true,
      target: SUB_A,
      pinned: true,
      changed: true,
      syncPending: true,
      activeOpenPairs: [{ taskId: 'tsk_open1', role: 'executor', status: 'working' }],
    });
    expect(records.get(SUB_A)?.transportConfig).toEqual({ uiLocale: 'zh-CN', pinned: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: SUBSESSION_PIN_WIRE_MSG.SYNC, id: 'pina01', sessionName: SUB_A, pinned: true });

    // P0-6: unconfirmed same-value retry re-sends SYNC with a fresh opId; stale opId ack must NOT clear latest pending!
    const firstOpId = String(sent[0]?.opId);
    const rRetry = await setSubSessionPinOnDaemon({ callerName: BRAIN, target: SUB_A, pinned: true }, deps);
    expect(rRetry).toMatchObject({ ok: true, changed: false, pinned: true, syncPending: true });
    expect(sent).toHaveLength(2);
    const secondOpId = String(sent[1]?.opId);
    expect(secondOpId).not.toBe(firstOpId);
    expect(acknowledgeSubSessionPinSync(SUB_A, firstOpId)).toBe(false);
    expect(getPendingSubSessionPinSync(SUB_A)?.opId).toBe(secondOpId);
    expect(acknowledgeSubSessionPinSync(SUB_A, secondOpId, records.get(SUB_A)?.sessionInstanceId)).toBe(true);
    expect(getPendingSubSessionPinSync(SUB_A)).toBeUndefined();

    const rIdem = await setSubSessionPinOnDaemon({ callerName: BRAIN, target: SUB_A, pinned: true }, deps);
    expect(rIdem).toEqual({
      ok: true,
      target: SUB_A,
      pinned: true,
      changed: false,
      activeOpenPairs: [{ taskId: 'tsk_open1', role: 'executor', status: 'working' }],
    });
    expect(sent).toHaveLength(2);

    // P0-6: 3-step rapid toggle (true -> false -> true) offline keeps latest opId/intent;
    // older true#1 or false#2 echoes never clear #3; reconnect replays only matching instanceId!
    const offlineDeps = { ...deps, serverLink: null };
    expect(await setSubSessionPinOnDaemon({ callerName: SUB_A, pinned: false }, offlineDeps))
      .toMatchObject({ ok: true, changed: true, pinned: false, syncPending: true });
    const falseOpId = getPendingSubSessionPinSync(SUB_A)?.opId;
    expect(await setSubSessionPinOnDaemon({ callerName: SUB_A, pinned: true }, offlineDeps))
      .toMatchObject({ ok: true, changed: true, pinned: true, syncPending: true });
    const latestOpId = getPendingSubSessionPinSync(SUB_A)?.opId;
    expect(latestOpId).not.toBe(falseOpId);
    expect(acknowledgeSubSessionPinSync(SUB_A, falseOpId)).toBe(false);
    expect(acknowledgeSubSessionPinSync(SUB_A, firstOpId)).toBe(false);
    expect(getPendingSubSessionPinSync(SUB_A)?.pinned).toBe(true);

    const replayed: Array<Record<string, unknown>> = [];
    expect(flushPendingSubSessionPinSyncs(
      { send: (f: unknown) => { replayed.push(f as Record<string, unknown>); } } as never,
      (name) => records.get(name),
    )).toBe(1);
    expect(replayed[0]).toMatchObject({ sessionName: SUB_A, pinned: true, opId: latestOpId });
    expect(acknowledgeSubSessionPinSync(SUB_A, latestOpId, records.get(SUB_A)?.sessionInstanceId)).toBe(true);

    // Mismatched instanceId on reconnect drops stale pending entry instead of replaying onto a replaced session
    expect(await setSubSessionPinOnDaemon({ callerName: SUB_A, pinned: false }, offlineDeps))
      .toMatchObject({ ok: true, syncPending: true });
    const droppedReplayed: unknown[] = [];
    expect(flushPendingSubSessionPinSyncs(
      { send: (f: unknown) => { droppedReplayed.push(f); } } as never,
      (name) => name === SUB_A ? { ...records.get(SUB_A)!, sessionInstanceId: 'replaced_inst' } : records.get(name),
    )).toBe(0);
    expect(droppedReplayed).toHaveLength(0);
    expect(getPendingSubSessionPinSync(SUB_A)).toBeUndefined();

    // Remaining auth negatives
    expect(await setSubSessionPinOnDaemon({ callerName: SUB_A, target: SUB_B, pinned: true }, deps))
      .toMatchObject({ ok: false, error: SESSION_PIN_ERROR.SCOPE_FORBIDDEN });
    expect(await setSubSessionPinOnDaemon({ callerName: BRAIN, target: SUB_OTHER, pinned: true }, deps))
      .toMatchObject({ ok: false, error: SESSION_PIN_ERROR.SCOPE_FORBIDDEN });
    expect(await setSubSessionPinOnDaemon({ callerName: BRAIN, target: BRAIN, pinned: true }, deps))
      .toMatchObject({ ok: false, error: SESSION_PIN_ERROR.NOT_SUBSESSION });
    expect(await setSubSessionPinOnDaemon({ callerName: BRAIN, target: 'deck_sub_missing', pinned: true }, deps))
      .toMatchObject({ ok: false, error: SESSION_PIN_ERROR.SESSION_NOT_FOUND });
  });
});

describe('pinned sub-sessions exclusion, replay safety, queued continuation & switch race', () => {
  const createdNames: string[] = [];

  afterEach(() => {
    resetPendingSubSessionPinSyncsForTests();
    setTaskPairStoreForTests(null);
    for (const name of createdNames.splice(0)) {
      removeSession(name);
    }
  });

  function seed(rec: SessionRecord) {
    upsertSession(rec);
    createdNames.push(rec.name);
    return rec;
  }

  it('P0-2: never stops or discards an already-pinned session on forceCreate, taskPairOnDemand, or createPairSubSession replay', async () => {
    const brain = makeConfiguredBrain();
    const baseBase = {
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport' as const,
      model: 'claude-sonnet-5',
      role: 'both' as const,
    };
    const config = { ...baseBase, capabilityId: buildSupervisionExecutionCapabilityId(baseBase) };
    const map = new Map<string, SessionRecord>([[BRAIN, brain]]);
    const stopSubSession = vi.fn(async (name: string) => { map.delete(name); return true; });
    const startSubSession = vi.fn(async (opts: { id: string; parentSession?: string; label?: string; requestedModel?: string; pairCreatedMetadata?: SessionRecord['pairCreatedMetadata'] }) => {
      const name = `deck_sub_${opts.id}`;
      map.set(name, makeSession(name, {
        parentSession: opts.parentSession ?? BRAIN,
        label: opts.label,
        activeModel: opts.requestedModel,
        pairCreatedMetadata: opts.pairCreatedMetadata,
      }));
    });
    const sharedDeps = {
      now: () => 10_000,
      listSessions: () => [...map.values()],
      getSession: (name: string) => map.get(name),
      startSubSession: startSubSession as never,
      stopSubSession,
      hasActiveSupervisionLease: async () => false,
      countActiveSupervisionAssignments: async () => 0,
      wait: async () => {},
      readyTimeoutMs: 0,
      cooldownMs: 0,
      idleReapMs: 1,
    };

    // forceCreate replay after pin
    const forceReq = {
      parentSessionName: BRAIN,
      pool: 'primary' as const,
      role: 'executor' as const,
      idempotencyKey: 'replay-force-1',
      forceCreate: true,
      requestedExecutionConfig: config,
      provenance: 'manual_explicit' as const,
    };
    const first = await provisionSupervisionTarget(forceReq as never, sharedDeps);
    expect(first.ok).toBe(true);
    const createdName = first.ok ? first.target.name : '';
    map.set(createdName, { ...map.get(createdName)!, transportConfig: { pinned: true } });
    const replayForce = await provisionSupervisionTarget(forceReq as never, sharedDeps);
    expect(replayForce).toMatchObject({ ok: false, reason: 'identity_collision' });
    expect(stopSubSession).not.toHaveBeenCalled();
    expect(map.has(createdName)).toBe(true);

    // taskPairOnDemand replay after pin
    const onDemandReq = {
      ...forceReq,
      idempotencyKey: 'replay-ondemand-1',
      forceCreate: false,
      taskPairOnDemand: true,
    };
    const firstDemand = await provisionSupervisionTarget(onDemandReq as never, sharedDeps);
    expect(firstDemand.ok).toBe(true);
    const demandName = firstDemand.ok ? firstDemand.target.name : '';
    map.set(demandName, { ...map.get(demandName)!, transportConfig: { pinned: true } });
    const replayDemand = await provisionSupervisionTarget(onDemandReq as never, sharedDeps);
    expect(replayDemand).toMatchObject({ ok: false, reason: 'identity_collision' });
    expect(stopSubSession).not.toHaveBeenCalled();
    expect(map.has(demandName)).toBe(true);

    // createPairSubSession replay after pin
    const pairReq = {
      parentSessionName: BRAIN,
      config,
      label: 'Pair Exec',
      idempotencyKey: 'replay-pair-1',
      metadata: {
        autoCreated: true as const,
        source: 'task_pair' as const,
        createdBy: BRAIN,
        pairTaskId: 'tsk_replay1',
        role: 'executor' as const,
        reason: 'default' as const,
        createdAt: 1,
      },
    };
    const firstPair = await createPairSubSession(pairReq as never, {
      ...sharedDeps,
      nonDaemonProcess: false,
      hasRuntime: () => true,
      announce: async () => 'announced',
    });
    expect(firstPair.ok).toBe(true);
    const pairName = firstPair.ok ? firstPair.target.name : '';
    map.set(pairName, { ...map.get(pairName)!, transportConfig: { pinned: true } });
    const replayPair = await createPairSubSession(pairReq as never, {
      ...sharedDeps,
      nonDaemonProcess: false,
      hasRuntime: () => true,
      announce: async () => 'announced',
    });
    expect(replayPair).toMatchObject({ ok: false, reason: 'identity_collision' });
    expect(stopSubSession).not.toHaveBeenCalled();
    expect(map.has(pairName)).toBe(true);

    // P0-A: createPairSubSession pinned mid-announce returns identity_collision without stopping
    const midAnnounceReq = {
      ...pairReq,
      idempotencyKey: 'replay-pair-mid-announce',
      metadata: { ...pairReq.metadata, pairTaskId: 'tsk_mid_ann' },
    };
    const midAnnounce = await createPairSubSession(midAnnounceReq as never, {
      ...sharedDeps,
      nonDaemonProcess: false,
      hasRuntime: () => true,
      announce: async (name) => {
        map.set(name, { ...map.get(name)!, transportConfig: { pinned: true } });
        return 'announced';
      },
    });
    expect(midAnnounce).toMatchObject({ ok: false, reason: 'identity_collision' });
    expect(stopSubSession).not.toHaveBeenCalled();

    // P0-A (causal): explicit maxSpawned=2 with two un-reusable auto children forces
    // reapOneIdleAutomaticChild to run and check hasActiveSupervisionLease(idleChild).
    // Pinning idleChild mid-lease-check MUST prevent stopSubSession and yield max_spawned.
    const primaryBase = {
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport' as const,
      model: 'claude-sonnet-5',
      role: 'both' as const,
    };
    const reapBrain = makeSession(BRAIN, {
      role: 'brain',
      runtimeType: 'transport',
      activeModel: 'claude-opus-4-6',
      transportConfig: {
        supervision: normalizeSessionSupervisionSnapshot({
          mode: SUPERVISION_MODE.SUPERVISED,
          executionPools: {
            state: 'configured',
            primaryDevelopmentPool: {
              configs: [{ ...primaryBase, capabilityId: buildSupervisionExecutionCapabilityId(primaryBase) }],
              controls: { maxSpawned: 2, maxConcurrency: 5, cooldownMs: 0, readyTimeoutMs: 0, idleReapMs: 1 },
            },
          },
        }),
      },
    });
    const leasedChild = makeSession('deck_sub_sup_auto_leased', {
      parentSession: BRAIN,
      activeModel: 'claude-haiku-4-5',
      updatedAt: 1,
    });
    const idleChild = makeSession('deck_sub_sup_auto_stale', {
      parentSession: BRAIN,
      activeModel: 'claude-haiku-4-5',
      updatedAt: 1,
    });
    const reapMap = new Map<string, SessionRecord>([
      [BRAIN, reapBrain],
      [leasedChild.name, leasedChild],
      [idleChild.name, idleChild],
    ]);
    const leaseChecked: string[] = [];
    const reapStop = vi.fn(async (name: string) => { reapMap.delete(name); return true; });
    const reapRes = await provisionSupervisionTarget({
      parentSessionName: BRAIN,
      pool: 'primary' as const,
      role: 'executor' as const,
      idempotencyKey: 'reap-race-key',
      requestedExecutionConfig: config,
      provenance: 'manual_explicit' as const,
    } as never, {
      ...sharedDeps,
      listSessions: () => [...reapMap.values()],
      getSession: (name: string) => reapMap.get(name),
      stopSubSession: reapStop,
      hasActiveSupervisionLease: async (name: string) => {
        leaseChecked.push(name);
        if (name === leasedChild.name) return true;
        if (name === idleChild.name) {
          reapMap.set(idleChild.name, { ...reapMap.get(idleChild.name)!, transportConfig: { pinned: true } });
          return false;
        }
        return false;
      },
    });
    expect(leaseChecked).toContain(idleChild.name);
    expect(isSubSessionPinned(reapMap.get(idleChild.name))).toBe(true);
    expect(reapStop).not.toHaveBeenCalledWith(idleChild.name);
    expect(reapMap.has(idleChild.name)).toBe(true);
    expect(reapRes).toMatchObject({ ok: false, reason: 'max_spawned' });

    // P0-A: discardCreatedPairSessions skips pinned session
    const pinnedDiscardName = 'deck_sub_discardpin';
    upsertSession(makeSession(pinnedDiscardName, { parentSession: BRAIN, transportConfig: { pinned: true } }));
    createdNames.push(pinnedDiscardName);
    const batchStop = vi.fn(async () => true);
    await discardCreatedPairSessions([{ session: pinnedDiscardName } as never], { stopSession: batchStop });
    expect(batchStop).not.toHaveBeenCalled();
  });

  it('P0-3 & P0-4 + full pool exclusion: allows continuing bound queued role, blocks new pinned binding, and re-checks pin before each batch switch', async () => {
    const store = new TaskPairStore(':memory:');
    setTaskPairStoreForTests(store);

    const brain = seed(makeConfiguredBrain());
    const pinnedSub = seed(makeSession(SUB_A, {
      parentSession: BRAIN,
      activeModel: 'claude-sonnet-5',
      transportConfig: { pinned: true },
    }));
    const freeSub = seed(makeSession(SUB_B, {
      parentSession: BRAIN,
      activeModel: 'claude-sonnet-5',
    }));
    const pinnedProc = seed(makeSession(SUB_PROC, {
      parentSession: BRAIN,
      agentType: 'claude-code',
      runtimeType: 'process',
      activeModel: 'claude-sonnet-5',
      transportConfig: { pinned: true },
    }));

    const deps = {
      getSession,
      listSessions,
      isBusy: () => false,
      hasActiveLease: () => false,
      hasPendingMessages: () => false,
      hasBoundRuntime: () => true,
      hasOpenPair: () => false,
    };

    expect(poolOfSession(BRAIN, SUB_A, deps)).toBeUndefined();
    expect(poolOfSession(BRAIN, SUB_B, deps)).toBe('primary');
    expect(isDefaultSecondarySession(brain, pinnedSub)).toBe(false);
    expect(isDefaultSecondarySession(brain, freeSub)).toBe(true);
    expect(isBrainIdenticalSession(brain, makeSession(SUB_A, {
      parentSession: BRAIN,
      activeModel: 'claude-opus-4-6',
      transportConfig: { pinned: true },
    }))).toBe(false);

    expect(listTaskPairCandidates({ brain: BRAIN, pool: 'primary', role: 'executor', exclude: new Set() }, deps).map((c) => c.name)).toEqual([SUB_B]);
    expect(listTaskPairCandidates({ brain: BRAIN, pool: 'primary', role: 'executor', requestedModel: 'claude-sonnet-5', exclude: new Set() }, deps).map((c) => c.name)).toEqual([SUB_B]);
    expect(describeLimitedProviderFamilies({ brain: BRAIN, pool: 'primary', role: 'executor', exclude: new Set() }, deps)?.families.some((r) => r.providerFamily === 'anthropic')).toBeFalsy();

    expect(resolvePeerAuditCandidate({ auditedSessionName: freeSub.name, targetSessionName: SUB_A, allSessions: [brain, pinnedSub, freeSub] }))
      .toMatchObject({ ok: true, candidate: { eligible: false } });
    const auditList = resolvePeerAuditCandidateList({ auditedSessionName: brain.name, allSessions: [brain, pinnedSub, freeSub, pinnedProc] });
    expect(auditList.ok && auditList.list.candidates.map((c) => c.name)).toEqual([SUB_B]);

    // P0-4: suspend while switching freeSub, pin SUB_C mid-flight, assert SUB_C is skipped!
    const subC = seed(makeSession('deck_sub_pinc03', {
      parentSession: BRAIN,
      activeModel: 'claude-sonnet-5',
    }));
    const beforeBase = { agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport' as const, model: 'claude-sonnet-5', role: 'both' as const };
    const afterBase = { agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport' as const, model: 'claude-opus-4-6', role: 'both' as const };
    const switchedNames: string[] = [];
    const switchResults = await switchMatchingPoolSubSessions({
      brainSessionName: BRAIN,
      matchedEntries: [{
        pool: 'primary',
        before: { ...beforeBase, capabilityId: buildSupervisionExecutionCapabilityId(beforeBase) },
        after: { ...afterBase, capabilityId: buildSupervisionExecutionCapabilityId(afterBase) },
        ruleIndex: 0,
      }],
      listSessionsFn: listSessions,
      getSessionFn: getSession,
      isSessionBusyFn: () => false,
      switchSessionModelFn: async (name) => {
        switchedNames.push(name);
        if (name === SUB_B) {
          upsertSession({ ...subC, transportConfig: { pinned: true } });
        }
        return { ok: true as const, applied: 'live' as const, sessionName: name, model: 'claude-opus-4-6' };
      },
    });
    expect(switchedNames).toEqual([SUB_B]);
    expect(switchResults.find((r) => r.sessionName === SUB_A)).toBeUndefined();
    expect(switchResults.find((r) => r.sessionName === subC.name)).toMatchObject({ status: 'skipped', reason: 'session_pinned' });

    // send_list_targets
    const allTargets = listSendTargets(makeCaller(BRAIN), {}, { listSessions, getSession, isDispatchEnabled: () => true } as never);
    const pinnedTarget = allTargets.status === 'ok' ? allTargets.items.find((t) => t.sessionName === SUB_A) : undefined;
    expect(pinnedTarget?.pinned).toBe(true);
    expect(pinnedTarget?.eligiblePools ?? []).toEqual([]);
    expect(pinnedTarget?.defaultExecution).toBeFalsy();
    const poolFiltered = listSendTargets(makeCaller(BRAIN), { executionPool: 'primary' }, { listSessions, getSession, isDispatchEnabled: () => true } as never);
    expect(poolFiltered.status === 'ok' && poolFiltered.items.map((t) => t.sessionName)).not.toContain(SUB_A);

    // P0-3: QUEUE freeSub -> pin freeSub -> scheduler DISPATCH keeps bound executor and transitions to working!
    // Swapping the pinned session into the OTHER role or a NEW pair is still rejected.
    const svc = new TaskPairService();
    const [qMarker] = scanTaskPairMarkers(`<!-- IMCODES_TASK QUEUE tsk_qpin1 executor=${SUB_B} auditor=none -->`).markers;
    const queued = svc.applyMarker({ project: PROJECT, writer: BRAIN, marker: qMarker!, source: 'reply', eventId: 'evt-qpin-1' });
    expect(queued.pair?.status).toBe('queued');
    upsertSession({ ...freeSub, transportConfig: { pinned: true } });
    const [dMarker] = scanTaskPairMarkers(`<!-- IMCODES_TASK DISPATCH tsk_qpin1 executor=${SUB_B} auditor=none -->`).markers;
    const dispatched = svc.applyMarker({ project: PROJECT, writer: 'daemon', marker: dMarker!, source: 'queue', eventId: 'evt-qpin-2' });
    expect(dispatched.pair?.status).toBe('working');
    const [badSwap] = scanTaskPairMarkers(`<!-- IMCODES_TASK REASSIGN tsk_qpin1 executor=${SUB_B} auditor=${SUB_B} -->`).markers;
    const rejectedSwap = svc.applyMarker({ project: PROJECT, writer: BRAIN, marker: badSwap!, source: 'reply', eventId: 'evt-qpin-3' });
    expect(rejectedSwap).toMatchObject({ effect: 'recorded', unusual: true });
    expect(rejectedSwap.intents[0]).toMatchObject({ kind: 'policy_notice', to: BRAIN });

    // MCP pair_create still rejects explicit pinned executor; session_pin surfaces syncPending
    const handlers = createMemoryMcpToolHandlers(makeCaller(BRAIN), {
      setSubSessionPin: async (req) => ({ ok: true as const, target: req.target ?? SUB_A, pinned: req.pinned, changed: true, syncPending: true }),
    });
    expect(await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_PIN]({ target: SUB_A, pinned: true }))
      .toMatchObject({ status: 'ok', target: SUB_A, pinned: true, changed: true, syncPending: true });
    const createRes = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Pinned executor test',
      brief: 'Verify pinned executor rejected',
      executor: SUB_A,
      auditor: 'none',
    });
    expect(createRes).toMatchObject({ status: 'error' });
    expect(JSON.stringify(createRes)).toContain('pinned');
  });

  it('P0-2 (command-handler): explicit Web PATCH supersedes pending MCP, replaced instance drops stale pending, out-of-order echoes preserve latest pin, and missing incognito sends fail ack', async () => {
    const chSub = 'deck_sub_chpin01';
    const sentFrames: Array<Record<string, unknown>> = [];
    const fakeLink = { send: (frame: unknown) => { sentFrames.push(frame as Record<string, unknown>); } };

    // 1. MCP pin=true (DB write fails, pending kept) -> Web explicit PATCH pinned:false supersedes pending
    const brain = seed(makeSession(BRAIN, { role: 'brain' }));
    seed(makeSession(chSub, { parentSession: BRAIN, sessionInstanceId: 'inst_v1', transportConfigVersion: 10 }));
    await setSubSessionPinOnDaemon({ callerName: brain.name, target: chSub, pinned: true }, { serverLink: null });
    expect(getPendingSubSessionPinSync(chSub)?.pinned).toBe(true);

    await handleSubSessionTransportConfigUpdate({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: chSub,
      transportConfig: { uiLocale: 'ja' },
      pinExplicit: true,
      configVersion: 11,
    }, fakeLink as never);
    expect(getPendingSubSessionPinSync(chSub)).toBeUndefined();
    expect(isSubSessionPinned(getSession(chSub))).toBe(false);
    expect(getSession(chSub)?.transportConfig).toEqual({ uiLocale: 'ja' });
    expect(flushPendingSubSessionPinSyncs(fakeLink as never)).toBe(0);

    // 2. Replaced instance drops old instance pending AND drops late echo carrying old pinInstanceId completely
    const instV1 = getSession(chSub)!.sessionInstanceId!;
    await setSubSessionPinOnDaemon({ callerName: BRAIN, target: chSub, pinned: true }, { serverLink: null });
    const opV1 = getPendingSubSessionPinSync(chSub)?.opId;
    expect(getPendingSubSessionPinSync(chSub)?.instanceId).toBe(instV1);
    removeSession(chSub);
    upsertSession(makeSession(chSub, { parentSession: BRAIN, transportConfig: undefined, transportConfigVersion: 11 }));
    const instV2 = getSession(chSub)!.sessionInstanceId!;
    expect(instV2).not.toBe(instV1);
    // Late v1 echo WITH pinInstanceId=instV1 arriving on v2 (even with higher configVersion and pinned:true)
    // must be dropped ENTIRELY, leaving v2's config, version, and v2's own pending pin untouched.
    await handleSubSessionTransportConfigUpdate({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: chSub,
      transportConfig: { uiLocale: 'fr', pinned: true },
      pinOpId: opV1,
      pinInstanceId: instV1,
      configVersion: 99,
    }, fakeLink as never);
    expect(getPendingSubSessionPinSync(chSub)).toBeUndefined();
    expect(isSubSessionPinned(getSession(chSub))).toBe(false);
    expect(getSession(chSub)?.transportConfig).toBeUndefined();
    expect(getSession(chSub)?.transportConfigVersion).toBe(11);
    // Even when v2 has its OWN pending pin, a late v1 pinInstanceId echo leaves v2 pending & state intact.
    await setSubSessionPinOnDaemon({ callerName: BRAIN, target: chSub, pinned: true }, { serverLink: null });
    const opV2 = getPendingSubSessionPinSync(chSub)?.opId;
    expect(getPendingSubSessionPinSync(chSub)?.instanceId).toBe(instV2);
    await handleSubSessionTransportConfigUpdate({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: chSub,
      transportConfig: { uiLocale: 'fr', pinned: false },
      pinOpId: opV1,
      pinInstanceId: instV1,
      configVersion: 100,
    }, fakeLink as never);
    expect(getPendingSubSessionPinSync(chSub)?.opId).toBe(opV2);
    expect(isSubSessionPinned(getSession(chSub))).toBe(true);
    expect(getSession(chSub)?.transportConfigVersion).toBe(11);
    // Ordinary v2 config frame (no pinInstanceId) still applies cleanly.
    await handleSubSessionTransportConfigUpdate({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: chSub,
      transportConfig: { uiLocale: 'ko' },
      configVersion: 12,
    }, fakeLink as never);
    expect(getPendingSubSessionPinSync(chSub)?.opId).toBe(opV2);
    expect(getSession(chSub)?.transportConfig).toEqual({ uiLocale: 'ko', pinned: true });
    // Clear v2 pending with explicit Web PATCH before step 3.
    await handleSubSessionTransportConfigUpdate({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: chSub,
      transportConfig: { uiLocale: 'ko' },
      pinExplicit: true,
      configVersion: 12,
    }, fakeLink as never);
    expect(getPendingSubSessionPinSync(chSub)).toBeUndefined();

    // 3. 3-step rapid toggle (true#1 -> false#2 -> true#3) with out-of-order echoes: op1 & op2 preserve true#3
    await setSubSessionPinOnDaemon({ callerName: BRAIN, target: chSub, pinned: true }, { serverLink: null });
    const op1 = getPendingSubSessionPinSync(chSub)?.opId;
    await setSubSessionPinOnDaemon({ callerName: BRAIN, target: chSub, pinned: false }, { serverLink: null });
    const op2 = getPendingSubSessionPinSync(chSub)?.opId;
    await setSubSessionPinOnDaemon({ callerName: BRAIN, target: chSub, pinned: true }, { serverLink: null });
    const op3 = getPendingSubSessionPinSync(chSub)?.opId;
    await handleSubSessionTransportConfigUpdate({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: chSub,
      transportConfig: { uiLocale: 'es', pinned: false },
      pinOpId: op2,
      configVersion: 13,
    }, fakeLink as never);
    expect(getPendingSubSessionPinSync(chSub)?.opId).toBe(op3);
    expect(isSubSessionPinned(getSession(chSub))).toBe(true);
    expect(getSession(chSub)?.transportConfig).toEqual({ uiLocale: 'es', pinned: true });
    await handleSubSessionTransportConfigUpdate({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: chSub,
      transportConfig: { uiLocale: 'es', pinned: true },
      pinOpId: op1,
      configVersion: 14,
    }, fakeLink as never);
    expect(getPendingSubSessionPinSync(chSub)?.opId).toBe(op3);
    await handleSubSessionTransportConfigUpdate({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: chSub,
      transportConfig: { uiLocale: 'fr', pinned: true },
      pinOpId: op3,
      configVersion: 15,
    }, fakeLink as never);
    expect(getPendingSubSessionPinSync(chSub)).toBeUndefined();
    expect(getSession(chSub)?.transportConfig).toEqual({ uiLocale: 'fr', pinned: true });

    // 4. Missing daemon record on incognito pinOpId emits negative subsession.pin_ack
    sentFrames.length = 0;
    await handleSubSessionTransportConfigUpdate({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: 'deck_sub_goneinc',
      transportConfig: { pinned: true },
      incognito: true,
      pinOpId: 'inc_missing_1',
    }, fakeLink as never);
    expect(sentFrames).toContainEqual({
      type: SUBSESSION_PIN_WIRE_MSG.ACK,
      id: 'goneinc',
      sessionName: 'deck_sub_goneinc',
      pinOpId: 'inc_missing_1',
      ok: false,
      error: 'session_not_found',
    });

    // 5. Incognito explicit Web unpin (`pinExplicit: true`) supersedes pending MCP pin=true,
    // emits ack with pinned=false, and reconnect flushes 0 stale frames (no resurrection).
    const incSub = 'deck_sub_incxp01';
    seed(makeSession(incSub, { parentSession: BRAIN, incognito: true, transportConfig: undefined }));
    await setSubSessionPinOnDaemon({ callerName: BRAIN, target: incSub, pinned: true }, { serverLink: null });
    expect(getPendingSubSessionPinSync(incSub)?.pinned).toBe(true);
    sentFrames.length = 0;
    await handleSubSessionTransportConfigUpdate({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: incSub,
      transportConfig: null,
      incognito: true,
      pinExplicit: true,
      pinOpId: 'srv_pin_inc_unpin_1',
    }, fakeLink as never);
    expect(getPendingSubSessionPinSync(incSub)).toBeUndefined();
    expect(isSubSessionPinned(getSession(incSub))).toBe(false);
    expect(sentFrames).toContainEqual({
      type: SUBSESSION_PIN_WIRE_MSG.ACK,
      id: 'incxp01',
      sessionName: incSub,
      pinOpId: 'srv_pin_inc_unpin_1',
      ok: true,
      pinned: false,
      transportConfig: null,
    });
    expect(flushPendingSubSessionPinSyncs(fakeLink as never)).toBe(0);
    createdNames.push(chSub, incSub);
  });
});
