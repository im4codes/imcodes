import type {
  ContextNamespace,
  ContextReplicationState,
  ProcessedContextProjection,
  ProcessedContextReplicationBody,
  ReplicableProcessedContextClass,
} from '../../shared/context-types.js';
import { getContextStoreClient } from '../store/context-store-worker-client.js';
import { getContextModelConfig } from './context-model-config.js';
import logger from '../util/logger.js';
import { isMemoryDaemonEnabled } from '../store/memory-daemon-switch.js';
import { redactSensitiveText } from '../util/redact-secrets.js';
import {
  readSharedMachineAuthorityInvalidationFromResponse,
  resolveDaemonSharedMachineAuthority,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from '../daemon/shared-machine-authority.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import {
  sanitizeNonPersonalContentObject,
  sanitizeSharedText,
} from '../../shared/shared-memory-sanitization.js';
import { computeProjectionContentHash } from '../../shared/memory-content-hash.js';

export function sanitizeNonPersonalProjection(projection: ReplicableProcessedProjection): ReplicableProcessedProjection {
  if (projection.namespace.scope === 'personal') return projection;
  const sanitizedSummary = sanitizeSharedText(projection.summary, { sanitizeText: redactSensitiveText });
  const sanitizedContent = sanitizeNonPersonalContentObject(projection.content, { sanitizeText: redactSensitiveText });
  return {
    ...projection,
    summary: sanitizedSummary,
    content: sanitizedContent,
  };
}

export interface ProcessedContextReplicationCredentials {
  workerUrl: string;
  serverId: string;
  token: string;
  sharedMachineAuthority?: string | null;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
}

export interface ProcessedContextReplicationResult {
  replicatedNamespaces: number;
  replicatedProjections: number;
  acceptedIds?: string[];
  retiredIds?: string[];
  failures: Array<{ namespace: ContextNamespace; error: string }>;
}

type ReplicableProcessedProjection = Omit<ProcessedContextProjection, 'class'> & { class: ReplicableProcessedContextClass };

interface ValidatedReplicationAck {
  acceptedIds: string[];
  retiredIds: string[];
  incomplete: boolean;
  invalid: boolean;
}

function validateAndExtractReplicationAck(
  ack: ReplicationAck,
  uploadedIds: readonly string[],
  extraAllowedRetiredIds: readonly string[] = [],
): ValidatedReplicationAck {
  if (!ack || typeof ack !== 'object' || Array.isArray(ack) || ack.ok !== true) {
    return { acceptedIds: [], retiredIds: [], incomplete: true, invalid: true };
  }
  const uploadedSet = new Set(uploadedIds);
  const allowedRetiredSet = new Set([...uploadedIds, ...extraAllowedRetiredIds]);
  const retiredDedup = new Set<string>();
  if (Array.isArray(ack.retiredIds)) {
    for (const id of ack.retiredIds) {
      if (typeof id === 'string') {
        const trimmed = id.trim();
        if (trimmed.length > 0 && allowedRetiredSet.has(trimmed)) {
          retiredDedup.add(trimmed);
        }
      }
    }
  }
  const retiredIds = Array.from(retiredDedup);
  const retiredSet = new Set(retiredIds);
  if (Array.isArray(ack.acceptedIds)) {
    const dedup = new Set<string>();
    for (const id of ack.acceptedIds) {
      if (typeof id === 'string') {
        const trimmed = id.trim();
        if (trimmed.length > 0 && uploadedSet.has(trimmed) && !retiredSet.has(trimmed)) {
          dedup.add(trimmed);
        }
      }
    }
    const acceptedIds = Array.from(dedup);
    const expectedCount = uploadedIds.filter((id) => !retiredSet.has(id)).length;
    return {
      acceptedIds,
      retiredIds,
      incomplete: acceptedIds.length < expectedCount,
      invalid: false,
    };
  }
  // Legacy servers without `acceptedIds`: infer whole-batch confirmation ONLY
  // when `ok === true` and `projectionCount` matches the exact non-retired count.
  const expectedIds = uploadedIds.filter((id) => !retiredSet.has(id));
  if (
    typeof ack.projectionCount === 'number'
    && Number.isInteger(ack.projectionCount)
    && ack.projectionCount === expectedIds.length
  ) {
    return { acceptedIds: expectedIds, retiredIds, incomplete: false, invalid: false };
  }
  return { acceptedIds: [], retiredIds, incomplete: true, invalid: false };
}

export async function replicatePendingProcessedContext(
  credentials: ProcessedContextReplicationCredentials,
  namespaces?: ContextNamespace[],
  options?: { supersedeByProjectionId?: ReadonlyMap<string, string> | Record<string, string> },
): Promise<ProcessedContextReplicationResult> {
  if (!isMemoryDaemonEnabled()) return { replicatedNamespaces: 0, replicatedProjections: 0, acceptedIds: [], retiredIds: [], failures: [] };
  const config = getContextModelConfig();
  const personalSyncEnabled = config.enablePersonalMemorySync === true;
  const client = getContextStoreClient();
  const recordReplError = (namespace: ContextNamespace, error: string) =>
    client.run<ContextReplicationState>('setReplicationError', [namespace, error]);
  const states = await resolveStates(namespaces);
  if (states.length > 0) {
    logger.info({ personalSyncEnabled, stateCount: states.length }, 'Replication poller: found pending states');
  }
  let replicatedNamespaces = 0;
  let replicatedProjections = 0;
  const acceptedIds: string[] = [];
  const allRetiredIds: string[] = [];
  const failures: Array<{ namespace: ContextNamespace; error: string }> = [];

  for (const state of states) {
    if (state.pendingProjectionIds.length === 0) continue;
    // Personal namespaces skip replication unless cloud sync is enabled
    if (state.namespace.scope === 'personal' && !personalSyncEnabled) continue;
    const projections = await selectPendingProjections(state.namespace, state.pendingProjectionIds);
    // Cloud only stores processed projections — filter out any raw/staged content
    const processedProjections = projections.filter(isReplicableProjection);
    if (processedProjections.length === 0 && projections.length > 0) {
      // All pending projections were non-processed (shouldn't happen, but guard)
      continue;
    }
    if (projections.length === 0) {
      if (state.lastError !== 'pending_projection_missing_locally') {
        await recordReplError(state.namespace, 'pending_projection_missing_locally');
      }
      failures.push({ namespace: state.namespace, error: 'pending_projection_missing_locally' });
      continue;
    }

    const resolveSupersedeTarget = (projId: string): string | undefined => {
      const map = options?.supersedeByProjectionId;
      if (!map) return undefined;
      return map instanceof Map ? map.get(projId) : (map as Record<string, string>)[projId];
    };
    // Capture pre-sanitization (id, updatedAt, contentHash) snapshots matching
    // live SQLite so concurrent in-flight writes to the same bucket ID are
    // never silently dropped when the ACK merges back.
    const uploadedSnapshots = new Map<string, { id: string; updatedAt: number; contentHash: string }>();
    for (const projection of processedProjections) {
      uploadedSnapshots.set(projection.id, {
        id: projection.id,
        updatedAt: projection.updatedAt,
        contentHash: typeof projection.contentHash === 'string' && projection.contentHash
          ? projection.contentHash
          : computeProjectionContentHash({ summary: projection.summary, content: projection.content }),
      });
    }
    const outboundProjections = processedProjections.map((projection) => {
      const sanitized = sanitizeNonPersonalProjection(projection);
      const supersedeTargetId = resolveSupersedeTarget(sanitized.id);
      return supersedeTargetId ? { ...sanitized, supersedeTargetId } : sanitized;
    });
    try {
      const ack = await postProcessedContext(credentials, {
        namespace: state.namespace,
        projections: outboundProjections,
      });
      const uploadedIds = outboundProjections.map((projection) => projection.id);
      const extraAllowedRetiredIds = outboundProjections
        .map((projection) => ('supersedeTargetId' in projection && typeof projection.supersedeTargetId === 'string'
          ? projection.supersedeTargetId
          : undefined))
        .filter((id): id is string => Boolean(id));
      const resolvedAck = validateAndExtractReplicationAck(ack, uploadedIds, extraAllowedRetiredIds);
      if (resolvedAck.invalid) {
        const invalidError = 'invalid_replication_ack';
        await recordReplError(state.namespace, invalidError);
        failures.push({ namespace: state.namespace, error: invalidError });
        continue;
      }
      const retiredIds = resolvedAck.retiredIds;
      if (retiredIds.length > 0) {
        allRetiredIds.push(...retiredIds);
        await client.run<number>('retireProcessedProjectionsByIds', [retiredIds]);
      }
      const batchAcceptedIds = resolvedAck.acceptedIds;
      acceptedIds.push(...batchAcceptedIds);
      if (batchAcceptedIds.length > 0 || retiredIds.length > 0) {
        replicatedNamespaces += 1;
        replicatedProjections += batchAcceptedIds.length;
      }
      const ackedSnapshots = batchAcceptedIds
        .map((id) => uploadedSnapshots.get(id))
        .filter((snap): snap is { id: string; updatedAt: number; contentHash: string } => !!snap);
      if (ackedSnapshots.length > 0) {
        await client.run<ContextReplicationState>('acknowledgeReplicatedProjections', [
          state.namespace,
          ackedSnapshots,
          Date.now(),
        ]);
      }
      if (resolvedAck.incomplete) {
        const incompleteError = 'incomplete_replication_ack';
        await recordReplError(state.namespace, incompleteError);
        failures.push({ namespace: state.namespace, error: incompleteError });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (state.lastError !== message) {
        await recordReplError(state.namespace, message);
      }
      failures.push({ namespace: state.namespace, error: message });
    }
  }

  return {
    replicatedNamespaces,
    replicatedProjections,
    acceptedIds,
    retiredIds: allRetiredIds,
    failures,
  };
}

/**
 * Re-queue ALL local processed projections for replication, ignoring
 * what was previously marked as sent. Use when the server-side data is
 * suspected to be missing despite the daemon believing it was replicated.
 */
export async function requeueAllForReplication(): Promise<number> {
  const client = getContextStoreClient();
  const requeued = await client.run<number>('requeueAllProjectionsForReplication', []);
  logger.info({ requeued }, 'Re-queued all projections for replication');
  return requeued;
}

async function resolveStates(namespaces?: ContextNamespace[]): Promise<ContextReplicationState[]> {
  const allowPersonalSync = getContextModelConfig().enablePersonalMemorySync === true;
  const client = getContextStoreClient();
  if (!namespaces || namespaces.length === 0) {
    const all = await client.run<ContextReplicationState[]>('listReplicationStates', []);
    return all.filter((state) => (
      state.pendingProjectionIds.length > 0
      && (allowPersonalSync || state.namespace.scope !== 'personal')
    ));
  }
  const states = await Promise.all(
    namespaces.map((namespace) =>
      client.run<ContextReplicationState | undefined>('getReplicationState', [namespace]),
    ),
  );
  return states.filter((state): state is ContextReplicationState => (
    !!state
    && state.pendingProjectionIds.length > 0
    && (allowPersonalSync || state.namespace.scope !== 'personal')
  ));
}

async function selectPendingProjections(namespace: ContextNamespace, pendingIds: string[]): Promise<ProcessedContextProjection[]> {
  const projections = await getContextStoreClient().run<ProcessedContextProjection[]>(
    'listProcessedProjectionsByIds',
    [namespace, pendingIds],
  );
  return projections.map((projection) => ({
    ...projection,
    // Legacy rows created before post-1.1 origin metadata are backfilled at
    // the replication boundary; new materialization/write paths set origin explicitly.
    origin: projection.origin ?? 'chat_compacted',
  }));
}

function isReplicableProjection(projection: ProcessedContextProjection): projection is ReplicableProcessedProjection {
  return projection.class === 'recent_summary' || projection.class === 'durable_memory_candidate';
}

interface ReplicationAck {
  ok: boolean;
  projectionCount?: number;
  acceptedIds?: string[];
  replicatedAt?: number;
  retiredIds?: string[];
  error?: string;
}

async function postSharedContextJson(
  credentials: ProcessedContextReplicationCredentials,
  url: string,
  payload: unknown,
): Promise<Response> {
  const initialAuthority = credentials.sharedMachineAuthority !== undefined
    ? credentials.sharedMachineAuthority
    : credentials.loadSharedMachineAuthority
      ? await resolveDaemonSharedMachineAuthority(credentials.loadSharedMachineAuthority)
      : null;
  return withSharedMachineAuthorityRetry(
    {
      initialAuthority,
      loadSharedMachineAuthority: credentials.loadSharedMachineAuthority,
      refreshSharedMachineAuthority: credentials.refreshSharedMachineAuthority,
    },
    async (authority) => {
      credentials.sharedMachineAuthority = authority;
      const headers = daemonServerAuthHeaders(
        { serverId: credentials.serverId, token: credentials.token, sharedMachineAuthority: authority },
        { 'Content-Type': 'application/json' },
      );
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      return {
        result: res,
        authorityInvalidated: await readSharedMachineAuthorityInvalidationFromResponse(res),
      };
    },
  );
}

async function postProcessedContext(
  credentials: ProcessedContextReplicationCredentials,
  body: ProcessedContextReplicationBody,
): Promise<ReplicationAck> {
  const sentCount = body.projections.length;
  const response = await postSharedContextJson(
    credentials,
    `${credentials.workerUrl}/api/server/${credentials.serverId}/shared-context/processed`,
    body,
  );
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`processed_remote_replication_failed:${response.status}:${text}`);
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new Error('invalid_replication_ack_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_replication_ack_json');
  }
  const ack = parsed as ReplicationAck;
  if (typeof ack.projectionCount === 'number' && ack.projectionCount !== sentCount) {
    logger.warn({ sentCount, ackCount: ack.projectionCount, scope: body.namespace.scope, projectId: body.namespace.projectId },
      'Replication ACK count mismatch — server accepted fewer projections than sent');
  }
  logger.info({ scope: body.namespace.scope, projectId: body.namespace.projectId, sentCount, ackCount: ack.projectionCount ?? 'unknown' },
    'Processed context replicated');
  return ack;
}

/**
 * Send a single shared processed projection directly to `/shared-context/processed`
 * without enqueueing into `pendingProjectionIds` or writing local SQLite first.
 * Callers must persist the projection locally only after server confirmation.
 */
export async function replicateProcessedProjectionDirect(
  credentials: ProcessedContextReplicationCredentials,
  input: {
    namespace: ContextNamespace;
    projection: ReplicableProcessedProjection;
  },
): Promise<{ acceptedIds: string[]; retiredIds: string[] }> {
  const sanitized = sanitizeNonPersonalProjection(input.projection);
  const ack = await postProcessedContext(credentials, {
    namespace: input.namespace,
    projections: [sanitized],
  });
  const resolved = validateAndExtractReplicationAck(ack, [sanitized.id]);
  if (resolved.invalid) {
    throw new Error('invalid_replication_ack');
  }
  return { acceptedIds: resolved.acceptedIds, retiredIds: resolved.retiredIds };
}

/**
 * Send a single atomic shared supersede request directly to the dedicated
 * `/shared-context/supersede` endpoint without enqueueing into `pendingProjectionIds`.
 * Older servers without this endpoint fail closed with 404 before any mutation, and
 * current servers perform upsert + target retirement inside one transaction and must
 * confirm both `acceptedIds` and `retiredIds`.
 */
export async function replicateSupersedeProjectionDirect(
  credentials: ProcessedContextReplicationCredentials,
  input: {
    namespace: ContextNamespace;
    projection: ReplicableProcessedProjection;
    supersedeTargetId: string;
  },
): Promise<{ acceptedIds: string[]; retiredIds: string[] }> {
  const sanitized = sanitizeNonPersonalProjection(input.projection);
  const response = await postSharedContextJson(
    credentials,
    `${credentials.workerUrl}/api/server/${credentials.serverId}/shared-context/supersede`,
    {
      namespace: input.namespace,
      projection: sanitized,
      supersedeTargetId: input.supersedeTargetId,
    },
  );
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`atomic_supersede_failed:${response.status}:${text}`);
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new Error('invalid_replication_ack_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_replication_ack_json');
  }
  const ack = parsed as ReplicationAck;
  const resolved = validateAndExtractReplicationAck(ack, [sanitized.id], [input.supersedeTargetId]);
  if (resolved.invalid) {
    throw new Error('invalid_replication_ack');
  }
  if (!resolved.acceptedIds.includes(sanitized.id) || !resolved.retiredIds.includes(input.supersedeTargetId)) {
    throw new Error('atomic_supersede_incomplete_server_ack');
  }
  return { acceptedIds: resolved.acceptedIds, retiredIds: resolved.retiredIds };
}
