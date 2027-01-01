import type { SessionIncognitoConfig } from '../../shared/session-incognito-types.js';
import type { SessionRecord } from '../store/session-store.js';
import type { SessionContextBootstrapState } from '../../shared/session-context-bootstrap.js';
import { listSessions, upsertSession } from '../store/session-store.js';
import { getQwenRuntimeConfig } from '../agent/qwen-runtime-config.js';
import { getQwenDisplayMetadata } from '../agent/provider-display.js';
import { getQwenOAuthQuotaUsageLabel } from '../agent/provider-quota.js';
import { getClaudeSdkRuntimeConfig, getGrokSdkRuntimeConfig } from '../agent/sdk-runtime-config.js';
import { getClaudeUsageQuota, peekClaudeUsageQuotaCached } from '../agent/claude-usage-quota.js';
import { getCodexRuntimeConfig } from '../agent/codex-runtime-config.js';
import { mergeCodexDisplayMetadata } from '../agent/codex-display.js';
import { getCopilotRuntimeConfig } from '../agent/copilot-runtime-config.js';
import { getCursorRuntimeConfig } from '../agent/cursor-runtime-config.js';
import { fetchAgyUsageQuota, peekAgyUsageQuotaCached } from '../agent/agy-usage-quota.js';
import { getGrokUsageQuota, peekGrokUsageQuotaCached } from '../agent/grok-usage-quota.js';
import { getMuseUsageQuota, peekMuseUsageQuotaCached } from '../agent/muse-usage-quota.js';
import {
  providerQuotaMetaEquals,
  pruneExpiredSessionQuotaFields,
  pruneLiveQuotaCandidate,
  type ProviderQuotaMeta,
} from '../../shared/provider-quota.js';
import { QWEN_AUTH_TYPES } from '../../shared/qwen-auth.js';
import { getTransportRuntime } from '../agent/session-manager.js';
import type { QueueSnapshot } from '../../shared/transport-queue-types.js';
import { buildTransportQueueSnapshotPayload } from './transport-queue-projection.js';
import { expireResendEntries } from './transport-resend-queue.js';
import { validateExecutionTemplateCandidate } from './execution-clone.js';
import { isWorkingSessionState } from '../../shared/session-activity-types.js';
import type { SupervisionHeartbeatSnapshot } from '../../shared/supervision-heartbeat.js';
import { getSupervisionHeartbeatProjectionForWire } from './supervision-heartbeat-projection.js';
import { AGY_UNRECOVERABLE_SESSION_MESSAGE, isUnrecoverableAgySession } from '../../shared/agy-agent.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE } from '../../shared/agent-types.js';
import { resolveTaskPairEngineState } from './task-pairs/engine.js';
import { TASK_PAIR_ENGINE_ENV, type TaskPairEngineState } from '../../shared/task-pair.js';
import type { SessionLabelVersion } from '../../shared/session-mcp-control.js';
import { peekSessionLabelVersion } from './session-rename.js';
import {
  scheduleBackgroundQuotaRefresh,
  serializeQuotaSnapshot,
  serializeQwenRuntimeSnapshot,
} from './quota-background-refresh.js';

export interface SessionListItem extends SessionContextBootstrapState, SessionIncognitoConfig {
  name: string;
  sessionInstanceId?: string;
  runtimeEpoch?: string;
  project: string;
  role: string;
  agentType: string;
  agentVersion?: string;
  state: string;
  error?: string;
  projectDir?: string;
  runtimeType?: string;
  providerId?: string;
  providerSessionId?: string;
  ccPreset?: string;
  qwenModel?: string;
  requestedModel?: string;
  activeModel?: string;
  qwenAuthType?: string;
  qwenAuthLimit?: string;
  qwenAvailableModels?: string[];
  copilotAvailableModels?: string[];
  cursorAvailableModels?: string[];
  codexAvailableModels?: string[];
  modelDisplay?: string;
  planLabel?: string;
  permissionLabel?: string;
  quotaLabel?: string;
  quotaUsageLabel?: string;
  quotaMeta?: import('../../shared/provider-quota.js').ProviderQuotaMeta;
  quotaPruned?: boolean;
  codexCreditsBalance?: string;
  codexCreditsHasCredits?: boolean;
  codexCreditsUnlimited?: boolean;
  effort?: import('../../shared/effort-levels.js').TransportEffortLevel;
  /** Provider service tier, so a viewer can be warned about Codex's Fast tier. */
  serviceTier?: string;
  description?: string;
  label?: string;
  labelVersion?: SessionLabelVersion;
  userCreated?: boolean;
  transportConfig?: Record<string, unknown>;
  queueSnapshot?: QueueSnapshot;
  pendingMessageEntries?: QueueSnapshot['pendingMessageEntries'];
  queueEpoch?: string;
  queueAuthorityId?: string;
  failedMessageEntries?: QueueSnapshot['failedMessageEntries'];
  /** Monotonic version of the pending-queue snapshot. Lets the UI ignore
   *  stale snapshots delivered out of order. See TransportSessionRuntime. */
  pendingMessageVersion?: number;
  /** DAEMON-AUTHORITATIVE: whether this session may be used as an execution
   *  template (clone source). The UI renders this rather than recomputing
   *  eligibility client-side. Base eligibility is caller-independent — the
   *  "clone yourself" exclusion is the calling session's concern in the UI. */
  executionTemplateEligible: boolean;
  /** Ineligibility reason code (an `EXECUTION_CLONE_ERROR_CODES` value) set ONLY
   *  when `executionTemplateEligible` is false. Absent when eligible. */
  executionTemplateIneligibleReason?: string;
  supervisionHeartbeat?: SupervisionHeartbeatSnapshot;
  taskPairEngineState?: TaskPairEngineState;
  taskPairEngineEnvDisabled?: boolean;
}

export function isTaskPairEngineDisabledByDeploymentEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[TASK_PAIR_ENGINE_ENV]?.trim() === 'legacy';
}

/**
 * DAEMON-AUTHORITATIVE static template eligibility for a session-list item.
 *
 * Pure projection helper (extracted so it can be unit-tested without the heavy
 * `buildSessionList` runtime deps). A session is eligible as an execution
 * template when it is NOT a main/brain session, in an allowed state (idle/
 * running — not stopped/error), NOT itself an execution clone, and carries a
 * cloneable launch configuration (a non-blank `projectDir` + a supported
 * `agentType`, the minimum the clone launch-spec builder needs).
 *
 * Calls the SAME {@link validateExecutionTemplateCandidate} predicate the
 * create path uses (via `validateExecutionCloneRequest`), passing NO caller
 * name so the caller-specific "clone yourself" exclusion is intentionally NOT
 * applied here — that is the calling session's concern in the UI, layered on
 * top of this base eligibility. UI eligibility therefore equals create-time
 * template validation.
 */
export function computeExecutionTemplateEligibility(
  record: SessionRecord,
): { eligible: true } | { eligible: false; reason: string } {
  const validation = validateExecutionTemplateCandidate(record);
  if (!validation.ok) {
    return { eligible: false, reason: validation.code };
  }
  return { eligible: true };
}

function resolveTransportSessionListState(
  record: SessionRecord,
  runtime: ReturnType<typeof getTransportRuntime> | undefined,
): SessionListItem['state'] {
  if (!runtime) return record.state;
  runtime.drainPendingIfIdle?.('session-list');
  const status = runtime.getStatus();
  if (status === 'error') return 'error';
  if (isWorkingSessionState(status)) {
    return 'running';
  }
  if (status === 'idle') return 'idle';
  return record.state;
}

/**
 * The one daemon-side session activity projection used by both session.list and
 * the supervision console. It observes the live transport runtime and its
 * structured queue; it never guesses from elapsed heartbeat time.
 */
export function resolveAuthoritativeSessionListState(record: SessionRecord, projectedQueue?: QueueSnapshot | null): SessionListItem['state'] {
  const runtime = record.runtimeType === 'transport' ? getTransportRuntime(record.name) : undefined;
  if (isUnrecoverableAgySession({ ...record, hasLiveRuntime: Boolean(runtime?.providerSessionId) })) {
    return 'error';
  }
  const runtimeState = resolveTransportSessionListState(record, runtime);
  if (record.runtimeType === 'transport') expireResendEntries(record.name);
  const queueSnapshot = record.runtimeType === 'transport'
    ? (projectedQueue ?? buildTransportQueueSnapshotPayload(record.name, 'session_list').queueSnapshot)
    : null;
  const hasPendingQueue = (queueSnapshot?.pendingMessageEntries.length ?? 0) > 0;
  return hasPendingQueue
    ? (runtime ? (runtimeState === 'idle' ? 'queued' : runtimeState) : 'queued')
    : runtimeState;
}

function applySelectedQuota<T extends SessionListItem>(
  item: T,
  selected: { quotaLabel?: string; quotaMeta?: ProviderQuotaMeta; quotaPruned?: boolean },
): T {
  const next: T = { ...item };
  if (selected.quotaLabel !== undefined) next.quotaLabel = selected.quotaLabel;
  else delete next.quotaLabel;
  if (selected.quotaMeta !== undefined) next.quotaMeta = selected.quotaMeta;
  else delete next.quotaMeta;
  if (selected.quotaPruned === true) next.quotaPruned = true;
  else delete next.quotaPruned;
  return next;
}

function baseItem(s: SessionRecord, nowMs = Date.now()): SessionListItem {
  const prunedQuota = pruneExpiredSessionQuotaFields({
    quotaLabel: s.quotaLabel ?? null,
    quotaUsageLabel: s.quotaUsageLabel ?? null,
    quotaMeta: s.quotaMeta ?? null,
  }, nowMs);
  // Expire resend entries before taking the single queue snapshot; otherwise
  // state resolution can invalidate a snapshot that still reports old work.
  if (s.runtimeType === 'transport') expireResendEntries(s.name);
  const queuePayload = s.runtimeType === 'transport'
    ? buildTransportQueueSnapshotPayload(s.name, 'session_list')
    : null;
  // Build the transport queue projection once per item. This used to happen
  // once in state resolution and again while assembling the payload, doubling
  // the synchronous SQLite/legacy-backfill work for every transport session.
  const state = resolveAuthoritativeSessionListState(s, queuePayload?.queueSnapshot ?? null);
  // DAEMON-AUTHORITATIVE template eligibility. Computed from the persisted
  // record (not the resolved transport `state` above) so it stays deterministic
  // and matches the clone-create gate's view of the session.
  const eligibility = computeExecutionTemplateEligibility(s);
  return {
    name: s.name,
    ...(s.incognito ? { incognito: true } : {}),
    sessionInstanceId: s.sessionInstanceId,
    runtimeEpoch: s.runtimeEpoch,
    project: s.projectName,
    role: s.role,
    agentType: s.agentType,
    agentVersion: s.agentVersion,
    state,
    error: state === 'error'
      ? (s.error ?? (isUnrecoverableAgySession({ ...s, hasLiveRuntime: () => Boolean(getTransportRuntime(s.name)?.providerSessionId) })
        ? AGY_UNRECOVERABLE_SESSION_MESSAGE
        : undefined))
      : undefined,
    projectDir: s.projectDir,
    runtimeType: s.runtimeType,
    providerId: s.providerId,
    providerSessionId: s.providerSessionId,
    ccPreset: s.ccPreset,
    qwenModel: s.qwenModel,
    requestedModel: s.requestedModel,
    activeModel: s.activeModel,
    qwenAuthType: s.qwenAuthType,
    qwenAuthLimit: s.qwenAuthLimit,
    qwenAvailableModels: s.qwenAvailableModels,
    copilotAvailableModels: s.copilotAvailableModels,
    cursorAvailableModels: s.cursorAvailableModels,
    codexAvailableModels: s.codexAvailableModels,
    modelDisplay: s.modelDisplay ?? s.activeModel,
    planLabel: s.planLabel,
    permissionLabel: s.permissionLabel,
    quotaLabel: prunedQuota.quotaLabel ?? undefined,
    quotaUsageLabel: prunedQuota.quotaUsageLabel ?? undefined,
    quotaMeta: prunedQuota.quotaMeta ?? undefined,
    ...((prunedQuota.hadExpiredWindows || s.quotaPruned === true) && !prunedQuota.allExpired ? { quotaPruned: true } : {}),
    codexCreditsBalance: s.codexCreditsBalance,
    codexCreditsHasCredits: s.codexCreditsHasCredits,
    codexCreditsUnlimited: s.codexCreditsUnlimited,
    effort: s.effort,
    serviceTier: s.serviceTier,
    contextNamespace: s.contextNamespace,
    contextNamespaceDiagnostics: s.contextNamespaceDiagnostics,
    contextRemoteProcessedFreshness: s.contextRemoteProcessedFreshness,
    contextLocalProcessedFreshness: s.contextLocalProcessedFreshness,
    contextRetryExhausted: s.contextRetryExhausted,
    contextSharedPolicyOverride: s.contextSharedPolicyOverride,
    description: s.description,
    label: s.label,
    labelVersion: peekSessionLabelVersion(s.name),
    userCreated: s.userCreated,
    transportConfig: s.transportConfig,
    supervisionHeartbeat: getSupervisionHeartbeatProjectionForWire(s.name),
    ...(s.role === 'brain' ? { taskPairEngineState: resolveTaskPairEngineState(s.projectName) } : {}),
    taskPairEngineEnvDisabled: isTaskPairEngineDisabledByDeploymentEnv(),
    ...(queuePayload ?? {}),
    executionTemplateEligible: eligibility.eligible,
    ...(eligibility.eligible
      ? {}
      : { executionTemplateIneligibleReason: eligibility.reason }),
  };
}

function getPermissionLabel(agentType: string): string | undefined {
  return (agentType === 'claude-code' || agentType === 'claude-code-sdk' || agentType === CLAUDE_CODE_CLI_SDK_AGENT_TYPE || agentType === 'codex' || agentType === 'codex-sdk')
    ? 'all'
    : undefined;
}

function arraysEqual(a: string[] | undefined, b: string[] | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function maybePersistHydratedQwenSession(original: SessionRecord, hydrated: Partial<SessionRecord>): void {
  const next: SessionRecord = { ...original, ...hydrated };
  if (
    next.qwenModel === original.qwenModel
    && next.qwenAuthType === original.qwenAuthType
    && next.qwenAuthLimit === original.qwenAuthLimit
    && arraysEqual(next.qwenAvailableModels, original.qwenAvailableModels)
    && next.modelDisplay === original.modelDisplay
    && next.planLabel === original.planLabel
    && next.quotaLabel === original.quotaLabel
    && next.quotaUsageLabel === original.quotaUsageLabel
  ) {
    return;
  }
  upsertSession({ ...next, updatedAt: Date.now() });
}

export async function buildSessionList(): Promise<SessionListItem[]> {
  const sessions = listSessions().filter((s) => !s.name.startsWith('deck_sub_'));
  const needsQwenHydration = sessions.some((s) => s.agentType === 'qwen');
  const needsClaudeSdkHydration = sessions.some((s) => s.agentType === 'claude-code-sdk');
  const needsCodexHydration = sessions.some((s) => (s.agentType === 'codex' || s.agentType === 'codex-sdk'));
  const needsCopilotHydration = sessions.some((s) => s.agentType === 'copilot-sdk');
  const needsCursorHydration = sessions.some((s) => s.agentType === 'cursor-headless');
  const needsAgySdkHydration = sessions.some((s) => s.agentType === 'agy-sdk');
  const needsGrokSdkHydration = sessions.some((s) => s.agentType === 'grok-sdk');
  const needsMuseSdkHydration = sessions.some((s) => s.agentType === 'muse-code-sdk');
  const qwenRuntime = needsQwenHydration ? await getQwenRuntimeConfig({ probe: false }).catch(() => null) : null;
  const claudeSdkRuntime = needsClaudeSdkHydration ? await getClaudeSdkRuntimeConfig().catch(() => ({}) as import('../agent/sdk-runtime-config.js').SdkRuntimeConfig) : null;
  const grokSdkRuntime = needsGrokSdkHydration ? await getGrokSdkRuntimeConfig().catch(() => ({}) as import('../agent/sdk-runtime-config.js').SdkRuntimeConfig) : null;
  // Strictly cache-first non-blocking quota reads; when stale or missing,
  // refresh in background via each quota module's single-flight/TTL/backoff gates.
  const claudeUsageQuota = needsClaudeSdkHydration ? peekClaudeUsageQuotaCached() : null;
  const agyUsageQuota = needsAgySdkHydration ? peekAgyUsageQuotaCached() : null;
  const grokUsageQuota = needsGrokSdkHydration ? peekGrokUsageQuotaCached() : null;
  const museUsageQuota = needsMuseSdkHydration ? peekMuseUsageQuotaCached() : null;
  if (needsQwenHydration && sessions.some((s) => s.agentType === 'qwen' && !s.ccPreset)) {
    if (!qwenRuntime?.authLimit || qwenRuntime.authType === QWEN_AUTH_TYPES.UNKNOWN) {
      scheduleBackgroundQuotaRefresh('qwen-runtime-config', () => getQwenRuntimeConfig({ probe: true }), {
        beforeSnapshot: serializeQwenRuntimeSnapshot(qwenRuntime),
        serializeResult: serializeQwenRuntimeSnapshot,
      });
    }
  }
  if (needsClaudeSdkHydration) {
    scheduleBackgroundQuotaRefresh('claude-usage-quota', () => getClaudeUsageQuota(), {
      beforeSnapshot: serializeQuotaSnapshot(claudeUsageQuota),
      serializeResult: serializeQuotaSnapshot,
    });
  }
  if (needsAgySdkHydration) {
    scheduleBackgroundQuotaRefresh('agy-usage-quota', () => fetchAgyUsageQuota(), {
      beforeSnapshot: serializeQuotaSnapshot(agyUsageQuota),
      serializeResult: serializeQuotaSnapshot,
    });
  }
  if (needsGrokSdkHydration) {
    scheduleBackgroundQuotaRefresh('grok-usage-quota', () => getGrokUsageQuota(), {
      beforeSnapshot: serializeQuotaSnapshot(grokUsageQuota),
      serializeResult: serializeQuotaSnapshot,
    });
  }
  if (needsMuseSdkHydration) {
    scheduleBackgroundQuotaRefresh('muse-usage-quota', () => getMuseUsageQuota(), {
      beforeSnapshot: serializeQuotaSnapshot(museUsageQuota),
      serializeResult: serializeQuotaSnapshot,
    });
  }
  const codexRuntime = needsCodexHydration ? await getCodexRuntimeConfig({ probe: false }).catch(() => ({}) as import('../agent/codex-runtime-config.js').CodexRuntimeConfig) : null;
  const copilotRuntime = needsCopilotHydration ? await getCopilotRuntimeConfig({ probe: false }).catch(() => null) : null;
  const cursorRuntime = needsCursorHydration ? await getCursorRuntimeConfig({ probe: false }).catch(() => null) : null;

  // Collect preset-pinned models for all qwen sessions that have a ccPreset.
  // Doing this once (before the map) avoids per-session dynamic imports inside
  // a synchronous .map() callback. The preset model takes priority over
  // qwenRuntime available models for display so preset sessions (e.g. MiniMax)
  // show the correct model even when qwenRuntime hasn't loaded yet.
  const presetModelBySession = new Map<string, { defaultModel?: string; availableModels: string[] }>();
  if (needsQwenHydration || needsCodexHydration) {
    const { getPreset, getPresetAvailableModelIds, getPresetEffectiveModel } = await import('./cc-presets.js');
    for (const s of sessions) {
      if ((s.agentType === 'qwen' || s.agentType === 'codex' || s.agentType === 'codex-sdk') && s.ccPreset) {
        const preset = await getPreset(s.ccPreset);
        presetModelBySession.set(s.name, {
          defaultModel: preset ? getPresetEffectiveModel(preset) : undefined,
          availableModels: preset ? getPresetAvailableModelIds(preset) : [],
        });
      }
    }
  }

  const nowMs = Date.now();
  const prunedClaudeUsageQuota = pruneLiveQuotaCandidate(claudeUsageQuota, nowMs);
  const prunedAgyUsageQuota = pruneLiveQuotaCandidate(agyUsageQuota, nowMs);
  const prunedGrokUsageQuota = pruneLiveQuotaCandidate(grokUsageQuota, nowMs);
  const prunedMuseUsageQuota = pruneLiveQuotaCandidate(museUsageQuota, nowMs);
  return sessions.map((s) => {
    if (s.agentType === CLAUDE_CODE_CLI_SDK_AGENT_TYPE) {
      const hydrated: Partial<SessionRecord> = { permissionLabel: getPermissionLabel(s.agentType) };
      if (hydrated.permissionLabel !== s.permissionLabel) upsertSession({ ...s, ...hydrated, updatedAt: Date.now() });
      return { ...baseItem(s, nowMs), ...hydrated };
    }
    if (s.agentType === 'claude-code-sdk') {
      const hydrated: Partial<SessionRecord> = {
        ...(claudeSdkRuntime?.planLabel ? { planLabel: claudeSdkRuntime.planLabel } : {}),
        permissionLabel: getPermissionLabel(s.agentType),
      };
      if (hydrated.planLabel !== s.planLabel || hydrated.permissionLabel !== s.permissionLabel || hydrated.quotaLabel !== s.quotaLabel || hydrated.quotaUsageLabel != s.quotaUsageLabel) {
        upsertSession({ ...s, ...hydrated, updatedAt: Date.now() });
      }
      // Override with the proactive /api/oauth/usage quota when available
      // (display-only; the rate_limit_event quota on the record stays the
      // fallback when B is unreachable, e.g. a headless macOS Keychain).
      const base = { ...baseItem(s, nowMs), ...hydrated };
      if (!prunedClaudeUsageQuota) return base;
      return applySelectedQuota(base, {
        quotaLabel: prunedClaudeUsageQuota.quotaLabel,
        quotaMeta: prunedClaudeUsageQuota.quotaMeta,
        quotaPruned: prunedClaudeUsageQuota.hadExpiredWindows,
      });
    }
    if (s.agentType === 'agy-sdk') {
      const quotaOverride = prunedAgyUsageQuota
        ? {
            quotaLabel: prunedAgyUsageQuota.quotaLabel,
            quotaMeta: prunedAgyUsageQuota.quotaMeta,
            quotaPruned: prunedAgyUsageQuota.hadExpiredWindows ? true : undefined,
          }
        : {};
      const hydrated: Partial<SessionRecord> = {
        permissionLabel: getPermissionLabel(s.agentType),
        ...quotaOverride,
      };
      if (
        hydrated.permissionLabel !== s.permissionLabel
        || (prunedAgyUsageQuota && (
          hydrated.quotaLabel !== s.quotaLabel
          || !providerQuotaMetaEquals(hydrated.quotaMeta, s.quotaMeta)
          || Boolean(hydrated.quotaPruned) !== Boolean(s.quotaPruned)
        ))
      ) {
        upsertSession({ ...s, ...hydrated, updatedAt: Date.now() });
      }
      const base = { ...baseItem(s, nowMs), ...hydrated };
      return prunedAgyUsageQuota ? applySelectedQuota(base, quotaOverride) : base;
    }
    if (s.agentType === 'codex' || s.agentType === 'codex-sdk') {
      const presetInfo = presetModelBySession.get(s.name);
      const hydrated: Partial<SessionRecord> = {
        ...mergeCodexDisplayMetadata(codexRuntime, s, nowMs),
        permissionLabel: getPermissionLabel(s.agentType),
        ...(presetInfo?.availableModels?.length ? { codexAvailableModels: presetInfo.availableModels } : {}),
      };
      if (
        hydrated.planLabel !== s.planLabel
        || !arraysEqual(hydrated.codexAvailableModels, s.codexAvailableModels)
        || hydrated.permissionLabel !== s.permissionLabel
        || hydrated.quotaLabel !== s.quotaLabel
        || hydrated.quotaUsageLabel != s.quotaUsageLabel
        || !providerQuotaMetaEquals(hydrated.quotaMeta, s.quotaMeta)
        || Boolean(hydrated.quotaPruned) !== Boolean(s.quotaPruned)
      ) {
        upsertSession({ ...s, ...hydrated, updatedAt: Date.now() });
      }
      return applySelectedQuota({ ...baseItem(s, nowMs), ...hydrated }, hydrated);
    }
    if (s.agentType === 'copilot-sdk') {
      const available = copilotRuntime?.availableModels?.length
        ? copilotRuntime.availableModels
        : s.copilotAvailableModels;
      const hydrated: Partial<SessionRecord> = {
        ...(available?.length ? { copilotAvailableModels: available } : {}),
      };
      if (!arraysEqual(hydrated.copilotAvailableModels, s.copilotAvailableModels)) {
        upsertSession({ ...s, ...hydrated, updatedAt: Date.now() });
      }
      return { ...baseItem(s, nowMs), ...hydrated };
    }
    if (s.agentType === 'cursor-headless') {
      const available = cursorRuntime?.availableModels?.length
        ? cursorRuntime.availableModels
        : s.cursorAvailableModels;
      const hydrated: Partial<SessionRecord> = {
        ...(available?.length ? { cursorAvailableModels: available } : {}),
      };
      if (!arraysEqual(hydrated.cursorAvailableModels, s.cursorAvailableModels)) {
        upsertSession({ ...s, ...hydrated, updatedAt: Date.now() });
      }
      return { ...baseItem(s, nowMs), ...hydrated };
    }
    if (s.agentType === 'grok-sdk') {
      const quotaOverride = prunedGrokUsageQuota
        ? {
            quotaLabel: prunedGrokUsageQuota.quotaLabel,
            quotaMeta: prunedGrokUsageQuota.quotaMeta,
            quotaPruned: prunedGrokUsageQuota.hadExpiredWindows ? true : undefined,
          }
        : {};
      const hydrated: Partial<SessionRecord> = {
        ...(grokSdkRuntime?.planLabel ? { planLabel: grokSdkRuntime.planLabel } : {}),
        ...quotaOverride,
      };
      if (
        (hydrated.planLabel && hydrated.planLabel !== s.planLabel)
        || (hydrated.quotaLabel && hydrated.quotaLabel !== s.quotaLabel)
        || (prunedGrokUsageQuota && (
          !providerQuotaMetaEquals(hydrated.quotaMeta, s.quotaMeta)
          || Boolean(hydrated.quotaPruned) !== Boolean(s.quotaPruned)
        ))
      ) {
        upsertSession({ ...s, ...hydrated, updatedAt: Date.now() });
      }
      const base = { ...baseItem(s, nowMs), ...hydrated };
      return prunedGrokUsageQuota ? applySelectedQuota(base, quotaOverride) : base;
    }
    if (s.agentType === 'muse-code-sdk') {
      const quotaOverride = prunedMuseUsageQuota
        ? {
            quotaLabel: prunedMuseUsageQuota.quotaLabel,
            quotaMeta: prunedMuseUsageQuota.quotaMeta,
            quotaPruned: prunedMuseUsageQuota.hadExpiredWindows ? true : undefined,
          }
        : {};
      const hydrated: Partial<SessionRecord> = {
        ...quotaOverride,
      };
      if (
        (hydrated.quotaLabel && hydrated.quotaLabel !== s.quotaLabel)
        || (prunedMuseUsageQuota && (
          !providerQuotaMetaEquals(hydrated.quotaMeta, s.quotaMeta)
          || Boolean(hydrated.quotaPruned) !== Boolean(s.quotaPruned)
        ))
      ) {
        upsertSession({ ...s, ...hydrated, updatedAt: Date.now() });
      }
      const base = { ...baseItem(s, nowMs), ...hydrated };
      return prunedMuseUsageQuota ? applySelectedQuota(base, quotaOverride) : base;
    }
    if (s.agentType !== 'qwen') return baseItem(s, nowMs);

    // Preset-backed qwen sessions run `qwen --auth-type anthropic` against a
    // user-provided API key. The user-level `~/.qwen/settings.json` tier
    // ("Free / qwen-oauth") and the "Limit: No longer available" string from
    // `qwen auth status` don't apply in that context — override them so the
    // footer shows "BYO" + the preset's pinned model instead of "coder-model
    // No longer available". Non-preset qwen sessions keep the OAuth-derived
    // tier labels so users see the real state of their CLI auth.
    const presetActive = !!s.ccPreset;
    const presetConfig = presetModelBySession.get(s.name);
    const presetModel = presetConfig?.defaultModel;
    const presetModels = presetConfig?.availableModels ?? [];

    const qwenAuthType = presetActive
      ? QWEN_AUTH_TYPES.API_KEY
      : (s.qwenAuthType ?? qwenRuntime?.authType);
    const qwenAuthLimit = presetActive
      ? undefined
      : (s.qwenAuthLimit ?? qwenRuntime?.authLimit);
    const qwenAvailableModels = presetActive
      ? (presetModels.length
          ? presetModels
          : (s.qwenAvailableModels?.length
              ? s.qwenAvailableModels
              : (qwenRuntime?.availableModels?.length ? qwenRuntime.availableModels : undefined)))
      : (s.qwenAvailableModels?.length
          ? s.qwenAvailableModels
          : (qwenRuntime?.availableModels?.length ? qwenRuntime.availableModels : undefined));
    const qwenModel = presetActive
      ? ((s.qwenModel && qwenAvailableModels?.includes(s.qwenModel))
          ? s.qwenModel
          : (presetModel ?? qwenAvailableModels?.[0] ?? s.qwenModel))
      : (s.qwenModel ?? qwenAvailableModels?.[0]);
    // For preset-backed sessions, keep a valid user-selected model visible.
    // Fall back to the preset default only when the stored selection is stale.
    const displayModel = presetActive
      ? (qwenModel ?? presetModel ?? s.modelDisplay)
      : (s.modelDisplay ?? qwenModel);
    const displayMetadata = getQwenDisplayMetadata({
      model: displayModel,
      authType: qwenAuthType,
      authLimit: qwenAuthLimit,
      quotaUsageLabel: !presetActive && qwenAuthType === 'qwen-oauth' ? getQwenOAuthQuotaUsageLabel() : undefined,
    });

    const hydrated: Partial<SessionRecord> = {
      ...(qwenModel ? { qwenModel } : {}),
      qwenAuthType,
      qwenAuthLimit,
      ...(qwenAvailableModels?.length ? { qwenAvailableModels } : {}),
      ...displayMetadata,
    };
    maybePersistHydratedQwenSession(s, hydrated);

    return {
      ...baseItem(s, nowMs),
      ...hydrated,
    };
  });
}
