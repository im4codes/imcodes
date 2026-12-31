import type { ProviderModelList } from './transport-provider.js';

export const OPENCODE_PROVIDER_PREFIX = 'opencode/';
export const OPENCODE_BIG_PICKLE_ID = 'opencode/big-pickle';
export const OPENCODE_EXCLUDED_FREE_MODELS = new Set<string>([
  'opencode/beam-free',
  'opencode/inkling-2-small-free',
  'opencode/longcat-2.5-free',
]);
export const OPENCODE_DEPRIORITIZED_FREE_MODELS = new Set<string>([
  'opencode/glm-5.3-flash-free',
]);

export interface SelectOpenCodeFreeModelOptions {
  excludedModels?: ReadonlySet<string>;
}

function isOpenCodeFreeSuffix(id: string): boolean {
  return /free/i.test(id.slice(OPENCODE_PROVIDER_PREFIX.length));
}

function isReliableOpenCodeFreeCandidate(id: string): boolean {
  if (!id.startsWith(OPENCODE_PROVIDER_PREFIX)) return false;
  if (OPENCODE_EXCLUDED_FREE_MODELS.has(id)) return false;
  return id === OPENCODE_BIG_PICKLE_ID || isOpenCodeFreeSuffix(id);
}

function normalizeExcludedSet(excludedModels?: ReadonlySet<string>): Set<string> {
  const normalized = new Set<string>();
  if (!excludedModels) return normalized;
  for (const raw of excludedModels) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim().toLowerCase();
    if (trimmed) normalized.add(trimmed);
  }
  return normalized;
}

/**
 * Pick a live keyless OpenCode free model while strictly rejecting non-free and known geo-blocked/deprecated IDs:
 * 1. Confirmed OpenCode `defaultModel` (free or `opencode/big-pickle`, non-excluded & non-deprioritized)
 * 2. `opencode/big-pickle`
 * 3. Reliable verified free models (`*deepseek*free*`, `*nemotron*lightning*free*`, `*mimo*free*`)
 * 4. Other verified non-excluded `opencode/*free*` (deprioritizing slow/flaky IDs)
 * Returns `null` when no verified free OpenCode model is available.
 */
export function selectOpenCodeFreeModel(
  modelList: ProviderModelList,
  options?: SelectOpenCodeFreeModelOptions,
): string | null {
  if (modelList.isAuthenticated !== true || !Array.isArray(modelList.models) || modelList.models.length === 0) {
    return null;
  }
  const excluded = normalizeExcludedSet(options?.excludedModels);
  const verifiedFreeCandidates = modelList.models.filter(
    (m) => typeof m.id === 'string'
      && isReliableOpenCodeFreeCandidate(m.id)
      && !excluded.has(m.id.trim().toLowerCase()),
  );
  if (verifiedFreeCandidates.length === 0) return null;

  if (
    typeof modelList.defaultModel === 'string'
    && verifiedFreeCandidates.some((m) => m.id === modelList.defaultModel)
    && !OPENCODE_DEPRIORITIZED_FREE_MODELS.has(modelList.defaultModel)
  ) {
    return modelList.defaultModel;
  }

  const bigPickle = verifiedFreeCandidates.find((m) => m.id === OPENCODE_BIG_PICKLE_ID);
  if (bigPickle) return bigPickle.id;

  const preferredPatterns: RegExp[] = [
    /^opencode\/.*deepseek.*free/i,
    /^opencode\/.*nemotron.*lightning.*free/i,
    /^opencode\/.*mimo.*free/i,
  ];
  for (const pattern of preferredPatterns) {
    const match = verifiedFreeCandidates.find((m) => pattern.test(m.id));
    if (match) return match.id;
  }

  const otherFree = verifiedFreeCandidates.find(
    (m) => !OPENCODE_DEPRIORITIZED_FREE_MODELS.has(m.id),
  );
  if (otherFree) return otherFree.id;

  return verifiedFreeCandidates[0]?.id ?? null;
}
