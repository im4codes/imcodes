/**
 * KV-prefix-cache-safe Important Memory injection tracker.
 *
 * Design invariant:
 * - On fresh session start, post-`/compact`, model switch, or `/clear`, emit
 *   ONE stable `<important-memories>` prefix selected from the `always` pool
 *   within `computeEffectiveAlwaysBudget(identityTokens)` (`locked=true` exempt
 *   from demotion; independent floor guaranteed even for large identities;
 *   `project > sub-org > parent-org > user` precedence; `user` strictly omitted
 *   in multi-user shared sessions).
 * - On resumed conversations (`alreadyInjected === true`), register the session
 *   baseline via `registerResumedImportantMemorySession` so future mutations
 *   still deliver one-shot `<memory-delta>` notes without re-emitting the prefix.
 * - On ordinary turns, NEVER rewrite or re-emit `<important-memories>`.
 * - Mid-session mutations queue versioned one-shot `<memory-delta>` entries,
 *   deduplicated by `(id, fingerprint)` across both pre-ACK and post-ACK replays.
 *   Prompt assembly uses `peekPendingMemoryDelta` (non-destructive) and the
 *   runtime calls `ackPendingMemoryDelta(sessionId, upToSeq)` ONLY after the
 *   provider send succeeds.
 * - Sessions are strictly isolated by `ownerUserId` AND `sharedSession`.
 */

import { createHash } from 'node:crypto';
import {
  IMPORTANT_MEMORY_SCOPE_TYPES,
  IMPORTANT_MEMORY_STATUSES,
  estimateMemoryTokens,
  renderImportantMemoriesBlock,
  renderMemoryDeltaBlock,
  selectEffectiveAlwaysMemories,
  type ImportantMemoryDeltaItem,
  type ImportantMemoryRecord,
} from '../../shared/important-memory.js';
import { listCachedImportantMemories } from './important-memory-cache.js';

export type ImportantMemoryResetReason = 'session_start' | 'compact' | 'model_switch' | 'clear';

interface SequencedDelta {
  seq: number;
  fingerprint: string;
  backfill?: boolean;
  item: ImportantMemoryDeltaItem;
}

interface SessionInjectionState {
  prefixText: string;
  prefixHash: string;
  identityTokens: number;
  lastReason: ImportantMemoryResetReason | 'resumed';
  userId: string | null;
  sharedSession: boolean;
  orgUnitAncestorIds: string[];
  projectKey: string | null;
  itemRevisions: Map<string, number>;
  seenFingerprints: Map<string, string>;
  pendingDeltas: SequencedDelta[];
  nextSeq: number;
  registeredAt: number;
  updatedAt: number;
}

const MAX_PENDING_DELTAS_PER_SESSION = 32;
const MAX_SEEN_FINGERPRINTS_PER_SESSION = 128;
const sessionStates = new Map<string, SessionInjectionState>();

function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

function deltaDedupKey(delta: Pick<ImportantMemoryDeltaItem, 'id' | 'scopeType' | 'scopeId'>): string {
  return `${delta.id}\0${delta.scopeType}\0${delta.scopeId}`;
}

function deltaFingerprint(delta: ImportantMemoryDeltaItem): string {
  return hashText(JSON.stringify([
    delta.id,
    delta.change,
    delta.scopeType,
    delta.scopeId,
    delta.tier,
    delta.title,
    delta.content ?? '',
    Boolean(delta.locked),
    delta.updatedAt ?? '',
  ]));
}

function rememberFingerprint(state: SessionInjectionState, key: string, fp: string): void {
  if (state.seenFingerprints.has(key)) {
    state.seenFingerprints.delete(key);
  }
  if (state.seenFingerprints.size >= MAX_SEEN_FINGERPRINTS_PER_SESSION) {
    const oldest = state.seenFingerprints.keys().next().value;
    if (oldest !== undefined) state.seenFingerprints.delete(oldest);
  }
  state.seenFingerprints.set(key, fp);
}

export interface BuildImportantMemoryPrefixParams {
  sessionId: string;
  reason: ImportantMemoryResetReason;
  identityText?: string;
  identityTokens?: number;
  userId?: string;
  orgUnitAncestorIds?: readonly string[];
  projectKey?: string | null;
  sharedSession?: boolean;
  candidates?: readonly ImportantMemoryRecord[];
  dbPath?: string;
  now?: number;
}

export interface BuildImportantMemoryPrefixResult {
  prefixText: string;
  prefixHash: string;
  includedIds: string[];
  demotedIds: string[];
  usedTokens: number;
  budgetTokens: number;
}

/**
 * Register a resumed session baseline without re-emitting `<important-memories>`
 * so mid-session Web / MCP / cross-device mutations still emit one-shot deltas.
 */
export function registerResumedImportantMemorySession(params: {
  sessionId: string;
  userId?: string | null;
  orgUnitAncestorIds?: readonly string[];
  projectKey?: string | null;
  sharedSession?: boolean;
  dbPath?: string;
  now?: number;
}): void {
  const cleanSessionId = params.sessionId.trim();
  if (!cleanSessionId) return;
  const cleanUserId = params.userId?.trim() || null;
  const sharedSession = params.sharedSession === true || !cleanUserId;
  const orgUnitAncestorIds = [...(params.orgUnitAncestorIds ?? [])].map((s) => s.trim()).filter(Boolean);
  const projectKey = params.projectKey?.trim() || null;
  const now = params.now ?? Date.now();
  const existing = sessionStates.get(cleanSessionId);
  if (existing && existing.userId === cleanUserId) {
    existing.sharedSession = sharedSession;
    existing.orgUnitAncestorIds = orgUnitAncestorIds;
    existing.projectKey = projectKey;
    existing.updatedAt = now;
    return;
  }
  const itemRevisions = new Map<string, number>();
  if (cleanUserId) {
    const rows = listCachedImportantMemories({
      userId: cleanUserId,
      orgUnitIds: orgUnitAncestorIds,
      projectKey,
      status: IMPORTANT_MEMORY_STATUSES.ACTIVE,
      sharedSession,
      dbPath: params.dbPath,
      now,
    });
    for (const row of rows) {
      itemRevisions.set(row.id, row.updatedAt);
    }
  }
  sessionStates.set(cleanSessionId, {
    prefixText: '',
    prefixHash: '',
    identityTokens: 0,
    lastReason: 'resumed',
    userId: cleanUserId,
    sharedSession,
    orgUnitAncestorIds,
    projectKey,
    itemRevisions,
    seenFingerprints: new Map(),
    pendingDeltas: [],
    nextSeq: 1,
    registeredAt: now,
    updatedAt: now,
  });
}

/**
 * Build and snapshot the stable `<important-memories>` prefix for a fresh
 * session boundary (start / post-`/compact` / model switch / `/clear`).
 * Account row filtering AND shared-session `user` exclusion apply simultaneously.
 */
export function buildImportantMemoryPrefixForFreshStart(
  params: BuildImportantMemoryPrefixParams,
): BuildImportantMemoryPrefixResult {
  const now = params.now ?? Date.now();
  const cleanUserId = params.userId?.trim() || null;
  const sharedSession = params.sharedSession === true || (!cleanUserId && !params.candidates);
  const orgUnitAncestorIds = [...(params.orgUnitAncestorIds ?? [])].map((s) => s.trim()).filter(Boolean);
  const projectKey = params.projectKey?.trim() || null;
  const identityTokens = params.identityTokens !== undefined
    ? Math.max(0, Math.trunc(params.identityTokens))
    : estimateMemoryTokens(params.identityText ?? '');

  const rawCandidates = params.candidates
    ? [...params.candidates]
    : (cleanUserId
        ? listCachedImportantMemories({
            userId: cleanUserId,
            orgUnitIds: orgUnitAncestorIds,
            projectKey,
            status: IMPORTANT_MEMORY_STATUSES.ACTIVE,
            sharedSession,
            dbPath: params.dbPath,
            now,
          })
        : []);

  const selection = selectEffectiveAlwaysMemories(rawCandidates, {
    identityTokens,
    orgUnitAncestorIds,
    projectKey,
    sharedSession,
    now,
  });

  const prefixText = selection.budgetTokens > 0
    ? renderImportantMemoriesBlock(selection.effectiveAlways, {
        maxTokens: selection.budgetTokens,
      })
    : '';
  const prefixHash = hashText(prefixText);
  const itemRevisions = new Map<string, number>();
  for (const item of selection.effectiveAlways) {
    itemRevisions.set(item.id, item.updatedAt);
  }

  sessionStates.set(params.sessionId, {
    prefixText,
    prefixHash,
    identityTokens,
    lastReason: params.reason,
    userId: cleanUserId,
    sharedSession,
    orgUnitAncestorIds,
    projectKey,
    itemRevisions,
    seenFingerprints: new Map(),
    pendingDeltas: [],
    nextSeq: 1,
    registeredAt: now,
    updatedAt: now,
  });

  return {
    prefixText,
    prefixHash,
    includedIds: selection.effectiveAlways.map((m) => m.id),
    demotedIds: selection.demotedIds,
    usedTokens: estimateMemoryTokens(prefixText),
    budgetTokens: selection.budgetTokens,
  };
}

/** Return the snapshotted stable prefix metadata without altering it. */
export function getSessionImportantMemorySnapshot(sessionId: string): {
  prefixText: string;
  prefixHash: string;
  lastReason: ImportantMemoryResetReason | 'resumed';
  userId: string | null;
  pendingDeltaCount: number;
} | null {
  const state = sessionStates.get(sessionId);
  if (!state) return null;
  return {
    prefixText: state.prefixText,
    prefixHash: state.prefixHash,
    lastReason: state.lastReason,
    userId: state.userId,
    pendingDeltaCount: state.pendingDeltas.length,
  };
}

function deltaAppliesToSession(
  state: SessionInjectionState,
  delta: ImportantMemoryDeltaItem,
  ownerUserId?: string | null,
): boolean {
  // Strictly require matching non-empty ownerUserId on both sender and session.
  const cleanOwner = ownerUserId?.trim() || null;
  if (!cleanOwner || !state.userId || state.userId !== cleanOwner) {
    return false;
  }
  if (delta.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) {
    return !state.sharedSession;
  }
  if (delta.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT) {
    return state.orgUnitAncestorIds.includes(delta.scopeId);
  }
  if (delta.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT) {
    return Boolean(state.projectKey && state.projectKey === delta.scopeId);
  }
  return false;
}

/**
 * Reconcile initial cold-cache cloud hydration against registered sessions:
 * - Silently baselines historical rows (`updatedAt <= registeredAt` on resumed
 *   sessions, or historical `on_demand` rows on fresh sessions) so they never
 *   flood `<memory-delta>`.
 * - Emits one-shot deltas for any `always` item absent from a fresh session's
 *   prefix snapshot, or any item created/updated after the session registered.
 */
export function seedImportantMemorySessionBaselines(
  userId: string,
  records: readonly ImportantMemoryRecord[],
): number {
  const cleanUserId = userId.trim();
  if (!cleanUserId) return 0;
  const userRecords = records.filter((row) => row.userId === cleanUserId);
  let emitted = 0;

  for (const [, state] of sessionStates) {
    if (state.userId !== cleanUserId) continue;
    // Apply the exact same shared precedence, inheritance, expiration, and
    // identity-bounded budget rules as fresh-start prefix selection so lower
    // scopes overridden by a narrower topicKey are never emitted as deltas.
    const selection = selectEffectiveAlwaysMemories(userRecords, {
      identityTokens: state.identityTokens,
      orgUnitAncestorIds: state.orgUnitAncestorIds,
      projectKey: state.projectKey,
      sharedSession: state.sharedSession,
    });
    const effectiveAlwaysIds = new Set(selection.effectiveAlways.map((row) => row.id));
    const effectiveOnDemandIds = new Set(selection.effectiveOnDemand.map((row) => row.id));

    const realtimeCandidates: ImportantMemoryDeltaItem[] = [];
    const backfillCandidates: ImportantMemoryDeltaItem[] = [];

    for (const row of userRecords) {
      const priorRev = state.itemRevisions.get(row.id);
      const change: ImportantMemoryDeltaItem['change'] = priorRev === undefined ? 'added' : 'updated';
      const candidate: ImportantMemoryDeltaItem = {
        id: row.id,
        change,
        scopeType: row.scopeType,
        scopeId: row.scopeId,
        tier: row.tier,
        title: row.title,
        content: row.content,
        category: row.category,
        topicKey: row.topicKey,
        locked: row.locked,
        updatedAt: row.updatedAt,
      };
      if (!deltaAppliesToSession(state, candidate, cleanUserId)) continue;

      const isNewerThanRegistration = row.updatedAt > state.registeredAt;
      const isUpdatedSincePrior = priorRev !== undefined && row.updatedAt > priorRev;
      const isEffectiveAlways = effectiveAlwaysIds.has(row.id);
      const isEffectiveOnDemand = effectiveOnDemandIds.has(row.id);

      state.itemRevisions.set(row.id, row.updatedAt);

      if (isNewerThanRegistration || isUpdatedSincePrior) {
        if (isEffectiveAlways) {
          realtimeCandidates.push(candidate);
        } else if (isEffectiveOnDemand) {
          // Budget-demoted always items and un-overridden on_demand items emit
          // compact on_demand pointers (title + ID, no body).
          realtimeCandidates.push({
            ...candidate,
            tier: 'on_demand',
            content: undefined,
          });
        } else {
          // Overridden by a narrower scope or otherwise excluded from effective view.
          rememberFingerprint(state, deltaDedupKey(candidate), deltaFingerprint(candidate));
        }
      } else if (state.lastReason !== 'resumed' && priorRev === undefined && isEffectiveAlways) {
        // Historical effective always item missing from a cold-cache fresh start.
        backfillCandidates.push(candidate);
      } else {
        // Historical on_demand, resumed baseline, or overridden lower-scope row.
        rememberFingerprint(state, deltaDedupKey(candidate), deltaFingerprint(candidate));
      }
    }

    // Queue newest backfill items first (capped so realtime writes are never evicted),
    // while recording fingerprints for ALL skipped backfill items to prevent replay spam.
    const maxBackfill = Math.max(0, MAX_PENDING_DELTAS_PER_SESSION - realtimeCandidates.length);
    const orderedBackfill = [...backfillCandidates].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const keptBackfill = orderedBackfill.slice(0, maxBackfill);
    const skippedBackfill = orderedBackfill.slice(maxBackfill);
    for (const skipped of skippedBackfill) {
      rememberFingerprint(state, deltaDedupKey(skipped), deltaFingerprint(skipped));
    }
    for (const bf of keptBackfill.reverse()) {
      if (queueDeltaForSession(state, bf, true)) emitted += 1;
    }
    for (const rt of realtimeCandidates) {
      if (queueDeltaForSession(state, rt, false)) emitted += 1;
    }
  }
  return emitted;
}

function queueDeltaForSession(
  state: SessionInjectionState,
  delta: ImportantMemoryDeltaItem,
  backfill = false,
): boolean {
  const key = deltaDedupKey(delta);
  const fp = deltaFingerprint(delta);
  if (state.seenFingerprints.get(key) === fp) return false;
  rememberFingerprint(state, key, fp);

  const seq = state.nextSeq++;
  const existingIdx = state.pendingDeltas.findIndex(
    (entry) => entry.item.id === delta.id && entry.item.scopeType === delta.scopeType && entry.item.scopeId === delta.scopeId,
  );
  if (existingIdx >= 0) {
    state.pendingDeltas.splice(existingIdx, 1);
  }
  if (state.pendingDeltas.length >= MAX_PENDING_DELTAS_PER_SESSION) {
    // Always evict the oldest backfill entry first so real writes are never dropped.
    const backfillIdx = state.pendingDeltas.findIndex((entry) => entry.backfill === true);
    if (backfillIdx >= 0) {
      state.pendingDeltas.splice(backfillIdx, 1);
    } else {
      state.pendingDeltas.shift();
    }
  }
  state.pendingDeltas.push({ seq, fingerprint: fp, ...(backfill ? { backfill: true } : {}), item: delta });
  state.updatedAt = Date.now();
  return true;
}

/**
 * Queue a compact one-shot `<memory-delta>` for affected live sessions (or one
 * specific `targetSessionId`). Handles scope moves by computing old vs new
 * visibility per session (`removed` for old-only, `added` for new-only,
 * `updated` for both) and deduplicates per `(id, scopeType, scopeId, fingerprint)`.
 */
export function recordImportantMemoryMutationDelta(
  delta: ImportantMemoryDeltaItem,
  options?: { targetSessionId?: string; ownerUserId?: string | null },
): number {
  let queued = 0;
  const targets = options?.targetSessionId
    ? (sessionStates.has(options.targetSessionId) ? [[options.targetSessionId, sessionStates.get(options.targetSessionId)!] as const] : [])
    : [...sessionStates.entries()];
  const hasScopeMove = Boolean(
    delta.previousScopeType
    && (delta.previousScopeType !== delta.scopeType || (delta.previousScopeId ?? '') !== delta.scopeId),
  );
  for (const [, state] of targets) {
    if (hasScopeMove && delta.change === 'updated') {
      // Never spread new private title/content/metadata into the old-scope revocation.
      const oldScopeProbe: ImportantMemoryDeltaItem = {
        id: delta.id,
        change: 'removed',
        scopeType: delta.previousScopeType!,
        scopeId: delta.previousScopeId ?? '',
        tier: delta.tier,
        title: delta.previousTitle?.trim() || delta.id,
        locked: delta.locked,
        updatedAt: delta.updatedAt,
      };
      const matchesOld = deltaAppliesToSession(state, oldScopeProbe, options?.ownerUserId);
      const matchesNew = deltaAppliesToSession(state, delta, options?.ownerUserId);
      if (matchesOld && !matchesNew) {
        if (queueDeltaForSession(state, oldScopeProbe)) queued += 1;
      } else if (!matchesOld && matchesNew) {
        if (queueDeltaForSession(state, { ...delta, change: 'added' })) queued += 1;
      } else if (matchesOld && matchesNew) {
        if (queueDeltaForSession(state, delta)) queued += 1;
      }
      continue;
    }
    if (!deltaAppliesToSession(state, delta, options?.ownerUserId)) continue;
    if (queueDeltaForSession(state, delta)) queued += 1;
  }
  return queued;
}

/**
 * Non-destructive read of pending `<memory-delta>` entries for prompt assembly.
 * Call `ackPendingMemoryDelta(sessionId, upToSeq)` ONLY after the provider send
 * succeeds so failed sends retry cleanly and concurrent mutations are retained.
 */
export function peekPendingMemoryDelta(
  sessionId: string,
  options?: { sharedSession?: boolean; userId?: string | null },
): { text: string; upToSeq: number } {
  const state = sessionStates.get(sessionId);
  if (!state || state.pendingDeltas.length === 0) return { text: '', upToSeq: 0 };
  if (options?.userId && state.userId && options.userId !== state.userId) {
    return { text: '', upToSeq: 0 };
  }
  const shared = options?.sharedSession === true || state.sharedSession;
  const safe = shared
    ? state.pendingDeltas.filter((d) => d.item.scopeType !== IMPORTANT_MEMORY_SCOPE_TYPES.USER)
    : state.pendingDeltas;
  if (safe.length === 0) return { text: '', upToSeq: 0 };
  // Render realtime writes ahead of historical backfill so token caps never drop new writes.
  const realtime = safe.filter((d) => !d.backfill);
  const backfill = safe.filter((d) => d.backfill === true);
  const ordered = [...realtime, ...backfill];
  const upToSeq = Math.max(...safe.map((d) => d.seq));
  return {
    text: renderMemoryDeltaBlock(ordered.map((d) => d.item)),
    upToSeq,
  };
}

/** Acknowledge and remove delivered deltas up through `upToSeq` (inclusive). */
export function ackPendingMemoryDelta(sessionId: string, upToSeq: number): void {
  const state = sessionStates.get(sessionId);
  if (!state || upToSeq <= 0) return;
  state.pendingDeltas = state.pendingDeltas.filter((d) => d.seq > upToSeq);
}

/** Backward-compatible read-and-clear helper. */
export function consumePendingMemoryDelta(
  sessionId: string,
  options?: { sharedSession?: boolean; userId?: string | null },
): string {
  const { text, upToSeq } = peekPendingMemoryDelta(sessionId, options);
  if (upToSeq > 0) ackPendingMemoryDelta(sessionId, upToSeq);
  return text;
}

/** Drop all injection state for a specific user (e.g. account switch / sign-out). */
export function resetAccountImportantMemoryStates(userId: string): void {
  const clean = userId.trim();
  if (!clean) return;
  for (const [sessionId, state] of sessionStates) {
    if (state.userId === clean) sessionStates.delete(sessionId);
  }
}

export function resetSessionImportantMemoryState(sessionId: string): void {
  sessionStates.delete(sessionId);
}

export function resetAllImportantMemoryInjectionStatesForTests(): void {
  sessionStates.clear();
}
