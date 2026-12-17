import type { Database } from '../db/client.js';
import { randomHex } from '../security/crypto.js';
import logger from './logger.js';
import {
  extractAuditRequestMetadata,
  type AuditRequestContext,
} from './audit-request-metadata.js';
import {
  SUPERVISION_MODE,
  type SupervisorDefaultConfig,
  type SupervisorDefaultsEffectiveScope,
} from '../../../shared/supervision-config.js';
import {
  supervisionExecutionConfigRole,
  type SupervisionExecutionConfig,
  type SupervisionExecutionPoolRole,
} from '../../../shared/supervision-execution-pool.js';
import type {
  SupervisionAuditAction,
  SupervisionAuditActorKind,
  SupervisionDefaultsAuditSource,
} from '../../../shared/supervision-audit.js';

const MAX_POOL_ENTRIES_IN_AUDIT = 32;
const MAX_FIELD_STR_LEN = 128;

export interface SupervisionAuditPoolEntrySummary {
  agentType: string;
  model: string;
  role: SupervisionExecutionPoolRole;
  enabled: boolean;
  priority: number;
}

export interface SupervisionDefaultsAuditSummary {
  mode: string | null;
  pairEngine: string | null;
  pairMaxConcurrency: number | null;
  autoPairingEnabled: boolean;
  auditByDefault: boolean;
  backend: string;
  model: string;
  preset: string | null;
  backupBackend: string | null;
  backupModel: string | null;
  backupPreset: string | null;
  executionPoolsState: string;
  primaryPoolMaxConcurrency: number;
  economyPoolMaxConcurrency: number;
  primaryPool: SupervisionAuditPoolEntrySummary[];
  economyPool: SupervisionAuditPoolEntrySummary[];
  primaryPoolCount: number;
  economyPoolCount: number;
  customInstructionsLength: number;
}

export interface SupervisionDefaultsAuditDiff {
  before: SupervisionDefaultsAuditSummary | null;
  after: SupervisionDefaultsAuditSummary | null;
  changedFields: string[];
}

function truncateSafe(value: string | undefined | null, maxLen = MAX_FIELD_STR_LEN): string {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function summarizePoolEntries(configs: readonly SupervisionExecutionConfig[]): SupervisionAuditPoolEntrySummary[] {
  return configs.slice(0, MAX_POOL_ENTRIES_IN_AUDIT).map((entry, idx) => ({
    agentType: truncateSafe(entry.agentType, 64),
    model: truncateSafe(entry.model, MAX_FIELD_STR_LEN),
    role: supervisionExecutionConfigRole(entry),
    enabled: true,
    priority: idx,
  }));
}

/**
 * Produce a compact, credential-free audit summary of a supervision defaults config.
 */
export function summarizeSupervisionDefaultsForAudit(
  config: SupervisorDefaultConfig | null | undefined,
): SupervisionDefaultsAuditSummary | null {
  if (!config) return null;
  const autoPairingEnabled = config.pairEngine === 'pairs'
    || (config.pairEngine === undefined
      && (config.mode === SUPERVISION_MODE.SUPERVISED || config.mode === SUPERVISION_MODE.SUPERVISED_AUDIT));
  const auditByDefault = config.mode === SUPERVISION_MODE.SUPERVISED_AUDIT;
  const primaryConfigs = config.executionPools?.primaryDevelopmentPool?.configs ?? [];
  const economyConfigs = config.executionPools?.economyTaskPool?.configs ?? [];
  return {
    mode: config.mode ?? null,
    pairEngine: config.pairEngine ?? null,
    pairMaxConcurrency: typeof config.pairMaxConcurrency === 'number' ? config.pairMaxConcurrency : null,
    autoPairingEnabled,
    auditByDefault,
    backend: truncateSafe(config.backend, 64),
    model: truncateSafe(config.model, MAX_FIELD_STR_LEN),
    preset: config.preset ? truncateSafe(config.preset, MAX_FIELD_STR_LEN) : null,
    backupBackend: config.backupBackend ? truncateSafe(config.backupBackend, 64) : null,
    backupModel: config.backupModel ? truncateSafe(config.backupModel, MAX_FIELD_STR_LEN) : null,
    backupPreset: config.backupPreset ? truncateSafe(config.backupPreset, MAX_FIELD_STR_LEN) : null,
    executionPoolsState: config.executionPools?.state ?? 'legacy_unconfigured',
    primaryPoolMaxConcurrency: config.executionPools?.primaryDevelopmentPool?.controls?.maxConcurrency ?? 0,
    economyPoolMaxConcurrency: config.executionPools?.economyTaskPool?.controls?.maxConcurrency ?? 0,
    primaryPool: summarizePoolEntries(primaryConfigs),
    economyPool: summarizePoolEntries(economyConfigs),
    primaryPoolCount: primaryConfigs.length,
    economyPoolCount: economyConfigs.length,
    customInstructionsLength: config.customInstructions?.length ?? 0,
  };
}

/**
 * Compute top-level changed field names and compact before/after snapshots.
 */
export function diffSupervisionDefaultsForAudit(
  before: SupervisorDefaultConfig | null | undefined,
  after: SupervisorDefaultConfig | null | undefined,
): SupervisionDefaultsAuditDiff {
  const beforeSummary = summarizeSupervisionDefaultsForAudit(before);
  const afterSummary = summarizeSupervisionDefaultsForAudit(after);
  const keys = Object.keys(afterSummary ?? beforeSummary ?? {}) as Array<keyof SupervisionDefaultsAuditSummary>;
  const changedFields: string[] = [];
  for (const key of keys) {
    const prevVal = beforeSummary ? beforeSummary[key] : undefined;
    const nextVal = afterSummary ? afterSummary[key] : undefined;
    if (JSON.stringify(prevVal) !== JSON.stringify(nextVal)) {
      changedFields.push(key);
    }
  }
  return {
    before: beforeSummary,
    after: afterSummary,
    changedFields,
  };
}

export interface RecordSupervisionDefaultsAuditParams {
  userId: string;
  serverId?: string | null;
  action: SupervisionAuditAction;
  scope: SupervisorDefaultsEffectiveScope;
  revision?: number;
  actorKind: SupervisionAuditActorKind;
  actorUserId?: string;
  route: string;
  before?: SupervisorDefaultConfig | null;
  after?: SupervisorDefaultConfig | null;
  deviceOverrideEnabledBefore?: boolean;
  deviceOverrideEnabledAfter?: boolean;
  sourceServerId?: string;
  auditSource?: SupervisionDefaultsAuditSource;
  triggerContext?: {
    sessionName?: string;
    agentType?: string;
    requestedModel?: string;
  };
}

/**
 * Persist an `audit_log` row and emit a structured `logger.info` entry for any
 * supervision defaults / execution pool mutation. Fail-open: audit persistence
 * failures are logged and never break the main config mutation response.
 */
export async function recordSupervisionDefaultsAudit(
  db: Database,
  c: AuditRequestContext,
  params: RecordSupervisionDefaultsAuditParams,
): Promise<void> {
  const meta = extractAuditRequestMetadata(c);
  const diff = diffSupervisionDefaultsForAudit(params.before, params.after);
  const changedFields = [...diff.changedFields];
  if (
    params.deviceOverrideEnabledBefore !== undefined
    && params.deviceOverrideEnabledAfter !== undefined
    && params.deviceOverrideEnabledBefore !== params.deviceOverrideEnabledAfter
    && !changedFields.includes('deviceOverrideEnabled')
  ) {
    changedFields.push('deviceOverrideEnabled');
  }

  const source: Record<string, unknown> = {
    route: params.route,
    ...(params.sourceServerId ? { sourceServerId: params.sourceServerId } : {}),
    ...(params.auditSource ? { ...params.auditSource } : {}),
    ...(params.triggerContext ? {
      ...(params.triggerContext.sessionName ? { sessionName: truncateSafe(params.triggerContext.sessionName) } : {}),
      ...(params.triggerContext.agentType ? { agentType: truncateSafe(params.triggerContext.agentType, 64) } : {}),
      ...(params.triggerContext.requestedModel ? { requestedModel: truncateSafe(params.triggerContext.requestedModel) } : {}),
    } : {}),
  };

  const details: Record<string, unknown> = {
    scope: params.scope,
    ...(params.revision !== undefined ? { revision: params.revision } : {}),
    actorKind: params.actorKind,
    ...(params.actorUserId ? { actorUserId: params.actorUserId } : {}),
    ...(params.deviceOverrideEnabledBefore !== undefined ? { deviceOverrideEnabledBefore: params.deviceOverrideEnabledBefore } : {}),
    ...(params.deviceOverrideEnabledAfter !== undefined ? { deviceOverrideEnabledAfter: params.deviceOverrideEnabledAfter } : {}),
    changedFields,
    before: diff.before,
    after: diff.after,
    source,
    ...(meta.userAgent ? { userAgent: meta.userAgent } : {}),
  };

  logger.info({
    action: params.action,
    userId: params.userId,
    serverId: params.serverId ?? null,
    scope: params.scope,
    revision: params.revision,
    actorKind: params.actorKind,
    ...(params.actorUserId ? { actorUserId: params.actorUserId } : {}),
    ip: meta.ip,
    platform: meta.platform,
    changedFields,
    source,
  }, 'Supervision defaults updated');

  try {
    await db.execute(
      'INSERT INTO audit_log (id, user_id, server_id, action, details, ip, platform, app_version, bundle_version, outcome_code, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
      [
        randomHex(16),
        params.userId,
        params.serverId ?? null,
        params.action,
        JSON.stringify(details),
        meta.ip,
        meta.platform,
        meta.appVersion,
        meta.bundleVersion,
        'success',
        Date.now(),
      ],
    );
  } catch (err) {
    logger.error({ action: params.action, userId: params.userId, serverId: params.serverId ?? null, err }, 'Supervision defaults audit log write failed');
  }
}
