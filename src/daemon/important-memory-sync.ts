/**
 * Daemon-side Important Memory sync & cross-process mutation event hub.
 *
 * - Receives WS `important_memories.updated` pushes (and WS reconnects) from
 *   the server and triggers a debounced, non-blocking full-page reconciliation
 *   explicitly bound to the authenticated owner userId.
 * - Diffs reconciled snapshots (`previous` vs `current`) to emit deduplicated
 *   one-shot `<memory-delta>` updates for Web and cross-device changes.
 * - Receives local mutation notices from stdio/HTTP MCP tools so the live
 *   daemon emits `memory.receipt` timeline events and queues deduplicated deltas.
 */

import {
  IMPORTANT_MEMORY_API_PATH,
  IMPORTANT_MEMORY_RECEIPT_TIMELINE_EVENT,
  isImportantMemoryScopeType,
  resolveEffectiveSharedSession,
  type ImportantMemoryDeltaItem,
  type ImportantMemoryReceiptPayload,
  type ImportantMemoryRecord,
} from '../../shared/important-memory.js';
import {
  IMPORTANT_MEMORY_COMPACTION_SUBPATHS,
  IMPORTANT_MEMORY_COMPACTION_WS,
  buildMemoryRowFingerprint,
  type CompactionRunDetailResponse,
} from '../../shared/important-memory-compaction.js';
import { daemonApiUrl } from '../../shared/daemon-token-routes.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import {
  extractSessionOrgProjectKeys,
  resolveOrgUnitAncestorChain,
  resolveSessionOrgUnitId,
} from '../../shared/org-units.js';
import { sessionIdentityProjectKey } from '../../shared/session-identity.js';
import {
  applyImportantMemoriesSnapshot,
  fetchImportantMemoriesSnapshot,
  type FetchImportantMemoriesSnapshotResult,
} from '../context/important-memory-cache.js';
import {
  classifyLegacyPreferencesPreview,
  runImportantMemoryCompactionNow,
  scheduleImportantMemoryCompaction,
} from '../context/important-memory-consolidator.js';
import {
  buildImportantMemoryPrefixForFreshStart,
  recordImportantMemoryMutationDelta,
  registerResumedImportantMemorySession,
  seedImportantMemorySessionBaselines,
  type BuildImportantMemoryPrefixResult,
  type ImportantMemoryResetReason,
} from '../context/important-memory-injection.js';
import { getAuthenticatedCapabilityOwner } from '../capability/capability-authorization.js';
import { getLocalOrgUnitsSnapshot } from './org-units-local-store.js';
import { loadCredentials } from '../bind/bind-flow.js';
import { timelineEmitter } from './timeline-emitter.js';
import logger from '../util/logger.js';

export const IMPORTANT_MEMORY_MUTATION_HOOK_PATH = '/important-memory-event' as const;

export interface SilentCompactionRunExpectation {
  runId: string;
  scopeType?: string;
  scopeId?: string;
  newRevision?: number;
  /** Expected final active row state indexed by ID (created or auto-demoted rows). */
  expectedPostById?: Map<string, { fingerprint: string; updatedAt: number }>;
  /** IDs expected to disappear from active pool (archived/superseded by this run). */
  expectedRemovedIds?: Set<string>;
}

let syncTimer: ReturnType<typeof setTimeout> | null = null;
let syncInFlight = false;
let syncQueued = false;
let pendingSilentOnly = true;
const pendingSilentRunsByUser = new Map<string, Map<string, SilentCompactionRunExpectation>>();
const pendingGlobalSilentRunIds = new Set<string>();
let silentRunRegisterEpoch = 0;
const hydratedUsers = new Set<string>();
const importInFlightByUser = new Map<string, Promise<void>>();

export function resetImportantMemorySyncStateForTests(): void {
  hydratedUsers.clear();
  importInFlightByUser.clear();
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  syncInFlight = false;
  syncQueued = false;
  pendingSilentOnly = true;
  pendingSilentRunsByUser.clear();
  pendingGlobalSilentRunIds.clear();
  silentRunRegisterEpoch = 0;
}

export function registerSilentCompactionRun(
  userId: string,
  expectation: SilentCompactionRunExpectation,
): void {
  const cleanUserId = userId.trim();
  const cleanRunId = expectation.runId.trim();
  if (!cleanUserId || !cleanRunId) return;
  let userMap = pendingSilentRunsByUser.get(cleanUserId);
  if (!userMap) {
    userMap = new Map();
    pendingSilentRunsByUser.set(cleanUserId, userMap);
  }
  userMap.set(cleanRunId, expectation);
  silentRunRegisterEpoch += 1;
}

/** Queue a compact run ID received from server WS push until the next reconcile resolves its snapshots. */
export function registerSilentCompactionRunId(runId: string, userId?: string): void {
  const cleanRunId = runId.trim();
  if (!cleanRunId) return;
  if (userId?.trim()) {
    registerSilentCompactionRun(userId.trim(), { runId: cleanRunId });
    return;
  }
  pendingGlobalSilentRunIds.add(cleanRunId);
  silentRunRegisterEpoch += 1;
}

function buildExpectationFromRunDetail(detail: CompactionRunDetailResponse): SilentCompactionRunExpectation {
  const expectedPostById = new Map<string, { fingerprint: string; updatedAt: number }>();
  const expectedRemovedIds = new Set<string>();
  for (const snap of detail.afterSnapshots ?? []) {
    if (snap.status === 'active') {
      expectedPostById.set(snap.id, { fingerprint: snap.fingerprint, updatedAt: snap.updatedAt });
    }
  }
  for (const snap of detail.beforeSnapshots ?? []) {
    if (snap.postStatus && snap.postStatus !== 'active') {
      expectedRemovedIds.add(snap.id);
    } else if (snap.postFingerprint && snap.postUpdatedAt !== undefined) {
      expectedPostById.set(snap.id, { fingerprint: snap.postFingerprint, updatedAt: snap.postUpdatedAt });
    }
  }
  return {
    runId: detail.run.id,
    scopeType: detail.run.scopeType,
    scopeId: detail.run.scopeId,
    newRevision: detail.run.newRevision,
    expectedPostById,
    expectedRemovedIds,
  };
}

async function fetchSilentRunDetail(options: {
  workerUrl: string;
  serverId: string;
  token: string;
  runId: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; detail: CompactionRunDetailResponse | null } | { ok: false }> {
  const fetcher = options.fetchImpl ?? fetch;
  const path = `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.RUN_DETAIL_PREFIX}${encodeURIComponent(options.runId)}`;
  const url = `${daemonApiUrl(options.workerUrl, 'GET', path)}?serverId=${encodeURIComponent(options.serverId)}`;
  try {
    const res = await fetcher(url, {
      method: 'GET',
      headers: daemonServerAuthHeaders({ serverId: options.serverId, token: options.token }),
    });
    if (res.status === 404) return { ok: true, detail: null };
    if (!res.ok) return { ok: false };
    const detail = (await res.json()) as CompactionRunDetailResponse;
    return { ok: true, detail };
  } catch {
    return { ok: false };
  }
}

/**
 * Trigger the one-time legacy observation import (deduped per account/server;
 * persistent watermark skips completed accounts and retries incomplete batches)
 * plus a non-blocking background cache reconciliation.
 */
export function triggerAuthenticatedAccountMemorySyncAndImport(options: {
  workerUrl: string;
  serverId: string;
  token: string;
  userId: string;
  delayMs?: number;
  runImport?: (opts: { workerUrl: string; serverId: string; token: string; userId: string }) => Promise<unknown>;
}): Promise<void> {
  const cleanUserId = options.userId.trim();
  if (!cleanUserId || !options.workerUrl || !options.serverId || !options.token) {
    return Promise.resolve();
  }
  scheduleImportantMemoryBackgroundSync(options.delayMs ?? 500);
  const flightKey = `${cleanUserId}\0${options.serverId}`;
  const existing = importInFlightByUser.get(flightKey);
  if (existing) return existing;
  const run = (async () => {
    try {
      if (options.runImport) {
        await options.runImport({
          workerUrl: options.workerUrl,
          serverId: options.serverId,
          token: options.token,
          userId: cleanUserId,
        });
      } else {
        const { runOneTimeLegacyObservationImport } = await import('../context/important-memory-legacy-import.js');
        await runOneTimeLegacyObservationImport({
          workerUrl: options.workerUrl,
          serverId: options.serverId,
          token: options.token,
          userId: cleanUserId,
        });
      }
    } catch (err) {
      logger.debug({ err, serverId: options.serverId }, 'one-time legacy observation import skipped');
    } finally {
      importInFlightByUser.delete(flightKey);
    }
  })();
  importInFlightByUser.set(flightKey, run);
  return run;
}

function diffRecordsToDeltas(
  previous: readonly ImportantMemoryRecord[],
  current: readonly ImportantMemoryRecord[],
): ImportantMemoryDeltaItem[] {
  const prevById = new Map(previous.map((r) => [r.id, r]));
  const currById = new Map(current.map((r) => [r.id, r]));
  const deltas: ImportantMemoryDeltaItem[] = [];

  for (const row of current) {
    const old = prevById.get(row.id);
    if (!old) {
      deltas.push({
        id: row.id,
        change: 'added',
        scopeType: row.scopeType,
        scopeId: row.scopeId,
        tier: row.tier,
        title: row.title,
        content: row.content,
        category: row.category,
        topicKey: row.topicKey,
        locked: row.locked,
        updatedAt: row.updatedAt,
      });
      continue;
    }
    const scopeMoved = old.scopeType !== row.scopeType || old.scopeId !== row.scopeId;
    if (scopeMoved) {
      deltas.push({
        id: row.id,
        change: 'updated',
        scopeType: row.scopeType,
        scopeId: row.scopeId,
        previousScopeType: old.scopeType,
        previousScopeId: old.scopeId,
        previousTitle: old.title,
        tier: row.tier,
        title: row.title,
        content: row.content,
        category: row.category,
        topicKey: row.topicKey,
        locked: row.locked,
        updatedAt: row.updatedAt,
      });
      continue;
    }
    const changed =
      old.updatedAt !== row.updatedAt
      || old.title !== row.title
      || old.content !== row.content
      || old.tier !== row.tier
      || old.locked !== row.locked;
    if (changed) {
      deltas.push({
        id: row.id,
        change: 'updated',
        scopeType: row.scopeType,
        scopeId: row.scopeId,
        tier: row.tier,
        title: row.title,
        content: row.content,
        category: row.category,
        topicKey: row.topicKey,
        locked: row.locked,
        updatedAt: row.updatedAt,
      });
    }
  }

  for (const old of previous) {
    if (!currById.has(old.id)) {
      deltas.push({
        id: old.id,
        change: 'removed',
        scopeType: old.scopeType,
        scopeId: old.scopeId,
        tier: old.tier,
        title: old.title,
        locked: old.locked,
        updatedAt: old.updatedAt,
      });
    }
  }

  return deltas;
}

export async function runReconcileSyncForAccount(options: {
  workerUrl: string;
  serverId: string;
  token: string;
  userId: string;
  silentCompaction?: boolean;
  silentRunIds?: readonly string[];
  silentExpectations?: readonly SilentCompactionRunExpectation[];
  fetchImpl?: typeof fetch;
  dbPath?: string;
}): Promise<{ reconciled: boolean; emittedDeltas: number }> {
  const cleanUserId = options.userId.trim();
  if (!cleanUserId) return { reconciled: false, emittedDeltas: 0 };

  // Snapshot pending silent expectations for this account WITHOUT consuming them
  // until both snapshot resolution and sync succeed!
  const collectCandidates = (target: Map<string, SilentCompactionRunExpectation>) => {
    const userMap = pendingSilentRunsByUser.get(cleanUserId);
    if (userMap) {
      for (const [rid, exp] of userMap) target.set(rid, exp);
    }
    for (const rid of pendingGlobalSilentRunIds) {
      if (!target.has(rid)) target.set(rid, { runId: rid });
    }
    for (const rid of options.silentRunIds ?? []) {
      const clean = rid.trim();
      if (clean && !target.has(clean)) target.set(clean, { runId: clean });
    }
    for (const exp of options.silentExpectations ?? []) {
      if (exp.runId.trim()) target.set(exp.runId.trim(), exp);
    }
  };

  const candidateMap = new Map<string, SilentCompactionRunExpectation>();
  const resolvedById = new Map<string, SilentCompactionRunExpectation>();
  const droppedRunIds = new Set<string>();
  const resolveMissingCandidates = async (): Promise<boolean> => {
    const userMap = pendingSilentRunsByUser.get(cleanUserId);
    for (const [rid, exp] of candidateMap) {
      if (resolvedById.has(rid) || droppedRunIds.has(rid)) continue;
      if (exp.expectedPostById || exp.expectedRemovedIds) {
        resolvedById.set(rid, exp);
        continue;
      }
      const fetched = await fetchSilentRunDetail({
        workerUrl: options.workerUrl,
        serverId: options.serverId,
        token: options.token,
        runId: rid,
        fetchImpl: options.fetchImpl,
      });
      if (!fetched.ok) return false;
      if (!fetched.detail) {
        droppedRunIds.add(rid);
        continue;
      }
      const resolved = buildExpectationFromRunDetail(fetched.detail);
      resolvedById.set(rid, resolved);
      if (userMap?.has(rid)) userMap.set(rid, resolved);
    }
    return true;
  };

  // Fetch snapshot WITHOUT mutating SQLite cache until all concurrent silent runs
  // arriving during the fetch are resolved and covered! If a new run arrives or
  // detail lookup fails, discard the unpublished snapshot so SQLite stays intact
  // and retries deliver every normal write delta exactly once.
  const maxAttempts = 4;
  let snapshot: FetchImportantMemoriesSnapshotResult | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    // Capture epoch BEFORE collectCandidates so runs arriving during EITHER
    // run-detail GETs OR the snapshot GET trigger a fresh collect+resolve pass!
    const epochAtAttemptStart = silentRunRegisterEpoch;
    collectCandidates(candidateMap);
    if (!(await resolveMissingCandidates())) {
      return { reconciled: false, emittedDeltas: 0 };
    }
    if (silentRunRegisterEpoch !== epochAtAttemptStart) {
      continue;
    }
    const candidateSnapshot = await fetchImportantMemoriesSnapshot({
      workerUrl: options.workerUrl,
      serverId: options.serverId,
      token: options.token,
      userId: cleanUserId,
      sharedSession: false,
      fetchImpl: options.fetchImpl,
      dbPath: options.dbPath,
    });
    if (!candidateSnapshot.ok || !candidateSnapshot.allPagesOk) {
      return { reconciled: false, emittedDeltas: 0 };
    }
    if (silentRunRegisterEpoch !== epochAtAttemptStart) {
      // A silent run arrived while fetching the list — discard the unpublished
      // snapshot and retry so both detail resolution and snapshot cover it.
      continue;
    }
    snapshot = candidateSnapshot;
    break;
  }
  if (!snapshot) {
    return { reconciled: false, emittedDeltas: 0 };
  }

  // Determine which resolved runs are ACTUALLY covered by this snapshot so a
  // stale pre-compaction snapshot (e.g. A+B when run produced C) NEVER consumes
  // the run prematurely!
  const snapshotIds = new Set(snapshot.collected.map((r) => r.id));
  const coveredRunIds = new Set<string>();
  const resolvedExpectations: SilentCompactionRunExpectation[] = [];
  for (const [rid, exp] of resolvedById) {
    let covered = true;
    if (exp.scopeType !== undefined && exp.newRevision !== undefined) {
      const revRow = snapshot.revisions.find((r) => r.scopeType === exp.scopeType && r.scopeId === (exp.scopeId ?? ''));
      if (revRow && revRow.revision < exp.newRevision) covered = false;
    }
    if (covered && exp.expectedRemovedIds && exp.expectedRemovedIds.size > 0) {
      for (const removedId of exp.expectedRemovedIds) {
        if (snapshotIds.has(removedId)) {
          covered = false;
          break;
        }
      }
    }
    if (covered) {
      coveredRunIds.add(rid);
      resolvedExpectations.push(exp);
    }
  }

  // Atomically publish the validated snapshot to SQLite NOW (after all guards passed!).
  const diff = applyImportantMemoriesSnapshot(snapshot, {
    workerUrl: options.workerUrl,
    serverId: options.serverId,
    token: options.token,
    userId: cleanUserId,
    sharedSession: false,
    dbPath: options.dbPath,
  });
  if (!diff.reconciled) {
    return { reconciled: false, emittedDeltas: 0 };
  }
  const userRunMap = pendingSilentRunsByUser.get(cleanUserId);

  const matchesSilentActiveRow = (row: ImportantMemoryRecord): boolean => {
    if (resolvedExpectations.length === 0) return false;
    const fp = buildMemoryRowFingerprint(row);
    for (const exp of resolvedExpectations) {
      const expected = exp.expectedPostById?.get(row.id);
      if (expected && expected.fingerprint === fp && expected.updatedAt === row.updatedAt) {
        return true;
      }
    }
    return false;
  };
  const matchesSilentRemovedId = (id: string): boolean => {
    for (const exp of resolvedExpectations) {
      if (exp.expectedRemovedIds?.has(id)) return true;
    }
    return false;
  };

  const currById = new Map(diff.current.map((r) => [r.id, r]));
  const isInitialEmptyHydration = !hydratedUsers.has(cleanUserId) && diff.previous.length === 0;
  hydratedUsers.add(cleanUserId);

  let emittedDeltas = 0;
  if (isInitialEmptyHydration) {
    // Filter out rows whose exact final fingerprint came from a pending silent
    // compaction run BEFORE seeding baselines so active fresh sessions never see
    // pure compaction artifacts as new deltas.
    const seedRows = resolvedExpectations.length > 0
      ? diff.current.filter((row) => !matchesSilentActiveRow(row))
      : (options.silentCompaction === true && candidateMap.size === 0 ? [] : diff.current);
    emittedDeltas = seedImportantMemorySessionBaselines(cleanUserId, seedRows);
  } else if (options.silentCompaction === true && resolvedExpectations.length === 0 && candidateMap.size === 0) {
    emittedDeltas = 0;
  } else {
    const deltas = diffRecordsToDeltas(diff.previous, diff.current);
    for (const delta of deltas) {
      if (delta.change === 'removed') {
        if (matchesSilentRemovedId(delta.id)) continue;
      } else {
        const currentRow = currById.get(delta.id);
        if (currentRow && matchesSilentActiveRow(currentRow)) continue;
      }
      emittedDeltas += recordImportantMemoryMutationDelta(delta, { ownerUserId: cleanUserId });
    }
  }

  // Consume ONLY covered or dropped (404) silent runs; leave uncovered newer runs pending!
  for (const rid of [...coveredRunIds, ...droppedRunIds]) {
    userRunMap?.delete(rid);
    pendingGlobalSilentRunIds.delete(rid);
  }
  if (userRunMap && userRunMap.size === 0) {
    pendingSilentRunsByUser.delete(cleanUserId);
  }

  return { reconciled: true, emittedDeltas };
}

async function runReconcileSync(): Promise<void> {
  if (syncInFlight) {
    syncQueued = true;
    return;
  }
  syncInFlight = true;
  const silentCompaction = pendingSilentOnly;
  pendingSilentOnly = true;
  try {
    const creds = await loadCredentials();
    if (!creds?.serverId || !creds.workerUrl || !creds.token) return;
    const ownerUserId = getAuthenticatedCapabilityOwner(creds.serverId)?.trim();
    if (!ownerUserId) return;
    await runReconcileSyncForAccount({
      workerUrl: creds.workerUrl,
      serverId: creds.serverId,
      token: creds.token,
      userId: ownerUserId,
      silentCompaction,
    });
  } catch (err) {
    logger.debug({ err }, 'important_memories background sync skipped');
  } finally {
    syncInFlight = false;
    if (syncQueued) {
      syncQueued = false;
      scheduleImportantMemoryBackgroundSync(150, {
        silentCompaction: pendingSilentOnly,
      });
    }
  }
}

export function scheduleImportantMemoryBackgroundSync(
  delayMs = 250,
  options?: { silentCompaction?: boolean; compactionRunId?: string; userId?: string },
): void {
  const isSilent = options?.silentCompaction === true;
  if (isSilent && options?.compactionRunId) {
    registerSilentCompactionRunId(options.compactionRunId, options.userId);
  }
  if (!isSilent) {
    pendingSilentOnly = false;
  } else if (!syncTimer) {
    pendingSilentOnly = true;
  }
  if (syncTimer) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void runReconcileSync();
  }, Math.max(0, delayMs));
  syncTimer.unref?.();
}

export function handleImportantMemoryInvalidated(cmd: Record<string, unknown>): void {
  const action = typeof cmd.action === 'string' ? cmd.action : '';
  const silentCompaction = cmd.silentCompaction === true;
  const compactionRunId = typeof cmd.compactionRunId === 'string' && cmd.compactionRunId.trim()
    ? cmd.compactionRunId.trim()
    : undefined;
  scheduleImportantMemoryBackgroundSync(200, { silentCompaction, compactionRunId });

  // Schedule 30s-debounced async compaction for every Web/cross-device mutation
  // except `compact` itself (preventing self-triggering loops).
  if (
    action !== 'compact'
    && isImportantMemoryScopeType(cmd.scopeType)
    && typeof cmd.scopeId === 'string'
  ) {
    scheduleImportantMemoryCompaction(cmd.scopeType, cmd.scopeId);
  }
}

/**
 * Handle server-forwarded RPC requests for manual subscription LLM compaction
 * and read-only legacy preference classification.
 * NOTE: `serverLink.send(...)` expects a plain object (NOT a JSON string), because
 * `stringifyForServerSend` spreads the object before calling `JSON.stringify`.
 */
export async function handleImportantMemoryCompactionRequest(
  cmd: Record<string, unknown>,
  serverLink: { send: (msg: Record<string, unknown>) => unknown },
): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId.trim() : '';
  if (!requestId) return;
  const op = typeof cmd.op === 'string' ? cmd.op : '';
  try {
    if (op === 'compact_now') {
      if (!isImportantMemoryScopeType(cmd.scopeType)) {
        serverLink.send({
          type: IMPORTANT_MEMORY_COMPACTION_WS.RESPONSE,
          requestId,
          ok: false,
          errorCode: 'important_memory_invalid_scope',
        });
        return;
      }
      const scopeId = typeof cmd.scopeId === 'string' ? cmd.scopeId : '';
      const sharedSession = cmd.sharedSession === true;
      const result = await runImportantMemoryCompactionNow(cmd.scopeType, scopeId, 'manual', { sharedSession });
      serverLink.send({
        type: IMPORTANT_MEMORY_COMPACTION_WS.RESPONSE,
        requestId,
        ok: result.status !== 'failed',
        ...result,
      });
      return;
    }
    if (op === 'classify_legacy_prefs') {
      const content = typeof cmd.content === 'string' ? cmd.content : '';
      const preview = await classifyLegacyPreferencesPreview(content);
      serverLink.send({
        type: IMPORTANT_MEMORY_COMPACTION_WS.RESPONSE,
        requestId,
        ok: true,
        items: preview.items,
        classifiedBy: preview.classifiedBy ?? 'deterministic',
      });
      return;
    }
    serverLink.send({
      type: IMPORTANT_MEMORY_COMPACTION_WS.RESPONSE,
      requestId,
      ok: false,
      errorCode: 'unknown_op',
    });
  } catch (err) {
    serverLink.send({
      type: IMPORTANT_MEMORY_COMPACTION_WS.RESPONSE,
      requestId,
      ok: false,
      errorCode: 'daemon_error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

export interface ImportantMemoryMutationHookPayload {
  sessionName?: string;
  ownerUserId?: string;
  delta?: ImportantMemoryDeltaItem;
  receipt?: ImportantMemoryReceiptPayload;
}

export function handleImportantMemoryMutationNotice(payload: ImportantMemoryMutationHookPayload): {
  queuedDeltaCount: number;
  emittedReceipt: boolean;
} {
  let queuedDeltaCount = 0;
  const cleanOwner = payload.ownerUserId?.trim() || null;
  if (payload.delta && cleanOwner) {
    queuedDeltaCount = recordImportantMemoryMutationDelta(payload.delta, {
      ownerUserId: cleanOwner,
    });
  }
  let emittedReceipt = false;
  if (payload.receipt && payload.sessionName?.trim()) {
    try {
      timelineEmitter.emit(
        payload.sessionName.trim(),
        IMPORTANT_MEMORY_RECEIPT_TIMELINE_EVENT,
        payload.receipt as unknown as Record<string, unknown>,
      );
      emittedReceipt = true;
    } catch {
      // Non-fatal timeline affordance.
    }
  }
  // Schedule async reconciliation + 30s-debounced consolidation per scope.
  scheduleImportantMemoryBackgroundSync(500);
  if (payload.delta && payload.delta.change !== 'removed') {
    scheduleImportantMemoryCompaction(payload.delta.scopeType, payload.delta.scopeId);
  }
  return { queuedDeltaCount, emittedReceipt };
}

export interface ResolveImportantMemoryPrefixForSessionParams {
  sessionName: string;
  reason: ImportantMemoryResetReason;
  identityText: string;
  serverId?: string;
  trustedOwnerId?: string;
  contextNamespace?: { scope?: string; projectId?: string; userId?: string } | null;
  projectName?: string | null;
  parentSession?: string | null;
  participantRestricted?: boolean;
}

function resolveSessionScopeContext(params: {
  sessionName: string;
  serverId?: string;
  trustedOwnerId?: string;
  contextNamespace?: { scope?: string; projectId?: string; userId?: string } | null;
  projectName?: string | null;
  parentSession?: string | null;
  participantRestricted?: boolean;
}): {
  cleanSession: string;
  sharedSession: boolean;
  ownerUserId: string | undefined;
  projectKey: string | null;
  orgUnitAncestorIds: string[];
} {
  const cleanSession = params.sessionName.trim();
  const sharedSession = resolveEffectiveSharedSession({
    participantRestricted: params.participantRestricted,
    namespaceScope: params.contextNamespace?.scope,
  });
  // Always keep the authenticated owner userId for account row filtering, even in shared sessions.
  const ownerUserId = params.trustedOwnerId?.trim()
    || params.contextNamespace?.userId?.trim()
    || (params.serverId ? getAuthenticatedCapabilityOwner(params.serverId)?.trim() : undefined)
    || undefined;
  const projectKey = sessionIdentityProjectKey({
    contextNamespace: params.contextNamespace ?? undefined,
    project: params.projectName ?? undefined,
  }) || null;
  const extracted = extractSessionOrgProjectKeys({
    projectName: params.projectName ?? undefined,
    contextNamespace: params.contextNamespace ?? undefined,
  });
  let orgUnitAncestorIds: string[] = [];
  try {
    const orgSnap = getLocalOrgUnitsSnapshot();
    if (orgSnap) {
      const boundUnitId = resolveSessionOrgUnitId(orgSnap.bindings, {
        serverId: params.serverId ?? null,
        sessionName: cleanSession,
        parentSession: params.parentSession ?? null,
        projectKey: extracted.projectKey ?? projectKey,
        canonicalProjectKey: extracted.canonicalProjectKey ?? null,
      });
      if (boundUnitId) {
        orgUnitAncestorIds = resolveOrgUnitAncestorChain(orgSnap.units, boundUnitId).map((u) => u.id);
      }
    }
  } catch {
    orgUnitAncestorIds = [];
  }
  return { cleanSession, sharedSession, ownerUserId, projectKey, orgUnitAncestorIds };
}

/**
 * Register a resumed session baseline without re-injecting `<important-memories>`.
 */
export function registerResumedImportantMemorySessionForRuntime(
  params: Omit<ResolveImportantMemoryPrefixForSessionParams, 'reason' | 'identityText'>,
): void {
  const ctx = resolveSessionScopeContext(params);
  registerResumedImportantMemorySession({
    sessionId: ctx.cleanSession,
    userId: ctx.ownerUserId,
    orgUnitAncestorIds: ctx.orgUnitAncestorIds,
    projectKey: ctx.projectKey,
    sharedSession: ctx.sharedSession,
  });
}

/**
 * Resolve canonical project key, authoritative local org-unit ancestor chain,
 * owner userId, and live sharedSession flag, then build the KV-cache-safe
 * `<important-memories>` prefix bounded by `10_000 - identityTokens`.
 */
export function resolveImportantMemoryPrefixForSession(
  params: ResolveImportantMemoryPrefixForSessionParams,
): BuildImportantMemoryPrefixResult {
  const ctx = resolveSessionScopeContext(params);
  return buildImportantMemoryPrefixForFreshStart({
    sessionId: ctx.cleanSession,
    reason: params.reason,
    identityText: params.identityText,
    userId: ctx.ownerUserId,
    orgUnitAncestorIds: ctx.orgUnitAncestorIds,
    projectKey: ctx.projectKey,
    sharedSession: ctx.sharedSession,
  });
}
