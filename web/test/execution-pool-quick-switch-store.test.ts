import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyCompletedQuickSwitchToPools,
  buildExecutionPoolQuickSwitchScopeKey,
  findInFlightQuickSwitch,
  getExecutionPoolQuickSwitchSnapshot,
  markInFlightQuickSwitchesPreCommitted,
  projectInFlightQuickSwitchesOntoPools,
  resetExecutionPoolQuickSwitchStoreForTests,
  startExecutionPoolQuickSwitch,
} from '../src/execution-pool-quick-switch-store.js';
import { applyExecutionPoolModelSwitches } from '@shared/execution-pool-mcp.js';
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
  it('blocks duplicate concurrent switches (source & target ID) across pools while allowing parallel switches on different capabilities', async () => {
    const dA = deferred<ReturnType<typeof okResult>>();
    const dB = deferred<ReturnType<typeof okResult>>();
    switchExecutionPoolModelsMock.mockReturnValueOnce(dA.promise).mockReturnValueOnce(dB.promise);

    const cfgA = makeConfigA('claude-sonnet-4-5');
    const cfgATarget = makeConfigA('claude-opus-4-6');
    const cfgB = makeConfigB('gpt-5.6');
    const scopeKey = buildExecutionPoolQuickSwitchScopeKey('srv-1', 'deck_proj_brain');

    const rA1 = startExecutionPoolQuickSwitch({
      serverId: 'srv-1',
      sessionName: 'deck_proj_brain',
      pool: 'primary',
      config: cfgA,
      toModel: 'claude-opus-4-6',
      isChecked: false,
      sessionNames: ['deck_sub_a'],
      scope: 'device',
    });
    expect(rA1.started).toBe(true);

    // Same source capabilityId from economy pool must be rejected.
    expect(startExecutionPoolQuickSwitch({
      serverId: 'srv-1',
      sessionName: 'deck_proj_brain',
      pool: 'economy',
      config: cfgA,
      toModel: 'claude-haiku-4-5',
      isChecked: false,
      sessionNames: ['deck_sub_a'],
      scope: 'device',
    })).toEqual({ started: false, reason: 'already_switching' });

    // Target capabilityId with overlapping live session must ALSO be blocked while A is still in-flight!
    expect(startExecutionPoolQuickSwitch({
      serverId: 'srv-1',
      sessionName: 'deck_proj_brain',
      pool: 'primary',
      config: cfgATarget,
      toModel: 'claude-haiku-4-5',
      isChecked: false,
      sessionNames: ['deck_sub_a'],
      scope: 'device',
    })).toEqual({ started: false, reason: 'already_switching' });

    // Unrelated card with the target model and DISJOINT sessions must NOT be falsely locked!
    const snapshotMid = getExecutionPoolQuickSwitchSnapshot(scopeKey);
    expect(findInFlightQuickSwitch(snapshotMid.inFlightByCapability, {
      pool: 'primary',
      capabilityId: cfgATarget.capabilityId,
      isChecked: false,
      sessionNames: ['deck_sub_unrelated'],
    })).toBeNull();
    expect(findInFlightQuickSwitch(snapshotMid.inFlightByCapability, {
      pool: 'primary',
      capabilityId: cfgATarget.capabilityId,
      isChecked: false,
      sessionNames: ['deck_sub_a'],
    })).not.toBeNull();

    // Different capabilityId starts immediately in parallel!
    const rB = startExecutionPoolQuickSwitch({
      serverId: 'srv-1',
      sessionName: 'deck_proj_brain',
      pool: 'primary',
      config: cfgB,
      toModel: 'gpt-5.7',
      isChecked: true,
      scope: 'device',
    });
    expect(rB.started).toBe(true);
    expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(2);

    // Cap B finishes first; Cap A stays in-flight!
    dB.resolve(okResult());
    await rB.promise;
    const mid = getExecutionPoolQuickSwitchSnapshot(scopeKey);
    expect(mid.inFlightByCapability[cfgA.capabilityId]).toBeDefined();
    expect(mid.inFlightByCapability[cfgB.capabilityId]).toBeUndefined();
    expect(mid.completedVersion).toBe(1);
    expect(mid.completedEvents).toHaveLength(1);
    expect(mid.completedEvents[0]?.capabilityId).toBe(cfgB.capabilityId);

    dA.resolve(okResult());
    await rA1.promise;
    const done = getExecutionPoolQuickSwitchSnapshot(scopeKey);
    expect(Object.keys(done.inFlightByCapability)).toHaveLength(0);
    expect(done.completedVersion).toBe(2);
    expect(done.completedEvents).toHaveLength(2);
  });

  it('keeps source entry intact when excludeCapabilityId is set and falls back to sessionsOnly when concurrent Save pre-commits DB', async () => {
    const pools = makePools();
    const cfgA = pools.primaryDevelopmentPool.configs[0]!;
    const cfgB = pools.primaryDevelopmentPool.configs[1]!;
    const scopeKey = buildExecutionPoolQuickSwitchScopeKey('srv-race', 'deck_proj_brain');

    // Excluding Card A preserves Card A's source entry so applying the real shared rule still matches!
    const preSave = projectInFlightQuickSwitchesOntoPools(
      pools,
      {
        [cfgA.capabilityId]: {
          pool: 'primary',
          capabilityId: cfgA.capabilityId,
          targetCapabilityId: makeConfigA('claude-opus-4-6').capabilityId,
          agentType: cfgA.agentType,
          providerFamily: cfgA.providerFamily,
          runtimeType: cfgA.runtimeType,
          fromModel: cfgA.model,
          toModel: 'claude-opus-4-6',
          isChecked: true,
          scope: 'device',
          phase: 'saving_draft',
          configPreCommittedByConcurrentSave: false,
          startedAt: 1,
        },
        [cfgB.capabilityId]: {
          pool: 'primary',
          capabilityId: cfgB.capabilityId,
          targetCapabilityId: makeConfigB('gpt-5.7').capabilityId,
          agentType: cfgB.agentType,
          providerFamily: cfgB.providerFamily,
          runtimeType: cfgB.runtimeType,
          fromModel: cfgB.model,
          toModel: 'gpt-5.7',
          isChecked: true,
          scope: 'device',
          phase: 'switching',
          configPreCommittedByConcurrentSave: false,
          startedAt: 2,
        },
      },
      'device',
      { excludeCapabilityId: cfgA.capabilityId },
    );
    expect(preSave.projectedCapabilityIds).toEqual([cfgB.capabilityId]);
    expect(preSave.nextPools.primaryDevelopmentPool.configs[0]!.model).toBe('claude-sonnet-4-5');
    expect(preSave.nextPools.primaryDevelopmentPool.configs[1]!.model).toBe('gpt-5.7');
    const realMatch = applyExecutionPoolModelSwitches(preSave.nextPools, [{
      pool: 'primary',
      capabilityId: cfgA.capabilityId,
      provider: cfgA.agentType,
      fromModel: cfgA.model,
      toModel: 'claude-opus-4-6',
    }]);
    expect(realMatch.ok && realMatch.changed && realMatch.matchedEntries.length === 1).toBe(true);

    // Concurrent Save beats POST to DB: first POST returns changed=false/matchedEntries=[],
    // store MUST immediately follow up with sessionsOnly=true to switch live sub-sessions!
    const dPost = deferred<ReturnType<typeof okResult>>();
    switchExecutionPoolModelsMock
      .mockReturnValueOnce(dPost.promise)
      .mockResolvedValueOnce(okResult({
        configUpdated: false,
        changed: false,
        matchedEntries: [{ pool: 'primary' }],
        sessionResults: [{ sessionName: 'deck_sub_a', pool: 'primary', status: 'switched' }],
      }));

    const rA = startExecutionPoolQuickSwitch({
      serverId: 'srv-race',
      sessionName: 'deck_proj_brain',
      pool: 'primary',
      config: cfgA,
      toModel: 'claude-opus-4-6',
      isChecked: true,
      sessionNames: ['deck_sub_a'],
      scope: 'device',
    });
    markInFlightQuickSwitchesPreCommitted(scopeKey, [cfgA.capabilityId]);
    dPost.resolve(okResult({ configUpdated: false, changed: false, matchedEntries: [] }));
    await rA.promise;

    expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(2);
    expect(switchExecutionPoolModelsMock.mock.calls[1]?.[2]).toMatchObject({
      sessionsOnly: true,
      sessionNames: ['deck_sub_a'],
      switches: [{
        pool: 'primary',
        provider: 'claude-code-sdk',
        fromModel: 'claude-sonnet-4-5',
        toModel: 'claude-opus-4-6',
      }],
    });
    const finalSnap = getExecutionPoolQuickSwitchSnapshot(scopeKey);
    expect(finalSnap.completedEvents[0]?.result?.configUpdated).toBe(true);
    expect(finalSnap.completedEvents[0]?.result?.sessionResults).toHaveLength(1);
  });

  it('records actual downgraded scope when server downgrades account switch to device and isolates errors across scopes', async () => {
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
    const snap1 = getExecutionPoolQuickSwitchSnapshot(scope1);
    expect(snap1.completedEvents[0]).toMatchObject({
      ok: true,
      scope: 'device', // actual server-written scope, NOT requested 'account'!
      accountUpdateFailureReason: 'shared_host_forbidden',
    });
    expect(getExecutionPoolQuickSwitchSnapshot(scope2).completedVersion).toBe(0);

    // Draft failure aborts POST and clears in-flight.
    const failDraft = startExecutionPoolQuickSwitch({
      serverId: 'srv-1',
      sessionName: 'brain-a',
      pool: 'primary',
      config: makeConfigB('gpt-5.6'),
      toModel: 'gpt-5.7',
      isChecked: true,
      scope: 'device',
      saveDraft: async () => { throw new Error('draft_save_boom'); },
    });
    await failDraft.promise;
    expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1);
    expect(Object.keys(getExecutionPoolQuickSwitchSnapshot(scope1).inFlightByCapability)).toHaveLength(0);
    expect(getExecutionPoolQuickSwitchSnapshot(scope1).feedbackByPool.primary).toEqual({
      status: 'error',
      message: 'draft_save_boom',
    });
  });

  it('applies completed switches onto draft without clobbering sibling edits', () => {
    const pools = makePools();
    const cfgA = pools.primaryDevelopmentPool.configs[0]!;
    const draftWithBEdit: SupervisionExecutionPoolsConfig = {
      ...pools,
      primaryDevelopmentPool: {
        configs: [
          cfgA,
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
});
