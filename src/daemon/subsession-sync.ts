import { getCodexRuntimeConfig } from '../agent/codex-runtime-config.js';
import { mergeCodexDisplayMetadata } from '../agent/codex-display.js';
import { getQwenDisplayMetadata } from '../agent/provider-display.js';
import { getQwenOAuthQuotaUsageLabel } from '../agent/provider-quota.js';
import { getClaudeSdkRuntimeConfig, getGrokSdkRuntimeConfig } from '../agent/sdk-runtime-config.js';
import { getClaudeUsageQuota, peekClaudeUsageQuotaCached } from '../agent/claude-usage-quota.js';
import { fetchAgyUsageQuota, peekAgyUsageQuotaCached } from '../agent/agy-usage-quota.js';
import { getGrokUsageQuota, peekGrokUsageQuotaCached } from '../agent/grok-usage-quota.js';
import { getMuseUsageQuota, peekMuseUsageQuotaCached } from '../agent/muse-usage-quota.js';
import { getSession, type SessionRecord } from '../store/session-store.js';
import type { ServerLink } from './server-link.js';
import { EXECUTION_CLONE_KIND, type ExecutionCloneMetadata } from '../../shared/execution-clone.js';
import logger from '../util/logger.js';
import type { QueueSnapshot } from '../../shared/transport-queue-types.js';
import { buildTransportQueueSnapshotPayload, type TransportQueueSnapshotPayload } from './transport-queue-projection.js';
import { getSupervisionHeartbeatProjectionForWire } from './supervision-heartbeat-projection.js';
import { isClaudeCodeSdkAgentType } from '../../shared/agent-types.js';
import { isUnrecoverableAgySession } from '../../shared/agy-agent.js';
import { getTransportRuntime } from '../agent/session-manager.js';
import {
  scheduleBackgroundQuotaRefresh,
  serializeQuotaSnapshot,
} from './quota-background-refresh.js';
import { isIncognitoSession } from '../../shared/session-incognito-types.js';
import { isIncognitoSessionName } from '../../shared/session-incognito-context.js';
import { peekSessionLabelVersion } from './session-rename.js';
import {
  pruneExpiredSessionQuotaFields,
  pruneLiveQuotaCandidate,
} from '../../shared/provider-quota.js';

/**
 * Runtime-identity fields that MUST NOT replicate to Postgres for an execution
 * clone. Kept as an explicit, decoupled list (mirrors the shared
 * transport-identity denylist) so this module never depends on the in-progress
 * `execution-clone.ts` daemon helper. If that module later exports a
 * `buildScrubbedSyncOverrides`, this can be swapped to reuse it.
 */
const CLONE_PAYLOAD_IDENTITY_FIELDS = [
  'ccSessionId',
  'codexSessionId',
  'geminiSessionId',
  'opencodeSessionId',
  'providerSessionId',
  'providerResumeId',
] as const satisfies readonly (keyof SessionRecord)[];

function isExecutionClone(metadata: ExecutionCloneMetadata | null | undefined): boolean {
  return metadata?.kind === EXECUTION_CLONE_KIND;
}

export interface SubSessionSyncTransportQueueSnapshot {
  pendingMessages?: string[];
  pendingEntries?: Array<{ clientMessageId: string; text: string }>;
  pendingVersion?: number;
  queueSnapshot?: QueueSnapshot;
  pendingMessageEntries?: QueueSnapshot['pendingMessageEntries'];
  pendingMessageVersion?: number;
  queueEpoch?: string;
  queueAuthorityId?: string;
  failedMessageEntries?: QueueSnapshot['failedMessageEntries'];
}

export interface SubSessionSyncSharedCache {
  claudeRuntimeConfig?: Promise<Awaited<ReturnType<typeof getClaudeSdkRuntimeConfig>>>;
  codexRuntimeConfig?: Promise<Awaited<ReturnType<typeof getCodexRuntimeConfig>>>;
  grokRuntimeConfig?: Promise<Awaited<ReturnType<typeof getGrokSdkRuntimeConfig>>>;
  claudeUsageQuota?: ReturnType<typeof peekClaudeUsageQuotaCached>;
  agyUsageQuota?: ReturnType<typeof peekAgyUsageQuotaCached>;
  grokUsageQuota?: ReturnType<typeof peekGrokUsageQuotaCached>;
  museUsageQuota?: ReturnType<typeof peekMuseUsageQuotaCached>;
  claudeUsageQuotaChecked?: boolean;
  agyUsageQuotaChecked?: boolean;
  grokUsageQuotaChecked?: boolean;
  museUsageQuotaChecked?: boolean;
  presetModels?: Map<string, Promise<string[] | undefined>>;
}

export function createSubSessionSyncSharedCache(): SubSessionSyncSharedCache {
  return { presetModels: new Map() };
}

export interface SubSessionSyncOptions {
  transportQueue?: SubSessionSyncTransportQueueSnapshot | null;
  sharedCache?: SubSessionSyncSharedCache;
}

function isQwenSession(agentType: string | null | undefined): boolean {
  return agentType === 'qwen';
}

function isClaudeSdkSession(agentType: string | null | undefined): boolean {
  return isClaudeCodeSdkAgentType(agentType ?? undefined);
}

function isCodexFamilySession(agentType: string | null | undefined): boolean {
  return agentType === 'codex' || agentType === 'codex-sdk';
}

/**
 * Build the canonical daemon -> server/web sub-session metadata sync payload.
 * Clone, normal create, restart restore, and metadata refresh paths should use
 * this shape so the server DB and browser state stay aligned.
 */
export async function buildSubSessionSyncPayload(
  id: string,
  overrides?: Partial<SessionRecord>,
  options?: SubSessionSyncOptions,
): Promise<Record<string, unknown> | null> {
  const sessionName = `deck_sub_${id}`;
  const record = getSession(sessionName);
  const initialRuntimeEpoch = record?.runtimeEpoch ?? null;
  const initialSessionInstanceId = record?.sessionInstanceId ?? null;
  const initialLabelVersion = peekSessionLabelVersion(sessionName);
  const r = { ...record, ...overrides };
  const incognito = isIncognitoSessionName(sessionName) || isIncognitoSession(r);
  if (!r?.agentType) {
    logger.warn({ id, sessionName }, 'Skipping subsession.sync without agentType');
    return null;
  }

  const cache = options?.sharedCache;

  let codexAvailableModels: string[] | undefined = r.codexAvailableModels;
  if (isCodexFamilySession(r.agentType) && r.ccPreset) {
    let modelsPromise = cache?.presetModels?.get(r.ccPreset);
    if (!modelsPromise) {
      modelsPromise = (async () => {
        const { getPreset, getPresetAvailableModelIds } = await import('./cc-presets.js');
        const preset = await getPreset(r.ccPreset!);
        if (!preset) return undefined;
        const models = getPresetAvailableModelIds(preset);
        return models.length > 0 ? models : undefined;
      })();
      if (cache) (cache.presetModels ??= new Map()).set(r.ccPreset, modelsPromise);
    }
    const models = await modelsPromise;
    if (models) codexAvailableModels = models;
  }

  const readClaudeRuntime = () => (cache
    ? (cache.claudeRuntimeConfig ??= getClaudeSdkRuntimeConfig().catch(() => ({})))
    : getClaudeSdkRuntimeConfig().catch(() => ({})));
  const readCodexRuntime = () => (cache
    ? (cache.codexRuntimeConfig ??= getCodexRuntimeConfig({ probe: false }).catch(() => ({})))
    : getCodexRuntimeConfig({ probe: false }).catch(() => ({})));
  const readGrokRuntime = () => (cache
    ? (cache.grokRuntimeConfig ??= getGrokSdkRuntimeConfig().catch(() => ({})))
    : getGrokSdkRuntimeConfig().catch(() => ({})));

  const freshDisplay: Partial<Pick<SessionRecord, 'modelDisplay' | 'codexAvailableModels' | 'planLabel' | 'quotaLabel' | 'quotaUsageLabel' | 'quotaMeta' | 'quotaPruned' | 'codexCreditsBalance' | 'codexCreditsHasCredits' | 'codexCreditsUnlimited'>> = isQwenSession(r.agentType)
    ? getQwenDisplayMetadata({
        model: r.qwenModel,
        authType: r.qwenAuthType,
        authLimit: r.qwenAuthLimit,
        quotaUsageLabel: r.qwenAuthType === 'qwen-oauth' ? getQwenOAuthQuotaUsageLabel() : undefined,
      })
    : isClaudeSdkSession(r.agentType)
      ? await readClaudeRuntime()
      : isCodexFamilySession(r.agentType)
        ? {
            ...mergeCodexDisplayMetadata(await readCodexRuntime(), r),
            ...(codexAvailableModels?.length ? { codexAvailableModels } : {}),
          }
        : r.agentType === 'grok-sdk'
          ? await readGrokRuntime()
          : {};

  // Strictly cache-first non-blocking quota reads; refresh stale/missing entries
  // asynchronously in the background without blocking subsession.sync builds.
  let usageQuota: ReturnType<typeof peekClaudeUsageQuotaCached> = null;
  if (isClaudeSdkSession(r.agentType)) {
    if (cache) {
      if (!cache.claudeUsageQuotaChecked) {
        cache.claudeUsageQuotaChecked = true;
        cache.claudeUsageQuota = peekClaudeUsageQuotaCached();
        scheduleBackgroundQuotaRefresh('claude-usage-quota', () => getClaudeUsageQuota(), {
          beforeSnapshot: serializeQuotaSnapshot(cache.claudeUsageQuota),
          serializeResult: serializeQuotaSnapshot,
        });
      }
      usageQuota = cache.claudeUsageQuota ?? null;
    } else {
      usageQuota = peekClaudeUsageQuotaCached();
      scheduleBackgroundQuotaRefresh('claude-usage-quota', () => getClaudeUsageQuota(), {
        beforeSnapshot: serializeQuotaSnapshot(usageQuota),
        serializeResult: serializeQuotaSnapshot,
      });
    }
  }

  let agyUsageQuota: ReturnType<typeof peekAgyUsageQuotaCached> = null;
  if (r.agentType === 'agy-sdk') {
    if (cache) {
      if (!cache.agyUsageQuotaChecked) {
        cache.agyUsageQuotaChecked = true;
        cache.agyUsageQuota = peekAgyUsageQuotaCached();
        scheduleBackgroundQuotaRefresh('agy-usage-quota', () => fetchAgyUsageQuota(), {
          beforeSnapshot: serializeQuotaSnapshot(cache.agyUsageQuota),
          serializeResult: serializeQuotaSnapshot,
        });
      }
      agyUsageQuota = cache.agyUsageQuota ?? null;
    } else {
      agyUsageQuota = peekAgyUsageQuotaCached();
      scheduleBackgroundQuotaRefresh('agy-usage-quota', () => fetchAgyUsageQuota(), {
        beforeSnapshot: serializeQuotaSnapshot(agyUsageQuota),
        serializeResult: serializeQuotaSnapshot,
      });
    }
  }

  let grokUsageQuota: ReturnType<typeof peekGrokUsageQuotaCached> = null;
  if (r.agentType === 'grok-sdk') {
    if (cache) {
      if (!cache.grokUsageQuotaChecked) {
        cache.grokUsageQuotaChecked = true;
        cache.grokUsageQuota = peekGrokUsageQuotaCached();
        scheduleBackgroundQuotaRefresh('grok-usage-quota', () => getGrokUsageQuota(), {
          beforeSnapshot: serializeQuotaSnapshot(cache.grokUsageQuota),
          serializeResult: serializeQuotaSnapshot,
        });
      }
      grokUsageQuota = cache.grokUsageQuota ?? null;
    } else {
      grokUsageQuota = peekGrokUsageQuotaCached();
      scheduleBackgroundQuotaRefresh('grok-usage-quota', () => getGrokUsageQuota(), {
        beforeSnapshot: serializeQuotaSnapshot(grokUsageQuota),
        serializeResult: serializeQuotaSnapshot,
      });
    }
  }

  let museUsageQuota: ReturnType<typeof peekMuseUsageQuotaCached> = null;
  if (r.agentType === 'muse-code-sdk') {
    if (cache) {
      if (!cache.museUsageQuotaChecked) {
        cache.museUsageQuotaChecked = true;
        cache.museUsageQuota = peekMuseUsageQuotaCached();
        scheduleBackgroundQuotaRefresh('muse-usage-quota', () => getMuseUsageQuota(), {
          beforeSnapshot: serializeQuotaSnapshot(cache.museUsageQuota),
          serializeResult: serializeQuotaSnapshot,
        });
      }
      museUsageQuota = cache.museUsageQuota ?? null;
    } else {
      museUsageQuota = peekMuseUsageQuotaCached();
      scheduleBackgroundQuotaRefresh('muse-usage-quota', () => getMuseUsageQuota(), {
        beforeSnapshot: serializeQuotaSnapshot(museUsageQuota),
        serializeResult: serializeQuotaSnapshot,
      });
    }
  }
  let transportQueue: TransportQueueSnapshotPayload | null = null;
  if (r.runtimeType === 'transport') {
    transportQueue = buildTransportQueueSnapshotPayload(sessionName, 'subsession_sync');
  }

  // Execution clones and incognito sessions inherit runtime CONFIG but NEVER
  // persistent runtime IDENTITY. Null out every identity field so stale/private
  // identity never replicates to Postgres (and never survives a conflict upsert).
  const cloneMetadata = r.executionCloneMetadata ?? null;
  const isClone = isExecutionClone(cloneMetadata);
  const scrubIdentity = isClone || incognito;
  const identity = (field: (typeof CLONE_PAYLOAD_IDENTITY_FIELDS)[number]): string | null =>
    scrubIdentity ? null : ((r[field] as string | undefined) ?? null);

  if (record) {
    const latest = getSession(sessionName);
    if (!latest) {
      logger.debug({ id, sessionName }, 'Skipping subsession.sync: session removed during async payload build');
      return null;
    }
    if (
      (latest.runtimeEpoch ?? null) !== initialRuntimeEpoch
      || (latest.sessionInstanceId ?? null) !== initialSessionInstanceId
    ) {
      logger.debug(
        { id, sessionName, initialRuntimeEpoch, latestRuntimeEpoch: latest.runtimeEpoch ?? null },
        'Skipping subsession.sync: runtimeEpoch or sessionInstanceId rotated during async payload build',
      );
      return null;
    }
  }

  const nowMs = Date.now();
  const fallbackQuota = pruneExpiredSessionQuotaFields({
    quotaLabel: freshDisplay.quotaLabel ?? r.quotaLabel ?? null,
    quotaUsageLabel: freshDisplay.quotaUsageLabel ?? r.quotaUsageLabel ?? null,
    quotaMeta: freshDisplay.quotaMeta ?? r.quotaMeta ?? null,
  }, nowMs);
  const fallbackSourcePruned = freshDisplay.quotaMeta != null
    ? freshDisplay.quotaPruned === true
    : r.quotaPruned === true;
  const liveQuota = pruneLiveQuotaCandidate(
    usageQuota ?? agyUsageQuota ?? grokUsageQuota ?? museUsageQuota ?? null,
    nowMs,
  );
  // When local persisted windows expired and no active live window replaced them,
  // omit quotaLabel/quotaMeta instead of sending null so the server never mistakes
  // local expiry for an explicit clear.
  const quotaFields = liveQuota
    ? {
        quotaLabel: liveQuota.quotaLabel,
        quotaUsageLabel: fallbackQuota.quotaUsageLabel,
        quotaMeta: liveQuota.quotaMeta,
        ...(liveQuota.hadExpiredWindows ? { quotaPruned: true } : {}),
      }
    : fallbackQuota.allExpired
      ? {
          ...(fallbackQuota.quotaUsageLabel !== null ? { quotaUsageLabel: fallbackQuota.quotaUsageLabel } : {}),
        }
      : {
          quotaLabel: fallbackQuota.quotaLabel,
          quotaUsageLabel: fallbackQuota.quotaUsageLabel,
          quotaMeta: fallbackQuota.quotaMeta,
          ...((fallbackQuota.hadExpiredWindows || fallbackSourcePruned) ? { quotaPruned: true } : {}),
        };

  return {
    type: 'subsession.sync',
    id,
    ...(incognito ? { incognito: true } : {}),
    sessionInstanceId: r.sessionInstanceId ?? null,
    runtimeEpoch: r.runtimeEpoch ?? null,
    state: isUnrecoverableAgySession({ ...r, hasLiveRuntime: () => Boolean(getTransportRuntime(sessionName)?.providerSessionId) })
      ? 'error'
      : (r.state ?? null),
    sessionType: r.agentType,
    cwd: r.projectDir ?? null,
    // shell/script launch binary is CONFIG (not identity): send the real value so
    // the server `sub_sessions.shell_bin` column stays aligned and an inherited
    // shellBin survives cross-device restore. Execution clones may sync their
    // copied shellBin too (identity ids are still scrubbed via `identity()`).
    shellBin: (r.agentType === 'shell' || r.agentType === 'script') ? (r.shellBin ?? null) : null,
    ccSessionId: identity('ccSessionId'),
    geminiSessionId: identity('geminiSessionId'),
    executionCloneMetadata: cloneMetadata,
    ...(r.pairCreatedMetadata ? { pairCreatedMetadata: r.pairCreatedMetadata } : {}),
    parentSession: r.parentSession ?? null,
    ccPresetId: r.ccPreset ?? null,
    description: r.description ?? null,
    label: r.label ?? null,
    labelVersion: initialLabelVersion,
    runtimeType: r.runtimeType ?? null,
    providerId: r.providerId ?? null,
    providerSessionId: identity('providerSessionId'),
    requestedModel: r.requestedModel ?? null,
    activeModel: r.activeModel ?? r.modelDisplay ?? null,
    contextNamespace: r.contextNamespace ?? null,
    contextNamespaceDiagnostics: r.contextNamespaceDiagnostics ?? null,
    contextRemoteProcessedFreshness: r.contextRemoteProcessedFreshness ?? null,
    contextLocalProcessedFreshness: r.contextLocalProcessedFreshness ?? null,
    contextRetryExhausted: r.contextRetryExhausted ?? null,
    contextSharedPolicyOverride: r.contextSharedPolicyOverride ?? null,
    transportConfig: r.transportConfig ?? null,
    ...(typeof r.transportConfigVersion === 'number' && Number.isFinite(r.transportConfigVersion)
      ? { transportConfigVersion: r.transportConfigVersion }
      : {}),
    supervisionHeartbeat: getSupervisionHeartbeatProjectionForWire(sessionName) ?? null,
    qwenModel: r.qwenModel ?? null,
    qwenAuthType: r.qwenAuthType ?? null,
    qwenAuthLimit: r.qwenAuthLimit ?? null,
    qwenAvailableModels: r.qwenAvailableModels ?? null,
    codexAvailableModels: freshDisplay.codexAvailableModels ?? r.codexAvailableModels ?? null,
    modelDisplay: freshDisplay.modelDisplay ?? r.modelDisplay ?? null,
    planLabel: freshDisplay.planLabel ?? r.planLabel ?? null,
    ...quotaFields,
    codexCreditsBalance: freshDisplay.codexCreditsBalance ?? r.codexCreditsBalance ?? null,
    codexCreditsHasCredits: freshDisplay.codexCreditsHasCredits ?? r.codexCreditsHasCredits ?? null,
    codexCreditsUnlimited: freshDisplay.codexCreditsUnlimited ?? r.codexCreditsUnlimited ?? null,
    effort: r.effort ?? null,
    ...(transportQueue ?? {}),
  };
}

export async function sendSubSessionSync(
  serverLink: Pick<ServerLink, 'send'> & Partial<Pick<ServerLink, 'supportsIncognitoSessions'>>,
  id: string,
  overrides?: Partial<SessionRecord>,
  options?: SubSessionSyncOptions,
): Promise<void> {
  const payload = await buildSubSessionSyncPayload(id, overrides, options);
  if (!payload) return;
  if (
    payload.incognito === true
    && typeof serverLink.supportsIncognitoSessions === 'function'
    && !serverLink.supportsIncognitoSessions()
  ) {
    // Fail-closed under server version skew: never send incognito sync to an
    // older server that would treat it as a normal DB-backed sub-session.
    return;
  }
  serverLink.send(payload);
}

/** What `announceSubSession` achieved. `no_link`: nothing was sent (no server link, or its socket is not open); the reconnect resync covers it. */
export type SubSessionAnnounceOutcome = 'announced' | 'no_link' | 'failed';

/**
 * Tell the server (and through it every browser) that a sub-session the daemon launched on its own exists: the server learns of a
 * daemon-created sub-session only through `subsession.sync`, which it turns into the `sub_sessions` row and `subsession.created`.
 * Unlike `sendSubSessionSync` this reports whether the message actually left: a dropped send is `no_link`, and a record that cannot
 * be described (no agentType) is `failed`.
 */
export async function announceSubSession(
  link: { send(msg: object): void; trySend?(msg: unknown): boolean; isConnected?(): boolean } | null,
  id: string,
): Promise<SubSessionAnnounceOutcome> {
  if (!link || (link.isConnected && !link.isConnected())) return 'no_link';
  const sessionName = `deck_sub_${id}`;
  const rec = getSession(sessionName);
  if (isIncognitoSessionName(sessionName) || isIncognitoSession(rec)) return 'failed';
  const payload = await buildSubSessionSyncPayload(id);
  if (!payload) return 'failed';
  try {
    if (link.trySend) return link.trySend(payload) ? 'announced' : 'no_link';
    link.send(payload);
    return 'announced';
  } catch (error) {
    logger.warn({ err: error, id }, 'subsession announce: send failed');
    return 'no_link';
  }
}
