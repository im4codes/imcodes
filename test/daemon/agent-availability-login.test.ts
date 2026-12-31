import { describe, expect, it } from 'vitest';
import { enrichAgentAvailabilityWithLoginStatus } from '../../src/daemon/sdk-execution-pool-probe.js';
import type { AgentAvailabilityMap } from '../../shared/agent-availability.js';
import type { ExecutionPoolSdkSummary } from '../../shared/supervision-execution-pool.js';

function makeSdk(provider: string, loggedIn: boolean): ExecutionPoolSdkSummary {
  return {
    provider,
    providerFamily: provider.includes('codex') ? 'openai' : 'anthropic',
    loggedIn,
    models: [],
    tiers: {},
    unknownModels: [],
    source: 'static_fallback',
  } as unknown as ExecutionPoolSdkSummary;
}

describe('enrichAgentAvailabilityWithLoginStatus', () => {
  it('propagates daemon-verified loggedIn status to exact SDKs and CLI family aliases without mutating input', () => {
    const raw: AgentAvailabilityMap = {
      'codex-sdk': { installed: true },
      codex: { installed: true },
      'claude-code-sdk': { installed: true },
      'claude-code-cli-sdk': { installed: true },
      'claude-code': { installed: true },
      'kimi-sdk': { installed: true },
      'grok-sdk': { installed: false },
    };
    const sdks = [
      makeSdk('codex-sdk', false),
      makeSdk('claude-code-sdk', true),
    ];

    const enriched = enrichAgentAvailabilityWithLoginStatus(raw, sdks);

    expect(raw['codex-sdk']?.loggedIn).toBeUndefined();
    expect(enriched['codex-sdk']).toEqual({ installed: true, loggedIn: false });
    expect(enriched.codex).toEqual({ installed: true, loggedIn: false });
    expect(enriched['claude-code-sdk']).toEqual({ installed: true, loggedIn: true });
    expect(enriched['claude-code-cli-sdk']).toEqual({ installed: true, loggedIn: true });
    expect(enriched['claude-code']).toEqual({ installed: true, loggedIn: true });
    expect(enriched['kimi-sdk']).toEqual({ installed: true, loggedIn: false });
    expect(enriched['grok-sdk']).toEqual({ installed: false });
  });
});
