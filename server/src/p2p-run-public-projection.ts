import type { DbOrchestrationRun } from './db/queries.js';
import type { ShareAuthorizationSnapshot, SharedActorEnvelope, ShareTarget } from '../../shared/tab-sharing.js';

const MAX_STRING_BYTES = 4096;
const MAX_ARRAY_ITEMS = 64;
const MAX_OBJECT_KEYS = 64;
const MAX_DEPTH = 6;
const MAX_TOTAL_BYTES = 64 * 1024;
const PROJECTION_VERSION = 1;

const FORBIDDEN_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'compiledWorkflow',
  'boundWorkflow',
  'privateRuntimeState',
  'runtimePrivateState',
  'rawPrompt',
  'rawPromptText',
  'scriptRawOutputs',
  'rawScriptOutput',
  'artifactBaselines',
  'privateArtifactBaselines',
  'editorCache',
  'hiddenEditorCache',
  'env',
  'environment',
  'token',
  'accessToken',
  'refreshToken',
  'apiKey',
  'secret',
]);

const PROJECTION_STATUSES = new Set([
  'queued',
  'running',
  'blocked',
  'completed',
  'failed',
  'cancelled',
  'stale',
]);

const SAFE_RUN_UPDATE_FIELDS = [
  'current_round_mode',
  'current_round',
  'total_rounds',
  'total_count',
  'total_hops',
  'remaining_count',
  'completed_hops_count',
  'completed_round_hops_count',
  'flow_cycle_current',
  'flow_cycle_total',
  'flow_step_current',
  'flow_step_total',
  'skipped_hops',
  'active_phase',
  'execution_attempt',
  'execution_cycle_current',
  'execution_cycle_total',
  'execution_pair_task_ids',
  'hop_started_at',
  'active_hop_number',
  'active_round_hop_number',
  'current_target_label',
  'initiator_label',
  'hop_counts',
  'terminal_reason',
  'advanced_p2p_enabled',
  'current_round_id',
  'current_execution_step',
  'current_round_attempt',
  'round_attempt_counts',
  'round_jump_counts',
  'routing_history',
  'helper_diagnostics',
  'run_phase',
  'summary_phase',
] as const;

const SAFE_HOP_KEYS = [
  'hop_index',
  'round_index',
  'session',
  'mode',
  'status',
  'started_at',
  'completed_at',
  'error',
  'output_path',
] as const;

const SAFE_ALL_NODE_KEYS = [
  'session',
  'label',
  'displayLabel',
  'display_label',
  'agentType',
  'ccPreset',
  'cc_preset',
  'mode',
  'phase',
  'status',
] as const;

const SAFE_ADVANCED_NODE_KEYS = [
  'id',
  'title',
  'preset',
  'status',
  'attempt',
  'step',
] as const;

type BoundedCloneContext = {
  remainingBytes: number;
  truncated: boolean;
  seen: Set<unknown>;
};

export type PublicP2pProgressSnapshot = {
  projectionVersion: number;
  runId: string;
  workflowId: string;
  status: string;
  currentNodeId?: string;
  completedNodeIds: string[];
  diagnostics: Array<Record<string, unknown>>;
  updatedAt: string;
};

export type PublicP2pRunShareScope = {
  target: ShareTarget;
  historyCutoffAt: number;
  primaryShareId: string | null;
  coveringShareIds: string[];
};

export type PublicP2pRunBroadcast = DbOrchestrationRun & {
  sharedActor?: SharedActorEnvelope;
  shareScope?: PublicP2pRunShareScope;
  [key: string]: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function truncateUtf8String(value: string, maxBytes: number): { value: string; truncated: boolean } {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return { value, truncated: false };
  if (maxBytes <= 0) return { value: '', truncated: true };
  const chars = Array.from(value);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(chars.slice(0, mid).join(''), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return { value: chars.slice(0, low).join(''), truncated: true };
}

function boundedString(value: string, ctx?: BoundedCloneContext): string {
  const byteCap = ctx ? Math.min(MAX_STRING_BYTES, Math.max(0, ctx.remainingBytes)) : MAX_STRING_BYTES;
  const truncated = truncateUtf8String(value, byteCap);
  if (truncated.truncated && ctx) ctx.truncated = true;
  if (ctx) {
    ctx.remainingBytes = Math.max(0, ctx.remainingBytes - Buffer.byteLength(truncated.value, 'utf8'));
  }
  return truncated.value;
}

function chargeBytes(ctx: BoundedCloneContext, value: string): boolean {
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > ctx.remainingBytes) {
    ctx.truncated = true;
    return false;
  }
  ctx.remainingBytes -= bytes;
  return true;
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function requiredString(value: unknown, fallback: string): string {
  const resolved = stringValue(value);
  return resolved && resolved.trim() ? boundedString(resolved) : fallback;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? boundedString(value) : null;
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nullableNumber(value: unknown): number | null | undefined {
  if (value === null) return null;
  return optionalNumber(value);
}

function isoTimestamp(value: unknown): string {
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return new Date().toISOString();
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, MAX_ARRAY_ITEMS)
    .filter((item): item is string => typeof item === 'string')
    .map((item) => boundedString(item));
}

function normalizeProjectionStatus(value: unknown): string {
  if (typeof value !== 'string') return 'running';
  if (PROJECTION_STATUSES.has(value)) return value;
  if (value === 'dispatched' || value === 'awaiting_next_hop' || value === 'timed_out') return 'running';
  return 'failed';
}

function cloneSafePublicValue(value: unknown): { value: unknown; truncated: boolean } {
  const ctx: BoundedCloneContext = {
    remainingBytes: MAX_TOTAL_BYTES,
    truncated: false,
    seen: new Set<unknown>(),
  };
  return { value: cloneSafePublicValueInner(value, ctx, 0), truncated: ctx.truncated };
}

function cloneSafePublicValueInner(value: unknown, ctx: BoundedCloneContext, depth: number): unknown {
  if (ctx.remainingBytes <= 0) {
    ctx.truncated = true;
    return undefined;
  }
  if (value === null) {
    if (!chargeBytes(ctx, 'null')) return undefined;
    return null;
  }
  if (typeof value === 'string') return boundedString(value, ctx);
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !chargeBytes(ctx, String(value))) return undefined;
    return value;
  }
  if (typeof value === 'boolean') {
    if (!chargeBytes(ctx, value ? 'true' : 'false')) return undefined;
    return value;
  }
  if (depth >= MAX_DEPTH) {
    ctx.truncated = true;
    return undefined;
  }
  if (Array.isArray(value)) {
    if (ctx.seen.has(value)) {
      ctx.truncated = true;
      return undefined;
    }
    ctx.seen.add(value);
    if (value.length > MAX_ARRAY_ITEMS) ctx.truncated = true;
    const output: unknown[] = [];
    for (const entry of value.slice(0, MAX_ARRAY_ITEMS)) {
      const cloned = cloneSafePublicValueInner(entry, ctx, depth + 1);
      if (cloned !== undefined) output.push(cloned);
    }
    ctx.seen.delete(value);
    return output;
  }
  if (isRecord(value)) {
    if (ctx.seen.has(value)) {
      ctx.truncated = true;
      return undefined;
    }
    ctx.seen.add(value);
    const output: Record<string, unknown> = {};
    const keys = Object.keys(value);
    if (keys.length > MAX_OBJECT_KEYS) ctx.truncated = true;
    for (const key of keys.slice(0, MAX_OBJECT_KEYS)) {
      if (FORBIDDEN_KEYS.has(key)) {
        ctx.truncated = true;
        continue;
      }
      if (!chargeBytes(ctx, key)) break;
      const cloned = cloneSafePublicValueInner(value[key], ctx, depth + 1);
      if (cloned !== undefined) output[key] = cloned;
    }
    ctx.seen.delete(value);
    return output;
  }
  return undefined;
}

function jsonObjectString(value: unknown): string {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return '{}';
    }
  }
  if (!isRecord(parsed) && !Array.isArray(parsed)) return '{}';
  const cloned = cloneSafePublicValue(parsed);
  try {
    return JSON.stringify(cloned.value ?? {});
  } catch {
    return '{}';
  }
}

function sanitizedRecordArray(value: unknown, allowedKeys: readonly string[]): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(value)) return undefined;
  const allowed = new Set(allowedKeys);
  const rows: Array<Record<string, unknown>> = [];
  for (const item of value.slice(0, MAX_ARRAY_ITEMS)) {
    if (!isRecord(item)) continue;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(item).slice(0, MAX_OBJECT_KEYS)) {
      if (!allowed.has(key)) continue;
      const field = item[key];
      if (typeof field === 'number' || typeof field === 'boolean' || field === null) {
        out[key] = field;
      } else if (typeof field === 'string') {
        out[key] = boundedString(field);
      }
    }
    rows.push(out);
  }
  return rows;
}

function sanitizedNumberRecord(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, number> = {};
  for (const key of Object.keys(value).slice(0, MAX_OBJECT_KEYS)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const field = value[key];
    if (typeof field === 'number' && Number.isFinite(field)) out[key] = field;
  }
  return out;
}

function normalizeShareTarget(value: unknown): ShareTarget | null {
  if (!isRecord(value)) return null;
  const kind = value.kind;
  const serverId = typeof value.serverId === 'string' && value.serverId.trim() ? boundedString(value.serverId.trim()) : '';
  if (!serverId) return null;
  if (kind === 'server') return { kind, serverId };
  if (kind === 'main') {
    const sessionName = typeof value.sessionName === 'string' && value.sessionName.trim()
      ? boundedString(value.sessionName.trim())
      : '';
    return sessionName ? { kind, serverId, sessionName } : null;
  }
  if (kind === 'subsession') {
    const subSessionId = typeof value.subSessionId === 'string' && value.subSessionId.trim()
      ? boundedString(value.subSessionId.trim())
      : '';
    return subSessionId && !subSessionId.startsWith('deck_sub_') ? { kind, serverId, subSessionId } : null;
  }
  return null;
}

function normalizeShareAuthorizationSnapshot(value: unknown): ShareAuthorizationSnapshot | null {
  if (!isRecord(value)) return null;
  const target = normalizeShareTarget(value.target);
  const effectiveRole = value.effectiveRole;
  const historyCutoffAt = numberValue(value.historyCutoffAt, 0);
  const authorizedAt = optionalNumber(value.authorizedAt);
  const nextCoverageRecheckAt = value.nextCoverageRecheckAt === null
    ? null
    : optionalNumber(value.nextCoverageRecheckAt) ?? null;
  const coveringShareIds = Array.isArray(value.coveringShareIds)
    ? value.coveringShareIds
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => boundedString(item.trim()))
    : [];
  const primaryShareId = typeof value.primaryShareId === 'string' && value.primaryShareId.trim()
    ? boundedString(value.primaryShareId.trim())
    : null;
  if (!target || (effectiveRole !== 'viewer' && effectiveRole !== 'participant') || authorizedAt === undefined) {
    return null;
  }
  return {
    target,
    effectiveRole,
    historyCutoffAt,
    nextCoverageRecheckAt,
    coveringShareIds,
    primaryShareId,
    authorizedAt,
  };
}

function normalizeSharedActor(value: unknown): SharedActorEnvelope | null {
  if (!isRecord(value)) return null;
  const snapshot = normalizeShareAuthorizationSnapshot(value.snapshot);
  const actorUserId = typeof value.actorUserId === 'string' && value.actorUserId.trim()
    ? boundedString(value.actorUserId.trim())
    : '';
  const actorDisplayName = typeof value.actorDisplayName === 'string' && value.actorDisplayName.trim()
    ? boundedString(value.actorDisplayName.trim())
    : actorUserId;
  const effectiveActorRole = value.effectiveActorRole;
  const actionId = typeof value.actionId === 'string' && value.actionId.trim()
    ? boundedString(value.actionId.trim())
    : '';
  const origin = value.origin;
  const authorizedAt = optionalNumber(value.authorizedAt);
  if (
    !snapshot
    || !actorUserId
    || !actionId
    || authorizedAt === undefined
    || !['viewer', 'participant', 'server-member', 'server-manager', 'system'].includes(String(effectiveActorRole))
    || !['shared-server', 'shared-tab', 'server-member'].includes(String(origin))
  ) {
    return null;
  }
  return {
    actorUserId,
    actorDisplayName,
    snapshot,
    primaryShareId: typeof value.primaryShareId === 'string' && value.primaryShareId.trim()
      ? boundedString(value.primaryShareId.trim())
      : snapshot.primaryShareId,
    effectiveActorRole: effectiveActorRole as SharedActorEnvelope['effectiveActorRole'],
    actionId,
    origin: origin as SharedActorEnvelope['origin'],
    authorizedAt,
    queuedAt: optionalNumber(value.queuedAt),
    daemonAckedAt: optionalNumber(value.daemonAckedAt),
  };
}

function normalizeShareScope(value: unknown, actor: SharedActorEnvelope | null): PublicP2pRunShareScope | null {
  if (!isRecord(value)) {
    return actor ? {
      target: actor.snapshot.target,
      historyCutoffAt: actor.snapshot.historyCutoffAt,
      primaryShareId: actor.snapshot.primaryShareId,
      coveringShareIds: actor.snapshot.coveringShareIds,
    } : null;
  }
  const target = normalizeShareTarget(value.target);
  if (!target) return null;
  const coveringShareIds = Array.isArray(value.coveringShareIds)
    ? value.coveringShareIds
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => boundedString(item.trim()))
    : actor?.snapshot.coveringShareIds ?? [];
  return {
    target,
    historyCutoffAt: numberValue(value.historyCutoffAt, actor?.snapshot.historyCutoffAt ?? 0),
    primaryShareId: typeof value.primaryShareId === 'string' && value.primaryShareId.trim()
      ? boundedString(value.primaryShareId.trim())
      : actor?.snapshot.primaryShareId ?? null,
    coveringShareIds,
  };
}

function addOptional<T extends object, K extends string>(target: T, key: K, value: unknown): void {
  if (value !== undefined) {
    (target as Record<K, unknown>)[key] = value;
  }
}

export function projectPublicP2pProgressSnapshot(
  raw: unknown,
  context?: { runId?: string; workflowId?: string; status?: string; updatedAt?: string },
): PublicP2pProgressSnapshot {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) {
      return {
        projectionVersion: PROJECTION_VERSION,
        runId: requiredString(context?.runId, 'unknown'),
        workflowId: requiredString(context?.workflowId, 'legacy'),
        status: context?.status ? normalizeProjectionStatus(context.status) : 'stale',
        completedNodeIds: [],
        diagnostics: [],
        updatedAt: isoTimestamp(context?.updatedAt),
      };
    }
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {
        projectionVersion: PROJECTION_VERSION,
        runId: requiredString(context?.runId, 'unknown'),
        workflowId: requiredString(context?.workflowId, 'legacy'),
        status: 'stale',
        completedNodeIds: [],
        diagnostics: [],
        updatedAt: isoTimestamp(context?.updatedAt),
      };
    }
  }
  const source = isRecord(parsed) ? parsed : {};
  const runId = requiredString(source.runId ?? source.id ?? context?.runId, 'unknown');
  const workflowId = requiredString(source.workflowId ?? source.workflow_id ?? source.mode_key ?? context?.workflowId, 'legacy');
  const status = Object.keys(source).length === 0
    ? (context?.status ? normalizeProjectionStatus(context.status) : 'stale')
    : normalizeProjectionStatus(source.status ?? context?.status);
  const currentNodeId = stringValue(source.currentNodeId ?? source.current_node_id ?? source.current_round_id ?? source.current_target_session);
  const completedNodeIds = stringArray(source.completedNodeIds ?? source.completed_node_ids);
  const updatedAt = isoTimestamp(source.updatedAt ?? source.updated_at ?? context?.updatedAt);
  const snapshot: PublicP2pProgressSnapshot = {
    projectionVersion: PROJECTION_VERSION,
    runId,
    workflowId,
    status,
    completedNodeIds,
    diagnostics: [],
    updatedAt,
  };
  if (currentNodeId && currentNodeId.trim()) {
    snapshot.currentNodeId = boundedString(currentNodeId);
  }
  return snapshot;
}

export function projectP2pRunForPersistAndBroadcast(
  raw: unknown,
  overrides: { serverId: string; status?: string; completedAt?: string | null; updatedAt?: string },
): { persisted: DbOrchestrationRun; broadcast: PublicP2pRunBroadcast } {
  const source = isRecord(raw) ? raw : {};
  const sharedActor = normalizeSharedActor(source.sharedActor);
  const shareScope = normalizeShareScope(source.shareScope, sharedActor);
  const authorizationSnapshot = sharedActor?.snapshot ?? normalizeShareAuthorizationSnapshot(source.authorization_snapshot);
  const shareTarget = shareScope?.target ?? authorizationSnapshot?.target ?? normalizeShareTarget(source.share_target_snapshot ?? source.shareTargetSnapshot);
  const updatedAt = overrides.updatedAt ?? isoTimestamp(source.updated_at ?? source.updatedAt);

  const snapshot = projectPublicP2pProgressSnapshot(source.progress_snapshot ?? source, {
    runId: stringValue(source.id ?? source.runId) ?? undefined,
    workflowId: stringValue(source.workflowId ?? source.workflow_id ?? source.mode_key) ?? undefined,
    status: overrides.status ?? stringValue(source.status) ?? undefined,
    updatedAt,
  });

  const persisted: DbOrchestrationRun = {
    id: requiredString(source.id ?? source.runId, snapshot.runId),
    discussion_id: requiredString(source.discussion_id, ''),
    server_id: overrides.serverId,
    main_session: requiredString(source.main_session, ''),
    initiator_session: requiredString(source.initiator_session, ''),
    current_target_session: nullableString(source.current_target_session),
    final_return_session: requiredString(source.final_return_session, ''),
    remaining_targets: jsonObjectString(source.remaining_targets),
    mode_key: requiredString(source.mode_key, snapshot.workflowId),
    status: overrides.status ?? requiredString(source.status, snapshot.status),
    request_message_id: nullableString(source.request_message_id),
    callback_message_id: nullableString(source.callback_message_id),
    context_ref: jsonObjectString(source.context_ref),
    timeout_ms: numberValue(source.timeout_ms, 0),
    result_summary: nullableString(source.result_summary),
    error: nullableString(source.error),
    progress_snapshot: JSON.stringify(snapshot),
    created_at: isoTimestamp(source.created_at),
    updated_at: updatedAt,
    completed_at: overrides.completedAt === undefined ? nullableString(source.completed_at) : overrides.completedAt,
  };

  if (shareTarget) {
    persisted.scope_kind = shareTarget.kind;
    persisted.scope_server_id = shareTarget.serverId;
    persisted.scope_session_name = shareTarget.kind === 'main' ? shareTarget.sessionName : null;
    persisted.scope_sub_session_id = shareTarget.kind === 'subsession' ? shareTarget.subSessionId : null;
    persisted.share_target_snapshot = shareTarget;
  }
  if (authorizationSnapshot) {
    persisted.authorization_snapshot = authorizationSnapshot;
    persisted.primary_share_id = authorizationSnapshot.primaryShareId;
    persisted.covering_share_ids = authorizationSnapshot.coveringShareIds;
    persisted.visible_after_ms = optionalNumber(source.visible_after_ms) ?? optionalNumber(source.visibleAfterMs) ?? 0;
    persisted.history_cutoff_at_ms = authorizationSnapshot.historyCutoffAt;
  } else if (shareScope) {
    persisted.primary_share_id = shareScope.primaryShareId;
    persisted.covering_share_ids = shareScope.coveringShareIds;
    persisted.visible_after_ms = optionalNumber(source.visible_after_ms) ?? optionalNumber(source.visibleAfterMs) ?? 0;
    persisted.history_cutoff_at_ms = shareScope.historyCutoffAt;
  }
  if (sharedActor) {
    persisted.created_by_user_id = sharedActor.actorUserId;
  }

  const broadcast: PublicP2pRunBroadcast = { ...persisted };
  addOptional(broadcast, 'current_round', optionalNumber(source.current_round));
  addOptional(broadcast, 'total_rounds', optionalNumber(source.total_rounds));
  addOptional(broadcast, 'total_count', optionalNumber(source.total_count));
  addOptional(broadcast, 'total_hops', optionalNumber(source.total_hops));
  addOptional(broadcast, 'completed_hops_count', optionalNumber(source.completed_hops_count));
  addOptional(broadcast, 'active_hop_number', nullableNumber(source.active_hop_number));
  addOptional(broadcast, 'active_round_hop_number', nullableNumber(source.active_round_hop_number));
  addOptional(broadcast, 'active_phase', stringValue(source.active_phase) ?? undefined);
  addOptional(broadcast, 'execution_attempt', nullableNumber(source.execution_attempt));
  addOptional(broadcast, 'execution_cycle_current', nullableNumber(source.execution_cycle_current));
  addOptional(broadcast, 'execution_cycle_total', nullableNumber(source.execution_cycle_total));
  addOptional(broadcast, 'current_round_mode', stringValue(source.current_round_mode) ?? undefined);
  addOptional(broadcast, 'current_target_label', nullableString(source.current_target_label));
  addOptional(broadcast, 'initiator_label', nullableString(source.initiator_label));
  addOptional(broadcast, 'run_phase', stringValue(source.run_phase) ?? undefined);
  addOptional(broadcast, 'summary_phase', nullableString(source.summary_phase));
  addOptional(broadcast, 'hop_states', sanitizedRecordArray(source.hop_states, SAFE_HOP_KEYS));
  addOptional(broadcast, 'hop_counts', sanitizedNumberRecord(source.hop_counts));
  addOptional(broadcast, 'all_nodes', sanitizedRecordArray(source.all_nodes, SAFE_ALL_NODE_KEYS));
  addOptional(broadcast, 'advanced_p2p_enabled', typeof source.advanced_p2p_enabled === 'boolean' ? source.advanced_p2p_enabled : undefined);
  addOptional(broadcast, 'current_round_id', nullableString(source.current_round_id));
  addOptional(broadcast, 'advanced_nodes', sanitizedRecordArray(source.advanced_nodes, SAFE_ADVANCED_NODE_KEYS));
  if (sharedActor) broadcast.sharedActor = sharedActor;
  if (shareScope) broadcast.shareScope = shareScope;

  for (const field of SAFE_RUN_UPDATE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(source, field)) continue;
    if (field in broadcast) continue;
    const cloned = cloneSafePublicValue(source[field]);
    if (cloned.value !== undefined) broadcast[field] = cloned.value;
  }

  return { persisted, broadcast };
}
