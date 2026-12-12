import { describe, expect, it } from 'vitest';
import {
  SUPERVISION_AUTO_RESOLVE_ERROR,
  resolveSupervisorDefaultsFromSdks,
} from '../../shared/supervision-auto-resolve.js';
import { SUPERVISION_MODE } from '../../shared/supervision-config.js';
import type { ExecutionPoolSdkSummary } from '../../shared/supervision-execution-pool.js';

function makeSdk(overrides: Partial<ExecutionPoolSdkSummary> & Pick<ExecutionPoolSdkSummary, 'provider' | 'providerFamily'>): ExecutionPoolSdkSummary {
  return {
    loggedIn: true,
    models: [],
    tiers: {},
    unknownModels: [],
    source: 'live_catalog',
    ...overrides,
  };
}

describe('resolveSupervisorDefaultsFromSdks (zero-touch execution pool resolution)', () => {
  it('picks balanced cross-vendor preset with supervised_audit when multiple SDK families are logged in', () => {
    const res = resolveSupervisorDefaultsFromSdks({
      currentBrain: { provider: 'claude-code-sdk', providerFamily: 'anthropic', model: 'opus' },
      availableSdks: [
        makeSdk({
          provider: 'claude-code-sdk',
          providerFamily: 'anthropic',
          models: ['opus', 'sonnet', 'haiku'],
          tiers: { flagship: 'opus', secondary: 'sonnet', economy: 'haiku' },
        }),
        makeSdk({
          provider: 'codex-sdk',
          providerFamily: 'openai',
          models: ['gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-luna'],
          tiers: { flagship: 'gpt-5.6', secondary: 'gpt-5.6-sol', economy: 'gpt-5.6-luna' },
        }),
      ],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.presetId).toBe('balanced_cross_vendor');
    expect(res.defaults.mode).toBe(SUPERVISION_MODE.SUPERVISED_AUDIT);
    expect(res.defaults.pairEngine).toBe('pairs');
    expect(res.defaults.executionPools.state).toBe('configured');
    const configs = res.defaults.executionPools.primaryDevelopmentPool.configs;
    expect(configs.some((c) => c.role === 'executor' && c.providerFamily === 'anthropic')).toBe(true);
    expect(configs.some((c) => c.role === 'auditor' && c.providerFamily === 'openai')).toBe(true);
  });

  it('selects an actually logged-in SDK even when currentBrain defaults to an unauthenticated SDK', () => {
    const res = resolveSupervisorDefaultsFromSdks({
      currentBrain: { provider: 'claude-code-sdk', providerFamily: 'anthropic' },
      availableSdks: [
        makeSdk({
          provider: 'claude-code-sdk',
          providerFamily: 'anthropic',
          loggedIn: false,
          models: ['opus', 'sonnet'],
          tiers: { flagship: 'opus', secondary: 'sonnet' },
        }),
        makeSdk({
          provider: 'codex-sdk',
          providerFamily: 'openai',
          loggedIn: true,
          models: ['gpt-5.6', 'gpt-5.6-sol'],
          tiers: { flagship: 'gpt-5.6', secondary: 'gpt-5.6-sol' },
        }),
      ],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.defaults.executionPools.state).toBe('configured');
    expect(res.defaults.executionPools.primaryDevelopmentPool.configs.every((c) => c.providerFamily === 'openai')).toBe(true);
  });

  it('fails closed with NO_LOGGED_IN_PROVIDER when zero AI providers are logged in', () => {
    const res = resolveSupervisorDefaultsFromSdks({
      currentBrain: { provider: 'claude-code-sdk', providerFamily: 'anthropic', model: 'opus' },
      availableSdks: [
        makeSdk({
          provider: 'claude-code-sdk',
          providerFamily: 'anthropic',
          loggedIn: false,
          models: ['opus', 'sonnet'],
          tiers: { flagship: 'opus', secondary: 'sonnet' },
        }),
      ],
    });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toBe(SUPERVISION_AUTO_RESOLVE_ERROR.NO_LOGGED_IN_PROVIDER);
  });

  it('falls back to another logged-in SDK when currentBrain SDK has no tiered secondary/flagship model', () => {
    const res = resolveSupervisorDefaultsFromSdks({
      currentBrain: { provider: 'claude-code-sdk', providerFamily: 'anthropic', model: 'claude-haiku-4-5' },
      availableSdks: [
        makeSdk({
          provider: 'claude-code-sdk',
          providerFamily: 'anthropic',
          loggedIn: true,
          models: ['claude-haiku-4-5'],
          tiers: { economy: 'claude-haiku-4-5' },
        }),
        makeSdk({
          provider: 'codex-sdk',
          providerFamily: 'openai',
          loggedIn: true,
          models: ['gpt-5.6-sol'],
          tiers: { secondary: 'gpt-5.6-sol' },
        }),
      ],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.defaults.executionPools.state).toBe('configured');
    expect(res.defaults.executionPools.primaryDevelopmentPool.configs.some(
      (c) => c.providerFamily === 'openai' && c.model === 'gpt-5.6-sol',
    )).toBe(true);
  });

  it('constructs a verified single-SDK fallback when only one SDK is logged in with economy/verified model only', () => {
    const res = resolveSupervisorDefaultsFromSdks({
      currentBrain: { provider: 'claude-code-sdk', providerFamily: 'anthropic', model: 'claude-haiku-4-5' },
      availableSdks: [
        makeSdk({
          provider: 'claude-code-sdk',
          providerFamily: 'anthropic',
          loggedIn: true,
          models: ['claude-haiku-4-5'],
          tiers: { economy: 'claude-haiku-4-5' },
        }),
      ],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.presetId).toBe('single_sdk_verified_fallback');
    expect(res.defaults.backend).toBe('claude-code-sdk');
    expect(res.defaults.model).toBe('claude-haiku-4-5');
    expect(res.defaults.executionPools.state).toBe('configured');
    expect(res.defaults.executionPools.primaryDevelopmentPool.configs[0]).toEqual(expect.objectContaining({
      agentType: 'claude-code-sdk',
      model: 'claude-haiku-4-5',
    }));
  });

  it('derives a logged-in backend and model rather than defaulting to an unauthenticated backend', () => {
    const res = resolveSupervisorDefaultsFromSdks({
      currentBrain: { provider: 'claude-code-sdk', providerFamily: 'anthropic', model: 'sonnet' },
      availableSdks: [
        makeSdk({
          provider: 'claude-code-sdk',
          providerFamily: 'anthropic',
          loggedIn: true,
          models: ['opus', 'sonnet'],
          tiers: { flagship: 'opus', secondary: 'sonnet' },
        }),
      ],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.defaults.backend).toBe('claude-code-sdk');
    expect(res.defaults.model).toBe('sonnet');
  });

  it('fails closed with NO_LOGGED_IN_PROVIDER when availableSdks is empty', () => {
    const res = resolveSupervisorDefaultsFromSdks({
      currentBrain: { provider: 'claude-code-sdk' },
      availableSdks: [],
    });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toBe(SUPERVISION_AUTO_RESOLVE_ERROR.NO_LOGGED_IN_PROVIDER);
  });

  it('defaults execution pool maxConcurrency to 10 and preserves explicit baseDefaults concurrency', () => {
    const fresh = resolveSupervisorDefaultsFromSdks({
      currentBrain: { provider: 'claude-code-sdk', providerFamily: 'anthropic', model: 'sonnet' },
      availableSdks: [
        makeSdk({
          provider: 'claude-code-sdk',
          providerFamily: 'anthropic',
          loggedIn: true,
          models: ['opus', 'sonnet'],
          tiers: { flagship: 'opus', secondary: 'sonnet' },
        }),
      ],
    });
    expect(fresh.ok).toBe(true);
    if (!fresh.ok) return;
    expect(fresh.defaults.executionPools.primaryDevelopmentPool.controls.maxConcurrency).toBe(10);
    expect(fresh.defaults.executionPools.economyTaskPool.controls.maxConcurrency).toBe(10);

    const preserved = resolveSupervisorDefaultsFromSdks({
      currentBrain: { provider: 'claude-code-sdk', providerFamily: 'anthropic', model: 'sonnet' },
      availableSdks: [
        makeSdk({
          provider: 'claude-code-sdk',
          providerFamily: 'anthropic',
          loggedIn: true,
          models: ['opus', 'sonnet'],
          tiers: { flagship: 'opus', secondary: 'sonnet' },
        }),
      ],
    }, {
      pairMaxConcurrency: 3,
      executionPools: {
        state: 'legacy_unconfigured',
        primaryDevelopmentPool: {
          configs: [],
          controls: { maxConcurrency: 3, maxSpawned: 2, leaseMs: 1_800_000, changeBudget: 200, auditHeadroomPerProviderFamily: 1 },
        },
        economyTaskPool: {
          configs: [],
          controls: { maxConcurrency: 12, maxSpawned: 2, leaseMs: 900_000, changeBudget: 40, auditHeadroomPerProviderFamily: 1 },
        },
      },
    });
    expect(preserved.ok).toBe(true);
    if (!preserved.ok) return;
    expect(preserved.defaults.pairMaxConcurrency).toBe(3);
    expect(preserved.defaults.executionPools.primaryDevelopmentPool.controls.maxConcurrency).toBe(3);
    expect(preserved.defaults.executionPools.economyTaskPool.controls.maxConcurrency).toBe(12);
  });
});
