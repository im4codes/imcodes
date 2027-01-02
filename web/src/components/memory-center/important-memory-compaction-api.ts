import { IMPORTANT_MEMORY_API_PATH, isAlwaysMemoryPoolOverBudget, type ImportantMemoryRecord, type ImportantMemoryScopeType, type ImportantMemoryTier } from '@shared/important-memory.js';
import {
  IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES,
  IMPORTANT_MEMORY_COMPACTION_MAX_ACTIONS,
  IMPORTANT_MEMORY_COMPACTION_SUBPATHS,
  IMPORTANT_MEMORY_COMPACTION_TRIGGERS,
  aggregateKeepActions,
  buildDeterministicCompactionPlan,
  capCompactionMutatingActions,
  sanitizeUnsafeCompactionActions,
  validateCompactionFullCoverage,
  type AcquireLeaseResponse,
  type CompactionAction,
  type CompactionCommitResponse,
  type CompactionRunRecord,
  type ConflictGroupSummary,
  type ConflictResolutionKind,
  type LegacyPreferenceCleanupItem,
  type LegacyPreferenceCleanupPreview,
  type ResolveConflictResponse,
  type RevertCompactionResponse,
} from '@shared/important-memory-compaction.js';
import { ApiError, apiFetch } from '../../api.js';
import { notifyImportantMemoriesUpdated, type ImportantMemoryMutationOptions } from './important-memory-api.js';

export interface CompactionApiError extends Error {
  status?: number;
  errorCode?: string;
}

function toCompactionError(err: unknown): CompactionApiError {
  if (err instanceof ApiError) {
    const out = new Error(err.message || `HTTP ${err.status}`) as CompactionApiError;
    out.status = err.status;
    try {
      const parsed = JSON.parse(err.body || err.message) as { errorCode?: string; error?: string; conflict?: string };
      out.errorCode = parsed.errorCode || parsed.conflict || parsed.error || err.errorCode || err.code || undefined;
    } catch {
      out.errorCode = err.errorCode || err.code || undefined;
    }
    return out;
  }
  return err instanceof Error ? (err as CompactionApiError) : new Error(String(err));
}

function buildExpectedUserOption(accountUserId?: string | null): { expectedUserId?: string } {
  const clean = accountUserId?.trim();
  return clean ? { expectedUserId: clean } : {};
}

function buildServerQuery(opts?: ImportantMemoryMutationOptions, extra?: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  if (opts?.serverId) params.set('serverId', opts.serverId);
  if (opts?.sharedSession) params.set('sharedSession', '1');
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && v !== '') params.set(k, String(v));
    }
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

export async function acquireCompactionLeaseApi(
  input: { scopeType: ImportantMemoryScopeType; scopeId: string; leaseOwner: string; ttlMs?: number },
  opts?: ImportantMemoryMutationOptions,
): Promise<AcquireLeaseResponse> {
  try {
    return await apiFetch<AcquireLeaseResponse>(
      `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.ACQUIRE_LEASE}${buildServerQuery(opts)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...input,
          ...(opts?.sharedSession ? { sharedSession: true } : {}),
        }),
        ...buildExpectedUserOption(opts?.accountUserId),
      },
    );
  } catch (err) {
    throw toCompactionError(err);
  }
}

export async function releaseCompactionLeaseApi(
  input: { scopeType: ImportantMemoryScopeType; scopeId: string; leaseOwner: string },
  opts?: ImportantMemoryMutationOptions,
): Promise<{ released: boolean }> {
  try {
    return await apiFetch<{ released: boolean }>(
      `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.RELEASE_LEASE}${buildServerQuery(opts)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...input,
          ...(opts?.sharedSession ? { sharedSession: true } : {}),
        }),
        ...buildExpectedUserOption(opts?.accountUserId),
      },
    );
  } catch (err) {
    throw toCompactionError(err);
  }
}

export async function commitCompactionRunApi(
  input: {
    scopeType: ImportantMemoryScopeType;
    scopeId: string;
    leaseOwner: string;
    baseRevision: number;
    actions: CompactionAction[];
    identityTokens?: number;
  },
  opts?: ImportantMemoryMutationOptions,
): Promise<CompactionCommitResponse> {
  try {
    const res = await apiFetch<CompactionCommitResponse>(
      `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.COMMIT}${buildServerQuery(opts)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...input,
          trigger: IMPORTANT_MEMORY_COMPACTION_TRIGGERS.MANUAL,
          ...(opts?.sharedSession ? { sharedSession: true } : {}),
        }),
        ...buildExpectedUserOption(opts?.accountUserId),
      },
    );
    if (res.ok) notifyImportantMemoriesUpdated();
    return res;
  } catch (err) {
    const typed = toCompactionError(err);
    if (typed.status === 409 && (typed.errorCode === 'revision_mismatch' || typed.errorCode === 'lock_busy')) {
      return { ok: false, conflict: 'revision_mismatch', errorCode: typed.errorCode };
    }
    throw typed;
  }
}

export async function fetchCompactionRunsApi(
  query: { scopeType?: ImportantMemoryScopeType; scopeId?: string; limit?: number },
  opts?: ImportantMemoryMutationOptions,
): Promise<{ runs: CompactionRunRecord[] }> {
  const qs = buildServerQuery(opts, {
    scopeType: query.scopeType,
    scopeId: query.scopeId,
    limit: query.limit ?? 15,
  });
  try {
    return await apiFetch<{ runs: CompactionRunRecord[] }>(
      `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.RUNS}${qs}`,
      {
        method: 'GET',
        ...buildExpectedUserOption(opts?.accountUserId),
      },
    );
  } catch (err) {
    throw toCompactionError(err);
  }
}

export async function revertCompactionRunApi(
  runId: string,
  scope: { scopeType: ImportantMemoryScopeType; scopeId: string },
  opts?: ImportantMemoryMutationOptions,
): Promise<RevertCompactionResponse> {
  const path = `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.RUNS_PREFIX}${encodeURIComponent(runId)}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.REVERT_SUFFIX}${buildServerQuery(opts, { scopeType: scope.scopeType, scopeId: scope.scopeId })}`;
  try {
    const res = await apiFetch<RevertCompactionResponse>(path, {
      method: 'POST',
      body: JSON.stringify({ scopeType: scope.scopeType, scopeId: scope.scopeId }),
      ...buildExpectedUserOption(opts?.accountUserId),
    });
    if (res.ok) notifyImportantMemoriesUpdated();
    return res;
  } catch (err) {
    const typed = toCompactionError(err);
    if (typed.status === 409 && typed.errorCode === 'compaction_revert_conflict') {
      return { ok: false, conflict: 'revert_conflict', errorCode: typed.errorCode };
    }
    throw typed;
  }
}

export async function fetchConflictGroupsApi(
  query: { scopeType?: ImportantMemoryScopeType; scopeId?: string },
  opts?: ImportantMemoryMutationOptions,
): Promise<{ groups: ConflictGroupSummary[] }> {
  const qs = buildServerQuery(opts, {
    scopeType: query.scopeType,
    scopeId: query.scopeId,
  });
  try {
    return await apiFetch<{ groups: ConflictGroupSummary[] }>(
      `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.CONFLICTS}${qs}`,
      {
        method: 'GET',
        ...buildExpectedUserOption(opts?.accountUserId),
      },
    );
  } catch (err) {
    throw toCompactionError(err);
  }
}

export async function resolveConflictGroupApi(
  groupId: string,
  input: {
    resolution: ConflictResolutionKind;
    keepId?: string;
    expectedMembers?: Array<{ id: string; updatedAt: number }>;
    merged?: {
      title: string;
      content: string;
      category?: string;
      topicKey?: string | null;
      tier?: ImportantMemoryTier;
      expiresAt?: number | null;
    };
  },
  opts?: ImportantMemoryMutationOptions,
): Promise<ResolveConflictResponse> {
  const path = `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.CONFLICTS_PREFIX}${encodeURIComponent(groupId)}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.RESOLVE_SUFFIX}${buildServerQuery(opts)}`;
  try {
    const res = await apiFetch<ResolveConflictResponse>(path, {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        ...(opts?.sharedSession ? { sharedSession: true } : {}),
      }),
      ...buildExpectedUserOption(opts?.accountUserId),
    });
    notifyImportantMemoriesUpdated();
    return res;
  } catch (err) {
    throw toCompactionError(err);
  }
}

export async function previewLegacyPreferencesCleanupApi(
  scopeKey: string,
  opts?: ImportantMemoryMutationOptions,
): Promise<LegacyPreferenceCleanupPreview> {
  try {
    return await apiFetch<LegacyPreferenceCleanupPreview>(
      `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.LEGACY_PREVIEW}${buildServerQuery(opts)}`,
      {
        method: 'POST',
        body: JSON.stringify({ scopeKey }),
        ...buildExpectedUserOption(opts?.accountUserId),
      },
    );
  } catch (err) {
    throw toCompactionError(err);
  }
}

export async function applyLegacyPreferencesCleanupApi(
  input: {
    scopeKey: string;
    expectedRevision: number | null;
    expectedContentHash: string | null;
    items: LegacyPreferenceCleanupItem[];
  },
  opts?: ImportantMemoryMutationOptions,
): Promise<{
  ok: true;
  identityRevision: number;
  identityContentHash: string;
  migratedIds: string[];
  memoryRevision: number;
} | {
  ok: false;
  errorCode: string;
}> {
  try {
    const res = await apiFetch<{
      ok: true;
      identityRevision: number;
      identityContentHash: string;
      migratedIds: string[];
      memoryRevision: number;
    }>(
      `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.LEGACY_APPLY}${buildServerQuery(opts)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...input,
          ...(opts?.sharedSession ? { sharedSession: true } : {}),
        }),
        ...buildExpectedUserOption(opts?.accountUserId),
      },
    );
    if (res.ok) notifyImportantMemoriesUpdated();
    return res;
  } catch (err) {
    const typed = toCompactionError(err);
    if (typed.status === 409) {
      return { ok: false, errorCode: typed.errorCode || 'identity_revision_mismatch' };
    }
    throw typed;
  }
}

export interface ManualCompactionSummary {
  status: 'committed' | 'skipped_leased' | 'skipped_empty' | 'skipped_no_change' | 'revision_mismatch';
  mergedCount: number;
  supersededCount: number;
  conflictCount: number;
  tokensSaved: number;
  runId?: string;
}

/**
 * Trigger manual compaction: prefers daemon-side subscription LLM engine via
 * `/compaction/run?serverId=...`, falling back cleanly to the shared deterministic
 * planner only when the daemon is offline or unavailable.
 */
export async function runManualCompactionViaServer(
  scopeType: ImportantMemoryScopeType,
  scopeId: string,
  opts?: ImportantMemoryMutationOptions,
): Promise<ManualCompactionSummary> {
  if (opts?.serverId) {
    try {
      const daemonReply = await apiFetch<{
        ok?: boolean;
        status?: string;
        errorCode?: string;
        runId?: string;
        archivedCount?: number;
        createdCount?: number;
        conflictGroupCount?: number;
        counts?: { merged?: number; compressed?: number; superseded?: number; conflicted?: number };
        tokensBefore?: number;
        tokensAfter?: number;
      }>(
        `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.RUN}${buildServerQuery(opts)}`,
        {
          method: 'POST',
          body: JSON.stringify({
            scopeType,
            scopeId,
            ...(opts?.sharedSession ? { sharedSession: true } : {}),
          }),
          ...buildExpectedUserOption(opts?.accountUserId),
        },
      );
      if (daemonReply.status === 'committed') {
        notifyImportantMemoriesUpdated();
        return {
          status: 'committed',
          mergedCount: (daemonReply.counts?.merged ?? 0) + (daemonReply.counts?.compressed ?? 0),
          supersededCount: daemonReply.counts?.superseded ?? 0,
          conflictCount: daemonReply.counts?.conflicted ?? daemonReply.conflictGroupCount ?? 0,
          tokensSaved: Math.max(0, (daemonReply.tokensBefore ?? 0) - (daemonReply.tokensAfter ?? 0)),
          runId: daemonReply.runId,
        };
      }
      if (daemonReply.status === 'skipped_leased' || daemonReply.status === 'skipped_empty' || daemonReply.status === 'skipped_no_change' || daemonReply.status === 'revision_mismatch') {
        return {
          status: daemonReply.status,
          mergedCount: 0,
          supersededCount: 0,
          conflictCount: 0,
          tokensSaved: 0,
        };
      }
      // ANY other response after dispatch (e.g. HTTP 200 `{ ok: false }` or `{ status: 'failed' }`)
      // has unknown/committed server outcome — NEVER fall through to acquire a second lease!
      const dispatchedErr = new Error(daemonReply.errorCode || 'daemon_outcome_unknown') as CompactionApiError;
      dispatchedErr.errorCode = daemonReply.errorCode || 'daemon_outcome_unknown';
      throw dispatchedErr;
    } catch (err) {
      const normalized = toCompactionError(err);
      // ONLY fall back to the deterministic Web planner when the server explicitly
      // confirms the daemon was NOT dispatched (409 daemon_offline or 404).
      if (normalized.status === 409 && normalized.errorCode === 'daemon_offline') {
        // Daemon confirmed offline -> safe to run deterministic fallback below.
      } else if (normalized.status === 404) {
        // Legacy server without /compaction/run -> safe to run deterministic fallback below.
      } else {
        throw normalized;
      }
    }
  }

  let totalMerged = 0;
  let totalSuperseded = 0;
  let totalConflicts = 0;
  let totalSaved = 0;
  let lastRunId: string | undefined;
  let committedAny = false;
  const maxBatches = 50;

  for (let batch = 0; batch < maxBatches; batch += 1) {
    const leaseOwner = `web_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const lease = await acquireCompactionLeaseApi({ scopeType, scopeId, leaseOwner }, opts);
    if (!lease.leased) {
      if (committedAny) break;
      return { status: 'skipped_leased', mergedCount: 0, supersededCount: 0, conflictCount: 0, tokensSaved: 0 };
    }
    let leaseHeld = true;
    let hasDeferred = false;
    try {
      const items: ImportantMemoryRecord[] = Array.isArray(lease.items) ? lease.items : [];
      if (items.length === 0) {
        if (committedAny) break;
        return { status: 'skipped_empty', mergedCount: 0, supersededCount: 0, conflictCount: 0, tokensSaved: 0 };
      }
      const rawPlan = buildDeterministicCompactionPlan(items);
      const sanitized = aggregateKeepActions(sanitizeUnsafeCompactionActions(items, rawPlan));
      const capped = capCompactionMutatingActions(items.map((r) => r.id), sanitized, IMPORTANT_MEMORY_COMPACTION_MAX_ACTIONS);
      hasDeferred = capped.hasDeferredMutations;
      let safeActions = capped.actions;
      if (!validateCompactionFullCoverage(items.map((r) => r.id), safeActions).ok) {
        safeActions = [{
          type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP,
          sourceIds: items.map((item) => item.id),
          reason: 'Fallback keep',
        }];
        hasDeferred = false;
      }
      const hasMutation = safeActions.some((a) => a.type !== IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP);
      const overHardCap = isAlwaysMemoryPoolOverBudget({
        poolAlwaysTokens: lease.poolAlwaysTokens,
        combinedAlwaysTokens: lease.combinedAlwaysTokens,
        identityTokens: lease.identityTokens,
      });
      if (!hasMutation && !overHardCap) {
        if (committedAny) break;
        return { status: 'skipped_no_change', mergedCount: 0, supersededCount: 0, conflictCount: 0, tokensSaved: 0 };
      }

      const res = await commitCompactionRunApi({
        scopeType,
        scopeId,
        leaseOwner,
        baseRevision: lease.baseRevision,
        actions: safeActions,
        ...(lease.identityTokens !== undefined ? { identityTokens: lease.identityTokens } : {}),
      }, opts);
      leaseHeld = false;
      if (res.conflict === 'revision_mismatch') {
        if (committedAny) break;
        return { status: 'revision_mismatch', mergedCount: 0, supersededCount: 0, conflictCount: 0, tokensSaved: 0 };
      }
      if (!res.ok) {
        const err = new Error(res.message || res.conflict || 'compaction_commit_failed') as CompactionApiError;
        err.errorCode = res.errorCode || res.conflict;
        throw err;
      }
      committedAny = true;
      const mergedCount = safeActions.filter((a) => a.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.MERGE || a.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.COMPRESS).length;
      const supersededCount = safeActions.filter((a) => a.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.SUPERSEDE).length;
      const conflictCount = safeActions.filter((a) => a.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.FLAG_CONFLICT).length;
      totalMerged += mergedCount;
      totalSuperseded += supersededCount;
      totalConflicts += conflictCount;
      totalSaved += Math.max(0, (res.run?.tokensBefore ?? 0) - (res.run?.tokensAfter ?? 0));
      lastRunId = res.run?.id;
      const madeProgress = mergedCount > 0 || supersededCount > 0 || conflictCount > 0 || (res.demotedIds?.length ?? 0) > 0;
      if (!hasDeferred || !madeProgress) break;
    } finally {
      if (leaseHeld) {
        await releaseCompactionLeaseApi({ scopeType, scopeId, leaseOwner }, opts).catch(() => {});
      }
    }
  }

  return {
    status: 'committed',
    mergedCount: totalMerged,
    supersededCount: totalSuperseded,
    conflictCount: totalConflicts,
    tokensSaved: totalSaved,
    runId: lastRunId,
  };
}
