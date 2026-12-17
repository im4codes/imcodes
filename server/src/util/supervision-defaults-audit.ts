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
  type SupervisorDefaultConfig,
  type SupervisorDefaultsEffectiveScope,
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

function truncateSafe(value: string | undefined | null, maxLen = MAX_FIELD_STR_LEN): string {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function summarizePoolEntry(
  entry: SupervisionExecutionConfig,
  idx: number,
): SupervisionAuditPoolEntrySummary {
  const ccPresetId = entry.ccPresetId ? truncateSafe(entry.ccPresetId, MAX_FIELD_STR_LEN) : '';
  return {
    agentType: truncateSafe(entry.agentType, 64),
    providerFamily: truncateSafe(entry.providerFamily, 64),
    runtimeType: entry.runtimeType,
    model: truncateSafe(entry.model, MAX_FIELD_STR_LEN),
    ...(ccPresetId ? { ccPresetId } : {}),
    role: supervisionExecutionConfigRole(entry),
    enabled: true,
    priority: idx,
  };
}

function summarizePoolEntriesFull(configs: readonly SupervisionExecutionConfig[]): SupervisionAuditPoolEntrySummary[] {
  return configs.map((entry, idx) => summarizePoolEntry(entry, idx));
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

function buildAuditProjection(
  config: SupervisorDefaultConfig | null | undefined,
): {
  summary: SupervisionDefaultsAuditSummary;
  fullPrimaryPool: SupervisionAuditPoolEntrySummary[];
  fullEconomyPool: SupervisionAuditPoolEntrySummary[];
  customInstructionsDigest: string | null;
} | null {
  if (!config) return null;
  const autoPairingEnabled = config.pairEngine === 'pairs'
    || (config.pairEngine === undefined
      && (config.mode === SUPERVISION_MODE.SUPERVISED || config.mode === SUPERVISION_MODE.SUPERVISED_AUDIT));
  const auditByDefault = config.mode === SUPERVISION_MODE.SUPERVISED_AUDIT;
  const primaryConfigs = config.executionPools?.primaryDevelopmentPool?.configs ?? [];
  const economyConfigs = config.executionPools?.economyTaskPool?.configs ?? [];
  const fullPrimaryPool = summarizePoolEntriesFull(primaryConfigs);
  const fullEconomyPool = summarizePoolEntriesFull(economyConfigs);
  const primaryPoolControls = summarizePoolControls(config.executionPools?.primaryDevelopmentPool?.controls);
  const economyPoolControls = summarizePoolControls(config.executionPools?.economyTaskPool?.controls);
  const customInstructionsDigest = typeof config.customInstructions === 'string' && config.customInstructions.length > 0
    ? createHash('sha256').update(config.customInstructions).digest('hex').slice(0, 16)
    : null;
  return {
    summary: {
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
      timeoutMs: typeof config.timeoutMs === 'number' ? config.timeoutMs : null,
      promptVersion: config.promptVersion ? truncateSafe(config.promptVersion, 64) : null,
      maxAutoContinueStreak: typeof config.maxAutoContinueStreak === 'number' ? config.maxAutoContinueStreak : null,
      maxAutoContinueTotal: typeof config.maxAutoContinueTotal === 'number' ? config.maxAutoContinueTotal : null,
      executionPoolsState: config.executionPools?.state ?? 'legacy_unconfigured',
      primaryPoolMaxConcurrency: primaryPoolControls.maxConcurrency,
      economyPoolMaxConcurrency: economyPoolControls.maxConcurrency,
      primaryPoolControls,
      economyPoolControls,
      primaryPool: fullPrimaryPool.slice(0, MAX_POOL_ENTRIES_IN_AUDIT),
      economyPool: fullEconomyPool.slice(0, MAX_POOL_ENTRIES_IN_AUDIT),
      primaryPoolCount: fullPrimaryPool.length,
      economyPoolCount: fullEconomyPool.length,
      primaryPoolOmittedCount: Math.max(0, fullPrimaryPool.length - MAX_POOL_ENTRIES_IN_AUDIT),
      economyPoolOmittedCount: Math.max(0, fullEconomyPool.length - MAX_POOL_ENTRIES_IN_AUDIT),
      customInstructionsLength: config.customInstructions?.length ?? 0,
    },
    fullPrimaryPool,
    fullEconomyPool,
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
 * Compute top-level changed field names from full whitelisted projections while keeping
 * bounded before/after log snapshots and signaling omitted pool-tail changes.
 */
export function diffSupervisionDefaultsForAudit(
  before: SupervisorDefaultConfig | null | undefined,
  after: SupervisorDefaultConfig | null | undefined,
): SupervisionDefaultsAuditDiff {
  const beforeProj = buildAuditProjection(before);
  const afterProj = buildAuditProjection(after);
  const beforeSummary = beforeProj?.summary ?? null;
  const afterSummary = afterProj?.summary ?? null;
  const keys = Object.keys(afterSummary ?? beforeSummary ?? {}) as Array<keyof SupervisionDefaultsAuditSummary>;
  const changedFields: string[] = [];
  const omittedPoolChanges: Array<'primaryPool' | 'economyPool'> = [];

  for (const key of keys) {
    if (key === 'primaryPool') {
      const prevFull = beforeProj?.fullPrimaryPool;
      const nextFull = afterProj?.fullPrimaryPool;
      if (JSON.stringify(prevFull) !== JSON.stringify(nextFull)) {
        changedFields.push('primaryPool');
        const prevTail = prevFull?.slice(MAX_POOL_ENTRIES_IN_AUDIT) ?? [];
        const nextTail = nextFull?.slice(MAX_POOL_ENTRIES_IN_AUDIT) ?? [];
        if (JSON.stringify(prevTail) !== JSON.stringify(nextTail)) {
          omittedPoolChanges.push('primaryPool');
        }
      }
      continue;
    }
    if (key === 'economyPool') {
      const prevFull = beforeProj?.fullEconomyPool;
      const nextFull = afterProj?.fullEconomyPool;
      if (JSON.stringify(prevFull) !== JSON.stringify(nextFull)) {
        changedFields.push('economyPool');
        const prevTail = prevFull?.slice(MAX_POOL_ENTRIES_IN_AUDIT) ?? [];
        const nextTail = nextFull?.slice(MAX_POOL_ENTRIES_IN_AUDIT) ?? [];
        if (JSON.stringify(prevTail) !== JSON.stringify(nextTail)) {
          omittedPoolChanges.push('economyPool');
        }
      }
      continue;
    }
    const prevVal = beforeSummary ? beforeSummary[key] : undefined;
    const nextVal = afterSummary ? afterSummary[key] : undefined;
    if (JSON.stringify(prevVal) !== JSON.stringify(nextVal)) {
      changedFields.push(key);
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
