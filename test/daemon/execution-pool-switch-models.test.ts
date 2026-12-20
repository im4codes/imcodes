import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  EXECUTION_POOL_DAEMON_INTERNAL_TOOLS,
  EXECUTION_POOL_MCP_TOOLS,
  applyExecutionPoolModelSwitches,
  configFromExecutionPoolEntry,
  validateExecutionPoolBatchSwitchRequest,
} from '../../shared/execution-pool-mcp.js';
import { SUPERVISION_AUDIT_SOURCE_TOOL_NAMES } from '../../shared/supervision-audit.js';
import {
  SUPERVISION_DEFAULTS_SCOPE,
  normalizeSupervisorDefaultConfig,
  type SupervisorDefaultConfig,
} from '../../shared/supervision-config.js';
import { DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS } from '../../shared/supervision-execution-pool.js';
import { createExecutionPoolMcpToolHandlers, registerExecutionPoolMcpTools } from '../../src/daemon/execution-pool-mcp-tools.js';
import { switchMatchingPoolSubSessions } from '../../src/daemon/execution-pool-session-switch.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import {
  __resetSupervisorDefaultsCacheForTests,
  readSupervisorDefaultsForScope,
  updateSupervisorDefaultsCacheWithResult,
} from '../../src/daemon/supervisor-defaults-cache.js';
import type { SessionRecord } from '../../src/store/session-store.js';

vi.mock('../../src/bind/bind-flow.js', () => ({
  loadCredentials: async () => ({ workerUrl: 'http://pool-switch-fixture', serverId: 'srv-1', token: 'tok-1' }),
}));

afterEach(() => {
  __resetSupervisorDefaultsCacheForTests();
  vi.unstubAllGlobals();
});

function makeDefaults(
  primaryEntries: Array<{ provider: string; model: string; role?: 'executor' | 'auditor' | 'both'; ccPresetId?: string }>,
  economyEntries: Array<{ provider: string; model: string; role?: 'executor' | 'auditor' | 'both'; ccPresetId?: string }> = [],
): SupervisorDefaultConfig {
  const toConfig = (item: { provider: string; model: string; role?: 'executor' | 'auditor' | 'both'; ccPresetId?: string }) => {
    const base = configFromExecutionPoolEntry({
      provider: item.provider,
      model: item.model,
      role: item.role ?? 'both',
      enabled: true,
    });
    if (!item.ccPresetId) return base;
    return {
      ...base,
      ccPresetId: item.ccPresetId,
      capabilityId: `supervision-exec-v1-cc-preset:${base.runtimeType}:${base.agentType}:${base.providerFamily}:${encodeURIComponent(item.ccPresetId)}:${base.model}`,
    };
  };
  return normalizeSupervisorDefaultConfig({
    executionPools: {
      state: 'configured',
      primaryDevelopmentPool: {
        configs: primaryEntries.map(toConfig),
        controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
      },
      economyTaskPool: {
        configs: economyEntries.map(toConfig),
        controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
      },
    },
  });
}

function makeSubSession(overrides: Partial<SessionRecord>): SessionRecord {
  return {
    name: 'deck_sub_1',
    projectName: 'proj',
    role: 'w1',
    agentType: 'claude-code-sdk',
    runtimeType: 'transport',
    state: 'idle',
    parentSession: 'deck_proj_brain',
    requestedModel: 'claude-sonnet-4-5',
    activeModel: 'claude-sonnet-4-5',
    ...overrides,
  } as SessionRecord;
}

describe('execution pool batch model switching (shared contract)', () => {
  it('validates switch requests and rejects removed providers, whitespace models, and invalid bounds', () => {
    expect(validateExecutionPoolBatchSwitchRequest(null)).toHaveProperty('error');
    expect(validateExecutionPoolBatchSwitchRequest({ switches: [] })).toHaveProperty('error');
    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ toModel: '   ' }],
    })).toHaveProperty('error');
    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ toModel: 'bad model' }],
    })).toHaveProperty('error');
    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ provider: 'gemini', toModel: 'claude-sonnet-4-6' }],
    })).toHaveProperty('error');
    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ toProvider: 'gemini-sdk', toModel: 'claude-sonnet-4-6' }],
    })).toHaveProperty('error');
    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ pool: 'invalid', toModel: 'claude-sonnet-4-6' }],
    })).toHaveProperty('error');
    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ role: 'admin', toModel: 'claude-sonnet-4-6' }],
    })).toHaveProperty('error');
    expect(validateExecutionPoolBatchSwitchRequest({
      switches: [{ toModel: 'claude-sonnet-4-6' }],
      sessionNames: Array.from({ length: 101 }, (_, i) => `deck_sub_${i}`),
    })).toHaveProperty('error');

    const ok = validateExecutionPoolBatchSwitchRequest({
      switches: [{ pool: 'primary', role: 'executor', fromModel: 'sonnet', toModel: 'claude-sonnet-4-6' }],
      sessionNames: ['deck_sub_1', 'deck_sub_1', 'deck_sub_2'],
    });
    expect(ok).toEqual({
      switches: [{ pool: 'primary', role: 'executor', fromModel: 'sonnet', toModel: 'claude-sonnet-4-6' }],
      switchSessions: false,
      skipBusySessions: true,
      sessionNames: ['deck_sub_1', 'deck_sub_2'],
      dryRun: false,
    });
  });

  it('applies first-match-wins chaining without double-switching A -> B -> C', () => {
    const defaults = makeDefaults([
      { provider: 'claude-code-sdk', model: 'claude-sonnet-4-5', role: 'executor' },
      { provider: 'claude-code-sdk', model: 'claude-opus-4-6', role: 'auditor' },
    ]);
    const res = applyExecutionPoolModelSwitches(defaults.executionPools, [
      { fromModel: 'claude-sonnet-4-5', toModel: 'claude-opus-4-6' },
      { fromModel: 'claude-opus-4-6', toModel: 'claude-sonnet-4-6' },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.changed).toBe(true);
    expect(res.nextPools.primaryDevelopmentPool.configs.map((c) => [c.model, c.role])).toEqual([
      ['claude-opus-4-6', 'executor'],
      ['claude-sonnet-4-6', 'auditor'],
    ]);
    expect(res.matchedEntries).toHaveLength(2);
    expect(res.matchedEntries[0]?.before.model).toBe('claude-sonnet-4-5');
    expect(res.matchedEntries[0]?.after.model).toBe('claude-opus-4-6');
  });

  it('widens conflicting roles to both (undefined) when entries collapse to the same capabilityId', () => {
    const defaults = makeDefaults([
      { provider: 'claude-code-sdk', model: 'claude-sonnet-4-5', role: 'executor' },
      { provider: 'claude-code-sdk', model: 'claude-opus-4-6', role: 'auditor' },
    ]);
    const res = applyExecutionPoolModelSwitches(defaults.executionPools, [
      { fromModel: 'claude-sonnet-4-5', toModel: 'claude-opus-4-6' },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.nextPools.primaryDevelopmentPool.configs).toHaveLength(1);
    expect(res.nextPools.primaryDevelopmentPool.configs[0]?.model).toBe('claude-opus-4-6');
    expect(res.nextPools.primaryDevelopmentPool.configs[0]?.role).toBeUndefined();
  });

  it('keeps role=both when 3+ entries collapse in any permutation or merge into an existing target', () => {
    const permutations: Array<Array<'executor' | 'auditor' | 'both'>> = [
      ['executor', 'auditor', 'executor'],
      ['auditor', 'executor', 'auditor'],
      ['executor', 'both', 'executor'],
      ['executor', 'executor', 'auditor'],
    ];
    for (const roles of permutations) {
      const defaults = makeDefaults([
        { provider: 'codex-sdk', model: 'gpt-5.0', role: roles[0] },
        { provider: 'codex-sdk', model: 'gpt-5.1', role: roles[1] },
        { provider: 'codex-sdk', model: 'gpt-5.2', role: roles[2] },
      ]);
      const res = applyExecutionPoolModelSwitches(defaults.executionPools, [
        { provider: 'codex-sdk', toModel: 'gpt-5.5' },
      ]);
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      expect(res.nextPools.primaryDevelopmentPool.configs).toHaveLength(1);
      expect(res.nextPools.primaryDevelopmentPool.configs[0]?.model).toBe('gpt-5.5');
      expect(res.nextPools.primaryDevelopmentPool.configs[0]?.role).toBeUndefined();
    }

    // Existing target entry participating in merge
    const withExistingTarget = makeDefaults([
      { provider: 'codex-sdk', model: 'gpt-5.5', role: 'executor' },
      { provider: 'codex-sdk', model: 'gpt-5.0', role: 'auditor' },
      { provider: 'codex-sdk', model: 'gpt-5.1', role: 'executor' },
    ]);
    const mergedExisting = applyExecutionPoolModelSwitches(withExistingTarget.executionPools, [
      { provider: 'codex-sdk', fromModel: 'gpt-5.0', toModel: 'gpt-5.5' },
      { provider: 'codex-sdk', fromModel: 'gpt-5.1', toModel: 'gpt-5.5' },
    ]);
    expect(mergedExisting.ok).toBe(true);
    if (!mergedExisting.ok) return;
    expect(mergedExisting.nextPools.primaryDevelopmentPool.configs).toHaveLength(1);
    expect(mergedExisting.nextPools.primaryDevelopmentPool.configs[0]?.role).toBeUndefined();
  });

  it('supports case-insensitive exact fromModel fallback without cross-version matching', () => {
    const codex = makeDefaults([
      { provider: 'codex-sdk', model: 'gpt-5.0', role: 'executor' },
      { provider: 'codex-sdk', model: 'gpt-5.1', role: 'auditor' },
    ]);
    const ciMatch = applyExecutionPoolModelSwitches(codex.executionPools, [
      { provider: 'codex-sdk', fromModel: '  GPT-5.0  ', toModel: 'gpt-5.5' },
    ]);
    expect(ciMatch.ok).toBe(true);
    if (!ciMatch.ok) return;
    expect(ciMatch.changed).toBe(true);
    expect(ciMatch.nextPools.primaryDevelopmentPool.configs.map((c) => c.model)).toEqual(['gpt-5.5', 'gpt-5.1']);

    const claude = makeDefaults([
      { provider: 'claude-code-sdk', model: 'claude-sonnet-4-6', role: 'executor' },
      { provider: 'claude-code-sdk', model: 'claude-sonnet-4-5', role: 'auditor' },
    ]);
    const explicitVersion = applyExecutionPoolModelSwitches(claude.executionPools, [
      { provider: 'claude-code-sdk', fromModel: 'CLAUDE-SONNET-4-5', toModel: 'claude-opus-4-6' },
    ]);
    expect(explicitVersion.ok).toBe(true);
    if (!explicitVersion.ok) return;
    expect(explicitVersion.nextPools.primaryDevelopmentPool.configs.map((c) => c.model)).toEqual([
      'claude-sonnet-4-6',
      'claude-opus-4-6',
    ]);

    const shorthand = applyExecutionPoolModelSwitches(claude.executionPools, [
      { provider: 'claude-code-sdk', fromModel: 'sonnet', toModel: 'claude-opus-4-6' },
    ]);
    expect(shorthand.ok).toBe(true);
    if (!shorthand.ok) return;
    expect(shorthand.changed).toBe(true);
    expect(shorthand.nextPools.primaryDevelopmentPool.configs).toHaveLength(1);
    expect(shorthand.nextPools.primaryDevelopmentPool.configs[0]?.model).toBe('claude-opus-4-6');
  });

  it('fails closed on primary excluded models and preset-incompatible backends', () => {
    const primary = makeDefaults([
      { provider: 'claude-code-sdk', model: 'claude-sonnet-4-5', role: 'executor' },
    ]);
    const excludedRes = applyExecutionPoolModelSwitches(primary.executionPools, [
      { pool: 'primary', toModel: 'haiku' },
    ]);
    expect(excludedRes.ok).toBe(false);

    const excluded27b = applyExecutionPoolModelSwitches(primary.executionPools, [
      { pool: 'primary', toModel: 'qwen-27b' },
    ]);
    expect(excluded27b.ok).toBe(false);

    const withPreset = makeDefaults([
      { provider: 'claude-code-sdk', model: 'claude-sonnet-4-5', ccPresetId: 'my-preset' },
    ]);
    const badPresetSwitch = applyExecutionPoolModelSwitches(withPreset.executionPools, [
      { toProvider: 'agy-sdk', toModel: 'gemini-4-hydrogen-high' },
    ]);
    expect(badPresetSwitch.ok).toBe(false);
    if (!badPresetSwitch.ok) {
      expect(badPresetSwitch.error).toMatch(/does not support presets/i);
    }
  });
});

describe('execution pool live sub-session switching (daemon helper)', () => {
  it('switches only owned matching sub-sessions and handles skip/pending/failed/dryRun cleanly', async () => {
    const defaults = makeDefaults(
      [
        { provider: 'claude-code-sdk', model: 'claude-sonnet-4-5', role: 'executor' },
        { provider: 'codex-sdk', model: 'gpt-5.4', role: 'auditor' },
      ],
    );
    const applied = applyExecutionPoolModelSwitches(defaults.executionPools, [
      { provider: 'claude-code-sdk', fromModel: 'claude-sonnet-4-5', toModel: 'claude-opus-4-6' },
      { provider: 'codex-sdk', fromModel: 'gpt-5.4', toProvider: 'agy-sdk', toModel: 'gemini-4-hydrogen-high' },
    ]);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;

    const sessions: SessionRecord[] = [
      makeSubSession({ name: 'deck_proj_brain', role: 'brain', parentSession: undefined }),
      makeSubSession({ name: 'deck_other_sub', parentSession: 'deck_other_brain' }),
      makeSubSession({ name: 'deck_clone_sub', executionCloneMetadata: { cloneId: 'c1' } as never }),
      makeSubSession({ name: 'deck_sub_idle', activeModel: 'claude-sonnet-4-5', requestedModel: 'claude-sonnet-4-5' }),
      makeSubSession({ name: 'deck_sub_busy', activeModel: 'claude-sonnet-4-5', requestedModel: 'claude-sonnet-4-5' }),
      makeSubSession({ name: 'deck_sub_pending', activeModel: 'claude-sonnet-4-5', requestedModel: 'claude-sonnet-4-5' }),
      makeSubSession({ name: 'deck_sub_fail', activeModel: 'claude-sonnet-4-5', requestedModel: 'claude-sonnet-4-5' }),
      makeSubSession({ name: 'deck_sub_cross', agentType: 'codex-sdk', activeModel: 'gpt-5.4', requestedModel: 'gpt-5.4' }),
    ];

    const switchFn = vi.fn(async (name: string) => {
      if (name === 'deck_sub_pending') {
        return { ok: true as const, sessionName: name, agentType: 'claude-code-sdk', model: 'claude-opus-4-6', previousModel: 'claude-sonnet-4-5', applied: 'next_start' as const };
      }
      if (name === 'deck_sub_fail') {
        throw new Error('provider RPC boom');
      }
      return { ok: true as const, sessionName: name, agentType: 'claude-code-sdk', model: 'claude-opus-4-6', previousModel: 'claude-sonnet-4-5', applied: 'live' as const };
    });

    // dryRun previews without invoking switchSessionModelFn
    const preview = await switchMatchingPoolSubSessions({
      brainSessionName: 'deck_proj_brain',
      matchedEntries: applied.matchedEntries,
      skipBusySessions: true,
      dryRun: true,
      listSessionsFn: () => sessions,
      isSessionBusyFn: (name) => name === 'deck_sub_busy',
      switchSessionModelFn: switchFn,
    });
    expect(switchFn).not.toHaveBeenCalled();
    expect(preview.map((r) => [r.sessionName, r.status, r.reason])).toEqual([
      ['deck_sub_idle', 'would_switch', undefined],
      ['deck_sub_busy', 'skipped', 'session_busy'],
      ['deck_sub_pending', 'would_switch', undefined],
      ['deck_sub_fail', 'would_switch', undefined],
      ['deck_sub_cross', 'skipped', 'provider_changed_requires_recreate'],
    ]);

    const real = await switchMatchingPoolSubSessions({
      brainSessionName: 'deck_proj_brain',
      matchedEntries: applied.matchedEntries,
      skipBusySessions: true,
      dryRun: false,
      listSessionsFn: () => sessions,
      isSessionBusyFn: (name) => name === 'deck_sub_busy',
      switchSessionModelFn: switchFn,
    });
    expect(real.map((r) => [r.sessionName, r.status, r.reason ?? r.error])).toEqual([
      ['deck_sub_idle', 'switched', undefined],
      ['deck_sub_busy', 'skipped', 'session_busy'],
      ['deck_sub_pending', 'pending', undefined],
      ['deck_sub_fail', 'failed', 'provider RPC boom'],
      ['deck_sub_cross', 'skipped', 'provider_changed_requires_recreate'],
    ]);
  });

  it('treats explicit empty sessionNames as empty selection (never all sessions)', async () => {
    const defaults = makeDefaults([
      { provider: 'claude-code-sdk', model: 'claude-sonnet-4-5', role: 'executor' },
    ]);
    const applied = applyExecutionPoolModelSwitches(defaults.executionPools, [
      { provider: 'claude-code-sdk', fromModel: 'claude-sonnet-4-5', toModel: 'claude-opus-4-6' },
    ]);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    const sessions: SessionRecord[] = [
      makeSubSession({ name: 'deck_sub_1', activeModel: 'claude-sonnet-4-5', requestedModel: 'claude-sonnet-4-5' }),
      makeSubSession({ name: 'deck_sub_2', activeModel: 'claude-sonnet-4-5', requestedModel: 'claude-sonnet-4-5' }),
    ];
    const switchFn = vi.fn(async (name: string) => ({
      ok: true as const,
      sessionName: name,
      agentType: 'claude-code-sdk',
      model: 'claude-opus-4-6',
      previousModel: 'claude-sonnet-4-5',
      applied: 'live' as const,
    }));

    expect(await switchMatchingPoolSubSessions({
      brainSessionName: 'deck_proj_brain',
      matchedEntries: applied.matchedEntries,
      sessionNames: [],
      dryRun: true,
      listSessionsFn: () => sessions,
      isSessionBusyFn: () => false,
      switchSessionModelFn: switchFn,
    })).toEqual([]);
    expect(await switchMatchingPoolSubSessions({
      brainSessionName: 'deck_proj_brain',
      matchedEntries: applied.matchedEntries,
      sessionNames: [],
      dryRun: false,
      listSessionsFn: () => sessions,
      isSessionBusyFn: () => false,
      switchSessionModelFn: switchFn,
    })).toEqual([]);
    expect(switchFn).not.toHaveBeenCalled();

    expect(await switchMatchingPoolSubSessions({
      brainSessionName: 'deck_proj_brain',
      matchedEntries: applied.matchedEntries,
      sessionNames: ['   '],
      dryRun: false,
      listSessionsFn: () => sessions,
      isSessionBusyFn: () => false,
      switchSessionModelFn: switchFn,
    })).toEqual([]);
    expect(switchFn).not.toHaveBeenCalled();

    const single = await switchMatchingPoolSubSessions({
      brainSessionName: 'deck_proj_brain',
      matchedEntries: applied.matchedEntries,
      sessionNames: ['deck_sub_1'],
      dryRun: false,
      listSessionsFn: () => sessions,
      isSessionBusyFn: () => false,
      switchSessionModelFn: switchFn,
    });
    expect(single.map((r) => r.sessionName)).toEqual(['deck_sub_1']);
    expect(switchFn).toHaveBeenCalledTimes(1);

    const all = await switchMatchingPoolSubSessions({
      brainSessionName: 'deck_proj_brain',
      matchedEntries: applied.matchedEntries,
      dryRun: false,
      listSessionsFn: () => sessions,
      isSessionBusyFn: () => false,
      switchSessionModelFn: switchFn,
    });
    expect(all.map((r) => r.sessionName)).toEqual(['deck_sub_1', 'deck_sub_2']);
    expect(switchFn).toHaveBeenCalledTimes(3);
  });
});

describe('execution_pool_switch_models MCP tool', () => {
  const caller = {
    sessionName: 'deck_proj_brain',
    projectName: 'proj',
    userId: 'owner-1',
    transport: 'in_process' as const,
  };

  it('registers the tool, enforces auditSource/dryRun/no-live-switch-by-default, and downgrades participants', async () => {
    const registeredTools: string[] = [];
    const fakeServer = {
      registerTool: (name: string) => {
        registeredTools.push(name);
        return {} as never;
      },
    };
    registerExecutionPoolMcpTools(fakeServer as never, caller, {
      isProjectBrain: () => true,
    });
    expect(registeredTools).toContain(EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS);

    let stored = makeDefaults([
      { provider: 'claude-code-sdk', model: 'claude-sonnet-4-5', role: 'executor' },
    ]);
    const switchMatchingSessions = vi.fn(async () => []);
    const auditSources: unknown[] = [];

    const handlers = createExecutionPoolMcpToolHandlers(caller, {
      isProjectBrain: () => true,
      getDefaults: () => stored,
      setDefaultsWithResult: async (_c, mutate, opts) => {
        auditSources.push(opts?.auditSource);
        stored = mutate(stored);
        return {
          defaults: stored,
          scope: opts?.scope ?? SUPERVISION_DEFAULTS_SCOPE.DEVICE,
          savedScope: opts?.scope ?? SUPERVISION_DEFAULTS_SCOPE.DEVICE,
          writableScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
        };
      },
      switchMatchingSessions,
    });

    // dryRun does not persist or trigger live switch when switchSessions=false
    const dryRes = await handlers[EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS]({
      switches: [{ fromModel: 'claude-sonnet-4-5', toModel: 'claude-opus-4-6' }],
      dryRun: true,
    });
    expect(dryRes).toMatchObject({ status: 'ok', dryRun: true, configUpdated: false, changed: true });
    expect(stored.executionPools.primaryDevelopmentPool.configs[0]?.model).toBe('claude-sonnet-4-5');
    expect(auditSources).toHaveLength(0);
    expect(switchMatchingSessions).not.toHaveBeenCalled();

    // Default switchSessions=false persists with auditSource but never switches live sessions
    const applyRes = await handlers[EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS]({
      switches: [{ fromModel: 'claude-sonnet-4-5', toModel: 'claude-opus-4-6' }],
    });
    expect(applyRes).toMatchObject({ status: 'ok', dryRun: false, configUpdated: true, changed: true });
    expect(stored.executionPools.primaryDevelopmentPool.configs[0]?.model).toBe('claude-opus-4-6');
    expect(auditSources[0]).toMatchObject({
      toolName: SUPERVISION_AUDIT_SOURCE_TOOL_NAMES.EXECUTION_POOL_SWITCH_MODELS,
    });
    expect(switchMatchingSessions).not.toHaveBeenCalled();

    // Older daemon rejecting SWITCH_MODELS_SCOPED returns feature_disabled
    const legacyHandlers = createExecutionPoolMcpToolHandlers(caller, {
      isProjectBrain: () => true,
      invokeDaemonTool: async (name) => {
        expect(name).toBe(EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SWITCH_MODELS_SCOPED);
        throw new Error('daemon_execution_pool_tool_forbidden');
      },
    });
    const legacyRes = await legacyHandlers[EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS]({
      switches: [{ toModel: 'claude-opus-4-6' }],
      scope: 'device',
    });
    expect(legacyRes).toMatchObject({ status: 'error', reason: 'feature_disabled' });

    // Participant requesting account scope downgrades to device
    const participantHandlers = createExecutionPoolMcpToolHandlers(caller, {
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'participant' }),
      getDefaults: () => stored,
      setDefaultsWithResult: async (_c, mutate, opts) => {
        expect(opts?.scope).toBe(SUPERVISION_DEFAULTS_SCOPE.DEVICE);
        stored = mutate(stored);
        return {
          defaults: stored,
          scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
          savedScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
          writableScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
        };
      },
    });
    const partRes = await participantHandlers[EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS]({
      switches: [{ fromModel: 'claude-opus-4-6', toModel: 'claude-opus-4-7' }],
      scope: 'account',
    });
    expect(partRes).toMatchObject({
      status: 'ok',
      scope: 'device',
      savedScope: 'device',
      accountUpdateFailed: true,
      downgradedFromScope: 'account',
    });
  });

  it('uses the same authorized scope for dryRun and apply and skips PUT on no-op (including post-409 retry)', async () => {
    const accountDefaults = makeDefaults([
      { provider: 'codex-sdk', model: 'gpt-5.0', role: 'executor' },
    ]);
    const deviceDefaults = makeDefaults([
      { provider: 'codex-sdk', model: 'gpt-5.2', role: 'auditor' },
    ]);
    let putCount = 0;
    let getCount = 0;
    let supportedScopes: Array<'account' | 'device'> = ['account', 'device'];
    let conflictOnFirstPut = false;
    let accountSnapshot = accountDefaults;
    const switchMatchingSessions = vi.fn(async () => []);

    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PUT') {
        putCount += 1;
        if (conflictOnFirstPut && putCount === 1) {
          accountSnapshot = makeDefaults([
            { provider: 'codex-sdk', model: 'gpt-5.5', role: 'executor' },
          ]);
          return new Response(JSON.stringify({ revision: 2, defaults: deviceDefaults }), { status: 409 });
        }
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { defaults: SupervisorDefaultConfig; scope?: string };
        return new Response(JSON.stringify({
          defaults: parsedBody.scope === 'account' ? deviceDefaults : parsedBody.defaults,
          savedDefaults: parsedBody.defaults,
          savedScope: parsedBody.scope ?? 'device',
          scope: 'device',
          deviceOverrideEnabled: true,
          writableScope: 'account',
          supportedScopes,
          revision: 3,
        }), { status: 200 });
      }
      getCount += 1;
      return new Response(JSON.stringify({
        defaults: deviceDefaults,
        accountDefaults: accountSnapshot,
        deviceDefaults,
        deviceOverrideEnabled: true,
        scope: 'device',
        writableScope: supportedScopes.includes('account') ? 'account' : 'device',
        supportedScopes,
        revision: conflictOnFirstPut && getCount > 1 ? 2 : 1,
      }), { status: 200 });
    }));

    const handlers = createExecutionPoolMcpToolHandlers(caller, {
      isProjectBrain: () => true,
      getScopedDefaults: (_c, scope) => readSupervisorDefaultsForScope(scope),
      setDefaultsWithResult: (_c, mutate, opts) => updateSupervisorDefaultsCacheWithResult(mutate, opts),
      switchMatchingSessions,
    });

    const dryAccount = await handlers[EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS]({
      switches: [{ provider: 'codex-sdk', fromModel: 'gpt-5.0', toModel: 'gpt-5.5' }],
      scope: 'account',
      dryRun: true,
    });
    expect(dryAccount).toMatchObject({
      status: 'ok',
      dryRun: true,
      changed: true,
      scope: 'account',
      matchedEntries: [expect.objectContaining({ before: expect.objectContaining({ model: 'gpt-5.0' }) })],
    });
    expect(putCount).toBe(0);

    supportedScopes = ['device'];
    const dryDowngraded = await handlers[EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS]({
      switches: [{ provider: 'codex-sdk', fromModel: 'gpt-5.0', toModel: 'gpt-5.5' }],
      scope: 'account',
      dryRun: true,
    });
    expect(dryDowngraded).toMatchObject({
      status: 'ok',
      dryRun: true,
      changed: false,
      scope: 'device',
      accountUpdateFailed: true,
      downgradedFromScope: 'account',
    });
    expect(putCount).toBe(0);

    supportedScopes = ['account', 'device'];
    const noMatchApply = await handlers[EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS]({
      switches: [{ provider: 'codex-sdk', fromModel: 'gpt-9.9', toModel: 'gpt-5.5' }],
      switchSessions: true,
    });
    expect(noMatchApply).toMatchObject({
      status: 'ok',
      dryRun: false,
      configUpdated: false,
      changed: false,
      sessionResults: [],
    });
    expect(putCount).toBe(0);
    expect(switchMatchingSessions).not.toHaveBeenCalled();

    const sameTargetApply = await handlers[EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS]({
      switches: [{ provider: 'codex-sdk', fromModel: 'gpt-5.2', toModel: 'gpt-5.2' }],
      switchSessions: true,
    });
    expect(sameTargetApply).toMatchObject({
      status: 'ok',
      dryRun: false,
      configUpdated: false,
      changed: false,
      sessionResults: [],
    });
    expect(putCount).toBe(0);
    expect(switchMatchingSessions).not.toHaveBeenCalled();

    conflictOnFirstPut = true;
    getCount = 0;
    const retryNoop = await handlers[EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS]({
      switches: [{ provider: 'codex-sdk', fromModel: 'gpt-5.0', toModel: 'gpt-5.5' }],
      scope: 'account',
      switchSessions: true,
    });
    expect(retryNoop).toMatchObject({
      status: 'ok',
      dryRun: false,
      configUpdated: false,
      changed: false,
      sessionResults: [],
    });
    expect(putCount).toBe(1);
    expect(switchMatchingSessions).not.toHaveBeenCalled();
  });

  it('wires scoped dryRun reads and skipPutIfUnchanged through createMemoryMcpServer for local and legacy 404 fallback paths', async () => {
    const accountDefaults = makeDefaults([
      { provider: 'codex-sdk', model: 'gpt-5.4', role: 'executor' },
    ]);
    const deviceDefaults = makeDefaults([
      { provider: 'codex-sdk', model: 'gpt-5.2', role: 'auditor' },
    ]);
    let putCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PUT') {
        putCount += 1;
        return new Response(JSON.stringify({ ok: false, error: 'unexpected PUT' }), { status: 500 });
      }
      return new Response(JSON.stringify({
        defaults: deviceDefaults,
        accountDefaults,
        deviceDefaults,
        deviceOverrideEnabled: true,
        scope: 'device',
        writableScope: 'account',
        supportedScopes: ['account', 'device'],
        revision: 1,
      }), { status: 200 });
    }));

    const callRegistered = async (legacy404: boolean, args: Record<string, unknown>) => {
      const server = createMemoryMcpServer(
        caller,
        legacy404
          ? {
              invokeDaemonExecutionPoolTool: async () => {
                throw Object.assign(new Error('legacy hook status 404'), { statusCode: 404 });
              },
            }
          : {},
        {},
        { isProjectBrain: () => true },
        { toolCatalogMode: 'static_full' },
      );
      const client = new Client({ name: 'pool-switch-reg-test', version: '1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
      try {
        const res = await client.callTool({
          name: EXECUTION_POOL_MCP_TOOLS.SWITCH_MODELS,
          arguments: args,
        });
        return (res as { structuredContent?: Record<string, unknown> }).structuredContent;
      } finally {
        await Promise.all([client.close(), server.close()]);
      }
    };

    // Local registration: scope=account dryRun reads accountDefaults (gpt-5.4), never deviceDefaults (gpt-5.2)
    expect(await callRegistered(false, {
      switches: [{ provider: 'codex-sdk', fromModel: 'gpt-5.4', toModel: 'gpt-5.5' }],
      scope: 'account',
      dryRun: true,
    })).toMatchObject({
      status: 'ok',
      dryRun: true,
      configUpdated: false,
      changed: true,
      scope: 'account',
      matchedEntries: [expect.objectContaining({ before: expect.objectContaining({ model: 'gpt-5.4' }) })],
    });
    expect(putCount).toBe(0);

    // Local & legacy 404 fallback: no-match and same-target never PUT
    for (const legacy404 of [false, true]) {
      expect(await callRegistered(legacy404, {
        switches: [{ provider: 'codex-sdk', fromModel: 'gpt-9.9', toModel: 'gpt-5.5' }],
      })).toMatchObject({
        status: 'ok',
        dryRun: false,
        configUpdated: false,
        changed: false,
      });
      expect(await callRegistered(legacy404, {
        switches: [{ provider: 'codex-sdk', fromModel: 'gpt-5.2', toModel: 'gpt-5.2' }],
      })).toMatchObject({
        status: 'ok',
        dryRun: false,
        configUpdated: false,
        changed: false,
      });
      expect(putCount).toBe(0);
    }
  });
});
