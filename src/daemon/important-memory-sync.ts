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
  IMPORTANT_MEMORY_RECEIPT_TIMELINE_EVENT,
  resolveEffectiveSharedSession,
  type ImportantMemoryDeltaItem,
  type ImportantMemoryReceiptPayload,
  type ImportantMemoryRecord,
} from '../../shared/important-memory.js';
import {
  extractSessionOrgProjectKeys,
  resolveOrgUnitAncestorChain,
  resolveSessionOrgUnitId,
} from '../../shared/org-units.js';
import { sessionIdentityProjectKey } from '../../shared/session-identity.js';
import { syncImportantMemoriesWithDiff } from '../context/important-memory-cache.js';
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

let syncTimer: ReturnType<typeof setTimeout> | null = null;
let syncInFlight = false;
let syncQueued = false;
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
  fetchImpl?: typeof fetch;
  dbPath?: string;
}): Promise<{ reconciled: boolean; emittedDeltas: number }> {
  const cleanUserId = options.userId.trim();
  if (!cleanUserId) return { reconciled: false, emittedDeltas: 0 };
  const diff = await syncImportantMemoriesWithDiff({
    workerUrl: options.workerUrl,
    serverId: options.serverId,
    token: options.token,
    userId: cleanUserId,
    sharedSession: false,
    fetchImpl: options.fetchImpl,
    dbPath: options.dbPath,
  });
  if (!diff.reconciled) return { reconciled: false, emittedDeltas: 0 };
  const isInitialEmptyHydration = !hydratedUsers.has(cleanUserId) && diff.previous.length === 0;
  hydratedUsers.add(cleanUserId);
  if (isInitialEmptyHydration) {
    // Establish silent baseline for historical rows on resumed sessions while
    // still delivering new records created for fresh (`session_start`) sessions
    // or updated after a resumed session registered.
    const emittedDeltas = seedImportantMemorySessionBaselines(cleanUserId, diff.current);
    return { reconciled: true, emittedDeltas };
  }
  const deltas = diffRecordsToDeltas(diff.previous, diff.current);
  let emittedDeltas = 0;
  for (const delta of deltas) {
    emittedDeltas += recordImportantMemoryMutationDelta(delta, { ownerUserId: cleanUserId });
  }
  return { reconciled: true, emittedDeltas };
}

async function runReconcileSync(): Promise<void> {
  if (syncInFlight) {
    syncQueued = true;
    return;
  }
  syncInFlight = true;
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
    });
  } catch (err) {
    logger.debug({ err }, 'important_memories background sync skipped');
  } finally {
    syncInFlight = false;
    if (syncQueued) {
      syncQueued = false;
      scheduleImportantMemoryBackgroundSync(150);
    }
  }
}

export function scheduleImportantMemoryBackgroundSync(delayMs = 250): void {
  if (syncTimer) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void runReconcileSync();
  }, Math.max(0, delayMs));
  syncTimer.unref?.();
}

export function handleImportantMemoryInvalidated(_cmd: Record<string, unknown>): void {
  scheduleImportantMemoryBackgroundSync(200);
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
  // Schedule async reconciliation so cache converges across all scopes & devices.
  scheduleImportantMemoryBackgroundSync(500);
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
