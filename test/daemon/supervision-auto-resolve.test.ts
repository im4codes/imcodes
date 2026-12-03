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

  it('fails closed with NO_LOGGED_IN_PROVIDER when availableSdks is empty', () => {
    const res = resolveSupervisorDefaultsFromSdks({
      currentBrain: { provider: 'claude-code-sdk' },
      availableSdks: [],
    });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toBe(SUPERVISION_AUTO_RESOLVE_ERROR.NO_LOGGED_IN_PROVIDER);
  });
});
