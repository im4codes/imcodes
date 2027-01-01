/**
 * KV-prefix-cache-safe Knowledge Base L0 injection & one-shot `<knowledge-delta>` tracker.
 *
 * Design invariant:
 * - On fresh session start, post-`/compact`, model switch, or `/clear`, emit
 *   ONE stable `<knowledge-docs>` L0 block bounded by the remaining token
 *   budget after Identity + Always Important Memory (`<= 10_000` combined).
 * - On ordinary turns, NEVER rewrite or re-emit `<knowledge-docs>`.
 * - When mounts, excludes, or `inheritUserMounts` change mid-session, diff the
 *   previous vs next L0 snapshot per session and queue compact one-shot
 *   `<knowledge-delta>` items (non-destructive peek + exact-seq post-send ACK).
 * - Strictly isolated by `(sessionId, ownerUserId, sharedSession, scope, audienceDigest)`.
 * - Revocations and audience transitions never leak old titles, counts, or summaries.
 */

import {
  KNOWLEDGE_MOUNT_L0_MAX_TOKENS,
  renderKnowledgeDeltaBlockWithMeta,
  renderKnowledgeDocsBlock,
  type KnowledgeDeltaItem,
  type KnowledgeL0Entry,
  type KnowledgeL0Resolution,
} from '../../shared/knowledge-mounts.js';
import { estimateMemoryTokens } from '../../shared/important-memory.js';

interface SequencedKnowledgeDelta {
  seq: number;
  audienceDigest: string | null;
  item: KnowledgeDeltaItem;
}

interface SessionKnowledgeState {
  userId: string | null;
  sharedSession: boolean;
  orgUnitAncestorIds: string[];
  projectKey: string | null;
  serverId: string | null;
  audienceDigest: string | null;
  fingerprint: string;
  entriesByKey: Map<string, KnowledgeL0Entry>;
  pendingDeltas: SequencedKnowledgeDelta[];
  nextSeq: number;
  dirty: boolean;
  /** True only after a valid non-fail_closed L0 snapshot has been established for this session. */
  hasValidBaseline: boolean;
  /** Monotonic state revision incremented on invalidations, resets, and scope changes. */
  revision: number;
  /** Incremented only when a real invalidation event arrives after resume/baseline registration. */
  mutationEventsSinceBaseline: number;
  updatedAt: number;
}

const MAX_PENDING_DELTAS = 48;
const sessionStates = new Map<string, SessionKnowledgeState>();
let globalInvalidationEpoch = 0;
const sessionInvalidationEpochs = new Map<string, number>();

export interface KnowledgeInvalidationGeneration {
  global: number;
  session: number;
  revision: number;
}

/**
 * Snapshot the monotonic invalidation generation BEFORE starting any async fetch
 * (including fresh startup/rebuild before a session entry even exists).
 */
export function getKnowledgeInvalidationGeneration(sessionId: string): KnowledgeInvalidationGeneration {
  const clean = sessionId.trim();
  return {
    global: globalInvalidationEpoch,
    session: sessionInvalidationEpochs.get(clean) ?? 0,
    revision: sessionStates.get(clean)?.revision ?? 0,
  };
}

/**
 * Return true if an invalidation event or state mutation occurred since `gen`
 * was captured, indicating an in-flight response must be discarded.
 */
export function isKnowledgeInvalidationStale(
  sessionId: string,
  gen: KnowledgeInvalidationGeneration,
): boolean {
  const cur = getKnowledgeInvalidationGeneration(sessionId);
  return cur.global !== gen.global || cur.session !== gen.session || cur.revision !== gen.revision;
}

function entryKey(entry: KnowledgeL0Entry): string {
  return entry.kind === 'folder' ? `folder:${entry.folderId}` : `doc:${entry.docId}`;
}

function normalizeScopeIds(ids?: readonly string[]): string[] {
  return [...new Set((ids ?? []).map((s) => s.trim()).filter(Boolean))].sort();
}

function sameScope(
  a: { orgUnitAncestorIds: readonly string[]; projectKey: string | null },
  b: { orgUnitAncestorIds: readonly string[]; projectKey: string | null },
): boolean {
  if ((a.projectKey ?? null) !== (b.projectKey ?? null)) return false;
  const aIds = normalizeScopeIds(a.orgUnitAncestorIds);
  const bIds = normalizeScopeIds(b.orgUnitAncestorIds);
  if (aIds.length !== bIds.length) return false;
  return aIds.every((id, idx) => id === bIds[idx]);
}

function entriesEqual(a: KnowledgeL0Entry, b: KnowledgeL0Entry): boolean {
  if (a.kind !== b.kind) return false;
  if (a.scopeType !== b.scopeType || a.scopeId !== b.scopeId) return false;
  if (a.kind === 'folder' && b.kind === 'folder') {
    return a.name === b.name
      && a.accessibleDocCount === b.accessibleDocCount
      && a.sampleDocNames.join('\0') === b.sampleDocNames.join('\0');
  }
  if (a.kind === 'doc' && b.kind === 'doc') {
    return a.name === b.name
      && a.summary === b.summary
      && a.updatedAt === b.updatedAt;
  }
  return false;
}

function toDeltaItem(change: KnowledgeDeltaItem['change'], entry: KnowledgeL0Entry): KnowledgeDeltaItem {
  if (change === 'removed') {
    // Sanitized invalidation hint only: never carry prior titles, counts, or summaries.
    return {
      key: entryKey(entry),
      change: 'removed',
      kind: entry.kind,
      targetId: entry.kind === 'folder' ? entry.folderId : entry.docId,
      name: '',
      scopeType: entry.scopeType,
      scopeId: entry.scopeId,
    };
  }
  if (entry.kind === 'folder') {
    return {
      key: entryKey(entry),
      change,
      kind: 'folder',
      targetId: entry.folderId,
      name: entry.name,
      scopeType: entry.scopeType,
      scopeId: entry.scopeId,
      accessibleDocCount: entry.accessibleDocCount,
    };
  }
  return {
    key: entryKey(entry),
    change,
    kind: 'doc',
    targetId: entry.docId,
    name: entry.name,
    scopeType: entry.scopeType,
    scopeId: entry.scopeId,
    summary: entry.summary,
    updatedAt: entry.updatedAt,
  };
}

/**
 * Snapshot the L0 resolution for a fresh session boundary and render the
 * bounded `<knowledge-docs>` prefix block.
 */
export function buildKnowledgeDocsPrefixForFreshStart(params: {
  sessionId: string;
  resolution: KnowledgeL0Resolution;
  userId?: string | null;
  sharedSession?: boolean;
  orgUnitAncestorIds?: readonly string[];
  projectKey?: string | null;
  serverId?: string | null;
  maxTokens?: number;
}): { prefixText: string; usedTokens: number; fingerprint: string } {
  const cleanSessionId = params.sessionId.trim();
  const maxTokens = Math.max(
    0,
    Math.min(params.maxTokens ?? KNOWLEDGE_MOUNT_L0_MAX_TOKENS, KNOWLEDGE_MOUNT_L0_MAX_TOKENS),
  );
  const isFailClosed = params.resolution.fingerprint === 'fail_closed'
    || params.resolution.audienceDigest === 'fail_closed';
  const safeEntries = isFailClosed ? [] : params.resolution.entries;
  const prefixText = maxTokens > 0 && !isFailClosed
    ? renderKnowledgeDocsBlock(safeEntries, {
        maxTokens,
        visibility: params.resolution.visibility,
      })
    : '';
  const entriesByKey = new Map<string, KnowledgeL0Entry>();
  for (const e of safeEntries) {
    entriesByKey.set(entryKey(e), e);
  }
  if (cleanSessionId) {
    const prevRev = sessionStates.get(cleanSessionId)?.revision ?? 0;
    sessionStates.set(cleanSessionId, {
      userId: params.userId?.trim() || null,
      sharedSession: Boolean(params.sharedSession) || params.resolution.visibility === 'shared_common',
      orgUnitAncestorIds: [...(params.orgUnitAncestorIds ?? [])].map((s) => s.trim()).filter(Boolean),
      projectKey: params.projectKey?.trim() || null,
      serverId: params.serverId?.trim() || null,
      audienceDigest: params.resolution.audienceDigest ?? null,
      fingerprint: params.resolution.fingerprint,
      entriesByKey,
      pendingDeltas: [],
      nextSeq: 1,
      dirty: isFailClosed,
      hasValidBaseline: !isFailClosed,
      revision: prevRev + 1,
      mutationEventsSinceBaseline: 0,
      updatedAt: Date.now(),
    });
  }
  return {
    prefixText,
    usedTokens: estimateMemoryTokens(prefixText),
    fingerprint: params.resolution.fingerprint,
  };
}

/**
 * Register a resumed session scope baseline so mid-session mount updates still
 * emit one-shot `<knowledge-delta>` without re-emitting `<knowledge-docs>`.
 */
export function registerResumedKnowledgeSession(params: {
  sessionId: string;
  userId?: string | null;
  sharedSession?: boolean;
  orgUnitAncestorIds?: readonly string[];
  projectKey?: string | null;
  serverId?: string | null;
  resolution?: KnowledgeL0Resolution;
}): void {
  const cleanSessionId = params.sessionId.trim();
  if (!cleanSessionId) return;
  const cleanUserId = params.userId?.trim() || null;
  const nextShared = Boolean(params.sharedSession) || params.resolution?.visibility === 'shared_common';
  const nextOrgIds = [...(params.orgUnitAncestorIds ?? [])].map((s) => s.trim()).filter(Boolean);
  const nextProjectKey = params.projectKey?.trim() || null;
  const existing = sessionStates.get(cleanSessionId);
  const sameBinding = Boolean(
    existing
    && existing.userId === cleanUserId
    && existing.sharedSession === nextShared
    && sameScope(existing, { orgUnitAncestorIds: nextOrgIds, projectKey: nextProjectKey }),
  );
  const entriesByKey = new Map<string, KnowledgeL0Entry>();
  if (params.resolution) {
    if (params.resolution.fingerprint !== 'fail_closed' && params.resolution.audienceDigest !== 'fail_closed') {
      for (const e of params.resolution.entries) {
        entriesByKey.set(entryKey(e), e);
      }
    }
  } else if (sameBinding && existing) {
    for (const [k, v] of existing.entriesByKey) {
      entriesByKey.set(k, v);
    }
  }
  const nextAudience = params.resolution?.audienceDigest ?? (sameBinding ? existing?.audienceDigest ?? null : null);
  const hasValidRes = Boolean(
    params.resolution
    && params.resolution.fingerprint !== 'fail_closed'
    && params.resolution.audienceDigest !== 'fail_closed',
  );
  const preservePending = sameBinding && existing && (!nextAudience || existing.audienceDigest === nextAudience);
  const preserveMutations = sameBinding && existing ? existing.mutationEventsSinceBaseline : 0;
  sessionStates.set(cleanSessionId, {
    userId: cleanUserId,
    sharedSession: nextShared,
    orgUnitAncestorIds: nextOrgIds,
    projectKey: nextProjectKey,
    serverId: params.serverId?.trim() || null,
    audienceDigest: nextAudience,
    fingerprint: params.resolution?.fingerprint ?? (sameBinding ? existing?.fingerprint ?? '' : ''),
    entriesByKey,
    pendingDeltas: preservePending ? existing!.pendingDeltas : [],
    nextSeq: existing?.nextSeq ?? 1,
    dirty: !hasValidRes,
    hasValidBaseline: hasValidRes || (sameBinding && Boolean(existing?.hasValidBaseline)),
    revision: (existing?.revision ?? 0) + 1,
    mutationEventsSinceBaseline: hasValidRes ? 0 : preserveMutations,
    updatedAt: Date.now(),
  });
}

/**
 * Return the current monotonic state revision for a session so async background
 * fetches can reject stale responses arriving after newer invalidations or scope switches.
 */
export function getKnowledgeSessionRevision(sessionId: string): number {
  return sessionStates.get(sessionId.trim())?.revision ?? 0;
}

/**
 * Mark a tracked session dirty so its next turn re-fetches L0 using live
 * effective identity, scope, and shared-session authority.
 */
export function markKnowledgeSessionDirty(
  sessionId: string,
  options?: { fromMutationEvent?: boolean },
): void {
  const clean = sessionId.trim();
  if (options?.fromMutationEvent && clean) {
    sessionInvalidationEpochs.set(clean, (sessionInvalidationEpochs.get(clean) ?? 0) + 1);
  }
  const state = sessionStates.get(clean);
  if (!state) return;
  state.dirty = true;
  state.revision += 1;
  if (options?.fromMutationEvent) {
    state.mutationEventsSinceBaseline += 1;
  }
  state.updatedAt = Date.now();
}

/** Mark all tracked sessions belonging to `ownerUserId` dirty. */
export function markAllKnowledgeSessionsDirty(
  ownerUserId?: string,
  options?: { fromMutationEvent?: boolean },
): void {
  if (options?.fromMutationEvent) {
    globalInvalidationEpoch += 1;
  }
  const cleanOwner = ownerUserId?.trim() || null;
  for (const state of sessionStates.values()) {
    if (cleanOwner && state.userId && state.userId !== cleanOwner) continue;
    state.dirty = true;
    state.revision += 1;
    if (options?.fromMutationEvent) {
      state.mutationEventsSinceBaseline += 1;
    }
    state.updatedAt = Date.now();
  }
}

/** Check whether a session needs a turn-time L0 reconciliation fetch. */
export function needsKnowledgeSessionRefresh(
  sessionId: string,
  current?: {
    userId?: string | null;
    sharedSession?: boolean;
    orgUnitAncestorIds?: readonly string[];
    projectKey?: string | null;
  },
): boolean {
  const state = sessionStates.get(sessionId.trim());
  if (!state) return true;
  if (state.dirty) return true;
  if (current) {
    const cleanUser = current.userId?.trim() || null;
    if (cleanUser && state.userId && state.userId !== cleanUser) return true;
    if (current.sharedSession !== undefined && current.sharedSession !== state.sharedSession) return true;
    if (
      current.orgUnitAncestorIds !== undefined
      || current.projectKey !== undefined
    ) {
      if (!sameScope(state, {
        orgUnitAncestorIds: current.orgUnitAncestorIds ?? state.orgUnitAncestorIds,
        projectKey: current.projectKey !== undefined ? current.projectKey : state.projectKey,
      })) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Apply a freshly resolved L0 snapshot to an existing active session and queue
 * compact one-shot `<knowledge-delta>` entries for any differences.
 */
export function applyKnowledgeL0UpdateForSession(
  sessionId: string,
  nextResolution: KnowledgeL0Resolution,
  options?: {
    ownerUserId?: string | null;
    sharedSession?: boolean;
    orgUnitAncestorIds?: readonly string[];
    projectKey?: string | null;
    expectedRevision?: number;
  },
): number {
  const state = sessionStates.get(sessionId);
  if (!state) return 0;
  // Reject stale responses that completed after a newer invalidation or scope switch.
  if (options?.expectedRevision !== undefined && state.revision !== options.expectedRevision) {
    return 0;
  }
  const cleanOwner = options?.ownerUserId?.trim() || null;
  if (cleanOwner && state.userId && state.userId !== cleanOwner) {
    return 0;
  }

  const nextShared = Boolean(options?.sharedSession)
    || state.sharedSession
    || nextResolution.visibility === 'shared_common';
  const nextAudienceDigest = nextResolution.audienceDigest ?? null;
  const scopeChanged = Boolean(
    options
    && (options.orgUnitAncestorIds !== undefined || options.projectKey !== undefined)
    && !sameScope(state, {
      orgUnitAncestorIds: options.orgUnitAncestorIds ?? state.orgUnitAncestorIds,
      projectKey: options.projectKey !== undefined ? options.projectKey : state.projectKey,
    }),
  );

  // Fail closed: clear queued content and emit nothing from prior unauthorized state.
  // Never treat fail_closed as a valid baseline, and preserve mutationEventsSinceBaseline
  // so the first post-recovery valid response still emits one bounded refresh hint.
  if (
    nextResolution.fingerprint === 'fail_closed'
    || nextResolution.audienceDigest === 'fail_closed'
  ) {
    state.sharedSession = nextShared;
    state.audienceDigest = 'fail_closed';
    state.fingerprint = 'fail_closed';
    state.entriesByKey = new Map();
    state.pendingDeltas = [];
    state.dirty = true;
    state.hasValidBaseline = false;
    state.revision += 1;
    state.updatedAt = Date.now();
    return 0;
  }

  const nextByKey = new Map<string, KnowledgeL0Entry>();
  for (const e of nextResolution.entries) {
    if (nextShared && e.scopeType === 'user') continue;
    nextByKey.set(entryKey(e), e);
  }

  // First valid baseline after cold resume (or after an earlier fail_closed attempt):
  // - Accepts server-confirmed `shared_common` even when local registration guessed private.
  // - Drops any pre-baseline queued deltas before seeding.
  // - If NO mutation event arrived since registration, seed silently (0 deltas).
  // - If a mount mutation event DID arrive, emit one bounded standalone [refresh] hint
  //   (including remove-to-empty), then clear the counter so subsequent ordinary turns stay quiet.
  if (!state.hasValidBaseline) {
    const hadPostResumeMutation = state.mutationEventsSinceBaseline > 0;
    state.pendingDeltas = [];
    state.entriesByKey = nextByKey;
    state.fingerprint = nextResolution.fingerprint;
    state.audienceDigest = nextAudienceDigest;
    state.sharedSession = nextShared;
    if (options?.orgUnitAncestorIds) state.orgUnitAncestorIds = [...options.orgUnitAncestorIds];
    if (options?.projectKey !== undefined) state.projectKey = options.projectKey?.trim() || null;
    state.dirty = false;
    state.hasValidBaseline = true;
    state.mutationEventsSinceBaseline = 0;
    state.revision += 1;
    state.updatedAt = Date.now();
    if (!hadPostResumeMutation) return 0;

    const hintScopeType = state.projectKey ? 'project' : (state.orgUnitAncestorIds.length > 0 ? 'org_unit' : 'user');
    const hintScopeId = state.projectKey || state.orgUnitAncestorIds[state.orgUnitAncestorIds.length - 1] || '';
    const hintItem: KnowledgeDeltaItem = {
      key: 'baseline:refresh',
      change: nextByKey.size > 0 ? 'updated' : 'removed',
      kind: 'folder',
      targetId: '',
      name: '',
      scopeType: hintScopeType,
      scopeId: hintScopeId,
    };
    if (state.pendingDeltas.length >= MAX_PENDING_DELTAS) state.pendingDeltas.shift();
    state.pendingDeltas.push({
      seq: state.nextSeq++,
      audienceDigest: nextAudienceDigest,
      item: hintItem,
    });
    return 1;
  }

  const audienceChanged = nextShared !== state.sharedSession
    || (state.audienceDigest !== null && nextAudienceDigest !== state.audienceDigest)
    || (state.audienceDigest === null && nextAudienceDigest !== null && nextShared);

  // When transitioning from private -> shared or across audience digests after a
  // verified baseline, drop all old queued deltas so prior-audience items never leak.
  if (audienceChanged) {
    state.pendingDeltas = [];
  }

  if (
    !audienceChanged
    && !scopeChanged
    && nextResolution.fingerprint === state.fingerprint
  ) {
    state.dirty = false;
    state.mutationEventsSinceBaseline = 0;
    state.revision += 1;
    state.updatedAt = Date.now();
    return 0;
  }

  const deltas: KnowledgeDeltaItem[] = [];
  for (const [k, nextEntry] of nextByKey) {
    const prevEntry = state.entriesByKey.get(k);
    if (!prevEntry) {
      deltas.push(toDeltaItem('added', nextEntry));
    } else if (!entriesEqual(prevEntry, nextEntry)) {
      deltas.push(toDeltaItem('updated', nextEntry));
    }
  }
  for (const [k, prevEntry] of state.entriesByKey) {
    if (!nextByKey.has(k)) {
      deltas.push(toDeltaItem('removed', prevEntry));
    }
  }

  state.entriesByKey = nextByKey;
  state.fingerprint = nextResolution.fingerprint;
  state.audienceDigest = nextAudienceDigest;
  state.sharedSession = nextShared;
  if (options?.orgUnitAncestorIds) state.orgUnitAncestorIds = [...options.orgUnitAncestorIds];
  if (options?.projectKey !== undefined) state.projectKey = options.projectKey?.trim() || null;
  state.dirty = false;
  state.mutationEventsSinceBaseline = 0;
  state.revision += 1;
  state.updatedAt = Date.now();

  let queued = 0;
  for (const delta of deltas) {
    const existingIdx = state.pendingDeltas.findIndex((d) => d.item.key === delta.key);
    if (existingIdx >= 0) {
      state.pendingDeltas.splice(existingIdx, 1);
    }
    if (state.pendingDeltas.length >= MAX_PENDING_DELTAS) {
      state.pendingDeltas.shift();
    }
    state.pendingDeltas.push({
      seq: state.nextSeq++,
      audienceDigest: nextAudienceDigest,
      item: delta,
    });
    queued += 1;
  }
  return queued;
}

/**
 * Non-destructive read of pending `<knowledge-delta>` items for prompt assembly.
 * Returns the exact `deliveredSeqs` actually rendered inside `text` so callers
 * NEVER ACK updates that were truncated by the token budget or queued concurrently.
 */
export function peekPendingKnowledgeDelta(
  sessionId: string,
  options?: {
    sharedSession?: boolean;
    userId?: string | null;
    audienceDigest?: string | null;
    orgUnitAncestorIds?: readonly string[];
    projectKey?: string | null;
  },
): { text: string; upToSeq: number; deliveredSeqs: number[]; requiresReconcile: boolean } {
  const state = sessionStates.get(sessionId);
  if (!state || state.pendingDeltas.length === 0) {
    return { text: '', upToSeq: 0, deliveredSeqs: [], requiresReconcile: Boolean(state?.dirty) };
  }
  // Fail closed whenever the session has unverified/stale state: keep queued deltas
  // intact, emit empty text, and return empty deliveredSeqs so nothing stale is sent or ACKed.
  if (state.dirty) {
    return { text: '', upToSeq: 0, deliveredSeqs: [], requiresReconcile: true };
  }
  if (options?.userId && state.userId && options.userId !== state.userId) {
    return { text: '', upToSeq: 0, deliveredSeqs: [], requiresReconcile: true };
  }
  // If session flipped from private -> shared without re-resolving under the new
  // audience, withhold all cached deltas until reconciled.
  if (options?.sharedSession === true && !state.sharedSession) {
    return { text: '', upToSeq: 0, deliveredSeqs: [], requiresReconcile: true };
  }
  if (
    options?.audienceDigest !== undefined
    && state.audienceDigest !== options.audienceDigest
  ) {
    return { text: '', upToSeq: 0, deliveredSeqs: [], requiresReconcile: true };
  }
  if (
    (options?.orgUnitAncestorIds !== undefined || options?.projectKey !== undefined)
    && !sameScope(state, {
      orgUnitAncestorIds: options.orgUnitAncestorIds ?? state.orgUnitAncestorIds,
      projectKey: options.projectKey !== undefined ? options.projectKey : state.projectKey,
    })
  ) {
    return { text: '', upToSeq: 0, deliveredSeqs: [], requiresReconcile: true };
  }
  if (state.audienceDigest === 'fail_closed') {
    return { text: '', upToSeq: 0, deliveredSeqs: [], requiresReconcile: true };
  }

  const shared = options?.sharedSession === true || state.sharedSession;
  const safe = state.pendingDeltas.filter((d) => {
    if (shared && d.item.scopeType === 'user') return false;
    if (state.audienceDigest !== null && d.audienceDigest !== state.audienceDigest) return false;
    return true;
  });
  if (safe.length === 0) {
    return { text: '', upToSeq: 0, deliveredSeqs: [], requiresReconcile: Boolean(state.dirty) };
  }

  const rendered = renderKnowledgeDeltaBlockWithMeta(
    safe.map((d) => ({ seq: d.seq, item: d.item })),
  );
  const upToSeq = rendered.deliveredSeqs.length > 0 ? Math.max(...rendered.deliveredSeqs) : 0;
  return {
    text: rendered.text,
    upToSeq,
    deliveredSeqs: rendered.deliveredSeqs,
    requiresReconcile: false,
  };
}

/**
 * Acknowledge delivered knowledge deltas by exact delivered sequence IDs
 * (preferred) or legacy inclusive `upToSeq` number.
 */
export function ackPendingKnowledgeDelta(
  sessionId: string,
  delivered: number | readonly number[],
): void {
  const state = sessionStates.get(sessionId);
  if (!state) return;
  if (Array.isArray(delivered)) {
    if (delivered.length === 0) return;
    const ackSet = new Set(delivered.filter((seq) => typeof seq === 'number' && seq > 0));
    if (ackSet.size === 0) return;
    state.pendingDeltas = state.pendingDeltas.filter((d) => !ackSet.has(d.seq));
    return;
  }
  if (typeof delivered === 'number' && delivered > 0) {
    state.pendingDeltas = state.pendingDeltas.filter((d) => d.seq > delivered);
  }
}

/** List all currently tracked sessions for background reconciliation. */
export function listTrackedKnowledgeSessions(ownerUserId?: string): Array<{
  sessionId: string;
  userId: string | null;
  sharedSession: boolean;
  orgUnitAncestorIds: string[];
  projectKey: string | null;
  serverId: string | null;
  dirty: boolean;
}> {
  const cleanOwner = ownerUserId?.trim() || null;
  const out: Array<{
    sessionId: string;
    userId: string | null;
    sharedSession: boolean;
    orgUnitAncestorIds: string[];
    projectKey: string | null;
    serverId: string | null;
    dirty: boolean;
  }> = [];
  for (const [sessionId, state] of sessionStates) {
    if (cleanOwner && state.userId !== cleanOwner) continue;
    out.push({
      sessionId,
      userId: state.userId,
      sharedSession: state.sharedSession,
      orgUnitAncestorIds: [...state.orgUnitAncestorIds],
      projectKey: state.projectKey,
      serverId: state.serverId,
      dirty: state.dirty,
    });
  }
  return out;
}

export function resetSessionKnowledgeState(sessionId: string): void {
  sessionStates.delete(sessionId);
}

export function resetAllKnowledgeInjectionStatesForTests(): void {
  sessionStates.clear();
  sessionInvalidationEpochs.clear();
  globalInvalidationEpoch = 0;
}
