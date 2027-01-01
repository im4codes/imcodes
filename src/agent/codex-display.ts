import {
  formatProviderQuotaLabel,
  pruneExpiredSessionQuotaFields,
  type ProviderQuotaMeta,
} from '../../shared/provider-quota.js';
import type { SessionRecord } from '../store/session-store.js';
import type { CodexRuntimeConfig } from './codex-runtime-config.js';

export type CodexDisplayFields = Pick<
  SessionRecord,
  | 'codexAvailableModels' | 'planLabel' | 'quotaLabel' | 'quotaUsageLabel' | 'quotaMeta' | 'quotaPruned'
  | 'codexCreditsBalance' | 'codexCreditsHasCredits' | 'codexCreditsUnlimited'
>;

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function hasQuotaWindows(meta: ProviderQuotaMeta | null | undefined): boolean {
  return Boolean(meta && (meta.primary || meta.secondary || (meta.groups && meta.groups.length > 0)));
}

interface CreditsTriple {
  codexCreditsBalance: string;
  codexCreditsHasCredits: boolean;
  codexCreditsUnlimited: boolean;
}

/**
 * The three credits fields update atomically — a fresh reading always
 * carries all three together (see `buildCreditsDisplay` in
 * codex-runtime-config.ts), so a stale balance can never pair with a fresh
 * hasCredits/unlimited or vice versa.
 */
function creditsOrExisting(runtime: CodexRuntimeConfig | null | undefined, existing?: Partial<CodexDisplayFields> | null): CreditsTriple | undefined {
  if (runtime?.creditsBalance !== undefined) {
    return {
      codexCreditsBalance: runtime.creditsBalance,
      codexCreditsHasCredits: runtime.creditsHasCredits ?? false,
      codexCreditsUnlimited: runtime.creditsUnlimited ?? false,
    };
  }
  if (existing?.codexCreditsBalance === undefined) return undefined;
  return {
    codexCreditsBalance: existing.codexCreditsBalance,
    codexCreditsHasCredits: existing.codexCreditsHasCredits ?? false,
    codexCreditsUnlimited: existing.codexCreditsUnlimited ?? false,
  };
}

export function mergeCodexDisplayMetadata(
  runtime: CodexRuntimeConfig | null | undefined,
  existing?: Partial<CodexDisplayFields & { ccPreset?: string | null }> | null,
  nowMs = Date.now(),
): Partial<CodexDisplayFields> {
  const availableModels = existing?.ccPreset && existing?.codexAvailableModels?.length
    ? existing.codexAvailableModels
    : (runtime?.availableModels?.length
      ? runtime.availableModels
      : existing?.codexAvailableModels);
  const planLabel = nonEmpty(runtime?.planLabel) ?? nonEmpty(existing?.planLabel);
  const runtimePruned = hasQuotaWindows(runtime?.quotaMeta)
    ? pruneExpiredSessionQuotaFields({
        quotaLabel: runtime?.quotaLabel ?? null,
        quotaUsageLabel: runtime?.quotaUsageLabel ?? null,
        quotaMeta: runtime!.quotaMeta,
      }, nowMs)
    : null;
  const runtimeHasActiveMeta = Boolean(runtimePruned && !runtimePruned.allExpired && runtimePruned.quotaMeta);
  const runtimeQuotaLabel = nonEmpty(runtime?.quotaLabel);
  const runtimeQuotaUsageLabel = nonEmpty(runtime?.quotaUsageLabel);

  let quotaLabel: string | undefined;
  let quotaMeta: ProviderQuotaMeta | undefined;
  let quotaUsageLabel: string | undefined;
  let quotaPruned: boolean | undefined;
  if (runtimeHasActiveMeta) {
    quotaMeta = runtimePruned!.quotaMeta!;
    quotaLabel = runtimePruned!.quotaLabel ?? formatProviderQuotaLabel(quotaMeta, nowMs);
    quotaUsageLabel = runtimeQuotaUsageLabel ?? nonEmpty(existing?.quotaUsageLabel);
    quotaPruned = runtimePruned!.hadExpiredWindows ? true : undefined;
  } else {
    const prunedExisting = pruneExpiredSessionQuotaFields({
      quotaLabel: existing?.quotaLabel ?? null,
      quotaUsageLabel: existing?.quotaUsageLabel ?? null,
      quotaMeta: existing?.quotaMeta ?? null,
    }, nowMs);
    quotaMeta = prunedExisting.quotaMeta ?? undefined;
    quotaLabel = (!runtimePruned?.allExpired ? runtimeQuotaLabel : undefined) ?? (prunedExisting.quotaLabel ?? undefined);
    quotaUsageLabel = runtimeQuotaUsageLabel ?? (prunedExisting.quotaUsageLabel ?? undefined);
    quotaPruned = quotaMeta && (prunedExisting.hadExpiredWindows || existing?.quotaPruned === true) ? true : undefined;
  }

  const credits = creditsOrExisting(runtime, existing);
  return {
    ...(availableModels?.length ? { codexAvailableModels: availableModels } : {}),
    ...(planLabel ? { planLabel } : {}),
    ...(quotaLabel ? { quotaLabel } : {}),
    ...(quotaUsageLabel ? { quotaUsageLabel } : {}),
    ...(quotaMeta ? { quotaMeta } : {}),
    quotaPruned,
    ...(credits ?? {}),
  };
}
