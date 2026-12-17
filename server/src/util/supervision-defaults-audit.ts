import { createHash } from 'node:crypto';
import type { Database } from '../db/client.js';
import { randomHex } from '../security/crypto.js';
import logger from './logger.js';
import {
  extractAuditRequestMetadata,
  type AuditRequestContext,
} from './audit-request-metadata.js';
import {
  SUPERVISION_MODE,
  type SupervisionAccountDefaultsFailureReason,
  type SupervisorDefaultConfig,
  type SupervisorDefaultsEffectiveScope,
  type SupervisorDefaultsWritableScope,
} from '../../../shared/supervision-config.js';
import {
  supervisionExecutionConfigRole,
  type SupervisionExecutionConfig,
  type SupervisionExecutionPoolControls,
  type SupervisionExecutionPoolRole,
} from '../../../shared/supervision-execution-pool.js';
import type {
  SupervisionAuditAction,
  SupervisionAuditActorKind,
  SupervisionDefaultsAuditSource,
} from '../../../shared/supervision-audit.js';

export const MAX_POOL_ENTRIES_IN_AUDIT = 32;
const MAX_FIELD_STR_LEN = 128;

export interface SupervisionAuditPoolEntrySummary {
  agentType: string;
  providerFamily: string;
  runtimeType: 'process' | 'transport';
  model: string;
  ccPresetId?: string;
  role: SupervisionExecutionPoolRole;
  enabled: boolean;
  priority: number;
}

export interface SupervisionAuditPoolControlsSummary {
  maxConcurrency: number;
  maxSpawned: number;
  leaseMs: number;
  changeBudget: number;
  auditHeadroomPerProviderFamily: number;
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
  timeoutMs: number | null;
  promptVersion: string | null;
  maxAutoContinueStreak: number | null;
  maxAutoContinueTotal: number | null;
  executionPoolsState: string;
  primaryPoolMaxConcurrency: number;
  economyPoolMaxConcurrency: number;
  primaryPoolControls: SupervisionAuditPoolControlsSummary;
  economyPoolControls: SupervisionAuditPoolControlsSummary;
  primaryPool: SupervisionAuditPoolEntrySummary[];
  economyPool: SupervisionAuditPoolEntrySummary[];
  primaryPoolCount: number;
  economyPoolCount: number;
  primaryPoolOmittedCount: number;
  economyPoolOmittedCount: number;
  customInstructionsLength: number;
}

export interface SupervisionDefaultsAuditDiff {
  before: SupervisionDefaultsAuditSummary | null;
  after: SupervisionDefaultsAuditSummary | null;
  changedFields: string[];
  omittedPoolChanges?: Array<'primaryPool' | 'economyPool'>;
}

function cleanAuditString(value: string | undefined | null): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

function truncateSafe(value: string | undefined | null, maxLen = MAX_FIELD_STR_LEN): string {
  const cleaned = cleanAuditString(value);
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function projectPoolEntry(
  entry: SupervisionExecutionConfig,
  idx: number,
  bounded: boolean,
): SupervisionAuditPoolEntrySummary {
  const ccPresetId = bounded
    ? (entry.ccPresetId ? truncateSafe(entry.ccPresetId, MAX_FIELD_STR_LEN) : '')
    : (entry.ccPresetId ? cleanAuditString(entry.ccPresetId) : '');
  return {
    agentType: bounded ? truncateSafe(entry.agentType, 64) : cleanAuditString(entry.agentType),
    providerFamily: bounded ? truncateSafe(entry.providerFamily, 64) : cleanAuditString(entry.providerFamily),
    runtimeType: entry.runtimeType,
    model: bounded ? truncateSafe(entry.model, MAX_FIELD_STR_LEN) : cleanAuditString(entry.model),
    ...(ccPresetId ? { ccPresetId } : {}),
    role: supervisionExecutionConfigRole(entry),
    enabled: true,
    priority: idx,
  };
}

function summarizePoolControls(
  controls: Partial<SupervisionExecutionPoolControls> | undefined,
): SupervisionAuditPoolControlsSummary {
  return {
    maxConcurrency: typeof controls?.maxConcurrency === 'number' ? controls.maxConcurrency : 0,
    maxSpawned: typeof controls?.maxSpawned === 'number' ? controls.maxSpawned : 0,
    leaseMs: typeof controls?.leaseMs === 'number' ? controls.leaseMs : 0,
    changeBudget: typeof controls?.changeBudget === 'number' ? controls.changeBudget : 0,
    auditHeadroomPerProviderFamily: typeof controls?.auditHeadroomPerProviderFamily === 'number'
      ? controls.auditHeadroomPerProviderFamily
      : 0,
  };
}

function buildCoreSummary(
  config: SupervisorDefaultConfig,
  bounded: boolean,
): SupervisionDefaultsAuditSummary {
  const autoPairingEnabled = config.pairEngine === 'pairs'
    || (config.pairEngine === undefined
      && (config.mode === SUPERVISION_MODE.SUPERVISED || config.mode === SUPERVISION_MODE.SUPERVISED_AUDIT));
  const auditByDefault = config.mode === SUPERVISION_MODE.SUPERVISED_AUDIT;
  const primaryConfigs = config.executionPools?.primaryDevelopmentPool?.configs ?? [];
  const economyConfigs = config.executionPools?.economyTaskPool?.configs ?? [];
  const fullPrimaryPool = primaryConfigs.map((entry, idx) => projectPoolEntry(entry, idx, bounded));
  const fullEconomyPool = economyConfigs.map((entry, idx) => projectPoolEntry(entry, idx, bounded));
  const primaryPoolControls = summarizePoolControls(config.executionPools?.primaryDevelopmentPool?.controls);
  const economyPoolControls = summarizePoolControls(config.executionPools?.economyTaskPool?.controls);
  const clean = (val: string | undefined | null, maxLen: number): string => (
    bounded ? truncateSafe(val, maxLen) : cleanAuditString(val)
  );
  return {
    mode: config.mode ?? null,
    pairEngine: config.pairEngine ?? null,
    pairMaxConcurrency: typeof config.pairMaxConcurrency === 'number' ? config.pairMaxConcurrency : null,
    autoPairingEnabled,
    auditByDefault,
    backend: clean(config.backend, 64),
    model: clean(config.model, MAX_FIELD_STR_LEN),
    preset: config.preset ? clean(config.preset, MAX_FIELD_STR_LEN) : null,
    backupBackend: config.backupBackend ? clean(config.backupBackend, 64) : null,
    backupModel: config.backupModel ? clean(config.backupModel, MAX_FIELD_STR_LEN) : null,
    backupPreset: config.backupPreset ? clean(config.backupPreset, MAX_FIELD_STR_LEN) : null,
    timeoutMs: typeof config.timeoutMs === 'number' ? config.timeoutMs : null,
    promptVersion: config.promptVersion ? clean(config.promptVersion, 64) : null,
    maxAutoContinueStreak: typeof config.maxAutoContinueStreak === 'number' ? config.maxAutoContinueStreak : null,
    maxAutoContinueTotal: typeof config.maxAutoContinueTotal === 'number' ? config.maxAutoContinueTotal : null,
    executionPoolsState: config.executionPools?.state ?? 'legacy_unconfigured',
    primaryPoolMaxConcurrency: primaryPoolControls.maxConcurrency,
    economyPoolMaxConcurrency: economyPoolControls.maxConcurrency,
    primaryPoolControls,
    economyPoolControls,
    primaryPool: bounded ? fullPrimaryPool.slice(0, MAX_POOL_ENTRIES_IN_AUDIT) : fullPrimaryPool,
    economyPool: bounded ? fullEconomyPool.slice(0, MAX_POOL_ENTRIES_IN_AUDIT) : fullEconomyPool,
    primaryPoolCount: fullPrimaryPool.length,
    economyPoolCount: fullEconomyPool.length,
    primaryPoolOmittedCount: Math.max(0, fullPrimaryPool.length - MAX_POOL_ENTRIES_IN_AUDIT),
    economyPoolOmittedCount: Math.max(0, fullEconomyPool.length - MAX_POOL_ENTRIES_IN_AUDIT),
    customInstructionsLength: config.customInstructions?.length ?? 0,
  };
}

function buildAuditProjection(
  config: SupervisorDefaultConfig | null | undefined,
): {
  summary: SupervisionDefaultsAuditSummary;
  full: SupervisionDefaultsAuditSummary;
  customInstructionsDigest: string | null;
} | null {
  if (!config) return null;
  const customInstructionsDigest = typeof config.customInstructions === 'string' && config.customInstructions.length > 0
    ? createHash('sha256').update(config.customInstructions).digest('hex').slice(0, 16)
    : null;
  return {
    summary: buildCoreSummary(config, true),
    full: buildCoreSummary(config, false),
    customInstructionsDigest,
  };
}

/**
 * Produce a compact, credential-free audit summary of a supervision defaults config.
 */
export function summarizeSupervisionDefaultsForAudit(
  config: SupervisorDefaultConfig | null | undefined,
): SupervisionDefaultsAuditSummary | null {
  return buildAuditProjection(config)?.summary ?? null;
}

/**
 * Compute top-level changed field names from full untruncated whitelisted projections
 * while keeping persisted before/after snapshots length-bounded and signaling omitted
 * pool-tail changes.
 */
export function diffSupervisionDefaultsForAudit(
  before: SupervisorDefaultConfig | null | undefined,
  after: SupervisorDefaultConfig | null | undefined,
): SupervisionDefaultsAuditDiff {
  const beforeProj = buildAuditProjection(before);
  const afterProj = buildAuditProjection(after);
  const beforeSummary = beforeProj?.summary ?? null;
  const afterSummary = afterProj?.summary ?? null;
  const beforeFull = beforeProj?.full ?? null;
  const afterFull = afterProj?.full ?? null;
  const keys = Object.keys(afterSummary ?? beforeSummary ?? {}) as Array<keyof SupervisionDefaultsAuditSummary>;
  const changedFields: string[] = [];
  const omittedPoolChanges: Array<'primaryPool' | 'economyPool'> = [];

  for (const key of keys) {
    const prevVal = beforeFull ? beforeFull[key] : undefined;
    const nextVal = afterFull ? afterFull[key] : undefined;
    if (JSON.stringify(prevVal) !== JSON.stringify(nextVal)) {
      changedFields.push(key);
      if (key === 'primaryPool' || key === 'economyPool') {
        const prevTail = beforeFull?.[key]?.slice(MAX_POOL_ENTRIES_IN_AUDIT) ?? [];
        const nextTail = afterFull?.[key]?.slice(MAX_POOL_ENTRIES_IN_AUDIT) ?? [];
        if (JSON.stringify(prevTail) !== JSON.stringify(nextTail)) {
          omittedPoolChanges.push(key);
        }
      }
    }
  }

  if (
    beforeProj && afterProj
    && beforeProj.customInstructionsDigest !== afterProj.customInstructionsDigest
    && !changedFields.includes('customInstructionsLength')
  ) {
    changedFields.push('customInstructions');
  }

  return {
    before: beforeSummary,
    after: afterSummary,
    changedFields,
    ...(omittedPoolChanges.length > 0 ? { omittedPoolChanges } : {}),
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
  downgradedFromScope?: SupervisorDefaultsWritableScope;
  accountUpdateFailureReason?: SupervisionAccountDefaultsFailureReason;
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
    ...(params.downgradedFromScope ? { downgradedFromScope: params.downgradedFromScope } : {}),
    ...(params.accountUpdateFailureReason ? { accountUpdateFailureReason: params.accountUpdateFailureReason } : {}),
    ...(params.revision !== undefined ? { revision: params.revision } : {}),
    actorKind: params.actorKind,
    ...(params.actorUserId ? { actorUserId: params.actorUserId } : {}),
    ...(params.deviceOverrideEnabledBefore !== undefined ? { deviceOverrideEnabledBefore: params.deviceOverrideEnabledBefore } : {}),
    ...(params.deviceOverrideEnabledAfter !== undefined ? { deviceOverrideEnabledAfter: params.deviceOverrideEnabledAfter } : {}),
    changedFields,
    ...(diff.omittedPoolChanges ? { omittedPoolChanges: diff.omittedPoolChanges } : {}),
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
    ...(diff.omittedPoolChanges ? { omittedPoolChanges: diff.omittedPoolChanges } : {}),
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
