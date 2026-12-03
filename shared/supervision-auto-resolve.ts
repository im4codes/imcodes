import {
  configFromExecutionPoolEntry,
  type ExecutionPoolMcpEntry,
} from './execution-pool-mcp.js';
import {
  normalizeSharedContextRuntimeBackend,
  isKnownSharedContextModelForBackend,
} from './shared-context-runtime-config.js';
import {
  SUPERVISION_MODE,
  evaluateAutomaticSupervisionEnablement,
  getDefaultSupervisionModelForBackend,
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
  PAIR_ENGINE_DISABLED: 'pair_engine_disabled',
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
  return presets.find((preset) => preset.recommended && preset.primaryEntries.length > 0)
    ?? presets.find((preset) => preset.primaryEntries.length > 0);
}

function pickVerifiedSdkModel(
  sdk: ExecutionPoolSdkSummary,
  preferredModel?: string,
): string | undefined {
  const fromPreferred = preferredModel?.trim();
  if (fromPreferred && (sdk.models.length === 0 || sdk.models.includes(fromPreferred))) {
    return fromPreferred;
  }
  const fromTiers = sdk.tiers.secondary ?? sdk.tiers.flagship ?? sdk.tiers.economy;
  if (fromTiers?.trim()) return fromTiers.trim();
  const firstKnown = sdk.models.find((m) => typeof m === 'string' && m.trim().length > 0);
  return firstKnown?.trim();
}

function buildSingleSdkFallbackPreset(
  orderedCandidates: readonly ExecutionPoolSdkSummary[],
  requestedBrainSdk: ExecutionPoolSdkSummary | undefined,
  requestedModel?: string,
): ExecutionPoolRecommendationPreset | undefined {
  for (const sdk of orderedCandidates) {
    const model = pickVerifiedSdkModel(sdk, sdk === requestedBrainSdk ? requestedModel : undefined);
    if (!model) continue;
    const economyEntries: ExecutionPoolMcpEntry[] = sdk.tiers.economy && sdk.tiers.economy !== model
      ? [{ provider: sdk.provider, model: sdk.tiers.economy, role: 'both', enabled: true }]
      : [];
    return {
      id: 'single_sdk_verified_fallback',
      recommended: true,
      label: `Single-SDK (${sdk.provider} ${model})`,
      description: `Using verified logged-in provider ${sdk.provider} (${model}).`,
      primaryEntries: [{ provider: sdk.provider, model, role: 'both', enabled: true }],
      economyEntries,
      autoPairingEnabled: true,
      auditByDefault: true,
    };
  }
  return undefined;
}

function resolveDefaultBackendAndModel(
  primaryEntries: readonly ExecutionPoolMcpEntry[],
  orderedCandidates: readonly ExecutionPoolSdkSummary[],
  baseDefaults?: Partial<SupervisorDefaultConfig> | null,
): { backend?: SupervisorDefaultConfig['backend']; model?: string; preset?: string } {
  const baseBackend = normalizeSharedContextRuntimeBackend(baseDefaults?.backend);
  if (baseBackend) {
    const matchingSdk = orderedCandidates.find(
      (sdk) => normalizeSharedContextRuntimeBackend(sdk.provider) === baseBackend,
    );
    if (matchingSdk) {
      const basePreset = typeof baseDefaults?.preset === 'string' ? baseDefaults.preset : undefined;
      const baseModel = baseDefaults?.model?.trim();
      const validBaseModel = baseModel && isKnownSharedContextModelForBackend(baseBackend, baseModel, basePreset)
        ? baseModel
        : undefined;
      return {
        backend: baseBackend,
        model: validBaseModel ?? pickVerifiedSdkModel(matchingSdk) ?? getDefaultSupervisionModelForBackend(baseBackend),
        ...(basePreset ? { preset: basePreset } : {}),
      };
    }
  }

  for (const entry of primaryEntries) {
    if (entry.enabled === false) continue;
    const backend = normalizeSharedContextRuntimeBackend(entry.provider);
    if (!backend) continue;
    const validModel = entry.model?.trim() && isKnownSharedContextModelForBackend(backend, entry.model.trim())
      ? entry.model.trim()
      : getDefaultSupervisionModelForBackend(backend);
    return { backend, model: validModel };
  }

  for (const sdk of orderedCandidates) {
    const backend = normalizeSharedContextRuntimeBackend(sdk.provider);
    if (!backend) continue;
    const candidateModel = pickVerifiedSdkModel(sdk);
    const validModel = candidateModel && isKnownSharedContextModelForBackend(backend, candidateModel)
      ? candidateModel
      : getDefaultSupervisionModelForBackend(backend);
    return { backend, model: validModel };
  }

  return {};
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
 * Tries the requested Brain SDK first, then iterates across all other logged-in SDKs
 * for tiered presets, and finally falls back to a verified logged-in single-SDK model
 * before giving up. Also derives a verified logged-in backend/model instead of falling
 * back to an unauthenticated default backend.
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
  const orderedCandidates: ExecutionPoolSdkSummary[] = [
    ...(requestedBrainSdk ? [requestedBrainSdk] : []),
    ...loggedInSdks
      .filter((sdk) => sdk !== requestedBrainSdk)
      .sort((a, b) => sdkRank(b) - sdkRank(a)),
  ];

  let preset: ExecutionPoolRecommendationPreset | undefined;
  for (const candidateSdk of orderedCandidates) {
    const recommendations = buildExecutionPoolRecommendations({
      currentBrain: {
        provider: candidateSdk.provider,
        providerFamily: candidateSdk.providerFamily,
        model: candidateSdk === requestedBrainSdk
          ? (input.currentBrain.model ?? candidateSdk.tiers.flagship ?? candidateSdk.tiers.secondary)
          : (candidateSdk.tiers.flagship ?? candidateSdk.tiers.secondary),
      },
      availableSdks: input.availableSdks,
      learnedKnowledge: input.learnedKnowledge,
    });
    const matched = selectBestPreset(recommendations.recommendedPresets);
    if (matched) {
      preset = matched;
      break;
    }
  }

  if (!preset) {
    preset = buildSingleSdkFallbackPreset(orderedCandidates, requestedBrainSdk, input.currentBrain.model);
  }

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

  const backendSelection = resolveDefaultBackendAndModel(
    preset.primaryEntries,
    orderedCandidates,
    baseDefaults,
  );

  const normalized = normalizeSupervisorDefaultConfig({
    ...baseDefaults,
    ...(backendSelection.backend ? { backend: backendSelection.backend } : {}),
    ...(backendSelection.model ? { model: backendSelection.model } : {}),
    ...(backendSelection.preset ? { preset: backendSelection.preset } : {}),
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
