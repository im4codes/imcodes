import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyCompletedQuickSwitchToPools,
  buildExecutionPoolQuickSwitchScopeKey,
  getExecutionPoolQuickSwitchSnapshot,
  projectInFlightQuickSwitchesOntoPools,
  resetExecutionPoolQuickSwitchStoreForTests,
  startExecutionPoolQuickSwitch,
} from '../src/execution-pool-quick-switch-store.js';
import { buildSupervisionExecutionCapabilityId } from '@shared/supervision-execution-pool.js';
import type { SupervisionExecutionPoolsConfig } from '@shared/supervision-execution-pool.js';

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

function makePools(): SupervisionExecutionPoolsConfig {
  const capA = buildSupervisionExecutionCapabilityId({
    agentType: 'claude-code-sdk',
    providerFamily: 'anthropic',
    runtimeType: 'transport',
    model: 'claude-sonnet-4-5',
  });
  const capB = buildSupervisionExecutionCapabilityId({
    agentType: 'codex-sdk',
    providerFamily: 'openai',
    runtimeType: 'transport',
    model: 'gpt-5.6',
  });
  return {
    state: 'configured',
    primaryDevelopmentPool: {
      configs: [
        {
          capabilityId: capA,
          agentType: 'claude-code-sdk',
          providerFamily: 'anthropic',
          runtimeType: 'transport',
          model: 'claude-sonnet-4-5',
          role: 'executor',
        },
        {
          capabilityId: capB,
          agentType: 'codex-sdk',
          providerFamily: 'openai',
          runtimeType: 'transport',
          model: 'gpt-5.6',
          role: 'auditor',
        },
      ],
    },
    economyTaskPool: { configs: [] },
  };
}

afterEach(() => {
  resetExecutionPoolQuickSwitchStoreForTests();
  switchExecutionPoolModelsMock.mockReset();
});

describe('execution-pool-quick-switch-store', () => {
  it('blocks duplicate concurrent switches on the same capabilityId across pools while allowing parallel switches on different capabilities', async () => {
    const dA = deferred<{ ok: true; dryRun: false; configUpdated: true; changed: true; updatedEntries: []; unchangedEntries: []; matchedEntries: []; sessionResults: [] }>();
    const dB = deferred<{ ok: true; dryRun: false; configUpdated: true; changed: true; updatedEntries: []; unchangedEntries: []; matchedEntries: []; sessionResults: [] }>();
    switchExecutionPoolModelsMock.mockReturnValueOnce(dA.promise).mockReturnValueOnce(dB.promise);

    const scopeKey = buildExecutionPoolQuickSwitchScopeKey('srv-1', 'deck_proj_brain');
    const rA1 = startExecutionPoolQuickSwitch({
      serverId: 'srv-1',
      sessionName: 'deck_proj_brain',
      pool: 'primary',
      capabilityId: 'cap-a',
      agentType: 'claude-code-sdk',
      fromModel: 'claude-sonnet-4-5',
      toModel: 'claude-opus-4-6',
      isChecked: false,
      sessionNames: ['deck_sub_a'],
      scope: 'device',
    });
    expect(rA1.started).toBe(true);

    // Same capabilityId from economy pool must be rejected (prevents duplicate switch of same live sessions).
    const rA2 = startExecutionPoolQuickSwitch({
      serverId: 'srv-1',
      sessionName: 'deck_proj_brain',
      pool: 'economy',
      capabilityId: 'cap-a',
      agentType: 'claude-code-sdk',
      fromModel: 'claude-sonnet-4-5',
      toModel: 'claude-haiku-4-5',
      isChecked: false,
      sessionNames: ['deck_sub_a'],
      scope: 'device',
    });
    expect(rA2).toEqual({ started: false, reason: 'already_switching' });
    expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(1);

    // Different capabilityId starts immediately in parallel!
    const rB = startExecutionPoolQuickSwitch({
      serverId: 'srv-1',
      sessionName: 'deck_proj_brain',
      pool: 'primary',
      capabilityId: 'cap-b',
      agentType: 'codex-sdk',
      fromModel: 'gpt-5.6',
      toModel: 'gpt-5.7',
      isChecked: true,
      scope: 'device',
    });
    expect(rB.started).toBe(true);
    expect(switchExecutionPoolModelsMock).toHaveBeenCalledTimes(2);

    // Cap B finishes first; Cap A must remain in-flight untouched!
    dB.resolve({ ok: true, dryRun: false, configUpdated: true, changed: true, updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [] });
    await rB.promise;
    const mid = getExecutionPoolQuickSwitchSnapshot(scopeKey);
    expect(mid.inFlightByCapability['cap-a']).toBeDefined();
    expect(mid.inFlightByCapability['cap-b']).toBeUndefined();
    expect(mid.completedVersion).toBe(1);
    expect(mid.lastCompleted?.capabilityId).toBe('cap-b');

    // Cap A finishes later and clears cleanly with zero leaked entries.
    dA.resolve({ ok: true, dryRun: false, configUpdated: true, changed: true, updatedEntries: [], unchangedEntries: [], matchedEntries: [], sessionResults: [] });
    await rA1.promise;
    const done = getExecutionPoolQuickSwitchSnapshot(scopeKey);
    expect(Object.keys(done.inFlightByCapability)).toHaveLength(0);
    expect(done.completedVersion).toBe(2);
    expect(done.lastCompleted?.capabilityId).toBe('cap-a');
  });

  it('isolates state across different (serverId, sessionName) scopes and handles saveDraft/API errors cleanly', async () => {
    const scope1 = buildExecutionPoolQuickSwitchScopeKey('srv-1', 'brain-a');
    const scope2 = buildExecutionPoolQuickSwitchScopeKey('srv-2', 'brain-b');

    const failDraft = startExecutionPoolQuickSwitch({
      serverId: 'srv-1',
      sessionName: 'brain-a',
      pool: 'primary',
      capabilityId: 'cap-draft-fail',
      agentType: 'claude-code-sdk',
      fromModel: 'claude-sonnet-4-5',
      toModel: 'claude-opus-4-6',
      isChecked: true,
      scope: 'device',
      saveDraft: async () => { throw new Error('draft_save_boom'); },
    });
    await failDraft.promise;
    expect(switchExecutionPoolModelsMock).not.toHaveBeenCalled();
    expect(Object.keys(getExecutionPoolQuickSwitchSnapshot(scope1).inFlightByCapability)).toHaveLength(0);
    expect(getExecutionPoolQuickSwitchSnapshot(scope1).feedbackByPool.primary).toEqual({
      status: 'error',
      message: 'draft_save_boom',
    });
    expect(getExecutionPoolQuickSwitchSnapshot(scope1).lastCompleted?.draftSaved).toBe(false);
    // Scope 2 completely untouched!
    expect(getExecutionPoolQuickSwitchSnapshot(scope2).feedbackByPool.primary).toBeUndefined();
    expect(getExecutionPoolQuickSwitchSnapshot(scope2).completedVersion).toBe(0);

    // Draft succeeds, then switch API fails -> draftSaved: true so caller can silently refresh.
    switchExecutionPoolModelsMock.mockRejectedValueOnce(new Error('switch_api_boom'));
    const failApi = startExecutionPoolQuickSwitch({
      serverId: 'srv-1',
      sessionName: 'brain-a',
      pool: 'primary',
      capabilityId: 'cap-api-fail',
      agentType: 'claude-code-sdk',
      fromModel: 'claude-sonnet-4-5',
      toModel: 'claude-opus-4-6',
      isChecked: true,
      scope: 'account',
      saveDraft: async () => ({ effectiveScope: 'device', accountUpdateFailed: true, accountUpdateFailureReason: 'daemon_forbidden' }),
    });
    await failApi.promise;
    const after = getExecutionPoolQuickSwitchSnapshot(scope1);
    expect(Object.keys(after.inFlightByCapability)).toHaveLength(0);
    expect(after.lastCompleted).toMatchObject({
      ok: false,
      draftSaved: true,
      scope: 'device',
      accountUpdateFailureReason: 'daemon_forbidden',
    });
  });

  it('projects matching checked in-flight switches and applies completed switches without clobbering sibling edits', () => {
    const pools = makePools();
    const capA = pools.primaryDevelopmentPool.configs[0]!.capabilityId;
    const capB = pools.primaryDevelopmentPool.configs[1]!.capabilityId;

    const projectedDevice = projectInFlightQuickSwitchesOntoPools(
      pools,
      {
        [capA]: {
          pool: 'primary',
          capabilityId: capA,
          agentType: 'claude-code-sdk',
          fromModel: 'claude-sonnet-4-5',
          toModel: 'claude-opus-4-6',
          isChecked: true,
          scope: 'device',
          startedAt: 1,
        },
        [capB]: {
          pool: 'primary',
          capabilityId: capB,
          agentType: 'codex-sdk',
          fromModel: 'gpt-5.6',
          toModel: 'gpt-5.7',
          isChecked: false, // unchecked must never mutate config!
          scope: 'device',
          startedAt: 2,
        },
      },
      'device',
    );
    expect(projectedDevice.primaryDevelopmentPool.configs[0]!.model).toBe('claude-opus-4-6');
    expect(projectedDevice.primaryDevelopmentPool.configs[0]!.role).toBe('executor');
    expect(projectedDevice.primaryDevelopmentPool.configs[1]!.model).toBe('gpt-5.6');

    // Different scope must NOT be projected.
    const projectedAccount = projectInFlightQuickSwitchesOntoPools(
      pools,
      {
        [capA]: {
          pool: 'primary',
          capabilityId: capA,
          agentType: 'claude-code-sdk',
          fromModel: 'claude-sonnet-4-5',
          toModel: 'claude-opus-4-6',
          isChecked: true,
          scope: 'device',
          startedAt: 1,
        },
      },
      'account',
    );
    expect(projectedAccount.primaryDevelopmentPool.configs[0]!.model).toBe('claude-sonnet-4-5');

    // Completing Cap A on a draft where Cap B's role was edited keeps Cap B's role edit!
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
      capabilityId: capA,
      fromModel: 'claude-sonnet-4-5',
      toModel: 'claude-opus-4-6',
      isChecked: true,
    });
    expect(synced.primaryDevelopmentPool.configs[0]!.model).toBe('claude-opus-4-6');
    expect(synced.primaryDevelopmentPool.configs[1]!.role).toBe('executor');
  });
});
