import {
  configFromExecutionPoolEntry,
  type ExecutionPoolMcpEntry,
} from './execution-pool-mcp.js';
import {
  SUPERVISION_MODE,
  evaluateAutomaticSupervisionEnablement,
  normalizeSupervisorDefaultConfig,
  type SupervisorDefaultConfig,
} from './supervision-config.js';
import {
  buildExecutionPoolRecommendations,
  normalizeSupervisionExecutionPools,
  type ExecutionPoolRecommendationPreset,
  type ExecutionPoolSdkSummary,
  type LearnedModelTierRecord,
} from './supervision-execution-pool.js';

export const SUPERVISION_AUTO_RESOLVE_MSG = {
  REQUEST: 'supervision.auto_resolve_request',
  RESPONSE: 'supervision.auto_resolve_response',
} as const;

export const SUPERVISION_AUTO_RESOLVE_ERROR = {
  NO_LOGGED_IN_PROVIDER: 'no_logged_in_provider',
  NO_USABLE_PRESET: 'no_usable_preset',
  DAEMON_OFFLINE: 'daemon_offline',
  TIMEOUT: 'timeout',
} as const;

export type SupervisionAutoResolveErrorCode =
  typeof SUPERVISION_AUTO_RESOLVE_ERROR[keyof typeof SUPERVISION_AUTO_RESOLVE_ERROR];

export interface SupervisionAutoResolveProbeInput {
  currentBrain: {
    provider: string;
    providerFamily?: string;
    model?: string;
  };
  availableSdks: readonly ExecutionPoolSdkSummary[];
  learnedKnowledge?: readonly LearnedModelTierRecord[];
}

export type SupervisionAutoResolveOutcome =
  | {
      ok: true;
      defaults: SupervisorDefaultConfig;
      presetId: string;
      presetLabel: string;
    }
  | {
      ok: false;
      error: SupervisionAutoResolveErrorCode;
      message: string;
    };

function selectBestPreset(presets: readonly ExecutionPoolRecommendationPreset[]): ExecutionPoolRecommendationPreset | undefined {
  return presets.find((preset) => preset.recommended) ?? presets[0];
}

function entryListToConfigs(entries: readonly ExecutionPoolMcpEntry[]) {
  return entries
    .filter((entry) => entry.enabled !== false)
    .map((entry) => configFromExecutionPoolEntry({
      provider: entry.provider,
      model: entry.model,
      role: entry.role,
      enabled: true,
    }));
}

function sdkRank(sdk: ExecutionPoolSdkSummary): number {
  let score = 0;
  if (sdk.source === 'live_catalog') score += 300;
  else if (sdk.source === 'session_observed') score += 200;
  else score += 100;
  if (sdk.tiers.secondary) score += 40;
  if (sdk.tiers.flagship) score += 20;
  if (sdk.provider === 'codex-sdk' || sdk.provider === 'agy-sdk' || sdk.provider === 'claude-code-sdk') score += 15;
  return score;
}

/**
 * Resolve zero-touch automatic supervision defaults from locally logged-in AI SDKs.
 * Picks the highest-priority preset returned by `buildExecutionPoolRecommendations`,
 * preferring logged-in SDKs so users never hit an interactive Execution Pool prompt.
 */
export function resolveSupervisorDefaultsFromSdks(
  input: SupervisionAutoResolveProbeInput,
  baseDefaults?: Partial<SupervisorDefaultConfig> | null,
): SupervisionAutoResolveOutcome {
  const loggedInSdks = input.availableSdks.filter((sdk) => sdk.loggedIn);
  if (loggedInSdks.length === 0) {
    return {
      ok: false,
      error: SUPERVISION_AUTO_RESOLVE_ERROR.NO_LOGGED_IN_PROVIDER,
      message: 'No logged-in AI provider is available. Please sign in to at least one AI provider.',
    };
  }

  const requestedBrainSdk = loggedInSdks.find(
    (sdk) => sdk.provider === input.currentBrain.provider
      || (input.currentBrain.providerFamily && sdk.providerFamily === input.currentBrain.providerFamily),
  );
  const effectiveBrainSdk = requestedBrainSdk
    ?? [...loggedInSdks].sort((a, b) => sdkRank(b) - sdkRank(a))[0]!;

  const recommendations = buildExecutionPoolRecommendations({
    currentBrain: {
      provider: effectiveBrainSdk.provider,
      providerFamily: effectiveBrainSdk.providerFamily,
      model: requestedBrainSdk
        ? (input.currentBrain.model ?? effectiveBrainSdk.tiers.flagship ?? effectiveBrainSdk.tiers.secondary)
        : (effectiveBrainSdk.tiers.flagship ?? effectiveBrainSdk.tiers.secondary),
    },
    availableSdks: input.availableSdks,
    learnedKnowledge: input.learnedKnowledge,
  });

  const preset = selectBestPreset(recommendations.recommendedPresets);
  if (!preset || preset.primaryEntries.length === 0) {
    return {
      ok: false,
      error: SUPERVISION_AUTO_RESOLVE_ERROR.NO_USABLE_PRESET,
      message: 'No usable model preset was found from the logged-in AI providers.',
    };
  }

  const primaryConfigs = entryListToConfigs(preset.primaryEntries);
  const economyConfigs = entryListToConfigs(preset.economyEntries);

  const executionPools = normalizeSupervisionExecutionPools({
    state: 'configured',
    primaryDevelopmentPool: {
      configs: primaryConfigs,
      controls: baseDefaults?.executionPools?.primaryDevelopmentPool?.controls,
    },
    economyTaskPool: {
      configs: economyConfigs,
      controls: baseDefaults?.executionPools?.economyTaskPool?.controls,
    },
  });

  const normalized = normalizeSupervisorDefaultConfig({
    ...baseDefaults,
    mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
    pairEngine: 'pairs',
    executionPools,
  });

  const gate = evaluateAutomaticSupervisionEnablement({
    mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
    executionPools: normalized.executionPools,
  });
  if (!gate.ok) {
    return {
      ok: false,
      error: SUPERVISION_AUTO_RESOLVE_ERROR.NO_USABLE_PRESET,
      message: gate.guidance,
    };
  }

  return {
    ok: true,
    defaults: normalized,
    presetId: preset.id,
    presetLabel: preset.label,
  };
}
