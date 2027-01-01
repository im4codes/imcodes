/**
 * Pure merge helper for turning a daemon `session_list` broadcast entry into
 * a `SessionInfo` snapshot, layered on top of the previous UI state entry.
 *
 * Extracted from `app.tsx` so the merge contract can be unit-tested without
 * mounting the whole app shell. The critical invariants the tests defend:
 *
 * 1. When the daemon broadcast's `transportConfig` lacks the `supervision`
 *    key (e.g. a stale heartbeat that re-synced a session row before the
 *    authoritative supervision update landed), the user's previously-saved
 *    supervision snapshot MUST survive. This was the root cause of the Auto
 *    dropdown "自动跳回关闭状态" regression: naive `incoming ?? existing`
 *    treated `{}` and `{ someKey: 'x' }` as truthy and wiped supervision.
 *
 * 2. When the daemon sends an explicit supervision snapshot (including
 *    `{ mode: 'off' }`), it IS authoritative and replaces the existing one.
 *
 * 3. All other `SessionInfo` fields retain their previous coalesce-with-
 *    existing semantics so intermittent omissions from daemon snapshots
 *    don't flicker the UI.
 */

import { mergeTransportConfigPreservingSupervision } from '@shared/supervision-config.js';
import { AGY_SDK_PROVIDER_ID } from '@shared/agy-agent.js';
import type { SessionInfo } from './types.js';
import { resolveRuntimeType } from './runtime-type.js';
import { parseSupervisionHeartbeatSnapshot } from '@shared/supervision-heartbeat.js';
import {
  canReplaceActivityGeneration,
  isOlderActivityGeneration,
  isOrderedActivityGeneration,
  type ActivityGenerationLike,
} from '@shared/session-activity-types.js';
import {
  buildTransportPendingSyncPatch,
  hasTransportPendingSyncSnapshot,
} from './transport-queue.js';
import {
  isNavigableMainSession,
  isSubSessionName,
  isWorkerSessionName,
  parseMainSessionName,
} from '@shared/session-scope.js';
import {
  pruneExpiredSessionQuotaFields,
  type ProviderQuotaMeta,
} from '@shared/provider-quota.js';

/**
 * Resolve quota label/meta fields when merging an incoming session/subsession
 * snapshot onto an existing client record.
 *
 * - Keeps active preserved windows when the incoming frame omits them.
 * - Drops expired windows (returning `null` for `quotaLabel`/`quotaMeta`) even
 *   when the incoming frame omits those fields, without dropping `quotaUsageLabel`.
 * - Regenerates `quotaLabel` from pruned `incoming.quotaMeta` when an incoming
 *   frame carries structured windows without a label.
 */
export function resolveMergedSessionQuotaFields(
  incoming: {
    quotaLabel?: string | null;
    quotaUsageLabel?: string | null;
    quotaMeta?: ProviderQuotaMeta | null;
  },
  existing: {
    quotaLabel?: string | null;
    quotaUsageLabel?: string | null;
    quotaMeta?: ProviderQuotaMeta | null;
  } | undefined,
  preserveQuota: boolean,
  options?: { nullWhenMissing?: boolean; nowMs?: number },
): {
  quotaLabel?: string | null;
  quotaUsageLabel?: string | null;
  quotaMeta?: ProviderQuotaMeta | null;
} {
  const nowMs = options?.nowMs ?? Date.now();
  const patch: {
    quotaLabel?: string | null;
    quotaUsageLabel?: string | null;
    quotaMeta?: ProviderQuotaMeta | null;
  } = {};

  if (incoming.quotaUsageLabel != null || (!preserveQuota && incoming.quotaUsageLabel === null)) {
    patch.quotaUsageLabel = incoming.quotaUsageLabel;
  } else if (options?.nullWhenMissing && preserveQuota && existing) {
    patch.quotaUsageLabel = existing.quotaUsageLabel ?? null;
  }

  // Always accept explicitly provided incoming quota fields for every provider
  // (e.g. qwen's reset-less `1,000/day`); `preserveQuota` governs only fallback
  // to `existing` when incoming fields are omitted.
  const incomingMetaProvided = incoming.quotaMeta !== undefined && incoming.quotaMeta !== null;
  const incomingMetaExplicitNull = !preserveQuota && incoming.quotaMeta === null;
  const incomingLabelProvided = incoming.quotaLabel !== undefined && incoming.quotaLabel !== null;
  const incomingLabelExplicitNull = !preserveQuota && incoming.quotaLabel === null;

  if (incomingMetaProvided) {
    const prunedIncoming = pruneExpiredSessionQuotaFields({
      quotaLabel: incomingLabelProvided ? incoming.quotaLabel! : null,
      quotaMeta: incoming.quotaMeta!,
    }, nowMs);
    patch.quotaMeta = prunedIncoming.quotaMeta;
    patch.quotaLabel = incomingLabelProvided
      ? (prunedIncoming.hadExpiredWindows ? prunedIncoming.quotaLabel : incoming.quotaLabel)
      : prunedIncoming.quotaLabel;
    return patch;
  }

  if (incomingMetaExplicitNull) {
    patch.quotaMeta = null;
    if (incomingLabelProvided) patch.quotaLabel = incoming.quotaLabel;
    else if (incomingLabelExplicitNull) patch.quotaLabel = null;
    return patch;
  }

  if (incomingLabelProvided) {
    patch.quotaLabel = incoming.quotaLabel;
    if (preserveQuota && existing?.quotaMeta != null) {
      patch.quotaMeta = pruneExpiredSessionQuotaFields({ quotaMeta: existing.quotaMeta }, nowMs).quotaMeta;
    } else if (options?.nullWhenMissing && preserveQuota && existing) {
      patch.quotaMeta = existing.quotaMeta ?? null;
    }
    return patch;
  }

  if (incomingLabelExplicitNull) {
    patch.quotaLabel = null;
    if (options?.nullWhenMissing && preserveQuota && existing) {
      patch.quotaMeta = existing.quotaMeta ?? null;
    }
    return patch;
  }

  if (preserveQuota && existing) {
    if (existing.quotaMeta != null) {
      const prunedExisting = pruneExpiredSessionQuotaFields({
        quotaLabel: existing.quotaLabel ?? null,
        quotaMeta: existing.quotaMeta,
      }, nowMs);
      patch.quotaMeta = prunedExisting.quotaMeta;
      patch.quotaLabel = prunedExisting.quotaLabel;
    } else if (existing.quotaLabel !== undefined) {
      // Pure reset-less quota label (no structured expiry metadata) remains valid.
      patch.quotaLabel = existing.quotaLabel;
      if (options?.nullWhenMissing) patch.quotaMeta = existing.quotaMeta ?? null;
    } else if (options?.nullWhenMissing) {
      patch.quotaMeta = existing.quotaMeta ?? null;
      patch.quotaLabel = null;
    }
  }
  return patch;
}

export {
  isNavigableMainSession,
  isSubSessionName,
  isWorkerSessionName,
  parseMainSessionName,
};

/**
 * Minimum shape of the daemon's `session_list` entry consumed here. Kept
 * structurally typed so we don't couple the web build to the daemon's
 * `SessionListItem` type — any field not listed is simply ignored.
 */
export interface IncomingSessionListEntry {
  incognito?: boolean;
  name: string;
  sessionInstanceId?: string;
  runtimeEpoch?: string;
  activityGeneration?: ActivityGenerationLike;
  project: string;
  role: string;
  agentType: string;
  providerId?: string;
  agentVersion?: string;
  state: string;
  error?: string | null;
  projectDir?: string;
  runtimeType?: string;
  label?: string | null;
  userCreated?: boolean;
  description?: string | null;
  ccPreset?: string | null;
  qwenModel?: string;
  requestedModel?: string;
  activeModel?: string;
  qwenAuthType?: string;
  qwenAuthLimit?: string;
  qwenAvailableModels?: string[];
  codexAvailableModels?: string[];
  copilotAvailableModels?: string[];
  cursorAvailableModels?: string[];
  modelDisplay?: string;
  planLabel?: string | null;
  quotaLabel?: string | null;
  quotaUsageLabel?: string | null;
  quotaMeta?: SessionInfo['quotaMeta'];
  codexCreditsBalance?: SessionInfo['codexCreditsBalance'];
  codexCreditsHasCredits?: SessionInfo['codexCreditsHasCredits'];
  codexCreditsUnlimited?: SessionInfo['codexCreditsUnlimited'];
  effort?: SessionInfo['effort'];
  serviceTier?: SessionInfo['serviceTier'];
  contextNamespace?: SessionInfo['contextNamespace'];
  contextNamespaceDiagnostics?: string[];
  transportConfig?: Record<string, unknown> | null;
  supervisionMode?: SessionInfo['supervisionMode'];
  supervisionHeartbeat?: unknown;
  taskPairEngineState?: SessionInfo['taskPairEngineState'];
  taskPairEngineEnvDisabled?: boolean;
  transportPendingMessages?: unknown;
  transportPendingMessageEntries?: unknown;
  pendingMessageEntries?: unknown;
  transportPendingMessageVersion?: unknown;
  queueEpoch?: unknown;
  queueAuthorityId?: unknown;
  failedMessageEntries?: unknown;
  pendingMessageVersion?: unknown;
  sharedState?: SessionInfo['sharedState'];
  /** DAEMON-AUTHORITATIVE: whether this session may serve as an execution-clone
   *  template. Computed by the daemon; the UI renders it rather than recomputing
   *  eligibility client-side. */
  executionTemplateEligible?: boolean;
  /** DAEMON-AUTHORITATIVE: reason the session is NOT eligible as an execution
   *  template (only meaningful when `executionTemplateEligible === false`). */
  executionTemplateIneligibleReason?: string;
}

/**
 * Resolves a shared-entry session's project identifier. The server's `title`
 * field is a display label (the session's own label, or its project name if
 * unlabeled) — it must never be trusted as the project identifier, since a
 * labeled session's title is the label, not the project. The session name
 * always encodes the real project per the `deck_{project}_{role}` convention,
 * so that parse is authoritative; `title` is only a last-resort fallback for
 * a name that doesn't match the convention.
 */
export function resolveSharedSessionProject(sessionName: string, title: string): string {
  return parseMainSessionName(sessionName)?.project || title || sessionName;
}

export function mergeSessionListEntry(
  incoming: IncomingSessionListEntry,
  existing: SessionInfo | undefined,
): SessionInfo {
  const isOlderGeneration = Boolean(
    existing
    && isOlderActivityGeneration(incoming.activityGeneration, existing.activityGeneration),
  );
  const incomingGenerationIsOrdered = isOrderedActivityGeneration(incoming.activityGeneration);
  const currentGenerationIsOrdered = isOrderedActivityGeneration(existing?.activityGeneration);
  const canReplaceCurrentGeneration = incoming.activityGeneration !== undefined
    && canReplaceActivityGeneration(incoming.activityGeneration, existing?.activityGeneration);
  const nextState = isOlderGeneration ? existing!.state : incoming.state as SessionInfo['state'];
  const nextActivityGeneration = currentGenerationIsOrdered && !canReplaceCurrentGeneration
    ? existing!.activityGeneration
    : incomingGenerationIsOrdered
      ? incoming.activityGeneration
      : incoming.activityGeneration === undefined
        ? existing?.activityGeneration
        : undefined;
  const isCodexFamily = incoming.agentType === 'codex' || incoming.agentType === 'codex-sdk';
  const providerChanged = existing != null && incoming.agentType !== existing.agentType;
  // Codex AND claude-code-sdk AND agy-sdk AND grok-sdk AND muse-code-sdk surface provider quota that the daemon may omit on
  // a given session_list pass (idle / 30-min throttle / a transient B failure);
  // preserve the last known value so the footer doesn't flicker blank between
  // updates instead of dropping it to undefined.
  const preservesProviderQuota =
    isCodexFamily
    || incoming.agentType === 'claude-code-sdk'
    || incoming.agentType === AGY_SDK_PROVIDER_ID
    || incoming.agentType === 'grok-sdk'
    || incoming.agentType === 'muse-code-sdk';
  const pendingSyncPatch = !isOlderGeneration && hasTransportPendingSyncSnapshot(incoming as unknown as Record<string, unknown>)
    ? buildTransportPendingSyncPatch({
      transportPendingMessages: existing?.transportPendingMessages,
      transportPendingMessageEntries: existing?.transportPendingMessageEntries,
      transportPendingMessageVersion: existing?.transportPendingMessageVersion,
      queueEpoch: existing?.queueEpoch,
      queueAuthorityId: existing?.queueAuthorityId,
      failedMessageEntries: existing?.failedMessageEntries,
      transportPendingSettledMessageIds: existing?.transportPendingSettledMessageIds,
    }, incoming as unknown as Record<string, unknown>, incoming.name)
    : {};
  const hasPendingSyncPatch = Object.keys(pendingSyncPatch).length > 0;
  const mergedQuota = resolveMergedSessionQuotaFields(incoming, existing, preservesProviderQuota);
  const resolvedQuotaMeta = mergedQuota.quotaMeta ?? undefined;
  const resolvedQuotaLabel = mergedQuota.quotaLabel ?? undefined;
  const nextPendingMessages = hasPendingSyncPatch
    ? pendingSyncPatch.transportPendingMessages ?? []
    : existing?.transportPendingMessages ?? [];
  const nextPendingEntries = hasPendingSyncPatch
    ? pendingSyncPatch.transportPendingMessageEntries ?? []
    : existing?.transportPendingMessageEntries ?? [];
  const nextPendingVersion = hasPendingSyncPatch
    ? pendingSyncPatch.transportPendingMessageVersion ?? existing?.transportPendingMessageVersion
    : existing?.transportPendingMessageVersion;

  return {
    name: incoming.name,
    ...(incoming.incognito === true ? { incognito: true } : {}),
    sessionInstanceId: incoming.sessionInstanceId ?? existing?.sessionInstanceId,
    runtimeEpoch: incoming.runtimeEpoch ?? existing?.runtimeEpoch,
    project: incoming.project,
    role: incoming.role as SessionInfo['role'],
    agentType: incoming.agentType,
    providerId: incoming.providerId ?? existing?.providerId,
    agentVersion: incoming.agentVersion,
    state: nextState,
    ...(nextActivityGeneration !== undefined ? { activityGeneration: nextActivityGeneration } : {}),
    // Keep the local idle proof across the authoritative session-list refresh
    // triggered by a stale-turn acknowledgement.  The daemon snapshot carries
    // the canonical state but not the browser observation timestamp; dropping
    // this marker here would immediately resurrect a stale timeline turn in
    // the composer after the refresh.
    authoritativeIdleAt: nextState === 'idle'
      ? existing?.authoritativeIdleAt
      : undefined,
    error: nextState === 'error'
      ? (isOlderGeneration
        ? (existing?.error ?? null)
        : (incoming.error ?? existing?.error ?? null))
      : null,
    projectDir: incoming.projectDir ?? existing?.projectDir,
    runtimeType: resolveRuntimeType({
      runtimeType: (incoming.runtimeType as SessionInfo['runtimeType']) ?? existing?.runtimeType,
      agentType: incoming.agentType,
    }),
    label: incoming.label ?? existing?.label,
    userCreated: incoming.userCreated ?? existing?.userCreated,
    description: incoming.description ?? existing?.description,
    ccPreset: incoming.ccPreset !== undefined ? incoming.ccPreset : existing?.ccPreset,
    qwenModel: incoming.qwenModel ?? (providerChanged ? undefined : existing?.qwenModel),
    requestedModel: incoming.requestedModel ?? (providerChanged ? undefined : existing?.requestedModel),
    activeModel: incoming.activeModel ?? (providerChanged ? undefined : existing?.activeModel),
    qwenAuthType: incoming.qwenAuthType ?? existing?.qwenAuthType,
    qwenAuthLimit: incoming.qwenAuthLimit ?? existing?.qwenAuthLimit,
    qwenAvailableModels: incoming.qwenAvailableModels ?? existing?.qwenAvailableModels,
    codexAvailableModels: incoming.codexAvailableModels ?? existing?.codexAvailableModels,
    copilotAvailableModels: incoming.copilotAvailableModels ?? existing?.copilotAvailableModels,
    cursorAvailableModels: incoming.cursorAvailableModels ?? existing?.cursorAvailableModels,
    modelDisplay: incoming.modelDisplay ?? incoming.activeModel ?? (providerChanged ? undefined : existing?.modelDisplay),
    planLabel: incoming.planLabel ?? (preservesProviderQuota ? existing?.planLabel : undefined),
    quotaLabel: resolvedQuotaLabel,
    quotaUsageLabel: incoming.quotaUsageLabel ?? (preservesProviderQuota ? existing?.quotaUsageLabel : undefined),
    quotaMeta: resolvedQuotaMeta,
    codexCreditsBalance: incoming.codexCreditsBalance ?? (preservesProviderQuota ? existing?.codexCreditsBalance : undefined),
    codexCreditsHasCredits: incoming.codexCreditsHasCredits ?? (preservesProviderQuota ? existing?.codexCreditsHasCredits : undefined),
    codexCreditsUnlimited: incoming.codexCreditsUnlimited ?? (preservesProviderQuota ? existing?.codexCreditsUnlimited : undefined),
    effort: incoming.effort ?? existing?.effort,
    serviceTier: incoming.serviceTier ?? existing?.serviceTier,
    contextNamespace: incoming.contextNamespace ?? existing?.contextNamespace,
    contextNamespaceDiagnostics: incoming.contextNamespaceDiagnostics ?? existing?.contextNamespaceDiagnostics,
    transportConfig: mergeTransportConfigPreservingSupervision(
      incoming.transportConfig,
      existing?.transportConfig,
    ),
    supervisionHeartbeat: incoming.supervisionHeartbeat === undefined
      ? existing?.supervisionHeartbeat
      : parseSupervisionHeartbeatSnapshot(incoming.supervisionHeartbeat),
    supervisionMode: incoming.supervisionMode !== undefined
      ? incoming.supervisionMode
      : existing?.supervisionMode,
    taskPairEngineState: incoming.taskPairEngineState !== undefined
      ? incoming.taskPairEngineState
      : existing?.taskPairEngineState,
    taskPairEngineEnvDisabled: incoming.taskPairEngineEnvDisabled === true,
    transportPendingMessages: nextPendingMessages,
    transportPendingMessageEntries: nextPendingEntries,
    queueEpoch: hasPendingSyncPatch ? (pendingSyncPatch.queueEpoch ?? existing?.queueEpoch) : existing?.queueEpoch,
    queueAuthorityId: hasPendingSyncPatch ? (pendingSyncPatch.queueAuthorityId ?? existing?.queueAuthorityId) : existing?.queueAuthorityId,
    failedMessageEntries: hasPendingSyncPatch ? (pendingSyncPatch.failedMessageEntries ?? []) : (existing?.failedMessageEntries ?? []),
    transportPendingSettledMessageIds: hasPendingSyncPatch
      ? (pendingSyncPatch.transportPendingSettledMessageIds ?? existing?.transportPendingSettledMessageIds)
      : existing?.transportPendingSettledMessageIds,
    transportPendingMessageVersion: nextPendingVersion,
    sharedState: incoming.sharedState ?? existing?.sharedState,
    executionTemplateEligible: incoming.executionTemplateEligible ?? existing?.executionTemplateEligible,
    executionTemplateIneligibleReason:
      incoming.executionTemplateIneligibleReason ?? existing?.executionTemplateIneligibleReason,
  };
}

/**
 * Merge a lightweight REST `/api/server/:id/sessions` row into existing state
 * (either from `session-list-cache` or an already-arrived WS `session_list`),
 * preserving cached/live model display and quota metadata that the Postgres
 * REST row omits instead of overwriting them back to `undefined`.
 */
export function mergeRestSessionEntry(
  restEntry: SessionInfo,
  existing: SessionInfo | undefined,
): SessionInfo {
  if (!existing) return restEntry;
  const providerChanged = restEntry.agentType !== existing.agentType;
  const nextState: SessionInfo['state'] =
    existing.state && existing.state !== 'unknown'
      ? existing.state
      : restEntry.state;
  const merged = mergeSessionListEntry(
    {
      ...restEntry,
      state: nextState,
      taskPairEngineEnvDisabled: restEntry.taskPairEngineEnvDisabled ?? existing.taskPairEngineEnvDisabled,
      ...(providerChanged
        ? {}
        : {
            ccPreset: restEntry.ccPreset ?? existing.ccPreset,
            qwenModel: restEntry.qwenModel ?? existing.qwenModel,
            requestedModel: restEntry.requestedModel ?? existing.requestedModel,
            activeModel: restEntry.activeModel ?? existing.activeModel,
            qwenAuthType: restEntry.qwenAuthType ?? existing.qwenAuthType,
            qwenAuthLimit: restEntry.qwenAuthLimit ?? existing.qwenAuthLimit,
            qwenAvailableModels: restEntry.qwenAvailableModels ?? existing.qwenAvailableModels,
            codexAvailableModels: restEntry.codexAvailableModels ?? existing.codexAvailableModels,
            copilotAvailableModels: restEntry.copilotAvailableModels ?? existing.copilotAvailableModels,
            cursorAvailableModels: restEntry.cursorAvailableModels ?? existing.cursorAvailableModels,
            modelDisplay: restEntry.modelDisplay ?? existing.modelDisplay,
            planLabel: restEntry.planLabel ?? existing.planLabel,
            quotaLabel: restEntry.quotaLabel ?? existing.quotaLabel,
            quotaUsageLabel: restEntry.quotaUsageLabel ?? existing.quotaUsageLabel,
            quotaMeta: restEntry.quotaMeta ?? existing.quotaMeta,
            codexCreditsBalance: restEntry.codexCreditsBalance ?? existing.codexCreditsBalance,
            codexCreditsHasCredits: restEntry.codexCreditsHasCredits ?? existing.codexCreditsHasCredits,
            codexCreditsUnlimited: restEntry.codexCreditsUnlimited ?? existing.codexCreditsUnlimited,
          }),
    } as IncomingSessionListEntry,
    existing,
  );
  return merged;
}

/**
 * Merge a pre-authoritative REST `/api/server/:id/sessions` response into
 * existing state (`prev`), preserving cached/live metadata AND retaining any
 * cached navigable main tabs not yet present in DB (including when REST returns
 * `[]`) until authoritative WS `session_list` arrives.
 */
export function mergeRestSessionList(
  restRows: readonly SessionInfo[],
  prev: readonly SessionInfo[],
  preservedIncognito: readonly SessionInfo[] = [],
): SessionInfo[] {
  const prevByName = new Map(prev.map((s) => [s.name, s]));
  const mergedLoaded = restRows.map((s) => mergeRestSessionEntry(s, prevByName.get(s.name)));
  const loadedNames = new Set(mergedLoaded.map((s) => s.name));

  const preservedCached: SessionInfo[] = [];
  for (const s of prev) {
    if (!loadedNames.has(s.name) && s.incognito !== true && isNavigableMainSession(s)) {
      loadedNames.add(s.name);
      preservedCached.push(s);
    }
  }

  const incogByName = new Map<string, SessionInfo>();
  for (const s of preservedIncognito) {
    if (s.incognito && !loadedNames.has(s.name)) incogByName.set(s.name, s);
  }
  for (const s of prev) {
    if (s.incognito && !loadedNames.has(s.name)) incogByName.set(s.name, s);
  }

  return [...mergedLoaded, ...preservedCached, ...incogByName.values()];
}
