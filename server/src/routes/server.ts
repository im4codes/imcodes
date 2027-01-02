import { Hono, type Context } from 'hono';
import { authenticateDaemonServer, daemonAuthFailure } from '../security/daemon-auth.js';
import type { Env } from '../env.js';
import { clampIntLimit } from '../util/clamp-int-limit.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import { resolveEffectivePresenceBatch } from '../util/presence-route.js';
import {
  lookupExactSharedProjectEnrollment,
  resolveAuthoritativeSharedNamespace,
} from '../util/shared-context-auth.js';
import { DAEMON_UPGRADE_FORCE_FIELD, DAEMON_UPGRADE_SOURCE } from '../../../shared/daemon-upgrade.js';
import {
  getFullServersByUserId,
  updateServerHeartbeat,
  updateServerName,
  updateServerRemark,
  deleteServer,
  getPlatformBotOwnerId,
  upsertChannelBinding,
  getServerById,
  getServerSharedContextRuntimeConfig,
  patchServerSharedContextMemorySettings,
  updateServerSharedContextRuntimeConfig,
  getUserPref,
  setUserPref,
} from '../db/queries.js';
import { resolveServerMembershipRole, resolveServerRole } from '../security/authorization.js';
import { resolveControlledMachineManagementAccess } from '../share/machine-access.js';
import { invalidateMachineAdmissionCacheAndNotify } from '../share/machine-admission-cache.js';
import { isSharedOrContributedServer } from '../security/daemon-scope.js';
import { expandTeamWithAncestors, isTeamHierarchyPluginActive } from '../security/effective-team-membership.js';
import {
  computeDefaultCliControlTeamIdsForServers,
  isHostCliControlEnabled,
  normalizeCliControlTeamIds,
  resolveHostCliControlContext,
} from '../share/host-cli-control.js';
import {
  CLI_CONTROL_DAEMON_SUBPATH,
  type CliControlRuntimeStatus,
  type CliControlTeamOption,
} from '../../../shared/cli-control.js';
import { isUserStatusActive } from '../../../shared/user-status.js';
import {
  RECENT_SUMMARY_SERVER_MAX_CHARS,
  truncateRecentSummary,
} from '../../../shared/memory-summary-policy.js';
import {
  acquireMachineGroupShareBoundaryLockTx,
  acquireServerShareBoundaryLockTx,
  canManageOwnPrivateDevicePolicy,
  getServerPrivateDeviceBlock,
  hasActivePersonalShareGrants,
  listServerPrivateDeviceBlocksForUser,
  setServerPrivateDeviceBlock,
} from '../security/server-share-boundary.js';
import { logAudit } from '../security/audit.js';
import {
  resolveSharedMachineAuthority,
  revokeOwnerTurnAuthorityGrantsForServer,
} from '../share/shared-machine-authority.js';
import {
  SHARED_MACHINE_AUTHORITY_ACTOR_KIND,
  SHARED_MACHINE_AUTHORITY_HEADER,
} from '../../../shared/shared-machine-authority.js';
import { WsBridge } from '../ws/bridge.js';
import {
  DaemonPodRebalancer,
  daemonPodRebalancer,
  setDefaultCliControlPolicyPushHandler,
  setDefaultRuntimeConfigPushHandler,
  type CliControlPolicyPodNotification,
  type RebalanceBridgeTarget,
  type RuntimeConfigPushPodNotification,
} from '../ws/daemon-pod-rebalance.js';
import { globalTaskHub } from '../services/global-task-hub.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import { normalizeServerRemarkInput, sanitizeServerRemarkForRead } from '../../../shared/server-remark.js';
import { resolveControlledNodeUpgradeArtifactAvailability } from '../services/controlled-node-artifact-catalog.js';
import {
  hasWindowsControlledNodeTransitionConfig,
  resolveControlledNodeTransitionVersionAuthority,
} from '../services/windows-controlled-node-transition.js';
import { sha256Hex, randomHex } from '../security/crypto.js';
import { requireAuth } from '../security/authorization.js';
import { z } from 'zod';
import type {
  ContextMemoryProjectView,
  ContextMemoryRecordView,
  ContextMemoryStatsView,
  ContextMemoryView,
  ContextModelConfig,
  ProcessedContextReplicationBody,
  RuntimeAuthoredContextBinding,
  SharedContextNamespaceResolution,
} from '../../../shared/context-types.js';
import { classifyTimestampFreshness } from '../../../shared/context-freshness.js';
import {
  adaptSharedContextRuntimeConfigForSupportedBackends,
  buildSharedContextRuntimeConfigSnapshot,
  defaultSharedContextRuntimeConfig,
  hasExplicitSharedContextModelSelection,
  LEGACY_SHARED_CONTEXT_RUNTIME_BACKENDS,
  normalizeMemoryRecallMinScore,
  normalizeMemoryScoringWeights,
  normalizeSharedContextRuntimeConfig,
  parseSupportedSharedContextRuntimeBackendsHeader,
  SHARED_CONTEXT_RUNTIME_BACKENDS,
  SHARED_CONTEXT_RUNTIME_CAPABILITY_PROTOCOL,
  SHARED_CONTEXT_RUNTIME_CONFIG_MSG,
  type SharedContextRuntimeConfigInput,
} from '../../../shared/shared-context-runtime-config.js';
import { searchSemanticMemoryView } from '../util/semantic-memory-view.js';
import {
  broadcastSharedContextAclInvalidated,
  deletePersonalMemoryProjection,
  lockSharedProjectionsByIdsInOrder,
  recordSharedContextAclInvalidation,
  retireSharedContextProjectionInTx,
  type RetireSharedContextProjectionOutcome,
} from '../util/memory-delete.js';
import { isMemoryNoiseSummary } from '../../../shared/memory-noise-patterns.js';
import { MEMORY_ORIGINS } from '../../../shared/memory-origin.js';
import { OBSERVATION_CLASSES } from '../../../shared/memory-observation.js';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import {
  SYNCED_PROJECTION_MEMORY_SCOPES,
  type SharedContextProjectionScope,
} from '../../../shared/memory-scope.js';
import { computeProjectionContentHash } from '../memory/citation.js';
import { sanitizePostgresJson, PostgresJsonSafetyError } from '../../../shared/postgres-json-safe.js';
import { sanitizeNonPersonalContentObject, sanitizeSharedText } from '../../../shared/shared-memory-sanitization.js';
import logger from '../util/logger.js';
import {
  SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
  SUPERVISION_DEFAULTS_SCOPE,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  SUPERVISION_WRITABLE_SCOPES,
  formatAccountDefaultsDowngradeNotice,
  normalizeSupervisorDefaultConfig,
  parseSupervisorDefaultConfig,
  resolveEffectiveSupervisorDefaults,
  supervisorServerOverridePrefKey,
  type SupervisorDefaultsWritableScope,
} from '../../../shared/supervision-config.js';
import {
  NON_DEVELOPER_MODE_PREF_KEY,
  NON_DEVELOPER_MODE_PREF_VALUES,
  resolveUserUiMode,
} from '../../../shared/non-developer-mode.js';
import {
  allocateSupervisionDefaultsRevision,
  dispatchSupervisionDefaultsPush,
  readEffectiveServerSupervisionDefaults,
  withOwnerSupervisionPrefsTransaction,
} from '../util/supervision-defaults-sync.js';
import {
  SUPERVISION_AUDIT_ACTIONS,
  SUPERVISION_AUDIT_ACTOR_KINDS,
  sanitizeSupervisionDefaultsAuditSource,
} from '../../../shared/supervision-audit.js';
import { recordSupervisionDefaultsAudit } from '../util/supervision-defaults-audit.js';
import {
  REPO_CALLBACK_PREF_KEYS,
  normalizeRepoCallbackGlobalPrefs,
  normalizeRepoCallbackServerPrefs,
  repoCallbackServerPrefKey,
  type RepoCallbackDaemonSyncPayload,
} from '../../../shared/repo-callback.js';
import {
  MEMORY_FEATURE_CONFIG_PREF_KEY,
  parseMemoryFeatureFlagValuesJson,
} from '../../../shared/feature-flags.js';
import {
  authoredContextScopeForBinding,
  expandSearchRequestScope,
  compareRuntimeAuthoredContextBindings,
  isMemoryFeatureEnabled,
  isSearchRequestScope,
  matchesAuthoredContextPathPattern,
  MEMORY_FEATURES,
  sameShapeMemoryLookupEnvelope,
  sameShapeSearchEnvelope,
} from '../memory/scope-policy.js';

export const serverRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

const OWNER_PRIVATE_MAX_RECORDS = 100;
const OWNER_PRIVATE_MAX_TEXT_BYTES = 32 * 1024;
const OWNER_PRIVATE_MAX_CONTENT_BYTES = 128 * 1024;
const OWNER_PRIVATE_MAX_QUERY_CHARS = 512;

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

const processedProjectionSchema = z.object({
  id: z.string().min(1),
  namespace: z.object({
    scope: z.enum(SYNCED_PROJECTION_MEMORY_SCOPES),
    projectId: z.string().min(1),
    userId: z.string().optional(),
    workspaceId: z.string().optional(),
    enterpriseId: z.string().optional(),
  }),
  class: z.enum(['recent_summary', 'durable_memory_candidate']),
  origin: z.enum(MEMORY_ORIGINS),
  sourceEventIds: z.array(z.string()),
  summary: z.string(),
  content: z.record(z.string(), z.unknown()),
  createdAt: z.number(),
  updatedAt: z.number(),
  supersedeTargetId: z.string().trim().min(1).optional(),
});

const processedReplicationSchema = z.object({
  namespace: processedProjectionSchema.shape.namespace,
  projections: z.array(processedProjectionSchema).min(1),
});

const sharedContextSupersedeSchema = z.object({
  namespace: processedProjectionSchema.shape.namespace.optional(),
  projection: processedProjectionSchema,
  supersedeTargetId: z.string().trim().min(1),
});

const ownerPrivateRecordSchema = z.object({
  id: z.string().min(1).optional(),
  kind: z.enum(OBSERVATION_CLASSES),
  origin: z.enum(MEMORY_ORIGINS),
  fingerprint: z.string().min(1).max(256),
  text: z.string().min(1).refine((value) => utf8Bytes(value) <= OWNER_PRIVATE_MAX_TEXT_BYTES, {
    message: 'text_too_large',
  }),
  content: z.record(z.string(), z.unknown()).optional().default({}),
  idempotencyKey: z.string().min(1).max(256).optional(),
  createdAt: z.number().finite().optional(),
  updatedAt: z.number().finite().optional(),
}).superRefine((record, ctx) => {
  if (utf8Bytes(JSON.stringify(record.content)) > OWNER_PRIVATE_MAX_CONTENT_BYTES) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['content'],
      message: 'content_too_large',
    });
  }
});

const ownerPrivateReplicationSchema = z.object({
  namespace: z.object({
    scope: z.literal('user_private'),
    userId: z.string().optional(),
  }),
  records: z.array(ownerPrivateRecordSchema).min(1).max(OWNER_PRIVATE_MAX_RECORDS),
});

const ownerPrivateSearchSchema = z.object({
  query: z.string().trim().max(OWNER_PRIVATE_MAX_QUERY_CHARS).optional().default(''),
  scope: z.unknown().optional(),
  limit: z.number().finite().min(1).max(100).optional().default(20),
});

const authoredContextQuerySchema = z.object({
  namespace: processedProjectionSchema.shape.namespace.refine((namespace) => namespace.scope !== 'personal', {
    message: 'shared_scope_required',
  }),
  language: z.string().min(1).optional(),
  filePath: z.string().min(1).optional(),
});

const namespaceResolutionSchema = z.object({
  canonicalRepoId: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
});

const runtimeConfigSchema = z.object({
  modelSelectionMode: z.enum(['auto', 'manual']).optional().nullable(),
  primaryContextBackend: z.enum(SHARED_CONTEXT_RUNTIME_BACKENDS).optional().nullable(),
  primaryContextModel: z.string().trim().min(1),
  primaryContextPreset: z.string().trim().optional().nullable(),
  backupContextBackend: z.enum(SHARED_CONTEXT_RUNTIME_BACKENDS).optional().nullable(),
  backupContextModel: z.string().trim().optional().nullable(),
  backupContextPreset: z.string().trim().optional().nullable(),
  memoryRecallMinScore: z.number().finite().min(0).max(1).optional().nullable(),
  memoryScoringWeights: z.object({
    similarity: z.number().finite().min(0).max(1).optional().nullable(),
    recency: z.number().finite().min(0).max(1).optional().nullable(),
    frequency: z.number().finite().min(0).max(1).optional().nullable(),
    project: z.number().finite().min(0).max(1).optional().nullable(),
  }).optional().nullable(),
  enablePersonalMemorySync: z.boolean().optional().nullable(),
});

const memorySettingsPatchSchema = z.object({
  enablePersonalMemorySync: z.boolean().optional(),
  memoryRecallMinScore: z.number().finite().min(0).max(1).optional(),
  memoryScoringWeights: z.object({
    similarity: z.number().finite().min(0).max(1).optional().nullable(),
    recency: z.number().finite().min(0).max(1).optional().nullable(),
    frequency: z.number().finite().min(0).max(1).optional().nullable(),
    project: z.number().finite().min(0).max(1).optional().nullable(),
  }).optional(),
}).strict().refine(
  (value) =>
    value.enablePersonalMemorySync !== undefined
    || value.memoryRecallMinScore !== undefined
    || value.memoryScoringWeights !== undefined,
  { message: 'at_least_one_memory_setting_required' },
);

const DEFAULT_REMOTE_PROCESSED_FRESH_MS = 6 * 60 * 60 * 1000;
const PERSONAL_MEMORY_SYNC_PREF_KEY = 'shared_context.personal_memory_sync.v2';
const LEGACY_PERSONAL_MEMORY_SYNC_PREF_KEY = 'shared_context.personal_memory_sync';

function getRemoteProcessedFreshMs(): number {
  const raw = process.env.IMCODES_REMOTE_PROCESSED_FRESH_MS?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_REMOTE_PROCESSED_FRESH_MS;
}

async function getPersonalMemorySyncEnabled(db: Env['DB'], userId: string): Promise<boolean> {
  const raw = await getUserPref(db, userId, PERSONAL_MEMORY_SYNC_PREF_KEY);
  if (raw === 'true' || raw === 'false') return raw === 'true';
  const legacyRaw = await getUserPref(db, userId, LEGACY_PERSONAL_MEMORY_SYNC_PREF_KEY);
  if (legacyRaw === 'true') return true;
  // Legacy "false" was often written by the old default-off UI without an
  // explicit opt-out, so only the v2 pref can disable sync now.
  return true;
}

async function setPersonalMemorySyncEnabled(db: Env['DB'], userId: string, enabled: boolean): Promise<void> {
  await setUserPref(db, userId, PERSONAL_MEMORY_SYNC_PREF_KEY, enabled ? 'true' : 'false');
}

const runtimeConfigPublishQueues = new Map<string, Promise<void>>();

async function runSerializedRuntimeConfigPublish<T>(
  serverId: string,
  task: () => Promise<T>,
): Promise<T> {
  const prev = runtimeConfigPublishQueues.get(serverId) ?? Promise.resolve();
  const current = prev.catch(() => {}).then(task);
  const tail = current.then(() => undefined, () => undefined);
  runtimeConfigPublishQueues.set(serverId, tail);
  try {
    return await current;
  } finally {
    if (runtimeConfigPublishQueues.get(serverId) === tail) {
      runtimeConfigPublishQueues.delete(serverId);
    }
  }
}

async function resolveEffectiveSharedContextRuntimeConfig(
  db: Env['DB'],
  serverId: string,
  userId: string,
): Promise<{
  persisted: ContextModelConfig | null;
  effective: ContextModelConfig;
  personalSyncEnabled: boolean;
}> {
  const personalSyncEnabled = await getPersonalMemorySyncEnabled(db, userId);
  const persisted = await getServerSharedContextRuntimeConfig(db, serverId);
  const baseInput: SharedContextRuntimeConfigInput = {
    ...(persisted ?? defaultSharedContextRuntimeConfig()),
    enablePersonalMemorySync: personalSyncEnabled,
  };
  let pluginOverride: Partial<ContextModelConfig> | null | undefined;
  try {
    pluginOverride = await getLoadedEnterpriseServerPlugin()?.resolveSharedContextRuntimeConfig?.(db, {
      userId,
      serverId,
      persistedConfig: persisted,
    });
  } catch (err) {
    logger.warn({ err, serverId, userId }, 'Plugin resolveSharedContextRuntimeConfig failed; falling back to persisted config');
    pluginOverride = null;
  }

  let mergedInput: SharedContextRuntimeConfigInput = baseInput;
  if (pluginOverride) {
    const definedEntries = Object.fromEntries(
      Object.entries(pluginOverride).filter(([, value]) => value !== undefined),
    ) as Partial<ContextModelConfig>;
    mergedInput = {
      ...baseInput,
      ...definedEntries,
      modelSelectionMode:
        definedEntries.modelSelectionMode
        ?? (hasExplicitSharedContextModelSelection(definedEntries) ? 'manual' : baseInput.modelSelectionMode),
      enablePersonalMemorySync:
        definedEntries.enablePersonalMemorySync !== undefined
          ? definedEntries.enablePersonalMemorySync
          : personalSyncEnabled,
    };
  }

  return {
    persisted,
    effective: normalizeSharedContextRuntimeConfig(mergedInput),
    personalSyncEnabled,
  };
}

async function sendRuntimeConfigLiveToBridge(bridge: RebalanceBridgeTarget | undefined, payload: string): Promise<boolean> {
  if (!bridge || !bridge.isFullDaemonConnected?.()) return false;
  if (typeof bridge.sendToDaemonLiveAsync === 'function') {
    return (await bridge.sendToDaemonLiveAsync(payload)) === true;
  }
  if (typeof bridge.sendToDaemon === 'function') {
    return bridge.sendToDaemon(payload) === true;
  }
  return false;
}

export async function deliverSharedContextRuntimeConfigPushLocally(
  db: Env['DB'],
  notification: Pick<RuntimeConfigPushPodNotification, 'userId' | 'serverIds'>,
  findBridge: (serverId: string) => RebalanceBridgeTarget | undefined = (id) => WsBridge.find(id),
): Promise<number> {
  let delivered = 0;
  for (const serverId of notification.serverIds) {
    const bridge = findBridge(serverId);
    if (!bridge || !bridge.isFullDaemonConnected?.()) {
      continue;
    }
    try {
      const latest = await runSerializedRuntimeConfigPublish(serverId, async () => {
        const { effective } = await resolveEffectiveSharedContextRuntimeConfig(db, serverId, notification.userId);
        return effective;
      });
      if (await sendRuntimeConfigLiveToBridge(bridge, JSON.stringify({
        type: SHARED_CONTEXT_RUNTIME_CONFIG_MSG.APPLY,
        config: latest,
      }))) {
        delivered += 1;
      }
    } catch (err) {
      logger.warn({ err, serverId, userId: notification.userId }, 'Failed cross-pod runtime config push');
    }
  }
  return delivered;
}

setDefaultRuntimeConfigPushHandler(async (db, notification, findBridge) => {
  await deliverSharedContextRuntimeConfigPushLocally(db, notification, findBridge);
});

async function sendCliControlPolicyLiveToBridge(
  bridge: (RebalanceBridgeTarget & { isDaemonConnected?: () => boolean }) | undefined,
  payload: string,
): Promise<boolean> {
  if (!bridge) return false;
  if (bridge.isFullDaemonConnected?.()) {
    if (typeof bridge.sendToDaemonLiveAsync === 'function') {
      const sent = (await bridge.sendToDaemonLiveAsync(payload)) === true;
      if (sent) return true;
    }
    return typeof bridge.sendToDaemon === 'function' ? bridge.sendToDaemon(payload) !== false : false;
  }
  if (bridge.isDaemonConnected?.() === true && typeof bridge.sendToDaemon === 'function') {
    return bridge.sendToDaemon(payload) !== false;
  }
  return false;
}

export async function deliverCliControlPolicyPushLocally(
  db: Env['DB'],
  notification: Pick<CliControlPolicyPodNotification, 'userId' | 'serverId'>,
  findBridge: (serverId: string) => RebalanceBridgeTarget | undefined = (id) => WsBridge.find(id),
): Promise<boolean> {
  const bridge = findBridge(notification.serverId);
  if (!bridge) return false;
  try {
    const [ctx, sharedHost] = await Promise.all([
      resolveHostCliControlContext(db, {
        serverId: notification.serverId,
        ownerUserId: notification.userId,
      }),
      isSharedOrContributedServer(db, notification.serverId),
    ]);
    const enabled = ctx?.enabled === true;
    if (enabled) {
      revokeOwnerTurnAuthorityGrantsForServer(notification.serverId);
    }
    const sent = await sendCliControlPolicyLiveToBridge(
      bridge,
      JSON.stringify({
        type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY,
        enabled,
        sharedHost,
      }),
    );
    if (sent) {
      (bridge as { setCliControlRuntimeStatus?: (status: CliControlRuntimeStatus | null) => void })
        .setCliControlRuntimeStatus?.(enabled ? 'unconfirmed' : 'disabled');
    }
    return sent;
  } catch (err) {
    logger.warn({ err, serverId: notification.serverId, userId: notification.userId }, 'Failed cross-pod CLI control policy push');
    return false;
  }
}

setDefaultCliControlPolicyPushHandler(async (db, notification, findBridge) => {
  await deliverCliControlPolicyPushLocally(db, notification, findBridge);
});

export async function publishLatestCliControlPolicy(
  db: Env['DB'],
  serverId: string,
  userId: string,
  enabled: boolean,
  options?: {
    findBridge?: (serverId: string) => RebalanceBridgeTarget | undefined;
    rebalancer?: Pick<DaemonPodRebalancer, 'isPgListening' | 'publishCliControlPolicyPush'>;
    skipCacheInvalidation?: boolean;
  },
): Promise<void> {
  // Synchronously invalidate BEFORE any DB read or bridge push when invoked directly.
  const cacheInvalidation = options?.skipCacheInvalidation
    ? Promise.resolve()
    : invalidateMachineAdmissionCacheAndNotify(db, {
        serverId,
        userId,
        reason: 'cli_control',
      });
  if (enabled) {
    revokeOwnerTurnAuthorityGrantsForServer(serverId);
  }
  const sharedHost = await isSharedOrContributedServer(db, serverId);
  const payload = JSON.stringify({
    type: DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY,
    enabled,
    sharedHost,
  });
  const lookup = options?.findBridge ?? (typeof WsBridge.find === 'function' ? (id: string) => WsBridge.find(id) : null);
  const localBridge = lookup ? lookup(serverId) : undefined;
  let sentLocally = false;
  try {
    sentLocally = await sendCliControlPolicyLiveToBridge(localBridge, payload);
  } catch { /* fallback to cross-pod / DB sync on reconnect */ }
  if (sentLocally) {
    (localBridge as { setCliControlRuntimeStatus?: (status: CliControlRuntimeStatus | null) => void } | undefined)
      ?.setCliControlRuntimeStatus?.(enabled ? 'unconfirmed' : 'disabled');
  }
  const rebalancer = options?.rebalancer ?? daemonPodRebalancer;
  await cacheInvalidation;
  if ((!sentLocally || !enabled || sharedHost) && rebalancer.isPgListening()) {
    await rebalancer.publishCliControlPolicyPush(db, { userId, serverId });
  }
}

export async function syncServerCliControlPolicyLive(
  db: Env['DB'],
  serverId: string,
  options?: {
    findBridge?: (serverId: string) => RebalanceBridgeTarget | undefined;
    rebalancer?: Pick<DaemonPodRebalancer, 'isPgListening' | 'publishCliControlPolicyPush'>;
  },
): Promise<void> {
  if (!serverId || typeof (db as { queryOne?: unknown })?.queryOne !== 'function') return;
  const row = await db.queryOne<{
    user_id?: string | null;
    cli_control_enabled?: boolean | null;
    revoked_at?: number | null;
  }>(
    `SELECT user_id, COALESCE(cli_control_enabled, FALSE) AS cli_control_enabled, revoked_at
       FROM servers
      WHERE id = $1
        AND COALESCE(node_role, 'full') <> 'controlled'
      LIMIT 1`,
    [serverId],
  ).catch(() => null);
  const ownerUserId = row?.user_id?.trim() ?? '';
  if (!ownerUserId || row?.revoked_at != null) return;
  const enabled = row?.cli_control_enabled === true;
  await publishLatestCliControlPolicy(db, serverId, ownerUserId, enabled, options);
}

export async function syncTeamMachineGroupsCliControlPolicyLive(
  db: Env['DB'],
  teamId: string,
  options?: {
    findBridge?: (serverId: string) => RebalanceBridgeTarget | undefined;
    rebalancer?: Pick<DaemonPodRebalancer, 'isPgListening' | 'publishCliControlPolicyPush'>;
  },
): Promise<void> {
  if (!teamId || typeof (db as { query?: unknown })?.query !== 'function') return;
  const teamIds = isTeamHierarchyPluginActive()
    ? await expandTeamWithAncestors(db, [teamId]).catch(() => [teamId])
    : [teamId];
  const rows = await db.query<{ server_id?: string }>(
    'SELECT DISTINCT server_id FROM machine_groups WHERE team_id = ANY($1::text[])',
    [teamIds],
  ).catch(() => []);
  const serverIds = [...new Set(rows.map((r) => r.server_id?.trim() ?? '').filter(Boolean))];
  if (serverIds.length === 0) return;
  await Promise.all(serverIds.map((sid) => syncServerCliControlPolicyLive(db, sid, options).catch(() => {})));
}

async function publishLatestSharedContextRuntimeConfig(
  db: Env['DB'],
  serverId: string,
  userId: string,
  options?: {
    findBridge?: (serverId: string) => RebalanceBridgeTarget | undefined;
    rebalancer?: Pick<DaemonPodRebalancer, 'isPgListening' | 'publishSharedContextRuntimeConfigPush'>;
  },
): Promise<ContextModelConfig> {
  return runSerializedRuntimeConfigPublish(serverId, async () => {
    const { effective: latest } = await resolveEffectiveSharedContextRuntimeConfig(db, serverId, userId);
    const payload = JSON.stringify({
      type: SHARED_CONTEXT_RUNTIME_CONFIG_MSG.APPLY,
      config: latest,
    });
    const lookup = options?.findBridge ?? (typeof WsBridge.find === 'function' ? (id: string) => WsBridge.find(id) : null);
    const localBridge = lookup ? lookup(serverId) : undefined;
    if (await sendRuntimeConfigLiveToBridge(localBridge, payload)) {
      return latest;
    }
    const rebalancer = options?.rebalancer ?? daemonPodRebalancer;
    if (rebalancer.isPgListening()) {
      const notified = await rebalancer.publishSharedContextRuntimeConfigPush(db, {
        userId,
        serverIds: [serverId],
      });
      if (notified) return latest;
    }
    try {
      // Single-pod / offline fallback: queue frame or allow WsBridge test mock delivery.
      WsBridge.get(serverId).sendToDaemon(payload);
    } catch {
      // daemon may be offline; it will pull the saved config on startup
    }
    return latest;
  });
}

export async function publishLatestSharedContextRuntimeConfigForUser(
  db: Env['DB'],
  userId: string,
  options?: {
    findBridge?: (serverId: string) => RebalanceBridgeTarget | undefined;
    rebalancer?: Pick<DaemonPodRebalancer, 'isPgListening' | 'publishSharedContextRuntimeConfigPush'>;
  },
): Promise<void> {
  const servers = await getFullServersByUserId(db, userId);
  if (servers.length === 0) return;
  const lookup = options?.findBridge ?? (typeof WsBridge.find === 'function' ? (id: string) => WsBridge.find(id) : null);
  const localServers = lookup
    ? servers.filter((srv) => Boolean(lookup(srv.id)?.isFullDaemonConnected?.()))
    : [];
  const remoteServers = lookup
    ? servers.filter((srv) => !lookup(srv.id)?.isFullDaemonConnected?.())
    : servers;
  const failedLocalServers: typeof servers = [];

  await Promise.all(
    localServers.map(async (srv) => {
      try {
        const { effective: latest } = await runSerializedRuntimeConfigPublish(srv.id, async () => {
          return resolveEffectiveSharedContextRuntimeConfig(db, srv.id, userId);
        });
        const payload = JSON.stringify({
          type: SHARED_CONTEXT_RUNTIME_CONFIG_MSG.APPLY,
          config: latest,
        });
        if (!(await sendRuntimeConfigLiveToBridge(lookup!(srv.id), payload))) {
          failedLocalServers.push(srv);
        }
      } catch (err) {
        failedLocalServers.push(srv);
        logger.warn({ err, serverId: srv.id, userId }, 'Failed to push shared-context runtime config to local server');
      }
    }),
  );

  const remainingServers = [...remoteServers, ...failedLocalServers];
  if (remainingServers.length === 0) return;
  const rebalancer = options?.rebalancer ?? daemonPodRebalancer;
  if (rebalancer.isPgListening()) {
    const notified = await rebalancer.publishSharedContextRuntimeConfigPush(db, {
      userId,
      serverIds: remainingServers.map((srv) => srv.id),
    });
    if (notified) return;
  }

  await Promise.all(
    remainingServers.map(async (srv) => {
      if (failedLocalServers.some((failed) => failed.id === srv.id)) {
        try {
          const { effective: latest } = await runSerializedRuntimeConfigPublish(srv.id, async () => {
            return resolveEffectiveSharedContextRuntimeConfig(db, srv.id, userId);
          });
          WsBridge.get(srv.id).sendToDaemon(JSON.stringify({
            type: SHARED_CONTEXT_RUNTIME_CONFIG_MSG.APPLY,
            config: latest,
          }));
        } catch {
          // ignore offline queue fallback error
        }
        return;
      }
      await publishLatestSharedContextRuntimeConfig(db, srv.id, userId, options).catch((err) => {
        logger.warn({ err, serverId: srv.id, userId }, 'Failed to push shared-context runtime config to server');
      });
    }),
  );
}

function matchesMemoryQuery(summary: string, content: unknown, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return `${summary}\n${JSON.stringify(content ?? {})}`.toLowerCase().includes(normalized);
}

type MemoryStatsRow = {
  total_records?: number | null;
  recent_summary_count?: number | null;
  durable_candidate_count?: number | null;
  project_count?: number | null;
};

type MemoryProjectStatsRow = {
  project_id: string;
  total_records?: number | null;
  recent_summary_count?: number | null;
  durable_candidate_count?: number | null;
  updated_at?: number | null;
};

type MemoryRecordRow = {
  id: string;
  scope: SharedContextProjectionScope;
  project_id: string;
  projection_class: 'recent_summary' | 'durable_memory_candidate';
  source_event_ids_json: string | string[];
  summary: string;
  content_json?: string | Record<string, unknown> | null;
  updated_at: number;
  hit_count?: number | null;
  last_used_at?: number | null;
  status?: 'active' | 'archived' | null;
};

function parseRecordContent(raw: string | Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function metadataUserId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function buildMemoryStatsView(
  row: MemoryStatsRow | null | undefined,
  matchedRecords: number,
): ContextMemoryStatsView {
  return {
    totalRecords: row?.total_records ?? 0,
    matchedRecords,
    recentSummaryCount: row?.recent_summary_count ?? 0,
    durableCandidateCount: row?.durable_candidate_count ?? 0,
    projectCount: row?.project_count ?? 0,
    stagedEventCount: 0,
    dirtyTargetCount: 0,
    pendingJobCount: 0,
  };
}

function mapMemoryRecordRows(rows: MemoryRecordRow[]): ContextMemoryRecordView[] {
  return rows.map((row) => {
    const content = parseRecordContent(row.content_json);
    const ownerUserId = metadataUserId(content.ownerUserId) ?? metadataUserId(content.ownedByUserId) ?? metadataUserId(content.userId);
    const createdByUserId = metadataUserId(content.createdByUserId) ?? metadataUserId(content.authorUserId) ?? ownerUserId;
    return {
      id: row.id,
      scope: row.scope,
      projectId: row.project_id,
      ownerUserId,
      createdByUserId,
      updatedByUserId: metadataUserId(content.updatedByUserId) ?? createdByUserId,
      summary: row.summary,
      projectionClass: row.projection_class,
      sourceEventCount: Array.isArray(row.source_event_ids_json)
        ? row.source_event_ids_json.length
        : JSON.parse(row.source_event_ids_json || '[]').length,
      updatedAt: row.updated_at,
      hitCount: row.hit_count ?? 0,
      lastUsedAt: row.last_used_at ?? undefined,
      status: row.status ?? 'active',
    };
  });
}

function mapMemoryProjectRows(rows: MemoryProjectStatsRow[]): ContextMemoryProjectView[] {
  return rows
    .filter((row) => row.project_id)
    .map((row) => ({
      projectId: row.project_id,
      displayName: row.project_id,
      totalRecords: row.total_records ?? 0,
      recentSummaryCount: row.recent_summary_count ?? 0,
      durableCandidateCount: row.durable_candidate_count ?? 0,
      updatedAt: row.updated_at ?? undefined,
    }));
}

function buildMemoryProjectsFromRows(rows: Array<Pick<MemoryProjectStatsRow, 'project_id'> & {
  projection_class: 'recent_summary' | 'durable_memory_candidate';
  updated_at: number;
}>): ContextMemoryProjectView[] {
  const projects = new Map<string, ContextMemoryProjectView>();
  for (const row of rows) {
    if (!row.project_id) continue;
    const current = projects.get(row.project_id) ?? {
      projectId: row.project_id,
      displayName: row.project_id,
      totalRecords: 0,
      recentSummaryCount: 0,
      durableCandidateCount: 0,
      updatedAt: row.updated_at,
    };
    current.totalRecords += 1;
    if (row.projection_class === 'recent_summary') current.recentSummaryCount += 1;
    if (row.projection_class === 'durable_memory_candidate') current.durableCandidateCount += 1;
    current.updatedAt = Math.max(current.updatedAt ?? 0, row.updated_at ?? 0) || undefined;
    projects.set(row.project_id, current);
  }
  return Array.from(projects.values())
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.totalRecords - a.totalRecords || a.projectId.localeCompare(b.projectId))
    .slice(0, 200);
}

function buildRemoteMemoryResponse(
  rows: Array<{
    id: string;
    scope: SharedContextProjectionScope;
    project_id: string;
    projection_class: 'recent_summary' | 'durable_memory_candidate';
    source_event_ids_json: string | string[];
    summary: string;
    content_json: string | Record<string, unknown> | null;
    updated_at: number;
    hit_count?: number | null;
    last_used_at?: number | null;
    status?: 'active' | 'archived' | null;
  }>,
  query?: string,
  limit = 20,
): ContextMemoryView {
  const normalizedQuery = query?.trim() ?? '';
  const cleanRows = rows.filter((row) => !isMemoryNoiseSummary(row.summary));
  const filtered = cleanRows.filter((row) => matchesMemoryQuery(
    row.summary,
    typeof row.content_json === 'string' ? JSON.parse(row.content_json) : row.content_json,
    normalizedQuery,
  ));
  const projectIds = new Set(cleanRows.map((row) => row.project_id));
  return {
    stats: buildMemoryStatsView({
      total_records: cleanRows.length,
      recent_summary_count: cleanRows.filter((row) => row.projection_class === 'recent_summary').length,
      durable_candidate_count: cleanRows.filter((row) => row.projection_class === 'durable_memory_candidate').length,
      project_count: projectIds.size,
    }, filtered.length),
    records: mapMemoryRecordRows(filtered.slice(0, limit)),
    projects: buildMemoryProjectsFromRows(cleanRows),
  };
}

function normalizeCliControlRuntimeStatus(value: unknown): CliControlRuntimeStatus | null {
  return value === 'disabled' || value === 'active' || value === 'stale' || value === 'unconfirmed'
    ? value
    : null;
}

function resolveCliControlRuntimeStatus(params: {
  serverId: string;
  enabled: boolean;
  serverStatus?: string | null;
  dbRuntimeStatus?: unknown;
}): CliControlRuntimeStatus {
  if (!params.enabled) return 'disabled';
  const persisted = normalizeCliControlRuntimeStatus(params.dbRuntimeStatus);
  const bridge = typeof WsBridge.find === 'function' ? WsBridge.find(params.serverId) : undefined;
  if (bridge) {
    if (!bridge.isDaemonConnected?.()) {
      return 'unconfirmed';
    }
    const liveReported = normalizeCliControlRuntimeStatus(bridge.getCliControlRuntimeStatus?.());
    if (liveReported) {
      return liveReported;
    }
    return persisted === 'active' || persisted === 'stale' ? persisted : 'unconfirmed';
  }
  if (params.serverStatus === 'offline') {
    return 'unconfirmed';
  }
  return persisted === 'active' || persisted === 'stale' ? persisted : 'unconfirmed';
}

// GET /api/server — list all servers accessible to the authenticated human user
serverRoutes.get('/', requireAuth({ refuseDaemonCredential: true }), async (c) => {
  const userId = c.get('userId' as never) as string;
  const dbServers = await getFullServersByUserId(c.env.DB, userId);
  const blockedServerIds = await listServerPrivateDeviceBlocksForUser(
    c.env.DB,
    userId,
    dbServers.map((s) => s.id),
  );
  const ownedServerIds = dbServers.filter((s) => s.user_id === userId).map((s) => s.id);
  const defaultCliTeamIdsByServer = await computeDefaultCliControlTeamIdsForServers(
    c.env.DB,
    userId,
    ownedServerIds,
  );

  const nowMs = Date.now();
  const effectivePresenceById = await resolveEffectivePresenceBatch(
    dbServers.map((s) => ({
      serverId: s.id,
      dbStatus: s.status,
      dbLastHeartbeatAt: s.last_heartbeat_at,
    })),
    nowMs,
  );

  const servers = await Promise.all(dbServers.map(async (s) => {
    let lastHeartbeatAt = effectivePresenceById.get(s.id)?.lastHeartbeatAt ?? s.last_heartbeat_at;
    if (s.status !== 'offline') {
      const bridge = WsBridge.find(s.id);
      if (bridge?.isDaemonConnected()) {
        const liveHeartbeatAt = bridge.getLastHeartbeatAt();
        if (liveHeartbeatAt > 0) {
          lastHeartbeatAt = Math.max(lastHeartbeatAt ?? 0, liveHeartbeatAt);
        }
      }
    }
    const isOwner = s.user_id === userId;
    const memberRole = isOwner ? 'owner' : await resolveServerMembershipRole(c.env.DB, s.id, userId);
    const remark = sanitizeServerRemarkForRead(s.remark);
    return {
      id: s.id,
      name: s.name,
      ...(remark ? { remark } : {}),
      status: s.status,
      lastHeartbeatAt,
      daemonVersion: s.daemon_version,
      latestDaemonVersion: process.env.APP_VERSION ?? null,
      createdAt: s.created_at,
      isOwner,
      memberRole,
      blockMyPrivateDevices: blockedServerIds.has(s.id),
      ...(isOwner
        ? {
            cliControlEnabled: s.cli_control_enabled === true,
            cliControlAutoUnlockEnabled: s.cli_control_enabled === true && s.cli_control_auto_unlock_enabled === true,
            cliControlTeamIds: Array.isArray(s.cli_control_team_ids) ? s.cli_control_team_ids : null,
            defaultCliControlTeamIds: defaultCliTeamIdsByServer.get(s.id) ?? [],
            cliControlRuntimeStatus: resolveCliControlRuntimeStatus({
              serverId: s.id,
              enabled: s.cli_control_enabled === true,
              serverStatus: s.status,
              dbRuntimeStatus: s.cli_control_runtime_status,
            }),
          }
        : {}),
    };
  }));

  return c.json({ servers });
});

async function buildAvailableCliControlTeams(
  db: Parameters<typeof resolveHostCliControlContext>[0],
  userId: string,
  memberships: NonNullable<Awaited<ReturnType<typeof resolveHostCliControlContext>>>['memberships'],
): Promise<CliControlTeamOption[]> {
  if (memberships.length === 0) return [];
  const directByTeamId = new Map(memberships.map((m) => [m.teamId, m.direct]));
  const baseTeams = memberships.map((m) => ({
    id: m.teamId,
    name: m.teamName ?? m.teamId,
    role: m.role,
  }));
  const plugin = getLoadedEnterpriseServerPlugin();
  const enriched = plugin?.enrichTeamList
    ? await plugin.enrichTeamList(db, userId, baseTeams)
    : baseTeams;
  return enriched.map((team) => ({
    ...team,
    direct: directByTeamId.get(team.id) === true,
  }));
}

// GET /api/server/:id/cli-control — owner-only human UI read for host CLI control & group authorization
serverRoutes.get('/:id/cli-control', requireAuth({ refuseDaemonCredential: true }), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';
  if (!serverId) return c.json({ error: 'invalid_server_id' }, 400);
  const role = await resolveServerMembershipRole(c.env.DB, serverId, userId);
  const ctx = await resolveHostCliControlContext(c.env.DB, { serverId, ownerUserId: userId });
  if (!ctx || role !== 'owner') {
    return c.json({ error: 'forbidden' }, 403);
  }
  const availableTeams = await buildAvailableCliControlTeams(c.env.DB, userId, ctx.memberships);
  return c.json({
    ok: true,
    serverId,
    enabled: ctx.enabled,
    autoUnlockEnabled: ctx.autoUnlockEnabled,
    teamIds: ctx.configuredTeamIds,
    defaultTeamIds: ctx.defaultTeamIds,
    availableTeams,
    hostHasBoundGroups: ctx.hostHasBoundGroups,
    runtimeStatus: resolveCliControlRuntimeStatus({
      serverId,
      enabled: ctx.enabled,
      serverStatus: ctx.serverStatus,
      dbRuntimeStatus: ctx.persistedRuntimeStatus,
    }),
  });
});

// PATCH /api/server/:id/cli-control — owner-only human UI update for host CLI control & group authorization
serverRoutes.patch('/:id/cli-control', requireAuth({ refuseDaemonCredential: true }), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';
  if (!serverId) return c.json({ error: 'invalid_server_id' }, 400);
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({
    enabled: z.boolean(),
    teamIds: z.array(z.string().trim().min(1)).optional(),
    autoUnlockEnabled: z.boolean().optional(),
  }).strict().safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
  if (!parsed.data.enabled && parsed.data.autoUnlockEnabled === true) {
    return c.json({ error: 'invalid_body' }, 400);
  }

  const role = await resolveServerMembershipRole(c.env.DB, serverId, userId);
  const ctx = await resolveHostCliControlContext(c.env.DB, { serverId, ownerUserId: userId });
  if (!ctx || role !== 'owner') {
    return c.json({ error: 'forbidden' }, 403);
  }

  let nextTeamIds: string[] | null;
  if (!parsed.data.enabled) {
    // Disabling must ALWAYS succeed even if the user lost membership in previously selected groups;
    // scrub any no-longer-effective group IDs instead of preserving or 403-blocking revocation.
    if (parsed.data.teamIds !== undefined) {
      nextTeamIds = normalizeCliControlTeamIds(parsed.data.teamIds).filter((teamId) => ctx.effectiveTeamSet.has(teamId));
    } else if (ctx.configuredTeamIds !== null) {
      nextTeamIds = ctx.configuredTeamIds.filter((teamId) => ctx.effectiveTeamSet.has(teamId));
    } else {
      nextTeamIds = null;
    }
  } else if (parsed.data.teamIds !== undefined) {
    const requested = normalizeCliControlTeamIds(parsed.data.teamIds);
    for (const teamId of requested) {
      if (!ctx.effectiveTeamSet.has(teamId)) {
        return c.json({ error: 'forbidden', reason: 'invalid_cli_control_team_id' }, 403);
      }
    }
    nextTeamIds = requested;
  } else if (ctx.configuredTeamIds !== null) {
    nextTeamIds = ctx.configuredTeamIds.filter((teamId) => ctx.effectiveTeamSet.has(teamId));
  } else if (ctx.hostHasBoundGroups || ctx.hasAnyGroup) {
    nextTeamIds = ctx.defaultTeamIds;
  } else {
    nextTeamIds = null;
  }

  const explicitTeamIdsProvided = parsed.data.teamIds !== undefined;
  const hasStaleConfiguredTeams = ctx.configuredTeamIds !== null
    && ctx.configuredTeamIds.some((teamId) => !ctx.effectiveTeamSet.has(teamId));
  const baselineRawConfiguredTeamIds = ctx.rawConfiguredTeamIds !== undefined
    ? ctx.rawConfiguredTeamIds
    : ctx.configuredTeamIds;
  const explicitAutoUnlock = parsed.data.autoUnlockEnabled ?? null;
  const nextPersistedStatus: CliControlRuntimeStatus = parsed.data.enabled ? 'unconfirmed' : 'disabled';
  const updatedRow = await c.env.DB.queryOne<{
    cli_control_enabled: boolean | null;
    cli_control_team_ids: string[] | null;
    cli_control_runtime_status: string | null;
    cli_control_auto_unlock_enabled: boolean | null;
  }>(
    `UPDATE servers
        SET cli_control_enabled = $2,
            cli_control_team_ids = CASE
              WHEN $7::boolean THEN $3::text[]
              WHEN $9::boolean AND cli_control_team_ids IS NOT DISTINCT FROM $8::text[] THEN $3::text[]
              ELSE COALESCE(cli_control_team_ids, $3::text[])
            END,
            cli_control_runtime_status = $5,
            cli_control_auto_unlock_enabled = CASE
              WHEN NOT $2 THEN FALSE
              WHEN $6::boolean IS NOT NULL THEN $6::boolean
              WHEN COALESCE(cli_control_enabled, FALSE) = TRUE THEN COALESCE(cli_control_auto_unlock_enabled, FALSE)
              ELSE FALSE
            END
      WHERE id = $1
        AND user_id = $4
        AND COALESCE(node_role, 'full') <> 'controlled'
        AND revoked_at IS NULL
      RETURNING cli_control_enabled,
                cli_control_team_ids,
                cli_control_runtime_status,
                cli_control_auto_unlock_enabled`,
    [
      serverId,
      parsed.data.enabled,
      nextTeamIds,
      userId,
      nextPersistedStatus,
      explicitAutoUnlock,
      explicitTeamIdsProvided,
      baselineRawConfiguredTeamIds,
      hasStaleConfiguredTeams,
    ],
  );
  if (!updatedRow) {
    return c.json({ error: 'forbidden' }, 403);
  }

  const committedEnabled = updatedRow.cli_control_enabled === true;
  const committedAutoUnlockEnabled = committedEnabled && updatedRow.cli_control_auto_unlock_enabled === true;
  const committedTeamIds = Array.isArray(updatedRow.cli_control_team_ids) ? updatedRow.cli_control_team_ids : null;
  const committedRuntimeStatus = updatedRow.cli_control_runtime_status ?? nextPersistedStatus;

  const ip = (c.get('clientIp' as never) as string) ?? 'unknown';
  // Immediately invalidate local cache + bump DB epoch / notify peers BEFORE any audit or WS bridge await.
  const cliCacheInvalidation = invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    serverId,
    userId,
    reason: 'cli_control',
  });
  if (committedEnabled) {
    revokeOwnerTurnAuthorityGrantsForServer(serverId);
  }
  await logAudit({
    userId,
    serverId,
    action: 'server.cli_control.update',
    details: {
      enabled: committedEnabled,
      teamIds: committedTeamIds,
      autoUnlockEnabled: committedAutoUnlockEnabled,
    },
    ip,
  }, c.env.DB);
  await cliCacheInvalidation;

  await publishLatestCliControlPolicy(c.env.DB, serverId, userId, committedEnabled, { skipCacheInvalidation: true });

  const availableTeams = await buildAvailableCliControlTeams(c.env.DB, userId, ctx.memberships);
  return c.json({
    ok: true,
    serverId,
    enabled: committedEnabled,
    autoUnlockEnabled: committedAutoUnlockEnabled,
    teamIds: committedTeamIds,
    defaultTeamIds: ctx.defaultTeamIds,
    availableTeams,
    hostHasBoundGroups: ctx.hostHasBoundGroups,
    runtimeStatus: resolveCliControlRuntimeStatus({
      serverId,
      enabled: committedEnabled,
      serverStatus: ctx.serverStatus,
      dbRuntimeStatus: committedRuntimeStatus,
    }),
  });
});

// GET /api/server/:id/cli-control/daemon — read-only host daemon query for its own CLI control state
serverRoutes.get(`/:id/${CLI_CONTROL_DAEMON_SUBPATH}`, async (c) => {
  const serverId = c.req.param('id') ?? '';
  const authed = await authenticateDaemonServer(c, serverId);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  if (authed.auth.nodeRole === NODE_ROLE.CONTROLLED) {
    return c.json({ error: 'forbidden', reason: 'controlled_node_forbidden' }, 403);
  }
  const denied = await checkDaemonSelfAccess(c, authed.auth, { blockSharedHost: false, denyParticipant: true });
  if (denied) return denied;
  const [row, sharedHost, personalSharesPresent] = await Promise.all([
    c.env.DB.queryOne<{
      cli_control_enabled?: boolean | null;
      revoked_at?: number | null;
      owner_status?: string | null;
    }>(
      `SELECT COALESCE(s.cli_control_enabled, FALSE) AS cli_control_enabled,
              s.revoked_at,
              u.status AS owner_status
         FROM servers s
         JOIN users u ON u.id = s.user_id
        WHERE s.id = $1
          AND s.user_id = $2
          AND COALESCE(s.node_role, 'full') <> 'controlled'
        LIMIT 1`,
      [serverId, authed.auth.userId],
    ),
    isSharedOrContributedServer(c.env.DB, serverId),
    hasActivePersonalShareGrants(c.env.DB, serverId),
  ]);
  const enabled = Boolean(
    row
    && row.revoked_at == null
    && isUserStatusActive(row.owner_status)
    && row.cli_control_enabled === true,
  );
  return c.json({ ok: true, serverId, enabled, sharedHost, personalSharesPresent });
});

// GET /api/server/:id/my-private-device-policy — read caller's own self-protection toggle on a host
serverRoutes.get('/:id/my-private-device-policy', requireAuth({ refuseDaemonCredential: true }), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';
  if (!serverId) return c.json({ error: 'invalid_server_id' }, 400);
  if (!await canManageOwnPrivateDevicePolicy(c.env.DB, serverId, userId, Date.now())) {
    return c.json({ error: 'forbidden' }, 403);
  }
  const blockPrivateDevices = await getServerPrivateDeviceBlock(c.env.DB, serverId, userId);
  return c.json({ ok: true, serverId, blockPrivateDevices });
});

// PATCH /api/server/:id/my-private-device-policy — update ONLY caller's own self-protection toggle on a host
serverRoutes.patch('/:id/my-private-device-policy', requireAuth({ refuseDaemonCredential: true }), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';
  if (!serverId) return c.json({ error: 'invalid_server_id' }, 400);
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ blockPrivateDevices: z.boolean() }).strict().safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
  const now = Date.now();
  if (!await canManageOwnPrivateDevicePolicy(c.env.DB, serverId, userId, now)) {
    return c.json({ error: 'forbidden' }, 403);
  }
  await setServerPrivateDeviceBlock(c.env.DB, serverId, userId, parsed.data.blockPrivateDevices, now);
  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    serverId,
    userId,
    reason: 'private_device_policy',
  });
  const ip = (c.get('clientIp' as never) as string) ?? 'unknown';
  await logAudit({
    userId,
    serverId,
    action: 'server.private_device_policy.update',
    details: { blockPrivateDevices: parsed.data.blockPrivateDevices },
    ip,
  }, c.env.DB);
  return c.json({ ok: true, serverId, blockPrivateDevices: parsed.data.blockPrivateDevices });
});

// PATCH /api/server/:id/name — rename a server (authenticated user must own the server)
serverRoutes.patch('/:id/name', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ name: z.string().min(1).max(64) }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const server = await getServerById(c.env.DB, serverId);
  const role = await resolveServerRole(c.env.DB, serverId, userId);
  if (!server || server.user_id !== userId || role !== 'owner') {
    return c.json({ error: 'not_found' }, 404);
  }
  const trimmedName = parsed.data.name.trim();
  const updated = await updateServerName(c.env.DB, serverId, userId, trimmedName);
  if (!updated) return c.json({ error: 'not_found' }, 404);
  WsBridge.find(serverId)?.setServerName(trimmedName);
  return c.json({ ok: true });
});

// PATCH /api/server/:id/remark — set or clear an optional short remark (owner-only, max 20 codepoints)
serverRoutes.patch('/:id/remark', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body) || !('remark' in body)) {
    return c.json({ error: 'invalid_body' }, 400);
  }
  const normalized = normalizeServerRemarkInput((body as { remark?: unknown }).remark);
  if (!normalized.ok) {
    return c.json({ error: normalized.error }, 400);
  }

  const server = await getServerById(c.env.DB, serverId);
  const role = await resolveServerRole(c.env.DB, serverId, userId);
  if (!server || server.user_id !== userId || role !== 'owner') {
    return c.json({ error: 'not_found' }, 404);
  }
  const updated = await updateServerRemark(c.env.DB, serverId, userId, normalized.remark);
  if (!updated) return c.json({ error: 'not_found' }, 404);
  const ip = (c.get('clientIp' as never) as string) ?? 'unknown';
  logAudit({
    userId,
    serverId,
    action: 'server.remark.update',
    details: { serverId, from: server.remark ?? null, to: normalized.remark },
    ip,
  }, c.env.DB).catch(() => {});
  return c.json({ ok: true, remark: normalized.remark });
});

// DELETE /api/server/:id — delete a server (user must own it); notifies daemon to self-destruct after DB authorization
serverRoutes.delete('/:id', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';

  const server = await getServerById(c.env.DB, serverId);
  const role = await resolveServerRole(c.env.DB, serverId, userId);
  if (!server || server.user_id !== userId || role !== 'owner') {
    return c.json({ error: 'not_found' }, 404);
  }
  const linkedNodes = typeof c.env.DB?.query === 'function'
    ? await c.env.DB.query<{ id: string }>(
        'SELECT id FROM servers WHERE host_server_id = $1',
        [serverId],
      ).catch(() => [])
    : [];
  const deleted = await deleteServer(c.env.DB, serverId, userId);
  if (!deleted) return c.json({ error: 'not_found' }, 404);
  const affectedServerIds = [
    serverId,
    ...((server as { host_server_id?: string | null }).host_server_id ? [(server as { host_server_id?: string | null }).host_server_id!] : []),
    ...linkedNodes.map((n) => n.id),
  ];
  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    serverIds: affectedServerIds,
    userId,
    reason: 'server_deleted',
  });

  // Notify daemon to self-destruct after DB ownership has been proven (best-effort — daemon may be offline)
  try {
    WsBridge.get(serverId).sendToDaemon(JSON.stringify({ type: DAEMON_COMMAND_TYPES.SERVER_DELETE }));
  } catch { /* daemon may be offline, continue with DB deletion */ }
  void globalTaskHub.notifyAccessChanged(c.env.DB, { serverId }).catch(() => {});
  return c.json({ ok: true });
});

// POST /api/server/:id/upgrade — tell daemon to upgrade itself and restart
serverRoutes.get('/:id/upgrade', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';
  const role = await resolveServerRole(c.env.DB, serverId, userId);
  if (!role || role === 'none') return c.json({ error: 'not_found' }, 404);
  const status = WsBridge.get(serverId).daemonUpgradeStatus();
  return c.json({
    ok: true,
    currentVersion: status.currentVersion,
    latestVersion: process.env.APP_VERSION ?? null,
    ...(status.upgrade ? { upgrade: status.upgrade } : {}),
    ...(status.autoUpgrade ? { autoUpgrade: status.autoUpgrade } : {}),
  });
});

serverRoutes.post('/:id/upgrade', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';
  // Strict real ownership only: whole-server share participants and group members cannot trigger upgrades.
  const role = await resolveServerMembershipRole(c.env.DB, serverId, userId);
  if (role !== 'owner') {
    return c.json({ error: 'not_found' }, 404);
  }
  const srv = await getServerById(c.env.DB, serverId) as (Awaited<ReturnType<typeof getServerById>> & {
    node_role?: string | null;
    os?: string | null;
    arch?: string | null;
    abi_profile?: unknown;
    daemon_version?: string | null;
    status?: string | null;
    last_heartbeat_at?: number | null;
    controlled_transition_auth_generation?: string | null;
  }) | null;
  let controlledUpgradeTargetVersion: string | undefined;
  if (srv?.node_role === NODE_ROLE.CONTROLLED) {
    const controlledAccess = await resolveControlledMachineManagementAccess(c.env.DB, userId, serverId, Date.now());
    if (!controlledAccess) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (process.env.IMCODES_NODE_EXE_DIR?.trim() || hasWindowsControlledNodeTransitionConfig()) {
      const existingBridge = WsBridge.find?.(serverId);
      const versionAuthority = resolveControlledNodeTransitionVersionAuthority({
        liveBridge: existingBridge,
        dbRow: srv,
      });
      if (versionAuthority.kind === 'retry_unavailable') {
        if (!existingBridge?.isDaemonConnected()) {
          daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
        }
        c.header('Retry-After', '5');
        return c.json({ error: versionAuthority.reason }, 503);
      }
      const availability = await resolveControlledNodeUpgradeArtifactAvailability({
        os: srv.os,
        arch: srv.arch,
        abiProfile: srv.abi_profile,
        nodeRole: srv.node_role,
        daemonVersion: versionAuthority.daemonVersion,
      });
      existingBridge?.syncControlledNodeArtifactAvailability?.(availability);
      if (!availability.available) {
        return c.json({ error: availability.reason ?? 'executable_not_built' }, 409);
      }
      controlledUpgradeTargetVersion = availability.targetVersion;
    }
  }
  // `force` is the operator's explicit "interrupt running work" confirmation
  // (the dialog path). Absent or anything but `true` means an ordinary manual
  // request, which still goes through the daemon's busy gates.
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const result = WsBridge.get(serverId).requestDaemonUpgrade({
    targetVersion: controlledUpgradeTargetVersion ?? process.env.APP_VERSION,
    source: DAEMON_UPGRADE_SOURCE.MANUAL,
    ...(body?.[DAEMON_UPGRADE_FORCE_FIELD] === true ? { [DAEMON_UPGRADE_FORCE_FIELD]: true } : {}),
  });
  if (!result.ok) {
    return c.json({ error: result.reason ?? 'upgrade_request_failed', deliveryStatus: result.deliveryStatus }, 400);
  }
  return c.json({
    ok: true,
    upgradeId: result.upgradeId,
    targetVersion: result.targetVersion,
    deliveryStatus: result.deliveryStatus,
    ...(result.nextAttemptAt ? { nextAttemptAt: result.nextAttemptAt } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  });
});

// POST /api/server/:id/heartbeat — authenticated via Bearer server token
serverRoutes.post('/:id/heartbeat', async (c) => {
  const serverId = c.req.param('id');
  // The one daemon-token route a controlled node may reach. Everything it
  // touches belongs to the calling machine; nothing here is account-scoped.
  const authed = await authenticateDaemonServer(c, serverId, { allowControlledNode: true });
  if (!authed.ok) return daemonAuthFailure(c, authed);

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  // Read-only credential validity probe used by installer re-runs so an offline
  // controlled node is not transiently marked online before its service restarts.
  if (body?.probeOnly === true) {
    return c.json({ ok: true, probeOnly: true });
  }
  const daemonVersion = typeof body?.daemonVersion === 'string' ? body.daemonVersion : undefined;
  await updateServerHeartbeat(c.env.DB, serverId, daemonVersion);
  return c.json({ ok: true });
});

// GET /api/server/:id/health/daemon — authenticated via Bearer server token (FULL or CONTROLLED);
// verifies server credential against DB, triggers cross-pod rebalance if not locally connected,
// and reports local WS connection status.
serverRoutes.get('/:id/health/daemon', async (c) => {
  const serverId = c.req.param('id');
  const authed = await authenticateDaemonServer(c, serverId, { allowControlledNode: true });
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const bridge = WsBridge.find(serverId);
  return c.json({
    ok: true,
    serverId,
    daemonConnected: bridge?.isDaemonConnected() ?? false,
    ts: Date.now(),
  });
});

function resolveHttpDaemonCompatibleRuntimeConfig(
  config: ContextModelConfig,
  rawHeader?: string | null,
): ContextModelConfig {
  // Judge HTTP daemon capabilities solely from the HTTP pull request's own header so
  // an unrelated/stale WS socket generation never alters HTTP pull responses.
  const headerBackends = parseSupportedSharedContextRuntimeBackendsHeader(rawHeader);
  return adaptSharedContextRuntimeConfigForSupportedBackends(
    config,
    headerBackends ?? LEGACY_SHARED_CONTEXT_RUNTIME_BACKENDS,
  );
}

serverRoutes.get('/:id/shared-context/runtime-config', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';
  const server = await getServerById(c.env.DB, serverId);
  if (!server || server.user_id !== userId) return c.json({ error: 'not_found' }, 404);
  const { persisted, effective, personalSyncEnabled } = await resolveEffectiveSharedContextRuntimeConfig(
    c.env.DB,
    serverId,
    userId,
  );
  return c.json({
    snapshot: buildSharedContextRuntimeConfigSnapshot(
      {
        ...(persisted ?? defaultSharedContextRuntimeConfig()),
        enablePersonalMemorySync: personalSyncEnabled,
      },
      effective,
    ),
  });
});

function hasSameModelSelection(a: ContextModelConfig, b: ContextModelConfig): boolean {
  return a.primaryContextBackend === b.primaryContextBackend
    && a.primaryContextModel === b.primaryContextModel
    && (a.primaryContextPreset ?? undefined) === (b.primaryContextPreset ?? undefined)
    && a.backupContextBackend === b.backupContextBackend
    && a.backupContextModel === b.backupContextModel
    && (a.backupContextPreset ?? undefined) === (b.backupContextPreset ?? undefined);
}

function resolvePutModelSelectionMode(
  explicitMode: 'auto' | 'manual' | null | undefined,
  candidateInput: {
    primaryContextBackend?: string | null;
    primaryContextModel?: string | null;
    primaryContextPreset?: string | null;
    backupContextBackend?: string | null;
    backupContextModel?: string | null;
    backupContextPreset?: string | null;
  },
  existing: ContextModelConfig | null,
): 'auto' | 'manual' {
  if (explicitMode === 'auto' || explicitMode === 'manual') {
    return explicitMode;
  }
  if (existing?.modelSelectionMode === 'manual') {
    return 'manual';
  }
  const candidateManual = normalizeSharedContextRuntimeConfig({
    primaryContextBackend: candidateInput.primaryContextBackend ?? undefined,
    primaryContextModel: candidateInput.primaryContextModel ?? undefined,
    primaryContextPreset: candidateInput.primaryContextPreset ?? undefined,
    backupContextBackend: candidateInput.backupContextBackend ?? undefined,
    backupContextModel: candidateInput.backupContextModel ?? undefined,
    backupContextPreset: candidateInput.backupContextPreset ?? undefined,
    modelSelectionMode: 'manual',
  });
  if (existing) {
    const baselineManual = normalizeSharedContextRuntimeConfig({
      ...existing,
      modelSelectionMode: 'manual',
    });
    return hasSameModelSelection(candidateManual, baselineManual) ? 'auto' : 'manual';
  }
  return hasSameModelSelection(candidateManual, defaultSharedContextRuntimeConfig())
    ? 'auto'
    : 'manual';
}

serverRoutes.put('/:id/shared-context/runtime-config', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';
  const body = await c.req.json().catch(() => null);
  const parsed = runtimeConfigSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
  const existing = await getServerSharedContextRuntimeConfig(c.env.DB, serverId);
  const modelSelectionMode = resolvePutModelSelectionMode(
    parsed.data.modelSelectionMode,
    parsed.data,
    existing,
  );
  const normalized = normalizeSharedContextRuntimeConfig({
    modelSelectionMode,
    primaryContextBackend: parsed.data.primaryContextBackend ?? undefined,
    primaryContextModel: parsed.data.primaryContextModel,
    primaryContextPreset: parsed.data.primaryContextPreset ?? undefined,
    backupContextBackend: parsed.data.backupContextBackend ?? undefined,
    backupContextModel: parsed.data.backupContextModel ?? undefined,
    backupContextPreset: parsed.data.backupContextPreset ?? undefined,
    memoryRecallMinScore: parsed.data.memoryRecallMinScore ?? undefined,
    memoryScoringWeights: parsed.data.memoryScoringWeights
      ? {
          similarity: parsed.data.memoryScoringWeights.similarity ?? undefined,
          recency: parsed.data.memoryScoringWeights.recency ?? undefined,
          frequency: parsed.data.memoryScoringWeights.frequency ?? undefined,
          project: parsed.data.memoryScoringWeights.project ?? undefined,
        }
      : undefined,
    enablePersonalMemorySync: parsed.data.enablePersonalMemorySync ?? undefined,
  });
  const updated = await updateServerSharedContextRuntimeConfig(c.env.DB, serverId, userId, {
    ...normalized,
    enablePersonalMemorySync: undefined,
  });
  if (!updated) return c.json({ error: 'not_found' }, 404);
  await setPersonalMemorySyncEnabled(c.env.DB, userId, normalized.enablePersonalMemorySync === true);
  const published = await publishLatestSharedContextRuntimeConfig(c.env.DB, serverId, userId);
  return c.json({ snapshot: buildSharedContextRuntimeConfigSnapshot(published) });
});

serverRoutes.patch('/:id/shared-context/runtime-config', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';
  const body = await c.req.json().catch(() => null);
  const parsed = memorySettingsPatchSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const serverPatch: {
    memoryRecallMinScore?: number;
    memoryScoringWeights?: ContextModelConfig['memoryScoringWeights'];
  } = {};
  if (parsed.data.memoryRecallMinScore !== undefined) {
    serverPatch.memoryRecallMinScore = normalizeMemoryRecallMinScore(parsed.data.memoryRecallMinScore);
  }
  if (parsed.data.memoryScoringWeights !== undefined) {
    serverPatch.memoryScoringWeights = normalizeMemoryScoringWeights({
      similarity: parsed.data.memoryScoringWeights.similarity ?? undefined,
      recency: parsed.data.memoryScoringWeights.recency ?? undefined,
      frequency: parsed.data.memoryScoringWeights.frequency ?? undefined,
      project: parsed.data.memoryScoringWeights.project ?? undefined,
    });
  }

  if (serverPatch.memoryRecallMinScore !== undefined || serverPatch.memoryScoringWeights !== undefined) {
    const baseDefaults: ContextModelConfig = {
      ...defaultSharedContextRuntimeConfig(),
      enablePersonalMemorySync: undefined,
    };
    const patched = await patchServerSharedContextMemorySettings(
      c.env.DB,
      serverId,
      userId,
      baseDefaults,
      serverPatch,
    );
    if (!patched) return c.json({ error: 'not_found' }, 404);
  } else {
    const server = await getServerById(c.env.DB, serverId);
    if (!server || server.user_id !== userId) return c.json({ error: 'not_found' }, 404);
  }

  if (parsed.data.enablePersonalMemorySync !== undefined) {
    await setPersonalMemorySyncEnabled(c.env.DB, userId, parsed.data.enablePersonalMemorySync === true);
  }

  const published = await publishLatestSharedContextRuntimeConfig(c.env.DB, serverId, userId);
  return c.json({ snapshot: buildSharedContextRuntimeConfigSnapshot(published) });
});

serverRoutes.get('/:id/shared-context/runtime-config/daemon', async (c) => {
  const serverId = c.req.param('id');
  const authed = await authenticateDaemonServer(c, serverId);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const serverRow = authed.auth;
  const authority = await resolveSharedMachineAuthority(c.env.DB, {
    token: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
    signingKey: c.env.JWT_SIGNING_KEY,
    authenticatedSourceServerId: serverRow.serverId,
    sourceOwnerUserId: serverRow.userId,
    now: Date.now(),
  });
  if (authority.kind === 'invalid') {
    return c.json({ error: 'forbidden' }, 403);
  }
  const { effective: config } = await resolveEffectiveSharedContextRuntimeConfig(
    c.env.DB,
    serverId,
    serverRow.userId,
  );
  return c.json({
    config: resolveHttpDaemonCompatibleRuntimeConfig(
      config,
      c.req.header(SHARED_CONTEXT_RUNTIME_CAPABILITY_PROTOCOL.HTTP_BACKENDS_HEADER),
    ),
  });
});

const compressProxySchema = z.object({
  purpose: z.enum(['memory_compression', 'cloud_doc_summary']),
  systemPrompt: z.string().min(1).max(40_000),
  userPrompt: z.string().min(1).max(120_000),
  maxTokens: z.number().int().min(16).max(4096),
});

serverRoutes.post('/:id/shared-context/compress-proxy', async (c) => {
  const serverId = c.req.param('id');
  const authed = await authenticateDaemonServer(c, serverId);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const access = await resolveDaemonSelfAccess(c, authed.auth, { blockSharedHost: true });
  if (!access.ok) return access.response;
  if (access.authority.kind === 'invalid') {
    return c.json({ error: 'invalid_shared_machine_authority' }, 403);
  }
  const actingUserId = access.authority.kind === 'absent'
    ? authed.auth.userId
    : access.authority.actorUserId;

  const rawBody = await c.req.json().catch(() => null);
  const parsed = compressProxySchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'invalid_body' }, 400);
  }

  const plugin = getLoadedEnterpriseServerPlugin();
  if (!plugin?.runServerTextCompletion) {
    return c.json({ error: 'compression_proxy_unavailable' }, 503);
  }

  let result: { text: string; model?: string } | null = null;
  try {
    result = await plugin.runServerTextCompletion(c.env.DB, {
      userId: actingUserId,
      serverId,
      purpose: parsed.data.purpose,
      systemPrompt: parsed.data.systemPrompt,
      userPrompt: parsed.data.userPrompt,
      maxTokens: parsed.data.maxTokens,
    });
  } catch (err) {
    logger.warn({ err, serverId, userId: actingUserId }, 'Shared context compression proxy hook threw error');
    return c.json({ error: 'compression_proxy_unavailable' }, 503);
  }
  if (!result) {
    return c.json({ error: 'compression_proxy_unavailable' }, 503);
  }
  return c.json({ text: result.text, model: result.model });
});

/**
 * GET /:id/supervision/user-defaults/daemon
 *
 * Daemon-scoped (Bearer server token) read of the user's global supervision
 * defaults pref. Automatic supervision uses one account-level primary and
 * optional backup runtime for every session, so a session's compatibility
 * snapshot cannot be the source of truth after another tab edits the global
 * settings. The daemon refreshes this endpoint at startup, on reconnect, and
 * periodically while running.
 */
type DaemonSelfAccessResult =
  | { ok: true; authority: Awaited<ReturnType<typeof resolveSharedMachineAuthority>> }
  | { ok: false; response: Response };

async function resolveDaemonSelfAccess(
  c: { req: { header: (name: string) => string | undefined }; env: Env; json: (data: unknown, status?: number) => Response },
  serverRow: { serverId: string; userId: string },
  options: { blockSharedHost?: boolean; denyParticipant?: boolean } = {},
): Promise<DaemonSelfAccessResult> {
  const authority = await resolveSharedMachineAuthority(c.env.DB, {
    token: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
    signingKey: c.env.JWT_SIGNING_KEY,
    authenticatedSourceServerId: serverRow.serverId,
    sourceOwnerUserId: serverRow.userId,
    now: Date.now(),
  });
  if (authority.kind === 'invalid') {
    return { ok: false, response: c.json({ error: 'forbidden', reason: 'shared_machine_authority_invalid' }, 403) };
  }
  if (options.denyParticipant && authority.kind === 'participant') {
    return { ok: false, response: c.json({ error: 'forbidden', reason: 'shared_participant_forbidden' }, 403) };
  }
  if (
    options.blockSharedHost
    && authority.kind === 'absent'
    && !await isHostCliControlEnabled(c.env.DB, serverRow.serverId, serverRow.userId, authority.kind)
    && await isSharedOrContributedServer(c.env.DB, serverRow.serverId)
  ) {
    return { ok: false, response: c.json({ error: 'forbidden', reason: 'shared_host_daemon_authority_required' }, 403) };
  }
  return { ok: true, authority };
}

export async function checkDaemonSelfAccess(
  c: { req: { header: (name: string) => string | undefined }; env: Env; json: (data: unknown, status?: number) => Response },
  serverRow: { serverId: string; userId: string },
  options: { blockSharedHost?: boolean; denyParticipant?: boolean } = {},
): Promise<Response | null> {
  const access = await resolveDaemonSelfAccess(c, serverRow, options);
  return access.ok ? null : access.response;
}

serverRoutes.get('/:id/supervision/user-defaults/daemon', async (c) => {
  const serverId = c.req.param('id');
  const authed = await authenticateDaemonServer(c, serverId);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const access = await resolveDaemonSelfAccess(c, authed.auth, { blockSharedHost: true, denyParticipant: false });
  if (!access.ok) return access.response;
  const serverRow = authed.auth;
  const isParticipant = access.authority.kind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT;
  const { resolution, isSharedHost } = await withOwnerSupervisionPrefsTransaction(
    c.env.DB,
    serverRow.userId,
    async (tx) => ({
      resolution: await readEffectiveServerSupervisionDefaults(tx, serverRow.userId, serverId),
      isSharedHost: await isSharedOrContributedServer(tx, serverId),
    }),
  );
  const canWriteAccount = !isSharedHost && !isParticipant;
  const writableScope = canWriteAccount
    ? SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
    : SUPERVISION_DEFAULTS_SCOPE.DEVICE;
  const supportedScopes = canWriteAccount
    ? [...SUPERVISION_WRITABLE_SCOPES]
    : [SUPERVISION_DEFAULTS_SCOPE.DEVICE];
  return c.json({
    defaults: resolution.defaults,
    ...(canWriteAccount
      ? {
          accountDefaults: resolution.accountDefaults,
          deviceDefaults: resolution.deviceOverrideEnabled ? resolution.deviceDefaults : null,
        }
      : {}),
    nonDeveloperMode: resolution.nonDeveloperMode,
    nonDeveloperModeWriteSupported: true,
    deviceOverrideEnabled: resolution.deviceOverrideEnabled,
    scope: resolution.effectiveScope,
    writableScope,
    supportedScopes,
    revision: resolution.revision ?? 0,
  });
});

serverRoutes.put('/:id/supervision/user-defaults/daemon', async (c) => {
  const serverId = c.req.param('id');
  const authed = await authenticateDaemonServer(c, serverId);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const access = await resolveDaemonSelfAccess(c, authed.auth, { blockSharedHost: true, denyParticipant: false });
  if (!access.ok) return access.response;
  const body = await c.req.json().catch(() => null) as {
    defaults?: unknown;
    nonDeveloperMode?: unknown;
    expectedRevision?: unknown;
    expectedScope?: unknown;
    scope?: unknown;
    auditSource?: unknown;
  } | null;
  const auditSource = sanitizeSupervisionDefaultsAuditSource(body?.auditSource);
  let requestedNonDeveloperMode: boolean | undefined;
  if (body?.nonDeveloperMode !== undefined) {
    if (typeof body.nonDeveloperMode !== 'boolean') {
      return c.json({ error: 'invalid_non_developer_mode' }, 400);
    }
    requestedNonDeveloperMode = body.nonDeveloperMode;
  }
  const hasDefaults = body?.defaults !== undefined;
  if (!hasDefaults && requestedNonDeveloperMode === undefined) {
    return c.json({ error: 'invalid_supervision_defaults' }, 400);
  }
  const parsed = hasDefaults ? parseSupervisorDefaultConfig(body?.defaults) : null;
  if (hasDefaults && !parsed) return c.json({ error: 'invalid_supervision_defaults' }, 400);
  let expectedRevision: number | undefined;
  if (body?.expectedRevision !== undefined) {
    if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision) || body.expectedRevision < 0) {
      return c.json({ error: 'invalid_supervision_defaults' }, 400);
    }
    expectedRevision = body.expectedRevision;
  }
  let expectedScope: SupervisorDefaultsWritableScope | undefined;
  if (body?.expectedScope !== undefined) {
    if (body.expectedScope !== SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && body.expectedScope !== SUPERVISION_DEFAULTS_SCOPE.DEVICE) {
      return c.json({ error: 'invalid_supervision_defaults' }, 400);
    }
    expectedScope = body.expectedScope;
  }
  let requestedScope: SupervisorDefaultsWritableScope | undefined;
  if (body?.scope !== undefined) {
    if (body.scope !== SUPERVISION_DEFAULTS_SCOPE.ACCOUNT && body.scope !== SUPERVISION_DEFAULTS_SCOPE.DEVICE) {
      return c.json({ error: 'invalid_supervision_defaults' }, 400);
    }
    requestedScope = body.scope;
  }
  const isParticipant = access.authority.kind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT;
  const defaults = parsed ? normalizeSupervisorDefaultConfig(parsed) : null;
  const overrideKey = supervisorServerOverridePrefKey(serverId);
  const committed = await withOwnerSupervisionPrefsTransaction(c.env.DB, authed.auth.userId, async (tx) => {
    // Acquire shared-boundary locks BEFORE reading share eligibility or preferences so
    // concurrent desk-binding/team-member commits (epoch) and direct share grants/renewals
    // (per-server advisory lock) strictly serialize with this transaction's Read Committed snapshot.
    // Lock order: supervision-defaults advisory -> machine_group_invalidation_epoch (FOR SHARE) -> server-share-boundary advisory.
    await acquireMachineGroupShareBoundaryLockTx(tx, 'share');
    await acquireServerShareBoundaryLockTx(tx, serverId);
    const isSharedHost = await isSharedOrContributedServer(tx, serverId);
    const canWriteAccount = !isSharedHost && !isParticipant;
    const accountUpdateFailureReason = isParticipant
      ? SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON
      : SHARED_HOST_ACCOUNT_DEFAULTS_FORBIDDEN_REASON;
    const downgradedFromAccount = !canWriteAccount && requestedScope === SUPERVISION_DEFAULTS_SCOPE.ACCOUNT;
    const writableScope = canWriteAccount
      ? SUPERVISION_DEFAULTS_SCOPE.ACCOUNT
      : SUPERVISION_DEFAULTS_SCOPE.DEVICE;
    const supportedScopes = canWriteAccount
      ? [...SUPERVISION_WRITABLE_SCOPES]
      : [SUPERVISION_DEFAULTS_SCOPE.DEVICE];
    if (requestedNonDeveloperMode !== undefined && !canWriteAccount) {
      return {
        conflict: false as const,
        forbidden: true as const,
        reason: accountUpdateFailureReason,
        writableScope,
        supportedScopes,
      };
    }
    const current = await readEffectiveServerSupervisionDefaults(tx, authed.auth.userId, serverId);
    const currentRevision = current.revision ?? 0;
    if (
      (expectedRevision !== undefined && expectedRevision !== currentRevision)
      || (expectedScope !== undefined && expectedScope !== current.effectiveScope)
    ) {
      return {
        conflict: true as const,
        forbidden: false as const,
        defaults: current.defaults,
        accountDefaults: current.accountDefaults,
        deviceDefaults: current.deviceOverrideEnabled ? current.deviceDefaults : null,
        deviceOverrideEnabled: current.deviceOverrideEnabled,
        nonDeveloperMode: current.nonDeveloperMode,
        scope: current.effectiveScope,
        revision: currentRevision,
        canWriteAccount,
        writableScope,
        supportedScopes,
      };
    }
    const nonDeveloperModeChanged = requestedNonDeveloperMode !== undefined;
    if (requestedNonDeveloperMode !== undefined) {
      const prefValue = requestedNonDeveloperMode
        ? NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER
        : NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER;
      await setUserPref(tx, authed.auth.userId, NON_DEVELOPER_MODE_PREF_KEY, JSON.stringify(prefValue));
    }
    const nextNonDeveloperMode = requestedNonDeveloperMode ?? current.nonDeveloperMode;
    if (!defaults) {
      const revision = await allocateSupervisionDefaultsRevision(tx, authed.auth.userId);
      return {
        conflict: false as const,
        forbidden: false as const,
        defaultsUpdated: false,
        nonDeveloperModeChanged,
        accountChanged: false,
        effectiveDefaults: current.defaults,
        accountDefaults: current.accountDefaults,
        deviceDefaults: current.deviceOverrideEnabled ? current.deviceDefaults : null,
        savedDefaults: current.defaults,
        savedScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
        deviceOverrideEnabled: current.deviceOverrideEnabled,
        scope: current.effectiveScope,
        nonDeveloperMode: nextNonDeveloperMode,
        revision,
        beforeForScope: current.defaults,
        deviceOverrideEnabledBefore: current.deviceOverrideEnabled,
        canWriteAccount,
        downgradedFromAccount: false,
        accountUpdateFailureReason,
        writableScope,
        supportedScopes,
      };
    }
    const writeDeviceOverride = !canWriteAccount || requestedScope !== SUPERVISION_DEFAULTS_SCOPE.ACCOUNT;
    if (writeDeviceOverride) {
      await setUserPref(
        tx,
        authed.auth.userId,
        overrideKey,
        JSON.stringify({ enabled: true, defaults }),
      );
      const revision = await allocateSupervisionDefaultsRevision(tx, authed.auth.userId);
      return {
        conflict: false as const,
        forbidden: false as const,
        defaultsUpdated: true,
        nonDeveloperModeChanged,
        accountChanged: false,
        effectiveDefaults: defaults,
        accountDefaults: current.accountDefaults,
        deviceDefaults: defaults,
        savedDefaults: defaults,
        savedScope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
        deviceOverrideEnabled: true,
        scope: SUPERVISION_DEFAULTS_SCOPE.DEVICE,
        nonDeveloperMode: nextNonDeveloperMode,
        revision,
        beforeForScope: current.deviceOverrideEnabled ? current.deviceDefaults : current.defaults,
        deviceOverrideEnabledBefore: current.deviceOverrideEnabled,
        canWriteAccount,
        downgradedFromAccount,
        accountUpdateFailureReason,
        writableScope,
        supportedScopes,
      };
    }
    await setUserPref(tx, authed.auth.userId, SUPERVISION_USER_DEFAULT_PREF_KEY, JSON.stringify(defaults));
    const revision = await allocateSupervisionDefaultsRevision(tx, authed.auth.userId);
    const resolution = resolveEffectiveSupervisorDefaults(
      defaults,
      current.deviceOverrideEnabled ? { enabled: true, defaults: current.deviceDefaults } : null,
    );
    return {
      conflict: false as const,
      forbidden: false as const,
      defaultsUpdated: true,
      nonDeveloperModeChanged,
      accountChanged: true,
      effectiveDefaults: resolution.defaults ?? defaults,
      accountDefaults: defaults,
      deviceDefaults: current.deviceOverrideEnabled ? current.deviceDefaults : null,
      savedDefaults: defaults,
      savedScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
      deviceOverrideEnabled: resolution.deviceOverrideEnabled,
      scope: resolution.effectiveScope,
      nonDeveloperMode: nextNonDeveloperMode,
      revision,
      beforeForScope: current.accountDefaults,
      deviceOverrideEnabledBefore: current.deviceOverrideEnabled,
      canWriteAccount,
      downgradedFromAccount,
      accountUpdateFailureReason,
      writableScope,
      supportedScopes,
    };
  });
  if (committed.forbidden) {
    return c.json({
      error: 'forbidden',
      reason: committed.reason,
      writableScope: committed.writableScope,
      supportedScopes: committed.supportedScopes,
    }, 403);
  }
  if (committed.conflict) {
    return c.json({
      error: 'supervision_conflict',
      message: 'Supervision defaults or effective scope changed concurrently; re-read before updating.',
      defaults: committed.defaults,
      ...(committed.canWriteAccount
        ? {
            accountDefaults: committed.accountDefaults,
            deviceDefaults: committed.deviceDefaults,
          }
        : {}),
      nonDeveloperMode: committed.nonDeveloperMode,
      deviceOverrideEnabled: committed.deviceOverrideEnabled,
      scope: committed.scope,
      writableScope: committed.writableScope,
      supportedScopes: committed.supportedScopes,
      revision: committed.revision,
    }, 409);
  }
  const actorUserId = access.authority.kind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT
    || access.authority.kind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER
    ? access.authority.actorUserId
    : authed.auth.userId;
  if (committed.defaultsUpdated) {
    await recordSupervisionDefaultsAudit(c.env.DB, c, {
      userId: authed.auth.userId,
      serverId,
      action: SUPERVISION_AUDIT_ACTIONS.DEFAULTS_UPDATE,
      scope: committed.savedScope,
      revision: committed.revision,
      actorKind: isParticipant
        ? SUPERVISION_AUDIT_ACTOR_KINDS.SHARE_PARTICIPANT
        : (auditSource?.toolName ? SUPERVISION_AUDIT_ACTOR_KINDS.MCP : SUPERVISION_AUDIT_ACTOR_KINDS.DAEMON),
      actorUserId,
      route: 'PUT /api/server/:id/supervision/user-defaults/daemon',
      before: committed.beforeForScope,
      after: committed.savedDefaults,
      deviceOverrideEnabledBefore: committed.deviceOverrideEnabledBefore,
      deviceOverrideEnabledAfter: committed.deviceOverrideEnabled,
      sourceServerId: serverId,
      ...(committed.downgradedFromAccount
        ? {
            downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
            accountUpdateFailureReason: committed.accountUpdateFailureReason,
          }
        : {}),
      ...(auditSource ? { auditSource } : {}),
    });
  }
  await dispatchSupervisionDefaultsPush(c.env.DB, authed.auth.userId, {
    sourceServerId: serverId,
    sourceDefaults: committed.effectiveDefaults,
    accountDefaults: committed.accountDefaults,
    accountChanged: committed.accountChanged || committed.nonDeveloperModeChanged,
    ...(committed.nonDeveloperModeChanged
      ? {
          includeDeviceOverrideServers: true,
          broadcastNonDeveloperModePref: true,
        }
      : {}),
    nonDeveloperMode: committed.nonDeveloperMode,
    revision: committed.revision,
    findBridge: typeof WsBridge.find === 'function' ? (id) => WsBridge.find(id) : undefined,
    fallbackSend: (id, payload) => WsBridge.get(id).sendToDaemon(payload),
    rebalancer: daemonPodRebalancer,
  });
  return c.json({
    ok: true,
    defaults: committed.effectiveDefaults,
    ...(committed.canWriteAccount
      ? {
          accountDefaults: committed.accountDefaults,
          deviceDefaults: committed.deviceDefaults,
        }
      : {}),
    nonDeveloperMode: committed.nonDeveloperMode,
    userUiMode: resolveUserUiMode(committed.nonDeveloperMode),
    deviceOverrideEnabled: committed.deviceOverrideEnabled,
    scope: committed.scope,
    savedScope: committed.savedScope,
    savedDefaults: committed.savedDefaults,
    writableScope: committed.writableScope,
    supportedScopes: committed.supportedScopes,
    revision: committed.revision,
    ...(committed.downgradedFromAccount
      ? {
          accountUpdateFailed: true,
          downgradedFromScope: SUPERVISION_DEFAULTS_SCOPE.ACCOUNT,
          accountUpdateFailureReason: committed.accountUpdateFailureReason,
          notice: formatAccountDefaultsDowngradeNotice(committed.accountUpdateFailureReason),
        }
      : {}),
  });
});

/**
 * GET /:id/repo-callbacks/daemon
 *
 * Daemon-scoped (Bearer server token) read of account-level global callback
 * prompt templates and this server's repo callback monitor configs.
 */
serverRoutes.get('/:id/repo-callbacks/daemon', async (c) => {
  const serverId = c.req.param('id');
  const authed = await authenticateDaemonServer(c, serverId);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const denied = await checkDaemonSelfAccess(c, authed.auth, { blockSharedHost: true, denyParticipant: true });
  if (denied) return denied;
  const serverRow = authed.auth;
  const [rawGlobal, rawServer] = await Promise.all([
    getUserPref(c.env.DB, serverRow.userId, REPO_CALLBACK_PREF_KEYS.GLOBAL_TEMPLATES),
    getUserPref(c.env.DB, serverRow.userId, repoCallbackServerPrefKey(serverId)),
  ]);
  const parseJsonSafe = (raw: string | null): unknown => {
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  };
  const globalPrefs = normalizeRepoCallbackGlobalPrefs(parseJsonSafe(rawGlobal));
  const serverPrefs = normalizeRepoCallbackServerPrefs(parseJsonSafe(rawServer));
  const payload: RepoCallbackDaemonSyncPayload = {
    globalTemplates: globalPrefs.templates,
    repos: serverPrefs.repos,
  };
  return c.json(payload);
});

/**
 * POST /api/server/:id/bindings — persist a channel binding from the daemon.
 * Authenticated via Bearer server token. The token identifies the server (and thus the owner user).
 * Body: { platform, channelId, botId, bindingType, target }
 *
 * This is the write path that makes inbound webhook routing deterministic.
 * The daemon calls this after processing a /bind command from a user in chat.
 */
serverRoutes.post('/:id/bindings', async (c) => {
  const authed = await authenticateDaemonServer(c, c.req.param('id') ?? null);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const denied = await checkDaemonSelfAccess(c, authed.auth, { blockSharedHost: true, denyParticipant: true });
  if (denied) return denied;
  const serverRow = authed.auth;

  const body = await c.req.json().catch(() => null);
  const parsed = z.object({
    platform: z.string(),
    channelId: z.string(),
    botId: z.string(),
    bindingType: z.string(),
    target: z.string(),
  }).safeParse(body);

  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const { platform, channelId, botId, bindingType, target } = parsed.data;
  // A binding routes that bot's inbound webhook messages to this server's daemon, and the upsert re-points an existing one. The bot
  // must therefore be the server owner's own (outbound.ts applies the same rule to sends): otherwise a daemon could take over the
  // chat channel of any bot whose id it learned.
  if (await getPlatformBotOwnerId(c.env.DB, botId) !== serverRow.userId) {
    return c.json({ error: 'forbidden' }, 403);
  }
  const id = randomHex(16);
  await upsertChannelBinding(c.env.DB, id, serverRow.serverId, platform, channelId, bindingType, target, botId);

  return c.json({ ok: true });
});

/**
 * DELETE /api/server/:id/bindings — remove a channel binding.
 * Body: { platform, channelId, botId }
 */
serverRoutes.delete('/:id/bindings', async (c) => {
  const authed = await authenticateDaemonServer(c, c.req.param('id') ?? null);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const denied = await checkDaemonSelfAccess(c, authed.auth, { blockSharedHost: true, denyParticipant: true });
  if (denied) return denied;
  const serverRow = authed.auth;

  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ platform: z.string(), channelId: z.string(), botId: z.string() }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const { platform, channelId, botId } = parsed.data;
  // Scope to server_id to prevent cross-server deletion races
  await c.env.DB.execute(
    'DELETE FROM channel_bindings WHERE platform = $1 AND channel_id = $2 AND bot_id = $3 AND server_id = $4',
    [platform, channelId, botId, serverRow.serverId],
  );

  return c.json({ ok: true });
});

/**
 * PostgreSQL text/jsonb columns reject literal NUL bytes outright. Processed
 * replication therefore sanitizes both raw summary text and JSONB values
 * before persistence; a single malformed projection must not poison retries
 * for the rest of a daemon's batch.
 */
function stripPostgresNulBytes(text: string): string {
  return text.replace(/\u0000/g, '�');
}

async function executeSharedContextProjectionReplication(
  c: Context<{ Bindings: Env; Variables: { userId: string; role: string } }>,
  mode: 'batch' | 'supersede',
): Promise<Response> {
  const authed = await authenticateDaemonServer(c, c.req.param('id') ?? null);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const access = await resolveDaemonSelfAccess(c, authed.auth);
  if (!access.ok) return access.response;
  const serverRow = authed.auth;

  const rawBody = await c.req.json().catch(() => null);
  let projectionsInput: Array<z.infer<typeof processedProjectionSchema> & { supersedeTargetId?: string }>;
  if (mode === 'supersede') {
    const parsedSupersede = sharedContextSupersedeSchema.safeParse(rawBody);
    if (!parsedSupersede.success) return c.json({ error: 'invalid_body' }, 400);
    const { projection, supersedeTargetId } = parsedSupersede.data;
    if (projection.namespace.scope === 'personal') {
      return c.json({ error: 'forbidden', reason: 'shared_supersede_requires_shared_scope', projectionId: projection.id }, 403);
    }
    if (projection.supersedeTargetId && projection.supersedeTargetId !== supersedeTargetId) {
      return c.json({ error: 'invalid_body', reason: 'supersede_target_mismatch', projectionId: projection.id }, 400);
    }
    if (supersedeTargetId === projection.id) {
      return c.json({ error: 'cannot_supersede_self', projectionId: projection.id }, 400);
    }
    projectionsInput = [{ ...projection, supersedeTargetId }];
  } else {
    const parsed = processedReplicationSchema.safeParse(rawBody as ProcessedContextReplicationBody | null);
    if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
    const legacySupersedeItem = parsed.data.projections.find((projection) => Boolean(projection.supersedeTargetId));
    if (legacySupersedeItem) {
      return c.json({ error: 'atomic_supersede_endpoint_required', projectionId: legacySupersedeItem.id }, 400);
    }
    projectionsInput = parsed.data.projections;
  }

  // Reject personal-scope replication from participants, AND reject ANY replication from
  // bare shared-host daemon tokens without turn authority, before any DB write.
  if (
    access.authority.kind === 'absent'
    && !await isHostCliControlEnabled(c.env.DB, serverRow.serverId, serverRow.userId, access.authority.kind)
    && await isSharedOrContributedServer(c.env.DB, serverRow.serverId)
  ) {
    return c.json({ error: 'forbidden', reason: 'shared_host_daemon_authority_required' }, 403);
  }
  if (
    access.authority.kind === 'participant'
    && projectionsInput.some((projection) => projection.namespace.scope === 'personal')
  ) {
    return c.json({ error: 'forbidden', reason: 'shared_participant_forbidden' }, 403);
  }

  const now = Date.now();
  const plugin = getLoadedEnterpriseServerPlugin();
  const verifiedActorUserId = access.authority.kind === 'participant'
    ? access.authority.actorUserId
    : serverRow.userId;
  let acceptedCount = 0;
  const acceptedProjections: Array<{ id: string; summary: string }> = [];
  const retiredIds: string[] = [];
  const atomicRetireInvalidations: Array<{
    memoryId: string;
    projectId: string;
    scope: string;
    enterpriseId: string | null;
    workspaceId: string | null;
    outboxEventId: string | null;
  }> = [];

  class AtomicSupersedeAbortError extends Error {
    constructor(
      readonly status: 403 | 404 | 409,
      readonly body: { error: string },
    ) {
      super(body.error);
    }
  }

  for (const projection of projectionsInput) {
    if (isMemoryNoiseSummary(projection.summary)) {
      if (mode === 'supersede') {
        return c.json({ error: 'invalid_supersede_summary', projectionId: projection.id }, 400);
      }
      continue;
    }
    const isPersonal = projection.namespace.scope === 'personal';
    if (isPersonal && projection.namespace.userId && projection.namespace.userId !== serverRow.userId) {
      return c.json({ error: 'namespace_user_mismatch', projectionId: projection.id }, 403);
    }

    let safeEnterpriseId: string | null = null;
    let safeWorkspaceId: string | null = null;
    let safeScope = projection.namespace.scope;
    let lockedEnrollmentId: string | null = null;
    const safeUserId: string | null = isPersonal ? serverRow.userId : verifiedActorUserId;

    if (!isPersonal) {
      if (projection.namespace.enterpriseId && serverRow.teamId && projection.namespace.enterpriseId !== serverRow.teamId) {
        return c.json({ error: 'namespace_enterprise_mismatch', projectionId: projection.id }, 403);
      }
      const resolvedNs = await resolveAuthoritativeSharedNamespace(c.env.DB, {
        serverRow,
        actorUserId: verifiedActorUserId,
        canonicalRepoId: projection.namespace.projectId,
        requestedEnterpriseId: projection.namespace.enterpriseId ?? null,
        requestedWorkspaceId: projection.namespace.workspaceId ?? null,
      });
      if (resolvedNs.refused) {
        return c.json({ error: 'forbidden', reason: 'shared_namespace_denied', projectionId: projection.id }, 403);
      }
      if (projection.namespace.enterpriseId && resolvedNs.enterpriseId && projection.namespace.enterpriseId !== resolvedNs.enterpriseId) {
        return c.json({ error: 'namespace_enterprise_mismatch', projectionId: projection.id }, 403);
      }
      if (projection.namespace.enterpriseId && !resolvedNs.enterpriseId) {
        return c.json({ error: 'namespace_enterprise_mismatch', projectionId: projection.id }, 403);
      }

      const authoritativeEnterpriseId = resolvedNs.enterpriseId;
      if (resolvedNs.pluginHandled && !authoritativeEnterpriseId) {
        return c.json({ error: 'forbidden', reason: 'shared_namespace_denied', projectionId: projection.id }, 403);
      }
      if (authoritativeEnterpriseId) {
        // Without enterprise plugin or bound server.teamId, an unbound daemon (teamId === null)
        // may write to an enterprise ONLY if the verified actor holds active team membership.
        if (!resolvedNs.pluginHandled && !serverRow.teamId) {
          const teamMember = await c.env.DB.queryOne<{ role: string }>(
            'SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2',
            [authoritativeEnterpriseId, verifiedActorUserId],
          );
          if (!teamMember) {
            return c.json({ error: 'forbidden', reason: 'shared_namespace_denied', projectionId: projection.id }, 403);
          }
        }

        const enrollmentLookup = await lookupExactSharedProjectEnrollment(c.env.DB, {
          enterpriseId: authoritativeEnterpriseId,
          canonicalRepoId: projection.namespace.projectId,
          requestedWorkspaceId: resolvedNs.workspaceId,
          requestedScope: resolvedNs.scope ?? projection.namespace.scope,
          allowSingleWorkspaceDiscovery: !resolvedNs.workspaceId && !projection.namespace.workspaceId,
        });
        const enrollment = enrollmentLookup.enrollment;
        if (resolvedNs.pluginHandled && (!enrollment || enrollment.status !== 'active')) {
          return c.json({ error: 'forbidden', reason: 'project_enrollment_inactive', projectionId: projection.id }, 403);
        }
        if (enrollmentLookup.hasAnyRepoEnrollment && (!enrollment || enrollment.status !== 'active')) {
          return c.json({ error: 'forbidden', reason: 'project_enrollment_inactive', projectionId: projection.id }, 403);
        }
        if (enrollmentLookup.scopeMismatch) {
          return c.json({ error: 'namespace_scope_mismatch', projectionId: projection.id }, 403);
        }
        if (resolvedNs.scope && enrollment && resolvedNs.scope !== enrollment.scope) {
          return c.json({ error: 'namespace_scope_mismatch', projectionId: projection.id }, 403);
        }
        const authoritativeScope = enrollment?.scope ?? resolvedNs.scope;
        if (authoritativeScope && projection.namespace.scope !== authoritativeScope) {
          return c.json({ error: 'namespace_scope_mismatch', projectionId: projection.id }, 403);
        }
        safeScope = authoritativeScope ?? projection.namespace.scope;
        safeEnterpriseId = enrollment?.enterprise_id ?? authoritativeEnterpriseId;
        safeWorkspaceId = enrollment ? enrollment.workspace_id : resolvedNs.workspaceId;
        lockedEnrollmentId = enrollment?.id ?? null;
        if (projection.namespace.workspaceId && safeWorkspaceId && projection.namespace.workspaceId !== safeWorkspaceId) {
          return c.json({ error: 'namespace_workspace_mismatch', projectionId: projection.id }, 403);
        }
        if (
          projection.namespace.workspaceId
          && !safeWorkspaceId
          && (resolvedNs.pluginHandled || projection.namespace.scope === 'workspace_shared')
        ) {
          return c.json({ error: 'namespace_workspace_mismatch', projectionId: projection.id }, 403);
        }
      } else {
        // OSS standalone shared-host participant mode (serverRow.teamId === null, no enterprise).
        if (projection.namespace.workspaceId || projection.namespace.scope === 'workspace_shared') {
          return c.json({ error: 'namespace_workspace_mismatch', projectionId: projection.id }, 403);
        }
        safeScope = resolvedNs.scope ?? projection.namespace.scope;
        safeEnterpriseId = null;
        safeWorkspaceId = null;
      }
    }

    let safeContent: unknown;
    let safeSourceEventIds: unknown;
    let contentWasSanitized = false;
    try {
      const contentResult = sanitizePostgresJson(projection.content);
      const sourceEventIdsResult = sanitizePostgresJson(projection.sourceEventIds);
      safeContent = isPersonal
        ? contentResult.value
        : sanitizeNonPersonalContentObject(contentResult.value);
      safeSourceEventIds = sourceEventIdsResult.value;
      contentWasSanitized = contentResult.changed || sourceEventIdsResult.changed;
    } catch (error) {
      if (error instanceof PostgresJsonSafetyError) {
        logger.warn({ projectionId: projection.id, reason: error.message }, 'Rejected unsafe processed projection JSON');
        return c.json({ error: error.message, projectionId: projection.id }, 400);
      }
      throw error;
    }
    const nulCleanedSummary = stripPostgresNulBytes(projection.summary);
    const redactedSummary = isPersonal ? nulCleanedSummary : sanitizeSharedText(nulCleanedSummary);
    const safeSummary = projection.class === 'recent_summary'
      ? truncateRecentSummary(redactedSummary, RECENT_SUMMARY_SERVER_MAX_CHARS)
      : redactedSummary;
    if (safeSummary !== projection.summary) contentWasSanitized = true;
    if (contentWasSanitized) {
      logger.warn({ projectionId: projection.id }, 'Sanitized processed projection payload');
    }
    const contentHash = computeProjectionContentHash({
      summary: safeSummary,
      content: safeContent,
    });
    // Lock ordering in one short tx: shared_context_projections FIRST, then shared_context_records.
    // The WHERE guard prevents cross-tenant/cross-author overwrite AND resurrecting retired rows.
    let outcome: 'accepted' | 'accepted_stale' | 'retired' | 'skipped' | 'forbidden' = 'skipped';
    let forbiddenError: string | null = null;
    let atomicRetireOutcome: RetireSharedContextProjectionOutcome | null = null;
    let atomicOutboxEventId: string | null = null;
    const runInTx = <T>(fn: (tx: typeof c.env.DB) => Promise<T>): Promise<T> =>
      typeof c.env.DB.transaction === 'function' ? c.env.DB.transaction(fn) : fn(c.env.DB);
    try {
      outcome = await runInTx(async (tx) => {
        if (!isPersonal && lockedEnrollmentId && safeEnterpriseId) {
          const lockCheckSql = 'SELECT id, enterprise_id, workspace_id, scope, status FROM shared_project_enrollments WHERE enterprise_id = $1 AND canonical_repo_id = $2 FOR SHARE';
          const enrRows = typeof tx.query === 'function'
            ? await tx.query<{ id: string; scope: string; status: string }>(lockCheckSql, [safeEnterpriseId, projection.namespace.projectId])
            : [];
          const matchedLocked = enrRows.find((r) => r.id === lockedEnrollmentId)
            ?? await tx.queryOne<{ id: string; scope: string; status: string }>(lockCheckSql, [safeEnterpriseId, projection.namespace.projectId]);
          if (!matchedLocked || matchedLocked.id !== lockedEnrollmentId || matchedLocked.status !== 'active' || matchedLocked.scope !== safeScope) {
            forbiddenError = 'project_enrollment_inactive';
            return 'forbidden';
          }
        }
        if (projection.supersedeTargetId) {
          await lockSharedProjectionsByIdsInOrder(tx, [projection.id, projection.supersedeTargetId]);
        }
        if (!isPersonal && plugin?.authorizeSharedMemoryMutation) {
          const decision = await plugin.authorizeSharedMemoryMutation(tx, {
            userId: serverRow.userId,
            actorUserId: verifiedActorUserId,
            action: 'write',
            scope: projection.namespace.scope,
            enterpriseId: safeEnterpriseId,
            workspaceId: safeWorkspaceId,
            projectId: projection.namespace.projectId,
            targetOwnerUserId: safeUserId,
            origin: projection.origin,
          });
          if (!decision.allowed) {
            forbiddenError = decision.error;
            return 'forbidden';
          }
        }
        const upsert = await tx.execute(
          `INSERT INTO shared_context_projections (
            id, server_id, scope, enterprise_id, workspace_id, user_id, project_id,
            projection_class, source_event_ids_json, summary, content_json,
            content_hash, origin, created_at, updated_at, replicated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12, $13, $14, $15, $16)
          ON CONFLICT (id) DO UPDATE SET
            scope = excluded.scope,
            enterprise_id = excluded.enterprise_id,
            workspace_id = excluded.workspace_id,
            user_id = excluded.user_id,
            project_id = excluded.project_id,
            projection_class = excluded.projection_class,
            source_event_ids_json = COALESCE(
              (
                WITH prior_elems AS (
                  SELECT val, ord::bigint AS seq
                  FROM jsonb_array_elements_text(
                    CASE
                      WHEN jsonb_typeof(shared_context_projections.source_event_ids_json) = 'array'
                        THEN shared_context_projections.source_event_ids_json
                      ELSE '[]'::jsonb
                    END
                  ) WITH ORDINALITY AS t(val, ord)
                  WHERE val <> ''
                ),
                prior_dedup AS (
                  SELECT val, MIN(seq) AS first_seq
                  FROM prior_elems
                  GROUP BY val
                ),
                prior_numbered AS (
                  SELECT val, ROW_NUMBER() OVER (ORDER BY first_seq ASC) AS p_idx
                  FROM prior_dedup
                ),
                incoming_elems AS (
                  SELECT val, ord::bigint AS seq
                  FROM jsonb_array_elements_text(
                    CASE
                      WHEN jsonb_typeof(excluded.source_event_ids_json) = 'array'
                        THEN excluded.source_event_ids_json
                      ELSE '[]'::jsonb
                    END
                  ) WITH ORDINALITY AS t(val, ord)
                  WHERE val <> ''
                ),
                incoming_dedup AS (
                  SELECT val, MIN(seq) AS first_seq
                  FROM incoming_elems
                  WHERE NOT EXISTS (SELECT 1 FROM prior_dedup p WHERE p.val = incoming_elems.val)
                  GROUP BY val
                ),
                head AS (
                  SELECT val, 0 AS grp, p_idx AS pos
                  FROM prior_numbered
                  WHERE p_idx <= 10
                ),
                tail_all AS (
                  SELECT val, 1 AS grp, p_idx AS pos
                  FROM prior_numbered
                  WHERE p_idx > 10
                  UNION ALL
                  SELECT val, 2 AS grp, first_seq AS pos
                  FROM incoming_dedup
                ),
                tail_kept AS (
                  SELECT val, grp, pos
                  FROM (
                    SELECT val, grp, pos,
                           ROW_NUMBER() OVER (ORDER BY grp DESC, pos DESC) AS rev_pos
                    FROM tail_all
                  ) sub
                  WHERE rev_pos <= GREATEST(0, 200 - (SELECT COUNT(*) FROM head))
                ),
                merged AS (
                  SELECT val, grp, pos FROM head
                  UNION ALL
                  SELECT val, grp, pos FROM tail_kept
                )
                SELECT jsonb_agg(val ORDER BY grp ASC, pos ASC)
                FROM merged
              ),
              '[]'::jsonb
            ),
            summary = excluded.summary,
            content_json = excluded.content_json,
            content_hash = excluded.content_hash,
            origin = excluded.origin,
            created_at = LEAST(shared_context_projections.created_at, excluded.created_at),
            updated_at = excluded.updated_at,
            replicated_at = excluded.replicated_at
          WHERE COALESCE(shared_context_projections.status, 'active') = 'active'
            AND excluded.updated_at >= shared_context_projections.updated_at
            AND (
              (excluded.scope = 'personal'
                AND shared_context_projections.scope = 'personal'
                AND shared_context_projections.user_id = excluded.user_id)
              OR
              (excluded.scope <> 'personal'
                AND shared_context_projections.scope = excluded.scope
                AND shared_context_projections.server_id = excluded.server_id
                AND shared_context_projections.user_id IS NOT DISTINCT FROM excluded.user_id
                AND shared_context_projections.enterprise_id IS NOT DISTINCT FROM excluded.enterprise_id
                AND shared_context_projections.workspace_id IS NOT DISTINCT FROM excluded.workspace_id
                AND shared_context_projections.project_id = excluded.project_id)
            )`,
          [
            projection.id,
            serverRow.serverId,
            safeScope,
            safeEnterpriseId,
            safeWorkspaceId,
            safeUserId,
            projection.namespace.projectId,
            projection.class,
            JSON.stringify(safeSourceEventIds),
            safeSummary,
            JSON.stringify(safeContent),
            contentHash,
            projection.origin,
            projection.createdAt,
            projection.updatedAt,
            now,
          ],
        );

        if (upsert.changes === 0) {
          const existing = await tx.queryOne<{
            server_id: string;
            scope: string;
            enterprise_id: string | null;
            workspace_id: string | null;
            user_id: string | null;
            project_id: string | null;
            status: string | null;
            updated_at: number | string | null;
          }>(
            `SELECT server_id, scope, enterprise_id, workspace_id, user_id, project_id, status, updated_at
             FROM shared_context_projections
             WHERE id = $1`,
            [projection.id],
          );
          if (
            existing
            && (existing.status === 'archived' || existing.status === 'deleted' || existing.status === 'superseded')
            && (existing.server_id === serverRow.serverId
              || (isPersonal && existing.scope === 'personal' && existing.user_id === serverRow.userId)
              || (!isPersonal && safeEnterpriseId && existing.enterprise_id === safeEnterpriseId))
          ) {
            return 'retired';
          }
          // Out-of-order/stale write for the same active row owned by this user (personal,
          // including a re-bound daemon) or by this server (non-personal): preserve the
          // newer server revision and acknowledge cleanly without overwriting
          // summary/content/updated_at or embeddings.
          const sameOwnerActive = Boolean(
            existing
            && (existing.status ?? 'active') === 'active'
            && existing.scope === safeScope
            && (isPersonal
              ? existing.user_id === serverRow.userId
              : existing.server_id === serverRow.serverId
                && existing.user_id === safeUserId
                && existing.enterprise_id === safeEnterpriseId
                && existing.workspace_id === safeWorkspaceId
                && existing.project_id === projection.namespace.projectId),
          );
          if (
            sameOwnerActive
            && existing?.updated_at !== null
            && existing?.updated_at !== undefined
            && Number(existing.updated_at) > Number(projection.updatedAt)
          ) {
            return 'accepted_stale';
          }
          if (
            !isPersonal
            && existing
            && (existing.status ?? 'active') === 'active'
            && (!safeEnterpriseId || existing.enterprise_id === safeEnterpriseId)
          ) {
            forbiddenError = 'cross_author_overwrite_forbidden';
            return 'forbidden';
          }
          return 'skipped';
        }

        if (projection.supersedeTargetId) {
          const retireOutcome = await retireSharedContextProjectionInTx(tx, {
            memoryId: projection.supersedeTargetId,
            action: 'supersede',
            supersededById: projection.id,
            allowIdempotentSupersedeRetry: true,
            reason: 'mcp_save_observation_replace',
            actorUserId: verifiedActorUserId,
            userId: serverRow.userId,
            isParticipantDaemon: access.authority.kind === 'participant',
          });
          if (!retireOutcome.ok) {
            throw new AtomicSupersedeAbortError(retireOutcome.status, retireOutcome.body);
          }
          atomicRetireOutcome = retireOutcome;
          atomicOutboxEventId = await recordSharedContextAclInvalidation(tx, {
            reason: 'memory_supersede',
            memoryId: projection.supersedeTargetId,
            projectId: retireOutcome.projectId,
            scope: retireOutcome.scope,
            enterpriseId: retireOutcome.enterpriseId,
            workspaceId: retireOutcome.workspaceId,
          }, [serverRow.userId, verifiedActorUserId]);
        }
        if (projection.class === 'durable_memory_candidate') {
          await tx.execute(
            `INSERT INTO shared_context_records (
              id, projection_id, server_id, scope, enterprise_id, workspace_id, user_id, project_id,
              record_class, summary, content_json, status, origin, created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, 'candidate', $12, $13, $14)
            ON CONFLICT (projection_id) DO UPDATE SET
              scope = excluded.scope,
              enterprise_id = excluded.enterprise_id,
              workspace_id = excluded.workspace_id,
              user_id = excluded.user_id,
              project_id = excluded.project_id,
              record_class = excluded.record_class,
              summary = excluded.summary,
              content_json = excluded.content_json,
              origin = excluded.origin,
              updated_at = excluded.updated_at
            WHERE shared_context_records.server_id = excluded.server_id
              AND shared_context_records.user_id IS NOT DISTINCT FROM excluded.user_id
              AND excluded.updated_at >= shared_context_records.updated_at`,
            [
              `record:${projection.id}`,
              projection.id,
              serverRow.serverId,
              safeScope,
              safeEnterpriseId,
              safeWorkspaceId,
              safeUserId,
              projection.namespace.projectId,
              projection.class,
              safeSummary,
              JSON.stringify(safeContent),
              projection.origin,
              projection.createdAt,
              projection.updatedAt,
            ],
          );
        }
        return 'accepted';
      });
    } catch (error) {
      if (error instanceof AtomicSupersedeAbortError) {
        return c.json({ ...error.body, projectionId: projection.id }, error.status);
      }
      logger.error({ projectionId: projection.id, error }, 'Processed projection replication failed');
      return c.json({ error: 'processed_replication_failed', projectionId: projection.id }, 503);
    }
    if (outcome === 'forbidden') {
      return c.json({ error: forbiddenError ?? 'forbidden', projectionId: projection.id }, 403);
    }
    if (outcome === 'retired') {
      retiredIds.push(projection.id);
      continue;
    }
    if (outcome === 'skipped') continue;
    if (outcome === 'accepted_stale') {
      acceptedCount += 1;
      // Pass empty summary so the embedding loop does not overwrite the newer
      // revision's embedding with stale text.
      acceptedProjections.push({ id: projection.id, summary: '' });
      continue;
    }
    if (atomicRetireOutcome && (atomicRetireOutcome as RetireSharedContextProjectionOutcome & { ok: true }).ok) {
      const okRetire = atomicRetireOutcome as Extract<RetireSharedContextProjectionOutcome, { ok: true }>;
      retiredIds.push(projection.supersedeTargetId!);
      atomicRetireInvalidations.push({
        memoryId: projection.supersedeTargetId!,
        projectId: okRetire.projectId,
        scope: okRetire.scope,
        enterpriseId: okRetire.enterpriseId,
        workspaceId: okRetire.workspaceId,
        outboxEventId: atomicOutboxEventId,
      });
    }
    acceptedCount += 1;
    acceptedProjections.push({ id: projection.id, summary: safeSummary });
  }

  for (const inv of atomicRetireInvalidations) {
    await broadcastSharedContextAclInvalidated(c.env.DB, {
      reason: 'memory_supersede',
      memoryId: inv.memoryId,
      projectId: inv.projectId,
      scope: inv.scope,
      enterpriseId: inv.enterpriseId,
      workspaceId: inv.workspaceId,
    }, [serverRow.userId, verifiedActorUserId], [], { preRecordedEventId: inv.outboxEventId });
  }

  // Fire-and-forget: generate and store embeddings for accepted active projections using sanitized summaries
  import('../util/embedding.js').then(({ storeProjectionEmbedding }) => {
    for (const projection of acceptedProjections) {
      if (projection.summary) {
        storeProjectionEmbedding(c.env.DB, projection.id, projection.summary).catch((error) => {
          logger.warn({ projectionId: projection.id, error }, 'Processed projection embedding persistence failed');
        });
      }
    }
  }).catch((error) => {
    logger.warn({ error }, 'Processed projection embedding module load failed');
  });

  return c.json({
    ok: true,
    replicatedAt: now,
    projectionCount: acceptedCount,
    acceptedIds: acceptedProjections.map((p) => p.id),
    retiredIds,
  });
}

serverRoutes.post('/:id/shared-context/processed', (c) =>
  executeSharedContextProjectionReplication(c, 'batch'),
);

serverRoutes.post('/:id/shared-context/supersede', (c) =>
  executeSharedContextProjectionReplication(c, 'supersede'),
);

serverRoutes.post('/:id/shared-context/owner-private', async (c) => {
  const authed = await authenticateDaemonServer(c, c.req.param('id') ?? null);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const denied = await checkDaemonSelfAccess(c, authed.auth, { blockSharedHost: true, denyParticipant: true });
  if (denied) return denied;
  const serverRow = authed.auth;
  const featureFlags = parseMemoryFeatureFlagValuesJson(
    await getUserPref(c.env.DB, serverRow.userId, MEMORY_FEATURE_CONFIG_PREF_KEY),
  );
  if (!isMemoryFeatureEnabled(c.env, MEMORY_FEATURES.userPrivateSync, featureFlags)) {
    return c.json(sameShapeMemoryLookupEnvelope(), 404);
  }

  const body = await c.req.json().catch(() => null);
  const parsed = ownerPrivateReplicationSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
  if (parsed.data.namespace.userId && parsed.data.namespace.userId !== serverRow.userId) {
    return c.json(sameShapeMemoryLookupEnvelope(), 404);
  }

  const now = Date.now();
  let acceptedCount = 0;
  for (const record of parsed.data.records) {
    const idempotencyKey = record.idempotencyKey
      ?? sha256Hex(`owner-private:v1:${serverRow.userId}:${record.kind}:${record.fingerprint}:${record.text}`);
    const recordId = record.id ?? sha256Hex(`owner-private-id:v1:${serverRow.userId}:${idempotencyKey}`);
    const createdAt = record.createdAt ?? now;
    const updatedAt = record.updatedAt ?? createdAt;
    await c.env.DB.execute(
      `INSERT INTO owner_private_memories (
        id, owner_user_id, scope, kind, origin, fingerprint, text, content_json,
        idempotency_key, source_server_id, created_at, updated_at, replicated_at
      ) VALUES ($1, $2, 'user_private', $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12)
      ON CONFLICT (owner_user_id, idempotency_key) DO UPDATE SET
        kind = excluded.kind,
        origin = excluded.origin,
        fingerprint = excluded.fingerprint,
        text = excluded.text,
        content_json = excluded.content_json,
        source_server_id = excluded.source_server_id,
        updated_at = excluded.updated_at,
        replicated_at = excluded.replicated_at`,
      [
        recordId,
        serverRow.userId,
        record.kind,
        record.origin,
        record.fingerprint,
        record.text,
        JSON.stringify(record.content),
        idempotencyKey,
        serverRow.serverId,
        createdAt,
        updatedAt,
        now,
      ],
    );
    acceptedCount += 1;
  }

  return c.json({ ok: true, replicatedAt: now, memoryCount: acceptedCount });
});

serverRoutes.post('/:id/shared-context/owner-private/search', async (c) => {
  const authed = await authenticateDaemonServer(c, c.req.param('id') ?? null);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  // Reject explicit invalid/participant authority headers immediately; defer the DB-backed
  // shared-host check until after the empty-query fast path so blank searches never hit PostgreSQL.
  const immediateDenied = await checkDaemonSelfAccess(c, authed.auth, { denyParticipant: true });
  if (immediateDenied) return immediateDenied;
  const serverRow = authed.auth;
  const body = await c.req.json().catch(() => null);
  // Empty searches are intentionally a no-op (and must not consult feature
  // flags or PostgreSQL). Treat an omitted/null query as empty before schema
  // validation, while retaining 400s for other malformed query values.
  const normalizedBody = body && typeof body === 'object' && !Array.isArray(body)
    ? { ...(body as Record<string, unknown>), query: (body as Record<string, unknown>).query ?? '' }
    : body;
  const parsed = ownerPrivateSearchSchema.safeParse(normalizedBody);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
  const query = parsed.data.query?.trim() ?? '';
  if (!query) return c.json(sameShapeSearchEnvelope());
  const sharedHostDenied = await checkDaemonSelfAccess(c, authed.auth, { blockSharedHost: true, denyParticipant: true });
  if (sharedHostDenied) return sharedHostDenied;

  const featureFlags = parseMemoryFeatureFlagValuesJson(
    await getUserPref(c.env.DB, serverRow.userId, MEMORY_FEATURE_CONFIG_PREF_KEY),
  );
  if (!isMemoryFeatureEnabled(c.env, MEMORY_FEATURES.userPrivateSync, featureFlags)) {
    return c.json(sameShapeSearchEnvelope());
  }

  const requestScope = isSearchRequestScope(parsed.data.scope) ? parsed.data.scope : 'owner_private';
  const scopes = expandSearchRequestScope(requestScope, { includeOwnerPrivate: true });
  if (!scopes.includes('user_private')) return c.json(sameShapeSearchEnvelope());
  const limit = clampIntLimit(parsed.data.limit, 20, 1, 100);
  const rows = await c.env.DB.query<{
    id: string;
    kind: string;
    origin: (typeof MEMORY_ORIGINS)[number];
    text: string;
    updated_at: number;
  }>(
    `SELECT id, kind, origin, text, updated_at
     FROM owner_private_memories
     WHERE owner_user_id = $1
       ${query ? 'AND text ILIKE $2' : ''}
     ORDER BY updated_at DESC
     LIMIT $${query ? 3 : 2}`,
    [serverRow.userId, ...(query ? [`%${query}%`] : []), limit],
  );
  return c.json({
    results: rows.map((row) => ({
      id: row.id,
      scope: 'user_private' as const,
      kind: row.kind,
      origin: row.origin,
      preview: row.text.slice(0, 240),
      updatedAt: row.updated_at,
    })),
    nextCursor: null,
  });
});

serverRoutes.delete('/:id/shared-context/personal-memory/:memoryId', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';
  const memoryId = c.req.param('memoryId');
  if (!memoryId) return c.json({ error: 'missing_memory_id' }, 400);
  const server = await getServerById(c.env.DB, serverId);
  if (!server || server.user_id !== userId) return c.json({ error: 'not_found' }, 404);
  const deleted = await deletePersonalMemoryProjection(c.env.DB, userId, memoryId);
  if (!deleted) return c.json({ error: 'not_found' }, 404);
  return c.json({ ok: true, id: memoryId });
});

serverRoutes.get('/:id/shared-context/personal-memory', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id') ?? '';
  const server = await getServerById(c.env.DB, serverId);
  if (!server || server.user_id !== userId) return c.json({ error: 'not_found' }, 404);
  const runtimeConfig = normalizeSharedContextRuntimeConfig(await getServerSharedContextRuntimeConfig(c.env.DB, serverId));
  const projectId = c.req.query('projectId')?.trim();
  const projectionClass = c.req.query('projectionClass') === 'recent_summary' || c.req.query('projectionClass') === 'durable_memory_candidate'
    ? c.req.query('projectionClass') as 'recent_summary' | 'durable_memory_candidate'
    : undefined;
  const query = c.req.query('query')?.trim();
  const limit = clampIntLimit(c.req.query('limit'), 20, 1, 100);

  if (query) {
    const semanticView = await searchSemanticMemoryView({
      db: c.env.DB,
      userId,
      scope: 'personal',
      query,
      projectId: projectId || undefined,
      projectionClass,
      limit,
      scoringWeights: runtimeConfig.memoryScoringWeights,
    });
    if (semanticView) return c.json(semanticView);
  }

  if (!query) {
    const stats = await c.env.DB.queryOne<MemoryStatsRow>(
      `SELECT COUNT(*)::int AS total_records,
              COUNT(*) FILTER (WHERE projection_class = 'recent_summary')::int AS recent_summary_count,
              COUNT(*) FILTER (WHERE projection_class = 'durable_memory_candidate')::int AS durable_candidate_count,
              COUNT(DISTINCT project_id)::int AS project_count
       FROM shared_context_projections
       WHERE user_id = $1
         AND scope = 'personal'
         ${projectId ? 'AND project_id = $2' : ''}
         ${projectionClass ? `AND projection_class = $${projectId ? 3 : 2}` : ''}`,
      [userId, ...(projectId ? [projectId] : []), ...(projectionClass ? [projectionClass] : [])],
    );
    const rows = await c.env.DB.query<MemoryRecordRow>(
      `SELECT id, scope, project_id, projection_class, source_event_ids_json, summary, updated_at, hit_count, last_used_at, status
       FROM shared_context_projections
       WHERE user_id = $1
         AND scope = 'personal'
         ${projectId ? 'AND project_id = $2' : ''}
         ${projectionClass ? `AND projection_class = $${projectId ? 3 : 2}` : ''}
       ORDER BY updated_at DESC
       LIMIT $${projectId ? (projectionClass ? 4 : 3) : (projectionClass ? 3 : 2)}`,
      [userId, ...(projectId ? [projectId] : []), ...(projectionClass ? [projectionClass] : []), limit],
    );
    const projectRows = await c.env.DB.query<MemoryProjectStatsRow>(
      `SELECT project_id,
              COUNT(*)::int AS total_records,
              COUNT(*) FILTER (WHERE projection_class = 'recent_summary')::int AS recent_summary_count,
              COUNT(*) FILTER (WHERE projection_class = 'durable_memory_candidate')::int AS durable_candidate_count,
              MAX(updated_at) AS updated_at
       FROM shared_context_projections
       WHERE user_id = $1
         AND scope = 'personal'
         ${projectId ? 'AND project_id = $2' : ''}
         ${projectionClass ? `AND projection_class = $${projectId ? 3 : 2}` : ''}
       GROUP BY project_id
       ORDER BY MAX(updated_at) DESC
       LIMIT 200`,
      [userId, ...(projectId ? [projectId] : []), ...(projectionClass ? [projectionClass] : [])],
    );
    return c.json({
      stats: buildMemoryStatsView(stats, stats?.total_records ?? 0),
      records: mapMemoryRecordRows(rows.filter((row) => !isMemoryNoiseSummary(row.summary))),
      projects: mapMemoryProjectRows(projectRows),
    });
  }

  const rows = await c.env.DB.query<{
    id: string;
    scope: 'personal';
    project_id: string;
    projection_class: 'recent_summary' | 'durable_memory_candidate';
    source_event_ids_json: string | string[];
    summary: string;
    content_json: string | Record<string, unknown> | null;
    updated_at: number;
    hit_count?: number | null;
    last_used_at?: number | null;
    status?: 'active' | 'archived' | null;
  }>(
    `SELECT id, scope, project_id, projection_class, source_event_ids_json, summary, content_json, updated_at, hit_count, last_used_at, status
     FROM shared_context_projections
     WHERE user_id = $1
       AND scope = 'personal'
       ${projectId ? 'AND project_id = $2' : ''}
       ${projectionClass ? `AND projection_class = $${projectId ? 3 : 2}` : ''}
     ORDER BY updated_at DESC`,
    [userId, ...(projectId ? [projectId] : []), ...(projectionClass ? [projectionClass] : [])],
  );
  return c.json(buildRemoteMemoryResponse(rows, query, limit));
});

serverRoutes.post('/:id/shared-context/authored-bindings', async (c) => {
  const authed = await authenticateDaemonServer(c, c.req.param('id') ?? null);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const denied = await checkDaemonSelfAccess(c, authed.auth);
  if (denied) return denied;
  const serverRow = authed.auth;

  // Cross-tenant security: use serverRow.teamId as authoritative enterprise binding
  const enterpriseId = serverRow.teamId;
  if (!enterpriseId) return c.json({ bindings: [] });

  const body = await c.req.json().catch(() => null);
  const parsed = authoredContextQuerySchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const { namespace, language, filePath } = parsed.data;

  type BindingRow = {
    binding_id: string;
    version_id: string;
    binding_mode: RuntimeAuthoredContextBinding['mode'];
    workspace_id: string | null;
    enrollment_id: string | null;
    applicability_repo_id: string | null;
    applicability_language: string | null;
    applicability_path_pattern: string | null;
    content_md: string;
  };

  const rows = await c.env.DB.query<BindingRow>(
    `SELECT
        b.id AS binding_id,
        v.id AS version_id,
        b.binding_mode,
        b.workspace_id,
        b.enrollment_id,
        b.applicability_repo_id,
        b.applicability_language,
        b.applicability_path_pattern,
        v.content_md
      FROM shared_context_document_bindings b
      JOIN shared_context_document_versions v ON v.id = b.version_id
      JOIN shared_context_documents d
        ON d.id = v.document_id
       AND d.id = b.document_id
       AND d.enterprise_id = b.enterprise_id
      WHERE b.enterprise_id = $1
        AND b.status = 'active'
        AND v.status = 'active'
        AND (b.workspace_id IS NULL OR b.workspace_id = $2)
        AND (
          b.enrollment_id IS NULL
          OR EXISTS (
            SELECT 1
            FROM shared_project_enrollments e
            WHERE e.id = b.enrollment_id
              AND e.enterprise_id = b.enterprise_id
              AND e.canonical_repo_id = $3
              AND e.status = 'active'
          )
        )`,
    [enterpriseId, namespace.workspaceId ?? null, namespace.projectId],
  );

  const featureFlags = parseMemoryFeatureFlagValuesJson(
    await getUserPref(c.env.DB, serverRow.userId, MEMORY_FEATURE_CONFIG_PREF_KEY),
  );
  const orgAuthoredEnabled = isMemoryFeatureEnabled(c.env, MEMORY_FEATURES.orgSharedAuthoredStandards, featureFlags);
  const bindings: RuntimeAuthoredContextBinding[] = rows
    .map((row) => ({
      bindingId: row.binding_id,
      documentVersionId: row.version_id,
      mode: row.binding_mode,
      scope: authoredContextScopeForBinding({
        workspaceId: row.workspace_id,
        enrollmentId: row.enrollment_id,
      }),
      repository: row.applicability_repo_id ?? undefined,
      language: row.applicability_language ?? undefined,
      pathPattern: row.applicability_path_pattern ?? undefined,
      content: row.content_md,
      active: true,
    }))
    .filter((binding) => binding.scope !== 'org_shared' || orgAuthoredEnabled)
    .filter((binding) => !binding.repository || binding.repository === namespace.projectId)
    .filter((binding) => !binding.language || binding.language === language)
    .filter((binding) => !binding.pathPattern || (!!filePath && matchesAuthoredContextPathPattern(binding.pathPattern, filePath)))
    .sort(compareRuntimeAuthoredContextBindings);

  return c.json({ bindings });
});

serverRoutes.post('/:id/shared-context/resolve-namespace', async (c) => {
  const authed = await authenticateDaemonServer(c, c.req.param('id') ?? null);
  if (!authed.ok) return daemonAuthFailure(c, authed);
  const access = await resolveDaemonSelfAccess(c, authed.auth);
  if (!access.ok) return access.response;
  const serverRow = authed.auth;

  const body = await c.req.json().catch(() => null);
  const parsed = namespaceResolutionSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const canonicalRepoId = parsed.data.canonicalRepoId.trim();
  const actorUserId = access.authority.kind === 'participant' ? access.authority.actorUserId : serverRow.userId;
  const resolvedNs = await resolveAuthoritativeSharedNamespace(c.env.DB, {
    serverRow,
    actorUserId,
    canonicalRepoId,
    requestedWorkspaceId: parsed.data.workspaceId ?? null,
  });
  const enterpriseId = resolvedNs.refused ? null : resolvedNs.enterpriseId;
  // Never expose owner personal projection existence/freshness to a participant or bare shared-host daemon.
  const personalLookupUserId = access.authority.kind === 'participant'
    ? access.authority.actorUserId
    : (
        access.authority.kind === 'absent'
        && !await isHostCliControlEnabled(c.env.DB, serverRow.serverId, serverRow.userId, access.authority.kind)
        && await isSharedOrContributedServer(c.env.DB, serverRow.serverId)
          ? null
          : serverRow.userId
      );
  const personalRemoteProjection = personalLookupUserId
    ? await c.env.DB.queryOne<{ id: string; updated_at: number }>(
      "SELECT id, updated_at FROM shared_context_projections WHERE scope = 'personal' AND user_id = $1 AND project_id = $2 ORDER BY updated_at DESC LIMIT 1",
      [personalLookupUserId, canonicalRepoId],
    )
    : null;
  const personalRemoteFreshness = classifyTimestampFreshness(
    personalRemoteProjection?.updated_at,
    Date.now(),
    getRemoteProcessedFreshMs(),
  );
  if (!enterpriseId) {
    const result: SharedContextNamespaceResolution = {
      namespace: null,
      canonicalRepoId,
      visibilityState: 'unenrolled',
      remoteProcessedFreshness: personalRemoteFreshness,
      retryExhausted: true,
      atomicSupersedeSupported: true,
      diagnostics: [
        resolvedNs.refused ? 'shared-namespace-refused' : 'server-no-enterprise',
        `remote-processed:${personalRemoteFreshness}`,
        'remote-source:personal',
      ],
    };
    return c.json(result);
  }

  const { enrollment } = await lookupExactSharedProjectEnrollment(c.env.DB, {
    enterpriseId,
    canonicalRepoId,
    requestedWorkspaceId: resolvedNs.workspaceId,
    requestedScope: resolvedNs.scope ?? null,
    allowSingleWorkspaceDiscovery: !resolvedNs.workspaceId,
  });
  const remoteProjection = await c.env.DB.queryOne<{ id: string; updated_at: number }>(
    'SELECT id, updated_at FROM shared_context_projections WHERE enterprise_id = $1 AND project_id = $2 ORDER BY updated_at DESC LIMIT 1',
    [enterpriseId, canonicalRepoId],
  );
  const remoteProcessedFreshness = classifyTimestampFreshness(
    remoteProjection?.updated_at,
    Date.now(),
    getRemoteProcessedFreshMs(),
  );
  const policy = enrollment
    ? await c.env.DB.queryOne<{
      allow_degraded_provider_support: boolean;
      allow_local_fallback: boolean;
      require_full_provider_support: boolean;
    }>(
      'SELECT allow_degraded_provider_support, allow_local_fallback, require_full_provider_support FROM shared_scope_policy_overrides WHERE enrollment_id = $1',
      [enrollment.id],
    )
    : null;

  const isActive = enrollment?.status === 'active';
  const effectiveRemoteFreshness = isActive ? remoteProcessedFreshness : personalRemoteFreshness;
  const result: SharedContextNamespaceResolution = {
    namespace: isActive ? {
      scope: enrollment.scope,
      projectId: canonicalRepoId,
      enterpriseId: enrollment.enterprise_id,
      ...(enrollment.workspace_id ? { workspaceId: enrollment.workspace_id } : {}),
    } : null,
    canonicalRepoId,
    visibilityState: enrollment?.status ?? 'unenrolled',
    remoteProcessedFreshness: effectiveRemoteFreshness,
    // Return false when enrollment is active but remote is missing/stale (enables retry)
    // Return true when enrollment is inactive (no point retrying)
    retryExhausted: !isActive,
    atomicSupersedeSupported: true,
    ...(policy ? {
      sharedPolicyOverride: {
        allowDegradedProvider: !!policy.allow_degraded_provider_support,
        allowLocalProcessedFallback: !!policy.allow_local_fallback,
        requireFullProviderSupport: !!policy.require_full_provider_support,
      },
    } : {}),
    diagnostics: [
      `visibility:${enrollment?.status ?? 'unenrolled'}`,
      `remote-processed:${effectiveRemoteFreshness}`,
      `remote-source:${isActive ? 'shared' : 'personal'}`,
    ],
  };
  return c.json(result);
});
