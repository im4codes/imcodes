import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyCompletedQuickSwitchesSince,
  applyCompletedQuickSwitchToPools,
  buildExecutionPoolQuickSwitchScopeKey,
  buildQuickSwitchTaskKey,
  enqueueScopedDefaultsSave,
  findInFlightQuickSwitch,
  getExecutionPoolQuickSwitchSnapshot,
  projectInFlightQuickSwitchesOntoPools,
  registerPendingConcurrentSave,
  resetExecutionPoolQuickSwitchStoreForTests,
  startExecutionPoolQuickSwitch,
  updateInFlightQuickSwitchScope,
} from '../src/execution-pool-quick-switch-store.js';
import { applyExecutionPoolModelSwitches, validateExecutionPoolBatchSwitchRequest } from '@shared/execution-pool-mcp.js';
import {
  buildSupervisionExecutionCapabilityId,
  type SupervisionExecutionConfig,
  type SupervisionExecutionPoolsConfig,
} from '@shared/supervision-execution-pool.js';

const switchExecutionPoolModelsMock = vi.fn();

vi.mock('../src/api.js', () => ({
  switchExecutionPoolModels: (...args: unknown[]) => switchExecutionPoolModelsMock(...args),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeConfigA(model = 'claude-sonnet-4-5', role?: 'executor' | 'auditor'): SupervisionExecutionConfig {
  const base = {
    agentType: 'claude-code-sdk' as const,
    providerFamily: 'anthropic',
    runtimeType: 'transport' as const,
    model,
    ...(role ? { role } : {}),
  };
  return { ...base, capabilityId: buildSupervisionExecutionCapabilityId(base) };
}

function makeConfigB(model = 'gpt-5.6', role?: 'executor' | 'auditor'): SupervisionExecutionConfig {
  const base = {
    agentType: 'codex-sdk' as const,
    providerFamily: 'openai',
    runtimeType: 'transport' as const,
    model,
    ...(role ? { role } : {}),
  };
  return { ...base, capabilityId: buildSupervisionExecutionCapabilityId(base) };
}

function makePools(): SupervisionExecutionPoolsConfig {
  return {
    state: 'configured',
    primaryDevelopmentPool: {
      configs: [
        makeConfigA('claude-sonnet-4-5', 'executor'),
        makeConfigB('gpt-5.6', 'auditor'),
      ],
    },
    economyTaskPool: { configs: [] },
  };
}

const okResult = (overrides: Record<string, unknown> = {}) => ({
  ok: true as const,
  dryRun: false as const,
  configUpdated: true,
  changed: true,
  updatedEntries: [],
  unchangedEntries: [],
  matchedEntries: [],
  sessionResults: [],
  ...overrides,
});

afterEach(() => {
  resetExecutionPoolQuickSwitchStoreForTests();
  switchExecutionPoolModelsMock.mockReset();
});

describe('execution-pool-quick-switch-store', () => {
  it('blocks duplicate unchecked cross-pool and target-ID switches while keeping checked dual-pool same-ID tasks independent', async () => {
    const dPrimary = deferred<ReturnType<typeof okResult>>();
    const dEconomy = deferred<ReturnType<typeof okResult>>();
    switchExecutionPoolModelsMock
      .mockReturnValueOnce(dPrimary.promise)
      .mockReturnValueOnce(dEconomy.promise);

    const cfgA = makeConfigA('claude-sonnet-4-5');
    const cfgATarget = makeConfigA('claude-opus-4-6');
    const scopeKey = buildExecutionPoolQuickSwitchScopeKey('srv-dual', 'deck_proj_brain');

    // Same capabilityId CHECKED in BOTH primary AND economy must run under distinct taskKeys!
    const rPrimary = startExecutionPoolQuickSwitch({
      serverId: 'srv-dual',
      sessionName: 'deck_proj_brain',
      pool: 'primary',
      config: cfgA,
      toModel: 'claude-opus-4-6',
      isChecked: true,
      sessionNames: ['deck_sub_a'],
      scope: 'device',
    });
    const rEconomy = startExecutionPoolQuickSwitch({
      serverId: 'srv-dual',
      sessionName: 'deck_proj_brain',
      pool: 'economy',
      config: cfgA,
      toModel: 'claude-haiku-4-5',
      isChecked: true,
      sessionNames: ['deck_sub_a'],
      scope: 'device',
    });
    expect(rPrimary.started).toBe(true);
    expect(rEconomy.started).toBe(true);
    expect(rPrimary.taskKey).not.toBe(rEconomy.taskKey);

    const bothKey = getExecutionPoolQuickSwitchSnapshot(scopeKey).inFlightByKey;
    expect(Object.keys(bothKey)).toHaveLength(2);
    expect(bothKey[buildQuickSwitchTaskKey('primary', cfgA.capabilityId, true)]?.toModel).toBe('claude-opus-4-6');
    expect(bothKey[buildQuickSwitchTaskKey('economy', cfgA.capabilityId, true)]?.toModel).toBe('claude-haiku-4-5');

    // Target ID matching is pool-scoped for checked tasks and ignores unrelated disjoint sessions.
    expect(findInFlightQuickSwitch(bothKey, {
      pool: 'primary',
      capabilityId: cfgATarget.capabilityId,
      isChecked: true,
      sessionNames: ['deck_sub_a'],
    })?.taskKey).toBe(rPrimary.taskKey);
    expect(findInFlightQuickSwitch(bothKey, {
      pool: 'primary',
      capabilityId: cfgATarget.capabilityId,
      isChecked: true,
      sessionNames: ['deck_sub_unrelated'],
    })).toBeNull();

    // Primary finishes -> ONLY primary taskKey is deleted; economy stays in-flight!
    dPrimary.resolve(okResult());
    await rPrimary.promise;
    const afterPrimary = getExecutionPoolQuickSwitchSnapshot(scopeKey);
    expect(afterPrimary.inFlightByKey[rPrimary.taskKey!]).toBeUndefined();
    expect(afterPrimary.inFlightByKey[rEconomy.taskKey!]).toBeDefined();
    expect(afterPrimary.completedEvents).toHaveLength(1);

    dEconomy.resolve(okResult());
    await rEconomy.promise;
    expect(Object.keys(getExecutionPoolQuickSwitchSnapshot(scopeKey).inFlightByKey)).toHaveLength(0);

    // Unchecked card across both pools still shares one key and blocks duplicate concurrent switch!
    const dUnchecked = deferred<ReturnType<typeof okResult>>();
    switchExecutionPoolModelsMock.mockReturnValueOnce(dUnchecked.promise);
    const rU1 = startExecutionPoolQuickSwitch({
      serverId: 'srv-dual',
      sessionName: 'deck_proj_brain',
      pool: 'primary',
      config: cfgA,
      toModel: 'claude-opus-4-6',
      isChecked: false,
      sessionNames: ['deck_sub_u'],
      scope: 'device',
    });
    expect(rU1.started).toBe(true);
    expect(startExecutionPoolQuickSwitch({
      serverId: 'srv-dual',
      sessionName: 'deck_proj_brain',
      pool: 'economy',
      config: cfgA,
      toModel: 'claude-haiku-4-5',
      isChecked: false,
      sessionNames: ['deck_sub_u'],
      scope: 'device',
    })).toEqual({ started: false, reason: 'already_switching' });
    dUnchecked.resolve(okResult());
    await rU1.promise;
  });

  it('waits for pending concurrent PUT: runs normal POST on PUT failure/downgrade, skips invalid sessionsOnly on configured-only card, and runs valid sessionsOnly when live sessions exist', async () => {
    const pools = makePools();
    const cfgA = pools.primaryDevelopmentPool.configs[0]!;
    const cfgB = pools.primaryDevelopmentPool.configs[1]!;

    // 1. projectInFlightQuickSwitchesOntoPools excludes unmatched rules and self taskKey.
    const unmatchedKey = buildQuickSwitchTaskKey('economy', makeConfigA('claude-haiku-4-5').capabilityId, true);
    const selfKey = buildQuickSwitchTaskKey('primary', cfgA.capabilityId, true);
    const bKey = buildQuickSwitchTaskKey('primary', cfgB.capabilityId, true);
    const projected = projectInFlightQuickSwitchesOntoPools(
      pools,
      {
        [selfKey]: {
          taskKey: selfKey, pool: 'primary', capabilityId: cfgA.capabilityId,
          targetCapabilityId: makeConfigA('claude-opus-4-6').capabilityId,
          agentType: cfgA.agentType, providerFamily: cfgA.providerFamily, runtimeType: cfgA.runtimeType,
          fromModel: cfgA.model, toModel: 'claude-opus-4-6', isChecked: true, scope: 'device',
          phase: 'saving_draft', committedByConcurrentSaveScope: null, startedAt: 1,
        },
        [bKey]: {
          taskKey: bKey, pool: 'primary', capabilityId: cfgB.capabilityId,
          targetCapabilityId: makeConfigB('gpt-5.7').capabilityId,
          agentType: cfgB.agentType, providerFamily: cfgB.providerFamily, runtimeType: cfgB.runtimeType,
          fromModel: cfgB.model, toModel: 'gpt-5.7', isChecked: true, scope: 'device',
          phase: 'switching', committedByConcurrentSaveScope: null, startedAt: 2,
        },
        [unmatchedKey]: {
          taskKey: unmatchedKey, pool: 'economy', capabilityId: makeConfigA('claude-haiku-4-5').capabilityId,
          targetCapabilityId: makeConfigA('claude-opus-4-6').capabilityId,
          agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport',
          fromModel: 'claude-haiku-4-5', toModel: 'claude-opus-4-6', isChecked: true, scope: 'device',
          phase: 'switching', committedByConcurrentSaveScope: null, startedAt: 3,
        },
      },
      'device',
      { excludeTaskKey: selfKey },
    );
    // Only matched sibling B is returned — never self, never unmatched economy entry!
    expect(projected.projectedTaskKeys).toEqual([bKey]);
    expect(projected.nextPools.primaryDevelopmentPool.configs[0]!.model).toBe('claude-sonnet-4-5');
    expect(projected.nextPools.primaryDevelopmentPool.configs[1]!.model).toBe('gpt-5.7');

    // 2. Pending concurrent PUT fails -> Card A waits, then runs NORMAL config POST (not sessionsOnly)!
    const scopeFail = buildExecutionPoolQuickSwitchScopeKey('srv-put-fail', 'brain');
    switchExecutionPoolModelsMock.mockResolvedValueOnce(okResult());
    const rFail = startExecutionPoolQuickSwitch({
      serverId: 'srv-put-fail',
      sessionName: 'brain',
      pool: 'primary',
      config: cfgA,
      toModel: 'claude-opus-4-6',
      isChecked: true,
      sessionNames: ['deck_sub_a'],
      scope: 'device',
      saveDraft: async () => ({ effectiveScope: 'device' }),
    });
    const pendingFail = registerPendingConcurrentSave(scopeFail, [rFail.taskKey!]);
    await Promise.resolve();
    expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(0); // still waiting on PUT!
    pendingFail.resolveAborted();
    await rFail.promise;
    expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1);
    expect(switchExecutionPoolModelsMock.mock.calls[0]?.[2]).not.toHaveProperty('sessionsOnly');

    // 3. Pending concurrent PUT downgrades account -> device -> account Card A runs NORMAL account POST!
    const scopeDown = buildExecutionPoolQuickSwitchScopeKey('srv-put-down', 'brain');
    switchExecutionPoolModelsMock.mockResolvedValueOnce(okResult());
    const rDown = startExecutionPoolQuickSwitch({
      serverId: 'srv-put-down',
      sessionName: 'brain',
      pool: 'primary',
      config: cfgA,
      toModel: 'claude-opus-4-6',
      isChecked: true,
      sessionNames: ['deck_sub_a'],
      scope: 'account',
      saveDraft: async () => ({ effectiveScope: 'account' }),
    });
    const pendingDown = registerPendingConcurrentSave(scopeDown, [rDown.taskKey!]);
    pendingDown.resolveCommitted('device'); // downgraded, NOT 'account'!
    await rDown.promise;
    expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(2);
    expect(switchExecutionPoolModelsMock.mock.calls[1]?.[2]).not.toHaveProperty('sessionsOnly');
    expect(switchExecutionPoolModelsMock.mock.calls[1]?.[2]).toMatchObject({ scope: 'account' });

    // 4. Configured-only card (empty sessionNames) pre-committed by confirmed PUT:
    // MUST NOT send invalid sessionsOnly request (real validator rejects empty sessionNames!).
    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ pool: 'primary', provider: 'claude-code-sdk', fromModel: 'claude-sonnet-4-5', toModel: 'claude-opus-4-6' }],
      sessionsOnly: true,
      switchSessions: true,
      sessionNames: [],
    })).toHaveProperty('error');

    const scopeCfgOnly = buildExecutionPoolQuickSwitchScopeKey('srv-cfg-only', 'brain');
    const rCfgOnly = startExecutionPoolQuickSwitch({
      serverId: 'srv-cfg-only',
      sessionName: 'brain',
      pool: 'primary',
      config: cfgA,
      toModel: 'claude-opus-4-6',
      isChecked: true,
      scope: 'device', // no sessionNames (configured-only)
      saveDraft: async () => ({ effectiveScope: 'device' }),
    });
    const pendingCfgOnly = registerPendingConcurrentSave(scopeCfgOnly, [rCfgOnly.taskKey!]);
    pendingCfgOnly.resolveCommitted('device');
    await rCfgOnly.promise;
    expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(2); // NO invalid POST sent!
    expect(getExecutionPoolQuickSwitchSnapshot(scopeCfgOnly).completedEvents[0]).toMatchObject({
      ok: true,
      result: { configUpdated: true, changed: true, sessionResults: [] },
    });

    // 5. Live card whose PUT confirms before POST: goes directly to VALID sessionsOnly with non-empty sessionNames!
    const scopeLive = buildExecutionPoolQuickSwitchScopeKey('srv-live-race', 'brain');
    switchExecutionPoolModelsMock.mockResolvedValueOnce(okResult({
      configUpdated: false,
      changed: false,
      matchedEntries: [{ pool: 'primary' }],
      sessionResults: [{ sessionName: 'deck_sub_a', pool: 'primary', status: 'switched' }],
    }));
    const rLive = startExecutionPoolQuickSwitch({
      serverId: 'srv-live-race',
      sessionName: 'brain',
      pool: 'primary',
      config: cfgA,
      toModel: 'claude-opus-4-6',
      isChecked: true,
      sessionNames: ['deck_sub_a'],
      scope: 'device',
    });
    const pendingLive = registerPendingConcurrentSave(scopeLive, [rLive.taskKey!]);
    pendingLive.resolveCommitted('device');
    await rLive.promise;
    expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(3);
    expect(switchExecutionPoolModelsMock.mock.calls[2]?.[2]).toMatchObject({
      sessionsOnly: true,
      switchSessions: true,
      sessionNames: ['deck_sub_a'],
    });
    expect(getExecutionPoolQuickSwitchSnapshot(scopeLive).completedEvents[0]?.result?.configUpdated).toBe(true);
    expect(getExecutionPoolQuickSwitchSnapshot(scopeLive).completedEvents[0]?.result?.sessionResults).toHaveLength(1);
  });

  it('records actual downgraded scope and applies completed switches without clobbering sibling edits', async () => {
    const scope1 = buildExecutionPoolQuickSwitchScopeKey('srv-1', 'brain-a');
    const scope2 = buildExecutionPoolQuickSwitchScopeKey('srv-2', 'brain-b');
    const cfgA = makeConfigA('claude-sonnet-4-5');

    switchExecutionPoolModelsMock.mockResolvedValueOnce(okResult({
      accountUpdateFailed: true,
      accountUpdateFailureReason: 'shared_host_forbidden',
    }));
    const downgraded = startExecutionPoolQuickSwitch({
      serverId: 'srv-1',
      sessionName: 'brain-a',
      pool: 'primary',
      config: cfgA,
      toModel: 'claude-opus-4-6',
      isChecked: true,
      scope: 'account',
    });
    await downgraded.promise;
    expect(getExecutionPoolQuickSwitchSnapshot(scope1).completedEvents[0]).toMatchObject({
      ok: true,
      scope: 'device',
      accountUpdateFailureReason: 'shared_host_forbidden',
    });
    expect(getExecutionPoolQuickSwitchSnapshot(scope2).completedVersion).toBe(0);

    const pools = makePools();
    const draftWithBEdit: SupervisionExecutionPoolsConfig = {
      ...pools,
      primaryDevelopmentPool: {
        configs: [
          pools.primaryDevelopmentPool.configs[0]!,
          { ...pools.primaryDevelopmentPool.configs[1]!, role: 'executor' },
        ],
      },
    };
    const synced = applyCompletedQuickSwitchToPools(draftWithBEdit, {
      pool: 'primary',
      capabilityId: cfgA.capabilityId,
      fromModel: 'claude-sonnet-4-5',
      toModel: 'claude-opus-4-6',
      isChecked: true,
    });
    expect(synced.primaryDevelopmentPool.configs[0]!.model).toBe('claude-opus-4-6');
    expect(synced.primaryDevelopmentPool.configs[1]!.role).toBe('executor');
  });

  it('Round 4 P0 counterexample: out-of-order full-defaults PUT invalidates stale pre-commit so DB keeps both new A and new B', async () => {
    const scopeKey = buildExecutionPoolQuickSwitchScopeKey('srv-ooo', 'deck_proj_brain');
    let dbPools = makePools();
    const cfgA = dbPools.primaryDevelopmentPool.configs[0]!;
    const cfgB = dbPools.primaryDevelopmentPool.configs[1]!;

    const putA = deferred<void>();
    const putB = deferred<void>();
    const snapshotA = structuredClone(dbPools); // { old A, old B }
    const snapshotBProjected = applyExecutionPoolModelSwitches(dbPools, [{
      pool: 'primary',
      capabilityId: cfgA.capabilityId,
      provider: cfgA.agentType,
      fromModel: cfgA.model,
      toModel: 'claude-opus-4-6',
    }]);
    expect(snapshotBProjected.ok).toBe(true);
    if (!snapshotBProjected.ok) throw new Error(snapshotBProjected.error);
    const snapshotB = snapshotBProjected.nextPools; // { new A, old B }

    // Wire mock POST to real shared applyExecutionPoolModelSwitches against mutable dbPools.
    switchExecutionPoolModelsMock.mockImplementation(async (_srv, _sess, req: {
      switches: Array<{ pool?: 'primary' | 'economy' | 'all'; capabilityId?: string; provider?: string; fromModel?: string; toModel: string }>;
      sessionsOnly?: boolean;
      sessionNames?: string[];
    }) => {
      if (req.sessionsOnly) {
        return okResult({
          configUpdated: false,
          changed: false,
          matchedEntries: [],
          sessionResults: (req.sessionNames ?? []).map((sessionName) => ({ sessionName, pool: 'primary', status: 'switched' })),
        });
      }
      const applied = applyExecutionPoolModelSwitches(dbPools, req.switches);
      if (!applied.ok) throw new Error(applied.error);
      dbPools = applied.nextPools;
      return okResult({
        configUpdated: applied.changed,
        changed: applied.changed,
        updatedEntries: applied.updatedEntries,
        unchangedEntries: applied.unchangedEntries,
        matchedEntries: applied.matchedEntries,
        sessionResults: [{ sessionName: 'switched', pool: 'primary', status: 'switched' }],
      });
    });

    const rA = startExecutionPoolQuickSwitch({
      serverId: 'srv-ooo',
      sessionName: 'deck_proj_brain',
      pool: 'primary',
      config: cfgA,
      toModel: 'claude-opus-4-6',
      isChecked: true,
      sessionNames: ['deck_sub_a'],
      scope: 'device',
      saveDraft: async () => {
        await putA.promise;
        return { effectiveScope: 'device' };
      },
    });
    const rB = startExecutionPoolQuickSwitch({
      serverId: 'srv-ooo',
      sessionName: 'deck_proj_brain',
      pool: 'primary',
      config: cfgB,
      toModel: 'gpt-5.7',
      isChecked: true,
      sessionNames: ['deck_sub_b'],
      scope: 'device',
      saveDraft: async () => {
        await putB.promise;
        return { effectiveScope: 'device' };
      },
    });

    // Register two independent full-defaults PUTs: A projected nothing; B projected A.
    const pendingA = registerPendingConcurrentSave(scopeKey, []);
    const pendingB = registerPendingConcurrentSave(scopeKey, [rA.taskKey!]);

    // Out-of-order commit: B commits { new A, old B } FIRST...
    dbPools = structuredClone(snapshotB);
    pendingB.resolveCommitted('device');
    putB.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // ...then stale A overwrites DB with { old A, old B } BEFORE either task proceeds past barrier!
    dbPools = structuredClone(snapshotA);
    pendingA.resolveCommitted('device');
    putA.resolve();
    await Promise.all([rA.promise, rB.promise]);

    // Because pendingA invalidated A's stale pre-commit, A ran a real config POST (not sessionsOnly)!
    expect(dbPools.primaryDevelopmentPool.configs[0]!.model).toBe('claude-opus-4-6');
    expect(dbPools.primaryDevelopmentPool.configs[1]!.model).toBe('gpt-5.7');
    const aCalls = switchExecutionPoolModelsMock.mock.calls.filter((call) => call[2]?.switches?.[0]?.toModel === 'claude-opus-4-6');
    expect(aCalls).toHaveLength(1);
    expect(aCalls[0]?.[2]).not.toHaveProperty('sessionsOnly');

    // Configured-only normal path (no unprojected overwrite): still finishes cleanly with zero invalid POSTs.
    switchExecutionPoolModelsMock.mockClear();
    const scopeCfg = buildExecutionPoolQuickSwitchScopeKey('srv-ooo-cfg', 'deck_proj_brain');
    const rCfg = startExecutionPoolQuickSwitch({
      serverId: 'srv-ooo-cfg',
      sessionName: 'deck_proj_brain',
      pool: 'primary',
      config: cfgA,
      toModel: 'claude-opus-4-6',
      isChecked: true,
      scope: 'device',
      saveDraft: async () => ({ effectiveScope: 'device' }),
    });
    const pendingCfg = registerPendingConcurrentSave(scopeCfg, [rCfg.taskKey!]);
    pendingCfg.resolveCommitted('device');
    await rCfg.promise;
    expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(0);
    expect(getExecutionPoolQuickSwitchSnapshot(scopeCfg).completedEvents[0]).toMatchObject({
      ok: true,
      result: { configUpdated: true, changed: true, sessionResults: [] },
    });
  });

  it('serializes scoped defaults saves in FIFO order, isolates rejections, updates scope immediately, and replays completed switches since capture', async () => {
    const scopeA = buildExecutionPoolQuickSwitchScopeKey('srv-q', 'brain-a');
    const scopeB = buildExecutionPoolQuickSwitchScopeKey('srv-q', 'brain-b');
    const order: string[] = [];
    const gate1 = deferred<void>();
    const gateOther = deferred<void>();

    const p1 = enqueueScopedDefaultsSave(scopeA, async () => {
      order.push('a1-start');
      await gate1.promise;
      order.push('a1-fail');
      throw new Error('put_a1_failed');
    });
    const p2 = enqueueScopedDefaultsSave(scopeA, async () => {
      order.push('a2-start');
      return 'ok-a2';
    });
    // Different scope runs immediately without waiting on scopeA.
    const pOther = enqueueScopedDefaultsSave(scopeB, async () => {
      order.push('b1-start');
      await gateOther.promise;
      return 'ok-b1';
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['a1-start', 'b1-start']);

    gate1.resolve();
    await expect(p1).rejects.toThrow('put_a1_failed');
    await expect(p2).resolves.toBe('ok-a2');
    expect(order).toEqual(['a1-start', 'b1-start', 'a1-fail', 'a2-start']);
    gateOther.resolve();
    await expect(pOther).resolves.toBe('ok-b1');

    // updateInFlightQuickSwitchScope mutates in-flight scope synchronously for the next queued PUT.
    const pools = makePools();
    const cfgA = pools.primaryDevelopmentPool.configs[0]!;
    const dPost = deferred<ReturnType<typeof okResult>>();
    switchExecutionPoolModelsMock.mockReturnValueOnce(dPost.promise);
    const sw = startExecutionPoolQuickSwitch({
      serverId: 'srv-q',
      sessionName: 'brain-a',
      pool: 'primary',
      config: cfgA,
      toModel: 'claude-opus-4-6',
      isChecked: true,
      scope: 'account',
    });
    updateInFlightQuickSwitchScope(scopeA, sw.taskKey!, 'device');
    expect(getExecutionPoolQuickSwitchSnapshot(scopeA).inFlightByKey[sw.taskKey!]?.scope).toBe('device');
    dPost.resolve(okResult());
    await sw.promise;

    // applyCompletedQuickSwitchesSince replays only matching ok checked config-updating events after sinceVersion.
    const completed = getExecutionPoolQuickSwitchSnapshot(scopeA).completedEvents;
    const replayed = applyCompletedQuickSwitchesSince(pools, completed, 0, 'device');
    expect(replayed.primaryDevelopmentPool.configs[0]!.model).toBe('claude-opus-4-6');
    const wrongScope = applyCompletedQuickSwitchesSince(pools, completed, 0, 'account');
    expect(wrongScope.primaryDevelopmentPool.configs[0]!.model).toBe('claude-sonnet-4-5');
    const tooOld = applyCompletedQuickSwitchesSince(pools, completed, completed[0]!.version, 'device');
    expect(tooOld.primaryDevelopmentPool.configs[0]!.model).toBe('claude-sonnet-4-5');
  });
});
