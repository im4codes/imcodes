import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS,
  buildExecutionPoolRecommendations,
  buildSupervisionExecutionCapabilityId,
  classifySdkModelTiers,
  evaluateSupervisionExecutionBinding,
  mayFinalizeEconomyAssignment,
  migrateLegacySupervisionExecutionPools,
  normalizeSupervisionExecutionConfig,
  normalizeSupervisionExecutionModel,
  normalizeSupervisionExecutionPools,
  planSupervisionExecutionCapacity,
  resolveClaudeExecutionModelForSwitch,
  supervisionExecutionConfigRole,
  supervisionExecutionModelMatches,
  evaluateSupervisionObservedIdentity,
  evaluateSupervisionAutomationPoolGate,
  buildSupervisionPoolGateGuidance,
  SUPERVISION_AUTOMATION_POOL_GATE_REASONS,
  SUPERVISION_AUDIT_ROUTING_REASONS,
  resolveSupervisionTierPair,
  supervisionTierPriority,
  evaluateSupervisionExecutionBinding,
  type ExecutionPoolSdkSummary,
  type LearnedModelTierRecord,
  type SupervisionExecutionConfig,
} from '../../shared/supervision-execution-pool.js';
import { configFromExecutionPoolEntry } from '../../shared/execution-pool-mcp.js';
import { normalizeClaudeSdkModelForProvider } from '../../src/agent/sdk-runtime-config.js';
import { configMatchesSession } from '../../src/daemon/supervision-auto-provision.js';
import { listTaskPairCandidates } from '../../src/daemon/task-pairs/pool.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import { SUPERVISION_SUPPORTED_UI_LOCALES } from '../../shared/supervision-config.js';

function config(agentType: string, providerFamily: string, model: string, ccPresetId?: string): SupervisionExecutionConfig {
  const runtimeType = 'transport' as const;
  return {
    agentType,
    providerFamily,
    model,
    runtimeType,
    ...(ccPresetId ? { ccPresetId } : {}),
    capabilityId: buildSupervisionExecutionCapabilityId({ agentType, providerFamily, model, runtimeType, ...(ccPresetId ? { ccPresetId } : {}) }),
  };
}
const opus = config('claude-code-sdk', 'anthropic', 'opus[1M]');
const gpt56 = config('codex-sdk', 'openai', 'gpt-5.6');
const pools = normalizeSupervisionExecutionPools({
  state: 'configured',
  primaryDevelopmentPool: { configs: [opus, gpt56] },
  economyTaskPool: { configs: [] },
});
const actual = (entry: SupervisionExecutionConfig, overrides = {}) => ({
  sessionName: 'deck_alpha_w1', sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-1',
  agentType: entry.agentType, providerFamily: entry.providerFamily, runtimeType: entry.runtimeType, model: entry.model,
  ...(entry.ccPresetId ? { ccPresetId: entry.ccPresetId } : {}),
  ...overrides,
});

describe('supervision execution pools', () => {
  it('preserves an explicit role when capability-id dedupe sees a role-less duplicate', () => {
    const duplicate = { ...gpt56, role: 'executor' as const };
    const normalized = normalizeSupervisionExecutionPools({
      state: 'configured',
      primaryDevelopmentPool: { configs: [duplicate, gpt56] },
      economyTaskPool: { configs: [] },
    });
    expect(normalized.primaryDevelopmentPool.configs).toHaveLength(1);
    expect(normalized.primaryDevelopmentPool.configs[0]?.role).toBe('executor');
  });

  it('supersedes legacy process runtime when modern transport runtime exists for the same model, preserving explicit role', () => {
    const legacySolProcess: SupervisionExecutionConfig = {
      agentType: 'codex',
      providerFamily: 'openai',
      runtimeType: 'process',
      model: 'gpt-6.1-sol',
      capabilityId: buildSupervisionExecutionCapabilityId({ agentType: 'codex', providerFamily: 'openai', runtimeType: 'process', model: 'gpt-6.1-sol' }),
    };
    const modernSolTransport: SupervisionExecutionConfig = {
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      runtimeType: 'transport',
      model: 'gpt-6.1-sol',
      role: 'auditor',
      capabilityId: buildSupervisionExecutionCapabilityId({ agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-6.1-sol' }),
    };
    const normalized = normalizeSupervisionExecutionPools({
      state: 'configured',
      primaryDevelopmentPool: { configs: [legacySolProcess, modernSolTransport] },
      economyTaskPool: { configs: [] },
    });
    expect(normalized.primaryDevelopmentPool.configs).toHaveLength(1);
    expect(normalized.primaryDevelopmentPool.configs[0]).toMatchObject({
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      model: 'gpt-6.1-sol',
      role: 'auditor',
    });
  });

  it('never widens or clears an explicit modern role across conflicting legacy roles, both orderings and pools (F1)', () => {
    function makeEntry(agentType: string, runtimeType: 'process' | 'transport', role?: SupervisionExecutionPoolRole, ccPresetId?: string): SupervisionExecutionConfig {
      const c = { agentType, runtimeType, providerFamily: 'openai', model: 'gpt-6.1-sol', role, ccPresetId };
      return { ...c, capabilityId: buildSupervisionExecutionCapabilityId(c) };
    }

    // 1. Conflicting roles: modern role must never be widened to both or erased
    for (const role of ['executor', 'auditor'] as const) {
      const oppositeRole = role === 'executor' ? 'auditor' : 'executor';
      const modern = makeEntry('codex-sdk', 'transport', role);
      const legacy = makeEntry('codex', 'process', oppositeRole);

      for (const configs of [[modern, legacy], [legacy, modern]]) {
        const out = normalizeSupervisionExecutionPools({
          state: 'configured',
          primaryDevelopmentPool: { configs },
          economyTaskPool: { configs: [] },
        }).primaryDevelopmentPool.configs;
        expect(out).toHaveLength(1);
        expect(out[0]?.agentType).toBe('codex-sdk');
        expect(out[0]?.role).toBe(role);
      }
    }

    // 2. Modern without role inherits legacy role
    const modernNoRole = makeEntry('codex-sdk', 'transport', undefined);
    const legacyExecutor = makeEntry('codex', 'process', 'executor');
    for (const configs of [[modernNoRole, legacyExecutor], [legacyExecutor, modernNoRole]]) {
      const out = normalizeSupervisionExecutionPools({
        state: 'configured',
        primaryDevelopmentPool: { configs },
        economyTaskPool: { configs: [] },
      }).primaryDevelopmentPool.configs;
      expect(out).toHaveLength(1);
      expect(out[0]?.role).toBe('executor');
    }

    // 3. Preset isolation: distinct ccPresetId entries are not collapsed
    const modernPreset = makeEntry('codex-sdk', 'transport', 'auditor', 'review-preset');
    const legacyNoPreset = makeEntry('codex', 'process', 'executor');
    const withPreset = normalizeSupervisionExecutionPools({
      state: 'configured',
      primaryDevelopmentPool: { configs: [modernPreset, legacyNoPreset] },
      economyTaskPool: { configs: [] },
    }).primaryDevelopmentPool.configs;
    expect(withPreset).toHaveLength(2);

    // 4. Multiple legacy entries: conflicting legacy roles leave modern Both role intact, order-independent (F1-R2)
    const modernBoth = makeEntry('codex-sdk', 'transport', undefined);
    const legacyExec = makeEntry('codex', 'process', 'executor');
    const legacyAudit = makeEntry('opencode', 'process', 'auditor');

    for (const poolKind of ['primaryDevelopmentPool', 'economyTaskPool'] as const) {
      for (const order of [
        [modernBoth, legacyExec, legacyAudit],
        [modernBoth, legacyAudit, legacyExec],
        [legacyExec, modernBoth, legacyAudit],
        [legacyAudit, legacyExec, modernBoth],
      ]) {
        const poolOutput = normalizeSupervisionExecutionPools({
          state: 'configured',
          primaryDevelopmentPool: { configs: [] },
          economyTaskPool: { configs: [] },
          [poolKind]: { configs: order },
        })[poolKind].configs;

        expect(poolOutput).toHaveLength(1);
        const modernResult = poolOutput[0]!;
        expect(modernResult.agentType).toBe('codex-sdk');
        expect(supervisionExecutionConfigRole(modernResult)).toBe('both');
      }

      // If multiple legacy entries agree on the same role, inherit that agreed role
      const legacyExec2 = makeEntry('opencode', 'process', 'executor');
      const agreedOutput = normalizeSupervisionExecutionPools({
        state: 'configured',
        primaryDevelopmentPool: { configs: [] },
        economyTaskPool: { configs: [] },
        [poolKind]: { configs: [modernBoth, legacyExec, legacyExec2] },
      })[poolKind].configs;
      expect(agreedOutput).toHaveLength(1);
      expect(agreedOutput[0]?.role).toBe('executor');
    }
  });

  it('resolves the ordered Luna/Sol tier before lower-priority families', () => {
    const entries = [
      config('deepseek-sdk', 'deepseek', 'deepseek-pro'),
      config('codex-sdk', 'openai', 'gpt-6-sol'),
      config('codex-sdk', 'openai', 'gpt-6-luna'),
      config('claude-code-sdk', 'anthropic', 'claude-sonnet'),
      config('claude-code-sdk', 'anthropic', 'claude-haiku'),
    ];
    const pair = resolveSupervisionTierPair(entries);
    expect(pair.executor?.model).toBe('gpt-6-luna');
    expect(pair.auditor?.model).toBe('gpt-6-sol');
    expect(supervisionTierPriority(entries[2]!, 'executor')).toBe(0);
  });

  it('matches versioned Claude and DeepSeek family ids', () => {
    const entries = [
      config('claude-code-sdk', 'anthropic', 'claude-3-5-sonnet'),
      config('claude-code-sdk', 'anthropic', 'claude-3-haiku'),
      config('deepseek-sdk', 'deepseek', 'deepseek-v4-flash-free'),
      config('deepseek-sdk', 'deepseek', 'deepseek-v4-pro'),
    ];
    expect(resolveSupervisionTierPair(entries).executor?.model).toBe('claude-3-haiku');
    expect(resolveSupervisionTierPair(entries).auditor?.model).toBe('claude-3-5-sonnet');
  });
  it('keeps migration narrow and never auto-enables small or 27B models', () => {
    expect(migrateLegacySupervisionExecutionPools({ backend: 'codex-sdk', model: 'gpt-5.6' }).primaryDevelopmentPool.configs).toEqual([gpt56]);
    for (const model of ['gpt-5.3-codex-spark', 'gpt-5.4-mini', 'qwen-27b']) {
      expect(migrateLegacySupervisionExecutionPools({ backend: 'codex-sdk', model }).state).toBe('legacy_unconfigured');
    }
  });

  it('accepts either selected vendor and fails closed for unselected, drift, unknown and the current 27B session', () => {
    expect(evaluateSupervisionExecutionBinding({ pools, pool: 'primary', actual: actual(opus) }).ok).toBe(true);
    expect(evaluateSupervisionExecutionBinding({ pools, pool: 'primary', actual: actual(gpt56) }).ok).toBe(true);
    expect(evaluateSupervisionExecutionBinding({ pools, pool: 'primary', actual: actual(config('gemini-sdk', 'gemini', 'gemini-2.5-pro')) })).toEqual({ ok: false, reason: 'unselected_config' });
    expect(evaluateSupervisionExecutionBinding({ pools, pool: 'primary', actual: actual(gpt56, { model: 'gpt-5.5' }), requestedCapabilityId: gpt56.capabilityId })).toEqual({ ok: false, reason: 'identity_mismatch' });
    expect(evaluateSupervisionExecutionBinding({ pools, pool: 'primary', actual: actual(gpt56, { model: undefined }) })).toEqual({ ok: false, reason: 'unknown_model' });
    // Session exclusion is OBSERVED CONFIG POLICY, not a literal: the same
    // session binds normally unless the operator pins it through config.
    expect(evaluateSupervisionExecutionBinding({ pools, pool: 'primary', actual: actual(gpt56, { sessionName: 'deck_sub_2x4j6f3j' }) }).ok).toBe(true);
    expect(evaluateSupervisionExecutionBinding({
      pools, pool: 'primary', actual: actual(gpt56, { sessionName: 'deck_sub_2x4j6f3j' }),
      excludedSessionNames: ['deck_sub_2x4j6f3j'],
    })).toEqual({ ok: false, reason: 'excluded_session' });
  });

  // ── observed-vs-canonical model namespace ────────────────────────────────
  // Pool configs are written in the canonical picker namespace; the daemon
  // observes a versioned id. Raw equality between the two can never hold, which
  // pinned the primary pool at identity_mismatch permanently.
  it.each([['claude-opus-5'], ['claude-opus-5[1m]'], ['opus'], ['opus[1M]']])(
    'binds an observed %s to the canonical opus[1M] config',
    (observed) => {
      const result = evaluateSupervisionExecutionBinding({
        pools, pool: 'primary', actual: actual(opus, { model: observed }),
      });
      expect(result).toMatchObject({ ok: true, requested: { model: 'opus[1M]' } });
    },
  );

  it('only normalizes within the Claude Code family, never across agent types', () => {
    // The gate matters for a NON-Claude agentType hosting a model whose NAME
    // would normalize -- e.g. a third-party harness proxying a Claude id.
    // Without the gate that id silently collapses into the Claude bucket and
    // takes on a Claude capabilityId it has no right to.
    expect(normalizeSupervisionExecutionModel('claude-code-sdk', 'claude-opus-5')).toBe('opus[1M]');
    expect(normalizeSupervisionExecutionModel('deepseek-harness', 'claude-opus-5')).toBe('claude-opus-5');
    expect(normalizeSupervisionExecutionModel('cursor-headless', 'claude-sonnet-9')).toBe('claude-sonnet-9');
    expect(buildSupervisionExecutionCapabilityId({ agentType: 'deepseek-harness', providerFamily: 'deepseek-harness', runtimeType: 'transport', model: 'claude-opus-5' }))
      .toContain('claude-opus-5');
  });

  it('keeps ordinary capability ids stable and binds CC presets as a distinct canonical axis', () => {
    expect(gpt56.capabilityId).toBe('supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6');
    const presetA = config('claude-code-sdk', 'anthropic', 'MiniMax-M3', 'preset-a');
    const presetB = config('claude-code-sdk', 'anthropic', 'MiniMax-M3', 'preset-b');
    expect(presetA.capabilityId).not.toBe(presetB.capabilityId);
    expect(presetA.capabilityId).toContain('supervision-exec-v1-cc-preset:transport:claude-code-sdk:anthropic:preset-a:');
    expect(normalizeSupervisionExecutionConfig(presetA)).toEqual(presetA);
    expect(normalizeSupervisionExecutionPools({
      state: 'configured',
      primaryDevelopmentPool: { configs: [presetA, { ...presetA }] },
      economyTaskPool: { configs: [presetB] },
    })).toMatchObject({
      primaryDevelopmentPool: { configs: [presetA] },
      economyTaskPool: { configs: [presetB] },
    });
  });

  it('keeps a pool entry authored with its exact live model id, instead of silently dropping it (tsk_cd_model_list_unified)', () => {
    // These entries are authored the way an e2e/config file naturally would --
    // the capabilityId built from the SAME literal (uncanonicalized) model as
    // the `model` field -- rather than through `buildSupervisionExecutionCapabilityId`,
    // which would collapse `claude-opus-4-7` into the generic `opus[1M]` bucket.
    // Before the fix, `claude-opus-4-7` silently vanished from the pool while
    // `gpt-6-astra` (a non-Claude agentType, never collapsed) survived.
    const liveClaude = {
      agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport' as const,
      model: 'claude-opus-4-7', role: 'auditor' as const,
      capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:claude-opus-4-7',
    };
    const liveCodex = {
      agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport' as const,
      model: 'gpt-6-astra', role: 'executor' as const,
      capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-6-astra',
    };
    const normalizedPools = normalizeSupervisionExecutionPools({
      state: 'configured',
      primaryDevelopmentPool: { configs: [liveClaude, liveCodex] },
      economyTaskPool: { configs: [] },
    });
    // Neither entry was silently dropped. `gpt-6-astra` (a non-Claude
    // agentType) keeps its exact literal id; `claude-opus-4-7` collapses to
    // the canonical `opus[1M]` bucket, same as any other Claude Code family
    // alias -- that collapsing is deliberate, existing, tested behavior (see
    // "binds an observed ... to the canonical opus[1M] config" above). The
    // bug was outright rejection of the whole entry, not this collapsing.
    expect(normalizedPools.primaryDevelopmentPool.configs).toHaveLength(2);
    const claudeEntry = normalizedPools.primaryDevelopmentPool.configs.find((c) => c.agentType === 'claude-code-sdk')!;
    const codexEntry = normalizedPools.primaryDevelopmentPool.configs.find((c) => c.agentType === 'codex-sdk')!;
    expect(claudeEntry.model).toBe('opus[1M]');
    expect(codexEntry.model).toBe('gpt-6-astra');
    expect(supervisionExecutionConfigRole(claudeEntry)).toBe('auditor');
    expect(supervisionExecutionConfigRole(codexEntry)).toBe('executor');
    // Picked for its role: a session actually running the live model id
    // binds to its pool entry (both sides are normalized for comparison).
    expect(evaluateSupervisionExecutionBinding({
      pools: normalizedPools, pool: 'primary',
      actual: actual(claudeEntry, { model: 'claude-opus-4-7' }),
    })).toMatchObject({ ok: true, requested: { model: 'opus[1M]' } });
    expect(evaluateSupervisionExecutionBinding({
      pools: normalizedPools, pool: 'primary', actual: actual(codexEntry),
    })).toMatchObject({ ok: true, requested: { model: 'gpt-6-astra' } });
  });

  it('still refuses an identity-laundered capabilityId that matches neither the literal nor the canonical derivation', () => {
    const preset = config('claude-code-sdk', 'anthropic', 'MiniMax-M3', 'preset-a');
    expect(normalizeSupervisionExecutionConfig({ ...preset, capabilityId: opus.capabilityId })).toBeUndefined();
  });

  it('fails closed for malformed, unsupported, missing, or mismatched CC preset identity', () => {
    const preset = config('claude-code-sdk', 'anthropic', 'MiniMax-M3', 'preset-a');
    for (const ccPresetId of ['', ' preset-a', 'preset-a ', null, 7]) {
      expect(normalizeSupervisionExecutionConfig({ ...preset, ccPresetId }), String(ccPresetId)).toBeUndefined();
    }
    expect(() => buildSupervisionExecutionCapabilityId({
      agentType: 'openclaw', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6', ccPresetId: 'preset-a',
    })).toThrow('invalid_supervision_execution_cc_preset');
    expect(buildSupervisionExecutionCapabilityId({
      agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6', ccPresetId: 'preset-a',
    })).toBe('supervision-exec-v1-cc-preset:transport:codex-sdk:openai:preset-a:gpt-5.6');
    expect(normalizeSupervisionExecutionConfig({ ...preset, capabilityId: opus.capabilityId })).toBeUndefined();

    expect(evaluateSupervisionObservedIdentity({ config: preset, actual: actual(preset), pool: 'primary' }))
      .toEqual({ ok: true });
    for (const ccPresetId of [undefined, 'preset-b', ' preset-a']) {
      expect(evaluateSupervisionObservedIdentity({
        config: preset,
        actual: { ...actual(preset), ccPresetId } as never,
        pool: 'primary',
      }), String(ccPresetId)).toEqual({ ok: false, reason: 'identity_mismatch' });
    }
    expect(evaluateSupervisionObservedIdentity({
      config: opus,
      actual: { ...actual(opus), ccPresetId: 'preset-a' },
      pool: 'primary',
    })).toEqual({ ok: false, reason: 'identity_mismatch' });
  });

  it('never folds a third-party model hosted on claude-code-sdk into a Claude bucket', () => {
    // claude-code-sdk also hosts MiniMax-M3 / qwen3.8-27b. Those must stay verbatim.
    const mini = config('claude-code-sdk', 'anthropic', 'MiniMax-M3');
    expect(mini.model).toBe('MiniMax-M3');
    const withMini = normalizeSupervisionExecutionPools({
      state: 'configured', primaryDevelopmentPool: { configs: [mini] }, economyTaskPool: { configs: [] },
    });
    expect(evaluateSupervisionExecutionBinding({ pools: withMini, pool: 'primary', actual: actual(mini) }))
      .toMatchObject({ ok: true, requested: { model: 'MiniMax-M3' } });
    // ...and a genuinely different model still fails closed.
    expect(evaluateSupervisionExecutionBinding({ pools: withMini, pool: 'primary', actual: actual(mini, { model: 'gpt-5.6' }) }).ok)
      .toBe(false);
  });

  it('treats two sessions on the same excluded model identically', () => {
    // The old hardcoded list pinned ONE of two live qwen3.8-27b sessions, so
    // identical runtimes got opposite treatment purely by id.
    for (const sessionName of ['deck_sub_2x4j6f3j', 'deck_sub_2a4p2a40']) {
      expect(evaluateSupervisionExecutionBinding({
        pools, pool: 'primary', actual: actual(opus, { model: 'qwen3.8-27b', sessionName }),
      }), sessionName).toEqual({ ok: false, reason: 'excluded_model' });
    }
  });

  it('migrates any observed backend+model without a hardcoded id allowlist', () => {
    // The live Claude id migrates even though it is not the canonical literal.
    expect(migrateLegacySupervisionExecutionPools({ backend: 'claude-code-sdk', model: 'claude-opus-5' }))
      .toMatchObject({ state: 'configured', primaryDevelopmentPool: { configs: [{ model: 'opus[1M]', providerFamily: 'anthropic' }] } });
    expect(migrateLegacySupervisionExecutionPools({ backend: 'codex-sdk', model: 'gpt-5.6-sol' }))
      .toMatchObject({ state: 'configured', primaryDevelopmentPool: { configs: [{ model: 'gpt-5.6-sol', providerFamily: 'openai' }] } });
    expect(migrateLegacySupervisionExecutionPools({
      backend: 'codex-sdk',
      model: 'gpt-6-luna',
      executionPools: { state: 'legacy_unconfigured' },
    })).toMatchObject({ state: 'legacy_unconfigured', primaryDevelopmentPool: { configs: [] } });
  });

  it('binds a legacy-migrated pool to the canonical live provider identity', () => {
    const migrated = migrateLegacySupervisionExecutionPools({
      backend: 'claude-code-sdk',
      model: 'claude-opus-5',
    });
    const selected = migrated.primaryDevelopmentPool.configs[0];
    expect(selected).toMatchObject({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      model: 'opus[1M]',
    });
    expect(evaluateSupervisionExecutionBinding({
      pools: migrated,
      pool: 'primary',
      actual: {
        sessionName: 'deck_alpha_w1',
        sessionInstanceId: 'instance-1',
        runtimeEpoch: 'epoch-1',
        agentType: 'claude-code-sdk',
        providerFamily: 'anthropic',
        runtimeType: 'transport',
        model: 'claude-opus-5',
      },
      requestedCapabilityId: selected?.capabilityId,
    })).toMatchObject({ ok: true, requested: { providerFamily: 'anthropic' } });
  });

  it('keeps economy fail-closed and prevents direct finalization', () => {
    expect(evaluateSupervisionExecutionBinding({ pools: { ...pools, economyTaskPool: { ...pools.economyTaskPool, configs: [gpt56] } }, pool: 'economy', actual: actual(gpt56) })).toEqual({ ok: false, reason: 'economy_policy_required' });
    expect(mayFinalizeEconomyAssignment({ pool: 'economy', primaryReviewPassed: false, crossVendorAuditPassed: true })).toBe(false);
    expect(mayFinalizeEconomyAssignment({ pool: 'economy', primaryReviewPassed: true, crossVendorAuditPassed: true })).toBe(true);
  });

  it('exports NO audit-route selector: the Brain chooses auditors, not the daemon', async () => {
    // Architecture guard. A daemon-side selector used to live here and pick a
    // cross-vendor auditor. It must not come back, and it must not come back
    // renamed -- so this asserts on SHAPE, not just on the old name.
    const mod = await import('../../shared/supervision-execution-pool.js') as Record<string, unknown>;
    expect(Object.keys(mod)).not.toContain('selectSupervisionAuditRoute');
    const selectorish = Object.keys(mod).filter((name) => /(select|choose|pick|route).*(audit|vendor|auditor)/i.test(name)
      || /(audit|vendor|auditor).*(select|choose|pick|route)/i.test(name));
    expect(selectorish, `daemon must not select auditors: ${selectorish.join(', ')}`).toEqual([]);
    // The Brain's stated reason is still persistable -- that is not selection.
    expect(SUPERVISION_AUDIT_ROUTING_REASONS.length).toBeGreaterThan(0);
  });

  const definition = pools.primaryDevelopmentPool;
  const base = { pool: 'primary' as const, definition, candidates: [] as never[], activeAssignments: 0, activeSpawned: 0, providerCapacity: { anthropic: { total: 3, inUse: 1 }, openai: { total: 2, inUse: 1 } }, parentSessionName: 'deck_alpha_brain', parentRunId: 'run-1', parentStage: 'implementation', idempotencyKey: 'spawn-1', now: 100 };

  it('reuses first, spawns same selected config idempotently, and enforces limits/headroom', () => {
    const spawned = planSupervisionExecutionCapacity(base);
    expect(spawned).toMatchObject({ action: 'spawn', request: { selectedConfig: opus, pool: 'primary' }, idempotentReplay: false });
    if (spawned.action !== 'spawn') throw new Error('expected spawn');
    expect(planSupervisionExecutionCapacity({ ...base, existingSpawnRequest: spawned.request })).toMatchObject({ action: 'spawn', idempotentReplay: true, request: spawned.request });
    expect(planSupervisionExecutionCapacity({ ...base, candidates: [{ config: gpt56, actual: actual(gpt56), available: true, limited: false, staleRuntime: false }] })).toMatchObject({ action: 'reuse' });
    expect(planSupervisionExecutionCapacity({ ...base, activeAssignments: definition.controls.maxConcurrency })).toEqual({ action: 'blocked', reason: 'max_concurrency' });
    expect(planSupervisionExecutionCapacity({ ...base, activeSpawned: definition.controls.maxSpawned })).toEqual({ action: 'blocked', reason: 'max_spawned' });
    expect(planSupervisionExecutionCapacity({ ...base, providerCapacity: { anthropic: { total: 2, inUse: 1 }, openai: { total: 2, inUse: 1 } } })).toEqual({ action: 'blocked', reason: 'audit_headroom' });
  });

  it('REFUSES reuse when the selected config and the OBSERVED identity disagree', () => {
    // Cx3 blocker: the slot is selected as Codex/gpt-5.6 but the session is
    // really running Claude/qwen3.8-27b. The old planner accepted any candidate
    // that merely HAD an `actual`, so this reused a foreign runtime.
    const impostor = {
      config: gpt56,
      actual: {
        sessionName: 'deck_alpha_w1', sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-1',
        agentType: 'claude-code-sdk', providerFamily: 'claude',
        runtimeType: 'transport' as const, model: 'qwen3.8-27b',
      },
      available: true, limited: false, staleRuntime: false,
    };
    const plan = planSupervisionExecutionCapacity({ ...base, candidates: [impostor] });
    expect(plan.action).not.toBe('reuse');
    expect(plan).toMatchObject({ action: 'spawn' });
  });

  it('REFUSES reuse on each identity axis independently', () => {
    const honest = actual(gpt56);
    const axes: Array<[string, Record<string, unknown>]> = [
      ['agentType', { agentType: 'claude-code-sdk' }],
      ['providerFamily', { providerFamily: 'claude' }],
      ['runtimeType', { runtimeType: 'process' }],
      ['model', { model: 'qwen3.8-27b' }],
      ['sessionInstanceId missing', { sessionInstanceId: '' }],
      ['runtimeEpoch missing', { runtimeEpoch: '' }],
      ['model unknown', { model: '' }],
    ];
    for (const [label, override] of axes) {
      const plan = planSupervisionExecutionCapacity({
        ...base,
        candidates: [{ config: gpt56, actual: { ...honest, ...override } as never, available: true, limited: false, staleRuntime: false }],
      });
      expect(plan.action, label).not.toBe('reuse');
    }
    // ...and the honest candidate still reuses, so the gate is not vacuous.
    expect(planSupervisionExecutionCapacity({
      ...base, candidates: [{ config: gpt56, actual: honest, available: true, limited: false, staleRuntime: false }],
    })).toMatchObject({ action: 'reuse' });
  });

  it('REFUSES a laundered capabilityId: canonical contract wins over candidate.config', () => {
    // Cx5 counterexample. The caller presents a Codex-shaped config object that
    // carries the SELECTED Claude capabilityId, with an `actual` that matches
    // its own forged config. The old planner looked the capabilityId up in a
    // Set and then validated `actual` against `candidate.config`, so the forged
    // pair agreed with itself and reused. Binding must be to the canonical
    // config resolved from the pool definition.
    const laundered = {
      config: { ...gpt56, capabilityId: opus.capabilityId },
      actual: actual(gpt56),
      available: true, limited: false, staleRuntime: false,
    };
    const plan = planSupervisionExecutionCapacity({ ...base, candidates: [laundered] });
    expect(plan.action).not.toBe('reuse');
    expect(plan).toMatchObject({ action: 'spawn' });
    // The honest canonical pairing still reuses, so this is not vacuous.
    expect(planSupervisionExecutionCapacity({
      ...base, candidates: [{ config: opus, actual: actual(opus), available: true, limited: false, staleRuntime: false }],
    })).toMatchObject({ action: 'reuse' });
  });

  it('REFUSES reuse when the candidate config drifts from the canonical contract', () => {
    for (const drift of [{ model: 'qwen3.8-27b' }, { providerFamily: 'openai' }, { agentType: 'codex-sdk' }]) {
      const candidate = {
        config: { ...opus, ...drift },
        actual: actual({ ...opus, ...drift } as never),
        available: true, limited: false, staleRuntime: false,
      };
      expect(planSupervisionExecutionCapacity({ ...base, candidates: [candidate] }).action,
        JSON.stringify(drift)).not.toBe('reuse');
    }
  });

  it('requires a nonempty observed sessionName, distinctly from exclusion', () => {
    const honest = actual(opus);
    for (const name of [undefined, '', '   ']) {
      expect(evaluateSupervisionObservedIdentity({
        config: opus, actual: { ...honest, sessionName: name as never }, pool: 'primary',
      }), String(name)).toEqual({ ok: false, reason: 'identity_mismatch' });
    }
    // A PRESENT but excluded name still reports excluded_session, not the
    // missing-identity reason — the two failures stay distinguishable.
    expect(evaluateSupervisionObservedIdentity({
      config: opus, actual: honest, pool: 'primary', excludedSessionNames: [honest.sessionName],
    })).toEqual({ ok: false, reason: 'excluded_session' });
    expect(evaluateSupervisionObservedIdentity({ config: opus, actual: honest, pool: 'primary' }))
      .toEqual({ ok: true });
  });

  it('REFUSES reuse of an excluded actual model or excluded session', () => {
    const honest = actual(opus);
    const excludedModel = planSupervisionExecutionCapacity({
      ...base,
      candidates: [{ config: opus, actual: { ...honest, model: 'qwen3.8-27b' } as never, available: true, limited: false, staleRuntime: false }],
    });
    expect(excludedModel.action).not.toBe('reuse');
    const excludedSession = planSupervisionExecutionCapacity({
      ...base,
      excludedSessionNames: ['deck_alpha_w1'],
      candidates: [{ config: opus, actual: honest, available: true, limited: false, staleRuntime: false }],
    });
    expect(excludedSession.action).not.toBe('reuse');
  });
});

describe('automatic supervision execution-pool gate', () => {
  function configuredPools() {
    return normalizeSupervisionExecutionPools({
      state: 'configured',
      primaryDevelopmentPool: {
        configs: [config('codex-sdk', 'openai', 'gpt-5.6-sol')],
        controls: {},
      },
      economyTaskPool: { configs: [], controls: {} },
    });
  }

  it('refuses automatic supervision until the pools are explicitly configured', () => {
    // legacy_unconfigured is what normalize() produces for any snapshot that
    // never opted in, so this is the state real upgraded installs are in.
    const legacy = normalizeSupervisionExecutionPools({});
    expect(legacy.state).toBe('legacy_unconfigured');
    const gate = evaluateSupervisionAutomationPoolGate(legacy);
    expect(gate.ok).toBe(false);
    expect(gate.ok === false && gate.reason)
      .toBe(SUPERVISION_AUTOMATION_POOL_GATE_REASONS.LEGACY_UNCONFIGURED);
  });

  it('fails closed on absent or malformed pool config rather than assuming a default', () => {
    for (const value of [null, undefined, {}, { state: 'configured' }]) {
      const gate = evaluateSupervisionAutomationPoolGate(
        value === null || value === undefined
          ? value
          : normalizeSupervisionExecutionPools(value),
      );
      expect(gate.ok).toBe(false);
    }
  });

  it('refuses a configured state that still selected no primary execution config', () => {
    const empty = normalizeSupervisionExecutionPools({
      state: 'configured',
      primaryDevelopmentPool: { configs: [], controls: {} },
      economyTaskPool: { configs: [], controls: {} },
    });
    expect(empty.state).toBe('configured');
    const gate = evaluateSupervisionAutomationPoolGate(empty);
    expect(gate.ok).toBe(false);
    expect(gate.ok === false && gate.reason)
      .toBe(SUPERVISION_AUTOMATION_POOL_GATE_REASONS.NO_POOL_SELECTED);
  });

  it('admits only an explicitly configured pool with a real selection', () => {
    expect(evaluateSupervisionAutomationPoolGate(configuredPools()).ok).toBe(true);
  });

  it('never silently falls back to a legacy migration to satisfy the gate', () => {
    // Migration may fill pool contents from an observed backend/model, but it
    // must not by itself unlock automation: only an explicit configured state
    // does, or the fail-closed rule is decorative.
    const migrated = migrateLegacySupervisionExecutionPools({
      backend: 'codex-sdk',
      model: 'gpt-5.6-sol',
      executionPools: {},
    });
    if (migrated.state !== 'configured') {
      expect(evaluateSupervisionAutomationPoolGate(migrated).ok).toBe(false);
    }
  });

  it('gives seven-language guidance for every refusal reason', () => {
    const reasons = Object.values(SUPERVISION_AUTOMATION_POOL_GATE_REASONS);
    expect(reasons.length).toBeGreaterThanOrEqual(2);
    for (const reason of reasons) {
      const seen = new Set<string>();
      for (const locale of SUPERVISION_SUPPORTED_UI_LOCALES) {
        const text = buildSupervisionPoolGateGuidance(reason, locale);
        expect(text.length).toBeGreaterThan(0);
        seen.add(text);
      }
      // Seven distinct locales must not collapse to one untranslated string.
      expect(seen.size).toBe(SUPERVISION_SUPPORTED_UI_LOCALES.length);
    }
  });
});

describe('bare backend model normalization', () => {
  it.each(['agy', 'agy-sdk', ' AGY-SDK ', 'AGY'])('normalizes AGY alias %s', (model) => {
    expect(normalizeSupervisionExecutionModel('agy-sdk', model)).toBe('gemini-4-hydrogen-high');
  });
  it.each(['codex', 'codex-sdk', ' CODEX-SDK ', 'CODEX'])('normalizes Codex alias %s', (model) => {
    for (const agentType of ['codex-sdk', 'codex']) {
      expect(normalizeSupervisionExecutionModel(agentType, model)).toBe('gpt-6-sol');
    }
  });
  it.each(['MiniMax-M3', 'qwen3.8-27b', 'codex-mini-latest'])('preserves real/preset model %s', (model) => {
    for (const agentType of ['claude-code-sdk', 'codex-sdk', 'agy-sdk']) {
      expect(normalizeSupervisionExecutionModel(agentType, model)).toBe(model);
    }
  });
  it('does not rewrite aliases hosted on another backend', () => {
    expect(normalizeSupervisionExecutionModel('codex-sdk', 'agy-sdk')).toBe('agy-sdk');
    expect(normalizeSupervisionExecutionModel('agy-sdk', 'codex-sdk')).toBe('codex-sdk');
  });
  it.each([
    ['agy-sdk', 'google', 'agy-sdk', 'gemini-4-hydrogen-high'],
    ['codex-sdk', 'openai', 'codex-sdk', 'gpt-6-sol'],
  ])('canonicalizes persisted %s configs and capability ids', (agentType, providerFamily, model, expected) => {
    const config = normalizeSupervisionExecutionConfig({
      agentType, providerFamily, runtimeType: 'transport', model,
      capabilityId: `supervision-exec-v1:transport:${agentType}:${providerFamily}:${model}`,
    });
    expect(config?.model).toBe(expected);
    expect(config?.capabilityId).toBe(`supervision-exec-v1:transport:${agentType}:${providerFamily}:${expected}`);
  });
});

describe('deprecated gemini execution pool compatibility', () => {
  it('drops persisted gemini and gemini-sdk configs gracefully during pool normalization and skips legacy migration', () => {
    const normalized = normalizeSupervisionExecutionPools({
      state: 'configured',
      primaryDevelopmentPool: {
        configs: [
          {
            agentType: 'gemini',
            providerFamily: 'google',
            runtimeType: 'process',
            model: 'gemini-2.5-pro',
            capabilityId: 'supervision-exec-v1:process:gemini:google:gemini-2.5-pro',
          },
          {
            agentType: 'gemini-sdk',
            providerFamily: 'google',
            runtimeType: 'transport',
            model: 'gemini-2.5-flash',
            capabilityId: 'supervision-exec-v1:transport:gemini-sdk:google:gemini-2.5-flash',
          },
          opus,
        ],
      },
      economyTaskPool: { configs: [] },
    });
    expect(normalized.primaryDevelopmentPool.configs).toEqual([opus]);
    expect(normalizeSupervisionExecutionConfig({
      agentType: 'gemini-sdk',
      providerFamily: 'google',
      runtimeType: 'transport',
      model: 'gemini-2.5-pro',
      capabilityId: 'supervision-exec-v1:transport:gemini-sdk:google:gemini-2.5-pro',
    })).toBeUndefined();

    const migratedGemini = migrateLegacySupervisionExecutionPools({ backend: 'gemini', model: 'gemini-2.5-pro' });
    expect(migratedGemini.state).toBe('legacy_unconfigured');
    expect(migratedGemini.primaryDevelopmentPool.configs).toEqual([]);
  });
});

describe('dynamic model tier classification & cross-SDK recommendations', () => {
  it('dynamically ranks future versioned models without hardcoded model lists', () => {
    const codex = classifySdkModelTiers('codex-sdk', [
      'gpt-6-sol',
      'gpt-6.2-sol',
      'gpt-7.5-sol',
      'gpt-8-sol',
      'gpt-5.6',
      'gpt-6-luna',
      'gpt-8-luna',
    ]);
    expect(codex.tiers).toEqual({
      flagship: 'gpt-8-sol',
      secondary: 'gpt-8-sol',
      economy: 'gpt-8-luna',
    });
    expect(codex.unknownModels).toEqual([]);

    const codexWithFutureFlagship = classifySdkModelTiers('codex-sdk', [
      'gpt-8-astra',
      'gpt-7.5-sol',
      'gpt-7.5-luna',
    ]);
    expect(codexWithFutureFlagship.tiers).toEqual({
      flagship: 'gpt-8-astra',
      secondary: 'gpt-7.5-sol',
      economy: 'gpt-7.5-luna',
    });

    const agy = classifySdkModelTiers('agy-sdk', [
      'gemini-4-hydrogen-high',
      'gemini-5-hydrogen-high',
      'gemini-6-helium-high',
      'gemini-3.8-flash-high',
      'gemini-6-flash-high',
    ]);
    expect(agy.tiers).toEqual({
      flagship: 'gemini-6-helium-high',
      secondary: 'gemini-5-hydrogen-high',
      economy: 'gemini-6-flash-high',
    });
    expect(agy.unknownModels).toEqual([]);

    const claude = classifySdkModelTiers('claude-code-sdk', [
      'claude-fable-6',
      'claude-opus-6',
      'claude-sonnet-6',
      'claude-haiku-6',
    ]);
    expect(claude.tiers).toEqual({
      flagship: 'claude-fable-6',
      secondary: 'claude-sonnet-6',
      economy: 'claude-haiku-6',
    });
  });

  it('classifies live AGY 20-model and Codex 8-model catalogs cleanly, excludes orchestrators, ranks neon flagship, hydrogen-low economy, carbon secondary, and codex terra economy', () => {
    const agyLiveCatalog = [
      'gemini-4-neon-xhigh',
      'gemini-4-neon-high',
      'gemini-4-neon-medium',
      'gemini-4-neon-low',
      'gemini-4-carbon-medium',
      'gemini-4-carbon-high',
      'gemini-4-carbon-low',
      'gemini-4-hydrogen-xhigh',
      'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-medium',
      'gemini-4-hydrogen-low',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
      'gemini-pro-orchestrator-argon',
      'claude-opus-5-5-low',
      'claude-opus-5-5-medium',
      'claude-opus-5-5-high',
      'claude-sonnet-5-5-low',
      'claude-sonnet-5-5-medium',
      'claude-sonnet-5-5-high',
    ];
    const codexLiveCatalog = [
      'gpt-6.2-sol',
      'gpt-6.2-astra',
      'gpt-6.1-terra',
      'gpt-6.1-sol',
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-5.6-luna',
    ];

    const agy = classifySdkModelTiers('agy-sdk', agyLiveCatalog);
    expect(agy.unknownModels).toEqual([]);
    expect(agy.tiers).toEqual({
      flagship: 'gemini-4-neon-high',
      secondary: 'gemini-4-hydrogen-high',
      economy: 'gemini-4-hydrogen-low',
    });

    const codex = classifySdkModelTiers('codex-sdk', codexLiveCatalog);
    expect(codex.unknownModels).toEqual([]);
    expect(codex.tiers).toEqual({
      flagship: 'gpt-6.2-astra',
      secondary: 'gpt-6.2-sol',
      economy: 'gpt-6.1-terra',
    });

    const sdks: ExecutionPoolSdkSummary[] = [
      { provider: 'agy-sdk', providerFamily: 'google', loggedIn: true, ...agy, source: 'live_catalog' },
      { provider: 'codex-sdk', providerFamily: 'openai', loggedIn: true, ...codex, source: 'live_catalog' },
    ];

    const rec = buildExecutionPoolRecommendations({
      currentBrain: { provider: 'agy-sdk', providerFamily: 'google', model: 'gemini-4-neon-high' },
      availableSdks: sdks,
    });
    expect(rec.unknownModels).toEqual([]);
    expect(rec.needsModelResearch).toBe(false);
    expect(rec.currentBrain.isEconomy).toBe(false);
    expect(rec.brainModelHint).toBeUndefined();
    expect(rec.recommendedPresets[0]).toMatchObject({
      id: 'balanced_cross_vendor',
      recommended: true,
      primaryEntries: [
        { provider: 'agy-sdk', model: 'gemini-4-hydrogen-high', role: 'executor', enabled: true },
        { provider: 'codex-sdk', model: 'gpt-6.2-sol', role: 'auditor', enabled: true },
      ],
      economyEntries: [
        { provider: 'agy-sdk', model: 'gemini-4-hydrogen-low', role: 'both', enabled: true },
      ],
    });
    for (const preset of rec.recommendedPresets) {
      for (const entry of [...preset.primaryEntries, ...preset.economyEntries]) {
        expect(entry.model).not.toContain('orchestrator');
      }
    }

    // Brain running economy model (gemini-4-hydrogen-low or gpt-6.1-terra) correctly triggers brainModelHint
    const recEcoAgy = buildExecutionPoolRecommendations({
      currentBrain: { provider: 'agy-sdk', providerFamily: 'google', model: 'gemini-4-hydrogen-low' },
      availableSdks: sdks,
    });
    expect(recEcoAgy.currentBrain.isEconomy).toBe(true);
    expect(recEcoAgy.brainModelHint).toContain('gemini-4-hydrogen-low');

    const recEcoCodex = buildExecutionPoolRecommendations({
      currentBrain: { provider: 'codex-sdk', providerFamily: 'openai', model: 'gpt-6.1-terra' },
      availableSdks: sdks,
    });
    expect(recEcoCodex.currentBrain.isEconomy).toBe(true);
    expect(recEcoCodex.brainModelHint).toContain('gpt-6.1-terra');

    // Backward-compatible boundaries: legacy argon / flash without hydrogen-low still classify as economy, and explicit learnedKnowledge overrides
    const legacyArgon = classifySdkModelTiers('agy-sdk', ['gemini-4-hydrogen-high', 'gemini-4-argon-medium']);
    expect(legacyArgon.tiers).toEqual({
      flagship: 'gemini-4-hydrogen-high',
      secondary: 'gemini-4-hydrogen-high',
      economy: 'gemini-4-argon-medium',
    });
    expect(legacyArgon.unknownModels).toEqual([]);

    const learnedOverride = classifySdkModelTiers('agy-sdk', ['gemini-pro-orchestrator-argon', 'gemini-4-hydrogen-high'], [
      { provider: 'agy-sdk', model: 'gemini-pro-orchestrator-argon', tier: 'economy', source: 'user', updatedAt: 1 },
    ]);
    expect(learnedOverride.tiers.economy).toBe('gemini-pro-orchestrator-argon');

    // Counterexample (Round 1 P0): automated/web/untrusted learned records MUST NOT re-admit orchestrator models into tiers, unknownModels, or presets even when no hydrogen-low exists
    const webLearnedRecords: LearnedModelTierRecord[] = [
      { provider: 'agy-sdk', model: 'gemini-pro-orchestrator-argon', tier: 'economy', source: 'web', updatedAt: 10 },
      { provider: 'agy-sdk', model: 'gemini-pro-orchestrator-neon', tier: 'flagship', source: 'web_search', updatedAt: 10 },
      { provider: 'agy-sdk', model: 'gemini-pro-orchestrator', tier: 'secondary', updatedAt: 10 },
    ];
    const noEcoWithWebLearned = classifySdkModelTiers(
      'agy-sdk',
      ['gemini-4-neon-high', 'gemini-4-hydrogen-high', 'gemini-pro-orchestrator-argon', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator'],
      webLearnedRecords,
    );
    expect(noEcoWithWebLearned.tiers).toEqual({
      flagship: 'gemini-4-neon-high',
      secondary: 'gemini-4-hydrogen-high',
    });
    expect(noEcoWithWebLearned.unknownModels).toEqual([]);

    const recWithWebLearned = buildExecutionPoolRecommendations({
      currentBrain: { provider: 'agy-sdk', providerFamily: 'google', model: 'gemini-4-neon-high' },
      availableSdks: [
        { provider: 'agy-sdk', providerFamily: 'google', loggedIn: true, ...noEcoWithWebLearned, source: 'live_catalog' },
        { provider: 'codex-sdk', providerFamily: 'openai', loggedIn: true, ...codex, tiers: { flagship: 'gpt-6.2-astra', secondary: 'gpt-6.2-sol' }, unknownModels: [], source: 'live_catalog' },
      ],
      learnedKnowledge: webLearnedRecords,
    });
    expect(recWithWebLearned.unknownModels).toEqual([]);
    for (const preset of recWithWebLearned.recommendedPresets) {
      for (const entry of [...preset.primaryEntries, ...preset.economyEntries]) {
        expect(entry.model).not.toContain('orchestrator');
      }
      expect(preset.economyEntries).toEqual([]);
    }

    // Even if a pre-built ExecutionPoolSdkSummary carries an orchestrator tier alongside source=web, buildExecutionPoolRecommendations strips it
    const directRecStripped = buildExecutionPoolRecommendations({
      currentBrain: { provider: 'agy-sdk', providerFamily: 'google', model: 'gemini-4-neon-high' },
      availableSdks: [
        {
          provider: 'agy-sdk',
          providerFamily: 'google',
          loggedIn: true,
          models: ['gemini-4-neon-high', 'gemini-4-hydrogen-high', 'gemini-pro-orchestrator-argon'],
          tiers: { flagship: 'gemini-4-neon-high', secondary: 'gemini-4-hydrogen-high', economy: 'gemini-pro-orchestrator-argon' },
          unknownModels: [],
          source: 'live_catalog',
        },
      ],
      learnedKnowledge: webLearnedRecords,
    });
    for (const preset of directRecStripped.recommendedPresets) {
      expect(preset.economyEntries).toEqual([]);
    }
  });

  it('prefers AGY/Claude as executor and Codex as auditor across all 5 subscription & Brain combinations', () => {
    const agyClassified = classifySdkModelTiers('agy-sdk', [
      'gemini-4-neon-high',
      'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-low',
    ]);
    const codexClassified = classifySdkModelTiers('codex-sdk', [
      'gpt-6.2-astra',
      'gpt-6.2-sol',
      'gpt-6.1-terra',
    ]);
    const claudeClassified = classifySdkModelTiers('claude-code-sdk', [
      'opus',
      'sonnet',
      'haiku',
    ]);

    const agySdk: ExecutionPoolSdkSummary = { provider: 'agy-sdk', providerFamily: 'google', loggedIn: true, ...agyClassified, source: 'live_catalog' };
    const codexSdk: ExecutionPoolSdkSummary = { provider: 'codex-sdk', providerFamily: 'openai', loggedIn: true, ...codexClassified, source: 'live_catalog' };
    const claudeSdk: ExecutionPoolSdkSummary = { provider: 'claude-code-sdk', providerFamily: 'anthropic', loggedIn: true, ...claudeClassified, source: 'live_catalog' };

    // 1. Brain=agy-sdk + logged in agy-sdk & codex-sdk -> Executor agy-sdk/gemini-4-hydrogen-high, Auditor codex-sdk/gpt-6.2-sol, Economy agy-sdk/gemini-4-hydrogen-low
    const case1 = buildExecutionPoolRecommendations({
      currentBrain: { provider: 'agy-sdk', providerFamily: 'google', model: 'gemini-4-neon-high' },
      availableSdks: [agySdk, codexSdk],
    });
    expect(case1.recommendedPresets[0]).toMatchObject({
      id: 'balanced_cross_vendor',
      primaryEntries: [
        { provider: 'agy-sdk', model: 'gemini-4-hydrogen-high', role: 'executor', enabled: true },
        { provider: 'codex-sdk', model: 'gpt-6.2-sol', role: 'auditor', enabled: true },
      ],
      economyEntries: [
        { provider: 'agy-sdk', model: 'gemini-4-hydrogen-low', role: 'both', enabled: true },
      ],
    });

    // 2. Brain=codex-sdk + logged in codex-sdk & agy-sdk -> Executor MUST still be agy-sdk/gemini-4-hydrogen-high, Auditor codex-sdk/gpt-6.2-sol
    const case2 = buildExecutionPoolRecommendations({
      currentBrain: { provider: 'codex-sdk', providerFamily: 'openai', model: 'gpt-6.2-astra' },
      availableSdks: [codexSdk, agySdk],
    });
    expect(case2.currentBrain.provider).toBe('codex-sdk');
    expect(case2.recommendedPresets[0]).toMatchObject({
      id: 'balanced_cross_vendor',
      primaryEntries: [
        { provider: 'agy-sdk', model: 'gemini-4-hydrogen-high', role: 'executor', enabled: true },
        { provider: 'codex-sdk', model: 'gpt-6.2-sol', role: 'auditor', enabled: true },
      ],
      economyEntries: [
        { provider: 'agy-sdk', model: 'gemini-4-hydrogen-low', role: 'both', enabled: true },
      ],
    });

    // 3. Brain=codex-sdk + logged in codex-sdk & claude-code-sdk -> Executor MUST be claude-code-sdk/sonnet, Auditor codex-sdk/gpt-6.2-sol
    const case3 = buildExecutionPoolRecommendations({
      currentBrain: { provider: 'codex-sdk', providerFamily: 'openai', model: 'gpt-6.2-astra' },
      availableSdks: [codexSdk, claudeSdk],
    });
    expect(case3.recommendedPresets[0]).toMatchObject({
      id: 'balanced_cross_vendor',
      primaryEntries: [
        { provider: 'claude-code-sdk', model: 'sonnet', role: 'executor', enabled: true },
        { provider: 'codex-sdk', model: 'gpt-6.2-sol', role: 'auditor', enabled: true },
      ],
      economyEntries: [
        { provider: 'claude-code-sdk', model: 'haiku', role: 'both', enabled: true },
      ],
    });

    // 4. Brain=claude-code-sdk + logged in claude-code-sdk & agy-sdk & codex-sdk -> Executor claude-code-sdk/sonnet (matches Brain among preferred executors), Auditor codex-sdk/gpt-6.2-sol (preferred auditor over agy-sdk)
    const case4 = buildExecutionPoolRecommendations({
      currentBrain: { provider: 'claude-code-sdk', providerFamily: 'anthropic', model: 'opus' },
      availableSdks: [claudeSdk, agySdk, codexSdk],
    });
    expect(case4.recommendedPresets[0]).toMatchObject({
      id: 'balanced_cross_vendor',
      primaryEntries: [
        { provider: 'claude-code-sdk', model: 'sonnet', role: 'executor', enabled: true },
        { provider: 'codex-sdk', model: 'gpt-6.2-sol', role: 'auditor', enabled: true },
      ],
      economyEntries: [
        { provider: 'claude-code-sdk', model: 'haiku', role: 'both', enabled: true },
      ],
    });

    // 5. Only codex-sdk logged in (no agy / claude subscription) -> Executor + Auditor both codex-sdk/gpt-6.2-sol, Economy gpt-6.1-terra
    const case5 = buildExecutionPoolRecommendations({
      currentBrain: { provider: 'codex-sdk', providerFamily: 'openai', model: 'gpt-6.2-astra' },
      availableSdks: [codexSdk],
    });
    expect(case5.recommendedPresets[0]).toMatchObject({
      id: 'same_vendor_balanced',
      primaryEntries: [
        { provider: 'codex-sdk', model: 'gpt-6.2-sol', role: 'both', enabled: true },
      ],
      economyEntries: [
        { provider: 'codex-sdk', model: 'gpt-6.1-terra', role: 'both', enabled: true },
      ],
    });
  });

  it('never guesses or drops completely unknown model names and applies learned knowledge once updated', () => {
    const unknownCatalog = ['claude-aurora-7', 'gpt-7-quasar', 'nova-x1'];
    const before = classifySdkModelTiers('claude-code-sdk', [...unknownCatalog, 'sonnet', 'haiku']);
    expect(before.models).toEqual(['claude-aurora-7', 'gpt-7-quasar', 'nova-x1', 'sonnet', 'haiku']);
    expect(before.unknownModels).toEqual(['claude-aurora-7', 'gpt-7-quasar', 'nova-x1']);
    expect(before.tiers).toEqual({ flagship: 'sonnet', secondary: 'sonnet', economy: 'haiku' });

    const learned: LearnedModelTierRecord[] = [
      { provider: 'claude-code-sdk', model: 'claude-aurora-7', tier: 'flagship', source: 'web_search', updatedAt: 100 },
      { provider: 'nova-sdk', model: 'nova-x1', tier: 'economy', source: 'web_search', updatedAt: 101 },
    ];
    const after = classifySdkModelTiers('claude-code-sdk', [...unknownCatalog, 'sonnet', 'haiku'], learned);
    expect(after.unknownModels).toEqual(['gpt-7-quasar', 'nova-x1']);
    expect(after.tiers).toEqual({
      flagship: 'claude-aurora-7',
      secondary: 'sonnet',
      economy: 'haiku',
    });

    const novaAfter = classifySdkModelTiers('nova-sdk', ['nova-x1'], learned);
    expect(novaAfter.unknownModels).toEqual([]);
    expect(novaAfter.tiers).toEqual({
      economy: 'nova-x1',
    });
  });

  it('recommends balanced cross-SDK presets when >=2 SDK families are logged in', () => {
    const agyClassified = classifySdkModelTiers('agy-sdk', ['gemini-4-hydrogen-high', 'gemini-3.8-flash-high', 'claude-opus-5-5-high']);
    const codexClassified = classifySdkModelTiers('codex-sdk', ['gpt-6.2-sol', 'gpt-6-luna']);
    const sdks: ExecutionPoolSdkSummary[] = [
      { provider: 'agy-sdk', providerFamily: 'google', loggedIn: true, ...agyClassified, source: 'live_catalog' },
      { provider: 'codex-sdk', providerFamily: 'openai', loggedIn: true, ...codexClassified, source: 'live_catalog' },
    ];

    const rec = buildExecutionPoolRecommendations({
      currentBrain: { provider: 'agy-sdk', providerFamily: 'google', model: 'gemini-4-hydrogen-high' },
      availableSdks: sdks,
    });
    expect(rec.customAllowed).toBe(true);
    expect(rec.needsModelResearch).toBe(false);
    expect(rec.recommendedPresets[0]).toMatchObject({
      id: 'balanced_cross_vendor',
      recommended: true,
      autoPairingEnabled: true,
      auditByDefault: true,
      primaryEntries: [
        { provider: 'agy-sdk', model: 'gemini-4-hydrogen-high', role: 'executor', enabled: true },
        { provider: 'codex-sdk', model: 'gpt-6.2-sol', role: 'auditor', enabled: true },
      ],
      economyEntries: [
        { provider: 'agy-sdk', model: 'gemini-3.8-flash-high', role: 'both', enabled: true },
      ],
    });
    expect(rec.recommendedPresets.some((p) => p.id === 'same_vendor_balanced')).toBe(true);
  });

  it('automatically switches to same-vendor audit when only one SDK family is logged in and warns when Brain is economy-tier', () => {
    const claudeClassified = classifySdkModelTiers('claude-code-sdk', ['fable', 'sonnet', 'haiku', 'claude-aurora-7']);
    const unloggedCodex = classifySdkModelTiers('codex-sdk', ['gpt-6.2-sol']);
    const sdks: ExecutionPoolSdkSummary[] = [
      { provider: 'claude-code-sdk', providerFamily: 'anthropic', loggedIn: true, ...claudeClassified, source: 'session_observed' },
      { provider: 'codex-sdk', providerFamily: 'openai', loggedIn: false, ...unloggedCodex, source: 'static_fallback' },
    ];

    const rec = buildExecutionPoolRecommendations({
      currentBrain: { provider: 'claude-code-sdk', providerFamily: 'anthropic', model: 'haiku' },
      availableSdks: sdks,
    });

    expect(rec.needsModelResearch).toBe(true);
    expect(rec.unknownModels).toEqual([{ provider: 'claude-code-sdk', model: 'claude-aurora-7' }]);
    expect(rec.currentBrain.isEconomy).toBe(true);
    expect(rec.brainModelHint).toContain('haiku');
    expect(rec.recommendedPresets[0]).toMatchObject({
      id: 'same_vendor_balanced',
      recommended: true,
      needsModelResearch: true,
      primaryEntries: [{ provider: 'claude-code-sdk', model: 'sonnet', role: 'both', enabled: true }],
      economyEntries: [{ provider: 'claude-code-sdk', model: 'haiku', role: 'both', enabled: true }],
    });
    expect(rec.recommendedPresets[1]).toMatchObject({
      id: 'same_vendor_strong_audit',
      recommended: false,
      primaryEntries: [
        { provider: 'claude-code-sdk', model: 'sonnet', role: 'executor', enabled: true },
        { provider: 'claude-code-sdk', model: 'fable', role: 'auditor', enabled: true },
      ],
    });
    for (const preset of rec.recommendedPresets) {
      expect(preset.primaryEntries.some((e) => e.provider === 'codex-sdk')).toBe(false);
    }
  });

  it('preserves explicit Claude model IDs (same-generation minor versions like claude-fable-5-1 and newer generations like claude-fable-6) while keeping legacy shorthand compatibility', () => {
    for (const explicitModel of [
      'claude-fable-5-1',
      'claude-sonnet-5-5',
      'claude-fable-5-20261201',
      'claude-fable-6',
      'claude-fable-6[1m]',
      'claude-opus-6',
      'claude-sonnet-6',
      'claude-haiku-6',
    ]) {
      expect(normalizeSupervisionExecutionModel('claude-code-sdk', explicitModel)).toBe(explicitModel);
      expect(resolveClaudeExecutionModelForSwitch(explicitModel)).toBe(explicitModel);
      expect(normalizeClaudeSdkModelForProvider(explicitModel)).toBe(explicitModel);
      const entryCfg = configFromExecutionPoolEntry({ provider: 'claude-code-sdk', model: explicitModel, role: 'executor', enabled: true });
      expect(entryCfg).toMatchObject({ agentType: 'claude-code-sdk', providerFamily: 'anthropic', model: explicitModel });
      expect(buildSupervisionExecutionCapabilityId(entryCfg!)).toContain(explicitModel);
    }
    // Legacy shorthands and known migration aliases keep working
    expect(normalizeSupervisionExecutionModel('claude-code-sdk', 'claude-opus-4-7')).toBe('opus[1M]');
    expect(normalizeSupervisionExecutionModel('claude-code-sdk', 'claude-opus-5')).toBe('opus[1M]');
    expect(normalizeSupervisionExecutionModel('claude-code-sdk', 'claude-fable-5')).toBe('fable');
    expect(resolveClaudeExecutionModelForSwitch('opus')).toBe('opus[1M]');
    expect(resolveClaudeExecutionModelForSwitch('fable')).toBe('fable');
    expect(resolveClaudeExecutionModelForSwitch('gpt-6-sol')).toBeUndefined();
    expect(normalizeClaudeSdkModelForProvider('fable')).toBe('claude-fable-5');

    // Tier classification ranks claude-fable-6 > claude-fable-5-1 > fable
    const classified = classifySdkModelTiers('claude-code-sdk', ['fable', 'claude-fable-5-1', 'claude-fable-6', 'sonnet', 'haiku']);
    expect(classified.tiers).toEqual({
      flagship: 'claude-fable-6',
      secondary: 'sonnet',
      economy: 'haiku',
    });
  });

  it('directionally matches legacy shorthand pool configs to versioned Claude sessions while keeping explicit IDs strict', () => {
    const shorthandCfg = config('claude-code-sdk', 'anthropic', 'sonnet');
    const explicit46Cfg = config('claude-code-sdk', 'anthropic', 'claude-sonnet-4-6');
    const poolsWithShorthand = normalizeSupervisionExecutionPools({
      state: 'configured',
      primaryDevelopmentPool: { configs: [shorthandCfg] },
      economyTaskPool: { configs: [] },
    });
    const poolsWithExplicit46 = normalizeSupervisionExecutionPools({
      state: 'configured',
      primaryDevelopmentPool: { configs: [explicit46Cfg] },
      economyTaskPool: { configs: [] },
    });

    const brain = {
      name: 'deck_brain_match',
      projectName: 'p-match',
      role: 'brain' as const,
      agentType: 'claude-code-sdk',
      projectDir: '/tmp/p-match',
      state: 'running' as const,
      runtimeType: 'transport' as const,
      transportConfig: { supervision: { executionPools: poolsWithShorthand } },
    } as unknown as SessionRecord;
    const worker46 = {
      name: 'deck_sub_sonnet46',
      parentSession: brain.name,
      projectName: 'p-match',
      role: 'w1' as const,
      agentType: 'claude-code-sdk',
      providerId: 'claude-code-sdk',
      projectDir: '/tmp/p-match',
      state: 'idle' as const,
      runtimeType: 'transport' as const,
      activeModel: 'claude-sonnet-4-6',
      sessionInstanceId: 'inst-s46',
      runtimeEpoch: 'epoch-s46',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    } as SessionRecord;
    const worker45 = { ...worker46, name: 'deck_sub_sonnet45', activeModel: 'claude-sonnet-4-5', sessionInstanceId: 'inst-s45', runtimeEpoch: 'epoch-s45' } as SessionRecord;

    // 1. Legacy shorthand `sonnet` matches versioned `claude-sonnet-4-6` across configMatchesSession, binding, observed identity, and candidate selection
    expect(supervisionExecutionModelMatches('claude-code-sdk', 'sonnet', 'claude-sonnet-4-6')).toBe(true);
    expect(configMatchesSession(shorthandCfg, worker46)).toBe(true);
    expect(evaluateSupervisionObservedIdentity({ config: shorthandCfg, actual: actual(shorthandCfg, { model: 'claude-sonnet-4-6' }), pool: 'primary' })).toEqual({ ok: true });
    expect(evaluateSupervisionExecutionBinding({ pools: poolsWithShorthand, pool: 'primary', actual: actual(shorthandCfg, { model: 'claude-sonnet-4-6' }) })).toMatchObject({ ok: true, requested: { model: 'sonnet' } });
    expect(listTaskPairCandidates({ brain: brain.name, role: 'executor', pool: 'primary', exclude: new Set() }, {
      listSessions: () => [brain, worker46],
      getSession: (name) => (name === brain.name ? brain : worker46),
      hasPendingMessages: () => false,
    }).map((s) => s.name)).toEqual([worker46.name]);

    // 2. Explicit `claude-sonnet-4-6` matches ONLY `claude-sonnet-4-6`, never `claude-sonnet-4-5` or bare `sonnet`
    expect(supervisionExecutionModelMatches('claude-code-sdk', 'claude-sonnet-4-6', 'claude-sonnet-4-6')).toBe(true);
    expect(supervisionExecutionModelMatches('claude-code-sdk', 'claude-sonnet-4-6', 'claude-sonnet-4-5')).toBe(false);
    expect(supervisionExecutionModelMatches('claude-code-sdk', 'claude-sonnet-4-6', 'sonnet')).toBe(false);
    expect(configMatchesSession(explicit46Cfg, worker46)).toBe(true);
    expect(configMatchesSession(explicit46Cfg, worker45)).toBe(false);
    expect(evaluateSupervisionObservedIdentity({ config: explicit46Cfg, actual: actual(explicit46Cfg, { model: 'claude-sonnet-4-5' }), pool: 'primary' })).toEqual({ ok: false, reason: 'identity_mismatch' });
    expect(evaluateSupervisionExecutionBinding({ pools: poolsWithExplicit46, pool: 'primary', actual: actual(explicit46Cfg, { model: 'claude-sonnet-4-5' }) })).toEqual({ ok: false, reason: 'unselected_config' });
    const brainExplicit46 = { ...brain, transportConfig: { supervision: { executionPools: poolsWithExplicit46 } } } as unknown as SessionRecord;
    expect(listTaskPairCandidates({ brain: brainExplicit46.name, role: 'executor', pool: 'primary', exclude: new Set() }, {
      listSessions: () => [brainExplicit46, worker45, worker46],
      getSession: (name) => (name === brainExplicit46.name ? brainExplicit46 : name === worker45.name ? worker45 : worker46),
      hasPendingMessages: () => false,
    }).map((s) => s.name)).toEqual([worker46.name]);
  });

  it('defaults primary and economy pool maxConcurrency to 15 and maxSpawned to 30/15 while preserving explicit overrides', () => {
    expect(DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.primary.maxConcurrency).toBe(15);
    expect(DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.economy.maxConcurrency).toBe(15);
    expect(DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.primary.maxSpawned).toBe(30);
    expect(DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS.economy.maxSpawned).toBe(15);

    const defaulted = normalizeSupervisionExecutionPools(undefined);
    expect(defaulted.primaryDevelopmentPool.controls.maxConcurrency).toBe(15);
    expect(defaulted.economyTaskPool.controls.maxConcurrency).toBe(15);
    expect(defaulted.primaryDevelopmentPool.controls.maxSpawned).toBe(30);
    expect(defaulted.economyTaskPool.controls.maxSpawned).toBe(15);

    const preserved = normalizeSupervisionExecutionPools({
      state: 'configured',
      primaryDevelopmentPool: { configs: [opus], controls: { maxConcurrency: 3 } },
      economyTaskPool: { configs: [], controls: { maxConcurrency: 12 } },
    });
    expect(preserved.primaryDevelopmentPool.controls.maxConcurrency).toBe(3);
    expect(preserved.economyTaskPool.controls.maxConcurrency).toBe(12);
  });
});
