import type { ContextNamespace, ProcessedContextProjection } from '../../shared/context-types.js';
import { computeMemoryFingerprint, normalizeSummaryForFingerprint } from '../../shared/memory-fingerprint.js';
import { attachMemoryMcpSourceProvenance } from '../../shared/memory-mcp-provenance.js';
import { PREFERENCE_MCP_IDEMPOTENCY_PREFIX, PREFERENCE_INGEST_OBSERVATION_CLASS, PREFERENCE_INGEST_OBSERVATION_STATE, PREFERENCE_INGEST_ORIGIN, PREFERENCE_INGEST_SCOPE, PREFERENCE_MAX_BYTES } from '../../shared/preference-ingest.js';
import {
  MEMORY_MCP_CAPS,
  buildMcpErrorResult,
  pickAllowedMcpArgs,
  type MemoryMcpErrorResult,
} from '../../shared/memory-mcp-contracts.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import type { CanonicalNamespaceInput } from '../../shared/memory-namespace.js';
import type { ContextObservationInput } from '../../shared/memory-observation.js';
import { serializeContextNamespace } from './context-keys.js';
import type { MemoryToolCaller } from './memory-read-tools.js';
import type { ContextNamespaceRow, ContextObservationRow, WriteProcessedProjectionInput } from '../store/context-store.js';
import { getContextStoreClient } from '../store/context-store-worker-client.js';
import { isMemoryDaemonEnabled } from '../store/memory-daemon-switch.js';
import {
  replicateProcessedProjectionDirect,
  replicateSupersedeProjectionDirect,
  type ProcessedContextReplicationCredentials,
} from './processed-context-replication.js';
import type { RefreshSharedMachineAuthorityFn } from '../daemon/shared-machine-authority.js';

export interface SaveObservationOk {
  status: 'ok';
  observationId: string;
  projectionId?: string;
  retiredIds?: string[];
  scope?: string;
  origin?: string;
  fingerprint: string;
  state: 'candidate' | 'active';
}

export interface SavePreferenceOk {
  status: 'ok';
  observationId: string;
  fingerprint: string;
  state: typeof PREFERENCE_INGEST_OBSERVATION_STATE;
}

export type SaveObservationResult = SaveObservationOk | MemoryMcpErrorResult;
export type SavePreferenceResult = SavePreferenceOk | MemoryMcpErrorResult;

export interface MemoryWriteToolDeps {
  ensureContextNamespace?: (input: CanonicalNamespaceInput | ContextNamespace, now?: number) => ContextNamespaceRow;
  writeContextObservation?: (input: ContextObservationInput) => ContextObservationRow;
  writeProcessedProjection?: (input: WriteProcessedProjectionInput) => ProcessedContextProjection;
  loadCredentials?: () => Promise<ProcessedContextReplicationCredentials | null>;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  /** Internal caller-verified replacement target for atomic server-side publish+supersede. */
  supersedeTargetId?: string;
  supersedeTargetNamespace?: ContextNamespace;
  replicateSharedSupersede?: typeof replicateSupersedeProjectionDirect;
  replicateSharedDirect?: typeof replicateProcessedProjectionDirect;
  findPriorSharedProjection?: (namespace: ContextNamespace, summary: string) => Promise<ProcessedContextProjection | null>;
  now?: () => number;
}

const textEncoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function normalizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function observationNamespaceFor(caller: MemoryToolCaller): ContextNamespace {
  return {
    ...caller.namespace,
    scope: 'user_private',
    userId: caller.userId,
  };
}

const EXPLICIT_OBSERVATION_SCOPES = new Set(['user_private', 'personal', 'project_shared', 'workspace_shared', 'org_shared']);
const SHARED_PROJECTION_WRITE_SCOPES = new Set(['project_shared', 'workspace_shared', 'org_shared']);

function deriveSharedProjectionId(params: {
  serverId: string;
  scopeKey: string;
  fingerprint: string;
  normSummary: string;
  supersedeTargetId?: string;
}): string {
  // Preserve the exact pre-upgrade `supersede:<target>:<fingerprint>` formula so an
  // atomic replace committed before upgrade whose ACK was lost remains idempotently
  // retryable; isolate non-supersede first writes by publishing server, scope+author,
  // and normalized summary so concurrent writes converge and hosts do not collide.
  const key = params.supersedeTargetId
    ? `supersede:${params.supersedeTargetId}:${params.fingerprint}`
    : `shared:v1:${params.serverId}:${params.normSummary}`;
  return `proj:${computeMemoryFingerprint({
    kind: 'note',
    content: key,
    scopeKey: params.scopeKey,
  })}`;
}

function isOwnedMatchingLocalSharedProjection(
  candidate: ProcessedContextProjection,
  params: {
    normSummary: string;
    actorUserId: string;
    serverId: string;
  },
): boolean {
  if (candidate.status && candidate.status !== 'active') return false;
  if (normalizeSummaryForFingerprint(candidate.summary) !== params.normSummary) return false;
  const candidateNamespaceUser = candidate.namespace.userId?.trim() ?? '';
  if (candidateNamespaceUser !== params.actorUserId) return false;
  const contentRecord = candidate.content ?? {};
  const rowCreatedBy = typeof contentRecord.createdByUserId === 'string' ? contentRecord.createdByUserId.trim() : '';
  const rowOwnerUser = typeof contentRecord.ownerUserId === 'string' ? contentRecord.ownerUserId.trim() : '';
  if (rowCreatedBy && rowCreatedBy !== params.actorUserId) return false;
  if (rowOwnerUser && rowOwnerUser !== params.actorUserId) return false;
  const rowServerId = typeof contentRecord.sourceServerId === 'string'
    ? contentRecord.sourceServerId.trim()
    : typeof contentRecord.originServerId === 'string'
      ? contentRecord.originServerId.trim()
      : '';
  if (rowServerId && rowServerId !== params.serverId) return false;
  return true;
}

function isSharedAuthorityOrScopeFailure(errText: string): boolean {
  return errText.includes('403')
    || errText.includes('forbidden')
    || errText.includes('mismatch')
    || errText.includes('shared_machine_authority')
    || errText.includes('shared_host_daemon_authority_required');
}

export async function saveObservation(input: unknown, caller: MemoryToolCaller, deps: MemoryWriteToolDeps = {}): Promise<SaveObservationResult> {
  if (!isMemoryDaemonEnabled()) return buildMcpErrorResult(MCP_ERROR_REASONS.FEATURE_DISABLED, 'daemon memory is disabled');
  const args = pickAllowedMcpArgs(input, ['content', 'tags', 'turnId', 'idempotencyKey', 'targetScope']);
  const content = readString(args, 'content')?.trim();
  if (!content) {
    return buildMcpErrorResult(MCP_ERROR_REASONS.VALIDATION_FAILED, 'content is required');
  }
  const requestedScope = readString(args, 'targetScope')?.trim();
  if (requestedScope !== undefined && !EXPLICIT_OBSERVATION_SCOPES.has(requestedScope)) {
    return buildMcpErrorResult(MCP_ERROR_REASONS.VALIDATION_FAILED, `invalid observation scope: ${requestedScope}`);
  }
  const targetNsScope = deps.supersedeTargetNamespace?.scope;
  if (requestedScope !== undefined && targetNsScope !== undefined && requestedScope !== targetNsScope) {
    return buildMcpErrorResult(
      MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      `targetScope (${requestedScope}) conflicts with target memory scope (${targetNsScope})`,
    );
  }
  const inheritedSharedScope = targetNsScope && SHARED_PROJECTION_WRITE_SCOPES.has(targetNsScope)
    ? targetNsScope
    : undefined;
  const effectiveScope = (requestedScope ?? inheritedSharedScope ?? 'user_private') as 'user_private' | 'personal' | 'project_shared' | 'workspace_shared' | 'org_shared';
  if (deps.supersedeTargetId && !SHARED_PROJECTION_WRITE_SCOPES.has(effectiveScope)) {
    return buildMcpErrorResult(
      MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      'atomic shared supersede requires a shared targetScope matching the replaced memory',
    );
  }

  const tags = normalizeTags(args.tags);
  if (
    utf8Bytes(content) > MEMORY_MCP_CAPS.OBSERVATION_CONTENT_MAX_BYTES
    || tags.length > MEMORY_MCP_CAPS.OBSERVATION_TAGS_MAX_COUNT
    || tags.some((tag) => Array.from(tag).length > MEMORY_MCP_CAPS.OBSERVATION_TAG_MAX_CHARS)
  ) {
    return buildMcpErrorResult(MCP_ERROR_REASONS.WRITE_QUOTA_EXCEEDED, 'observation exceeds MCP write caps');
  }
  const projectId = caller.namespace.projectId?.trim();
  if (!projectId) {
    return buildMcpErrorResult(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'project scope is required to save observations');
  }

  const turnId = readString(args, 'turnId')?.trim();
  const idempotencyKey = readString(args, 'idempotencyKey')?.trim();
  const now = deps.now?.();
  const client = getContextStoreClient();

  if (SHARED_PROJECTION_WRITE_SCOPES.has(effectiveScope)) {
    const creds = deps.loadCredentials ? await deps.loadCredentials().catch(() => null) : null;
    if (!creds) {
      return buildMcpErrorResult(
        MCP_ERROR_REASONS.INTERNAL_ERROR,
        'shared observation requires an online server connection',
      );
    }

    const nsSource = deps.supersedeTargetNamespace;
    const sharedNamespace: ContextNamespace = {
      scope: effectiveScope,
      projectId,
      ...((nsSource?.enterpriseId ?? caller.namespace.enterpriseId) ? { enterpriseId: nsSource?.enterpriseId ?? caller.namespace.enterpriseId } : {}),
      ...((nsSource?.workspaceId ?? caller.namespace.workspaceId) ? { workspaceId: nsSource?.workspaceId ?? caller.namespace.workspaceId } : {}),
      userId: caller.userId,
    };
    const scopeKey = serializeContextNamespace(sharedNamespace);
    const fingerprint = computeMemoryFingerprint({ kind: 'note', content, scopeKey });
    const sourceEventId = turnId || idempotencyKey || `obs:${fingerprint}`;
    const projectionInput: WriteProcessedProjectionInput = {
      namespace: sharedNamespace,
      class: 'durable_memory_candidate',
      origin: 'user_note',
      sourceEventIds: [sourceEventId],
      summary: content,
      content: attachMemoryMcpSourceProvenance({
        text: content,
        summary: content,
        ...(tags.length > 0 ? { tags } : {}),
        manual: true,
        origin: 'user_note',
        source: 'mcp_save_observation',
        createdByUserId: caller.userId,
        updatedByUserId: caller.userId,
      }, caller),
      createdAt: now,
      updatedAt: now,
    };

    let resolvedSharedMachineAuthority: string | null | undefined;
    if (deps.loadSharedMachineAuthority) {
      try {
        resolvedSharedMachineAuthority = await deps.loadSharedMachineAuthority();
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err);
        return buildMcpErrorResult(
          MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
          `failed to publish shared observation: ${errText}`,
        );
      }
    }

    const effectiveCreds: ProcessedContextReplicationCredentials = {
      ...creds,
      ...(resolvedSharedMachineAuthority !== undefined ? { sharedMachineAuthority: resolvedSharedMachineAuthority } : {}),
      ...(deps.loadSharedMachineAuthority ? { loadSharedMachineAuthority: deps.loadSharedMachineAuthority } : {}),
      ...(deps.refreshSharedMachineAuthority ? { refreshSharedMachineAuthority: deps.refreshSharedMachineAuthority } : {}),
    };

    const normSummary = normalizeSummaryForFingerprint(content);

    if (deps.supersedeTargetId) {
      // Single-op atomic shared supersede via dedicated `/shared-context/supersede` endpoint:
      // bypasses pendingProjectionIds, fails closed (e.g. 404 on older servers) before any write,
      // uses deterministic ID for safe retry on lost ACK, and updates local SQLite ONLY after confirm.
      const ts = now ?? Date.now();
      const deterministicSupersedeProjId = deriveSharedProjectionId({
        serverId: effectiveCreds.serverId,
        scopeKey,
        fingerprint,
        normSummary,
        supersedeTargetId: deps.supersedeTargetId,
      });
      const directSupersedeFn = deps.replicateSharedSupersede ?? replicateSupersedeProjectionDirect;
      let directAck: { acceptedIds: string[]; retiredIds: string[] };
      try {
        directAck = await directSupersedeFn(effectiveCreds, {
          namespace: sharedNamespace,
          projection: {
            id: deterministicSupersedeProjId,
            namespace: sharedNamespace,
            class: 'durable_memory_candidate',
            sourceEventIds: [sourceEventId],
            summary: content,
            content: projectionInput.content,
            contentHash: '',
            origin: 'user_note',
            createdAt: ts,
            updatedAt: ts,
          },
          supersedeTargetId: deps.supersedeTargetId,
        });
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err);
        const reason = isSharedAuthorityOrScopeFailure(errText)
          ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
          : MCP_ERROR_REASONS.INTERNAL_ERROR;
        return buildMcpErrorResult(reason, `failed to atomically supersede shared observation: ${errText}`);
      }
      const confirmedInput: WriteProcessedProjectionInput = {
        ...projectionInput,
        id: deterministicSupersedeProjId,
        createdAt: ts,
        updatedAt: ts,
        preserveSummaryFingerprint: true,
      };
      const confirmedProjection = deps.writeProcessedProjection
        ? await client.callOrElse('writeProcessedProjection', [confirmedInput], () => deps.writeProcessedProjection!(confirmedInput))
        : await client.run<ProcessedContextProjection>('writeProcessedProjection', [confirmedInput]);
      await client.run<number>('retireProcessedProjectionsByIds', [[deps.supersedeTargetId]]).catch(() => {});
      return {
        status: 'ok',
        observationId: confirmedProjection.id,
        projectionId: confirmedProjection.id,
        retiredIds: directAck.retiredIds,
        scope: effectiveScope,
        origin: 'user_note',
        fingerprint,
        state: 'active',
      };
    }

    const ts = now ?? Date.now();
    let priorProjection: ProcessedContextProjection | null = null;
    if (deps.findPriorSharedProjection) {
      const candidate = await deps.findPriorSharedProjection(sharedNamespace, content).catch(() => null);
      if (candidate && isOwnedMatchingLocalSharedProjection(candidate, {
        normSummary,
        actorUserId: caller.userId,
        serverId: effectiveCreds.serverId,
      })) {
        priorProjection = candidate;
      }
    } else if (!deps.writeProcessedProjection) {
      const localRows = await client.run<ProcessedContextProjection[]>(
        'listProcessedProjections',
        [sharedNamespace, 'durable_memory_candidate', { excludeArchived: true }],
      ).catch(() => [] as ProcessedContextProjection[]);
      priorProjection = localRows.find((row) => isOwnedMatchingLocalSharedProjection(row, {
        normSummary,
        actorUserId: caller.userId,
        serverId: effectiveCreds.serverId,
      })) ?? null;
    }

    const candidateProjId = priorProjection?.id ?? deriveSharedProjectionId({
      serverId: effectiveCreds.serverId,
      scopeKey,
      fingerprint,
      normSummary,
    });
    const outboundSourceIds = priorProjection
      ? Array.from(new Set([...priorProjection.sourceEventIds, sourceEventId]))
      : [sourceEventId];
    const outboundCreatedAt = priorProjection?.createdAt ?? ts;
    const directReplicateFn = deps.replicateSharedDirect ?? replicateProcessedProjectionDirect;
    let directAck: { acceptedIds: string[]; retiredIds: string[] };
    try {
      directAck = await directReplicateFn(effectiveCreds, {
        namespace: sharedNamespace,
        projection: {
          id: candidateProjId,
          namespace: sharedNamespace,
          class: 'durable_memory_candidate',
          sourceEventIds: outboundSourceIds,
          summary: content,
          content: projectionInput.content,
          contentHash: '',
          origin: 'user_note',
          createdAt: outboundCreatedAt,
          updatedAt: ts,
        },
      });
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err);
      const reason = isSharedAuthorityOrScopeFailure(errText)
        ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
        : MCP_ERROR_REASONS.INTERNAL_ERROR;
      return buildMcpErrorResult(reason, `failed to publish shared observation: ${errText}`);
    }
    if (!directAck.acceptedIds.includes(candidateProjId)) {
      const errText = directAck.retiredIds.includes(candidateProjId)
        ? 'shared_projection_retired_on_server'
        : 'shared_projection_not_confirmed';
      return buildMcpErrorResult(MCP_ERROR_REASONS.INTERNAL_ERROR, `failed to publish shared observation: ${errText}`);
    }

    const confirmedInput: WriteProcessedProjectionInput = {
      ...projectionInput,
      id: candidateProjId,
      sourceEventIds: outboundSourceIds,
      createdAt: outboundCreatedAt,
      updatedAt: ts,
      preserveSummaryFingerprint: true,
    };
    const confirmedProjection = deps.writeProcessedProjection
      ? await client.callOrElse('writeProcessedProjection', [confirmedInput], () => deps.writeProcessedProjection!(confirmedInput))
      : await client.run<ProcessedContextProjection>('writeProcessedProjection', [confirmedInput]);

    return {
      status: 'ok',
      observationId: confirmedProjection.id,
      projectionId: confirmedProjection.id,
      ...(directAck.retiredIds.length > 0 ? { retiredIds: directAck.retiredIds } : {}),
      scope: effectiveScope,
      origin: 'user_note',
      fingerprint,
      state: 'active',
    };
  }

  const namespace: ContextNamespace = effectiveScope === 'personal'
    ? { ...caller.namespace, scope: 'personal', projectId, userId: caller.userId }
    : observationNamespaceFor(caller);
  const scopeKey = serializeContextNamespace(namespace);
  const fingerprint = computeMemoryFingerprint({ kind: 'note', content, scopeKey });
  const ensureNamespace = deps.ensureContextNamespace;
  const writeObservation = deps.writeContextObservation;
  const namespaceRow = ensureNamespace
    ? await client.callOrElse('ensureContextNamespace', [namespace, now], () => ensureNamespace(namespace, now))
    : await client.run<ContextNamespaceRow>('ensureContextNamespace', [namespace, now]);
  const observationInput = {
    namespaceId: namespaceRow.id,
    scope: namespace.scope as 'user_private' | 'personal',
    class: 'note' as const,
    origin: 'agent_learned' as const,
    fingerprint,
    content: attachMemoryMcpSourceProvenance({
      text: content,
      ...(tags.length > 0 ? { tags } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ownerUserId: caller.userId,
      createdByUserId: caller.userId,
      updatedByUserId: caller.userId,
    }, caller),
    text: content,
    sourceEventIds: turnId ? [turnId] : undefined,
    state: 'candidate' as const,
    now,
  };
  const row = writeObservation
    ? await client.callOrElse('writeContextObservation', [observationInput], () => writeObservation(observationInput))
    : await client.run<ContextObservationRow>('writeContextObservation', [observationInput]);
  return {
    status: 'ok',
    observationId: row.id,
    fingerprint,
    state: 'candidate',
  };
}

/**
 * @deprecated Legacy SQLite preference writer. Production `save_preference` and
 * `@pref:` forward directly to `appendPreferenceToProjectIdentity` in
 * `src/daemon/preference-identity-bridge.ts` (current project identity only;
 * global cross-project rules use `session_identity_set(identityScope="user", content=...)`
 * via direct deduplicated, conflict-resolved overwrite preserving core semantics with no append (do not over-compress)).
 */
export async function savePreference(input: unknown, caller: MemoryToolCaller, deps: MemoryWriteToolDeps = {}): Promise<SavePreferenceResult> {
  if (!isMemoryDaemonEnabled()) return buildMcpErrorResult(MCP_ERROR_REASONS.FEATURE_DISABLED, 'daemon memory is disabled');
  const args = pickAllowedMcpArgs(input, ['text', 'idempotencyKey']);
  const text = readString(args, 'text')?.trim();
  if (!text) {
    return buildMcpErrorResult(MCP_ERROR_REASONS.VALIDATION_FAILED, 'text is required');
  }
  if (utf8Bytes(text) > PREFERENCE_MAX_BYTES) {
    return buildMcpErrorResult(MCP_ERROR_REASONS.WRITE_QUOTA_EXCEEDED, 'preference exceeds MCP write caps');
  }

  const namespaceInput: CanonicalNamespaceInput = {
    scope: PREFERENCE_INGEST_SCOPE,
    userId: caller.userId,
    name: 'preferences',
  };
  const scopeKey = `${PREFERENCE_INGEST_SCOPE}:${caller.userId}`;
  const fingerprint = computeMemoryFingerprint({ kind: 'preference', content: text, scopeKey });
  const ensureNamespace = deps.ensureContextNamespace;
  const writeObservation = deps.writeContextObservation;
  const now = deps.now?.();
  const client = getContextStoreClient();
  const namespaceRow = ensureNamespace
    ? await client.callOrElse('ensureContextNamespace', [namespaceInput, now], () => ensureNamespace(namespaceInput, now))
    : await client.run<ContextNamespaceRow>('ensureContextNamespace', [namespaceInput, now]);
  const idempotencyKey = readString(args, 'idempotencyKey')?.trim()
    ?? [PREFERENCE_MCP_IDEMPOTENCY_PREFIX, caller.userId, scopeKey, fingerprint].join('\u0000');
  const observationInput = {
    namespaceId: namespaceRow.id,
    scope: PREFERENCE_INGEST_SCOPE,
    class: PREFERENCE_INGEST_OBSERVATION_CLASS,
    origin: PREFERENCE_INGEST_ORIGIN,
    fingerprint,
    content: attachMemoryMcpSourceProvenance({
      text,
      ownerUserId: caller.userId,
      createdByUserId: caller.userId,
      updatedByUserId: caller.userId,
      idempotencyKey,
    }, caller),
    text,
    sourceEventIds: [idempotencyKey],
    state: PREFERENCE_INGEST_OBSERVATION_STATE,
    now,
  };
  const row: ContextObservationRow = writeObservation
    ? await client.callOrElse('writeContextObservation', [observationInput], () => writeObservation(observationInput))
    : await client.run<ContextObservationRow>('writeContextObservation', [observationInput]);
  return {
    status: 'ok',
    observationId: row.id,
    fingerprint,
    state: PREFERENCE_INGEST_OBSERVATION_STATE,
  };
}
