/**
 * Shared contract and deterministic lossless guardrails for Phase 3
 * Important Memory async consolidation (4-in-1: semantic dedup, same-topic merge,
 * entity-guarded compaction, 3-tier authority x recency conflict resolution),
 * safe single-transaction rollback, and legacy `IMCODES_PROJECT_PREFERENCES` cleanup.
 *
 * Pure and runtime-neutral (zero Node built-ins / IO) so daemon, server, and web
 * share one authoritative implementation.
 */

import {
  IMPORTANT_MEMORY_AUTHORITIES,
  IMPORTANT_MEMORY_MAX_CONTENT_CHARS,
  IMPORTANT_MEMORY_MAX_TITLE_CHARS,
  IMPORTANT_MEMORY_SCOPE_TYPES,
  IMPORTANT_MEMORY_TIERS,
  type ImportantMemoryAuthority,
  type ImportantMemoryRecord,
  type ImportantMemoryScopeType,
  type ImportantMemoryTier,
} from './important-memory.js';
import {
  extractProjectPreferencesBlock,
  normalizePreferenceTextForCompare,
} from './preference-identity-sync.js';

// ── Route & protocol constants ───────────────────────────────────────────────

export const IMPORTANT_MEMORY_COMPACTION_SUBPATHS = Object.freeze({
  ACQUIRE_LEASE: '/compaction/acquire-lease',
  RELEASE_LEASE: '/compaction/release-lease',
  COMMIT: '/compaction/commit',
  RUN: '/compaction/run',
  RUNS: '/compaction/runs',
  RUN_DETAIL_PREFIX: '/compaction/runs/',
  REVERT_SUFFIX: '/revert',
  RUNS_PREFIX: '/compaction/',
  CONFLICTS: '/conflicts',
  CONFLICTS_PREFIX: '/conflicts/',
  RESOLVE_SUFFIX: '/resolve',
  LEGACY_PREVIEW: '/legacy-preferences/preview',
  LEGACY_APPLY: '/legacy-preferences/apply',
} as const);

export const IMPORTANT_MEMORY_COMPACTION_WS = Object.freeze({
  REQUEST: 'important_memory.compaction_request',
  RESPONSE: 'important_memory.compaction_response',
} as const);

export const IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES = Object.freeze({
  KEEP: 'keep',
  MERGE: 'merge',
  COMPRESS: 'compress',
  SUPERSEDE: 'supersede',
  FLAG_CONFLICT: 'flag_conflict',
} as const);

export type CompactionActionType =
  (typeof IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES)[keyof typeof IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES];

export const IMPORTANT_MEMORY_COMPACTION_ACTION_LIST = Object.freeze([
  IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP,
  IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.MERGE,
  IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.COMPRESS,
  IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.SUPERSEDE,
  IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.FLAG_CONFLICT,
] as const) as readonly CompactionActionType[];

export const IMPORTANT_MEMORY_COMPACTION_TRIGGERS = Object.freeze({
  AUTO: 'auto',
  MANUAL: 'manual',
} as const);

export type CompactionTrigger =
  (typeof IMPORTANT_MEMORY_COMPACTION_TRIGGERS)[keyof typeof IMPORTANT_MEMORY_COMPACTION_TRIGGERS];

export const IMPORTANT_MEMORY_COMPACTION_RUN_STATUSES = Object.freeze({
  APPLIED: 'applied',
  REVERTED: 'reverted',
} as const);

export type CompactionRunStatus =
  (typeof IMPORTANT_MEMORY_COMPACTION_RUN_STATUSES)[keyof typeof IMPORTANT_MEMORY_COMPACTION_RUN_STATUSES];

export const IMPORTANT_MEMORY_CONFLICT_RESOLUTIONS = Object.freeze({
  KEEP_ONE: 'keep_one',
  MERGE: 'merge',
} as const);

export type ConflictResolutionKind =
  (typeof IMPORTANT_MEMORY_CONFLICT_RESOLUTIONS)[keyof typeof IMPORTANT_MEMORY_CONFLICT_RESOLUTIONS];

export const LEGACY_PREF_CLEANUP_DISPOSITIONS = Object.freeze({
  KEEP_IDENTITY: 'keep_identity',
  MIGRATE_MEMORY: 'migrate_memory',
  DISCARD: 'discard',
} as const);

export type LegacyPreferenceCleanupDisposition =
  (typeof LEGACY_PREF_CLEANUP_DISPOSITIONS)[keyof typeof LEGACY_PREF_CLEANUP_DISPOSITIONS];

// ── Tuning bounds ────────────────────────────────────────────────────────────

export const IMPORTANT_MEMORY_COMPACTION_DEBOUNCE_MS = 30_000;
export const IMPORTANT_MEMORY_COMPACTION_DIRTY_THRESHOLD = 8;
export const IMPORTANT_MEMORY_COMPACTION_LEASE_TTL_MS = 90_000;
export const IMPORTANT_MEMORY_COMPACTION_MAX_ACTIONS = 200;
export const IMPORTANT_MEMORY_COMPACTION_MAX_INPUT_IDS = 10_000;
export const IMPORTANT_MEMORY_COMPACTION_PLAN_BATCH_SIZE = 100;
export const IMPORTANT_MEMORY_COMPACTION_MAX_RETRIES = 1;
export const IMPORTANT_MEMORY_COMPACTION_RETRY_BACKOFF_MS = 5_000;
export const IMPORTANT_MEMORY_COMPACTION_DEFAULT_RUNS_LIMIT = 20;
export const IMPORTANT_MEMORY_COMPACTION_MAX_RUNS_LIMIT = 50;

// ── Types ────────────────────────────────────────────────────────────────────

export interface CompactionActionResultPayload {
  title: string;
  content: string;
  category?: string;
  topicKey?: string | null;
  tier?: ImportantMemoryTier;
  expiresAt?: number | null;
}

export interface CompactionRunDetailResponse {
  run: CompactionRunRecord;
  beforeSnapshots: CompactionBeforeSnapshot[];
  afterSnapshots: CompactionAfterSnapshot[];
}

export interface CompactionAction {
  type: CompactionActionType;
  sourceIds: string[];
  result?: CompactionActionResultPayload;
  winnerId?: string;
  reason: string;
}

export interface CompactionActionCounts {
  kept: number;
  merged: number;
  compressed: number;
  superseded: number;
  conflicted: number;
  demoted: number;
}

export interface CompactionSupersededPair {
  loserId: string;
  winnerId: string;
  reason: string;
}

export interface CompactionBeforeSnapshot {
  id: string;
  status: string;
  supersededById: string | null;
  conflictGroupId: string | null;
  topicKey: string | null;
  tier: string;
  locked: boolean;
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  updatedAt: number;
  /** Expected row state immediately after this run committed, for safe revert verification. */
  postStatus?: string;
  postSupersededById?: string | null;
  postConflictGroupId?: string | null;
  postTopicKey?: string | null;
  postTier?: string;
  postUpdatedAt?: number;
  postFingerprint?: string;
}

export interface CompactionAfterSnapshot {
  id: string;
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  status: string;
  tier: string;
  locked: boolean;
  conflictGroupId: string | null;
  updatedAt: number;
  fingerprint: string;
}

export interface CompactionRunRecord {
  id: string;
  userId: string;
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  baseRevision: number;
  newRevision: number;
  trigger: CompactionTrigger;
  status: CompactionRunStatus;
  beforeIds: string[];
  afterIds: string[];
  supersededPairs: CompactionSupersededPair[];
  conflictGroups: string[];
  counts?: CompactionActionCounts;
  summary: string;
  tokensBefore: number;
  tokensAfter: number;
  createdAt: number;
  revertedAt: number | null;
}

export interface AcquireLeaseResponse {
  leased: boolean;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  baseRevision: number;
  dirtyCount?: number;
  items?: ImportantMemoryRecord[];
  /** Always-injected Important Memory token estimate excluding Identity tokens. */
  poolAlwaysTokens?: number;
  /** Combined always-injected token estimate across inherited scopes for soft-threshold gating. */
  combinedAlwaysTokens?: number;
  /** Identity token estimate bound to this scope for hard-cap enforcement. */
  identityTokens?: number;
}

export interface CompactionCommitRequest {
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  leaseOwner: string;
  baseRevision: number;
  trigger: CompactionTrigger;
  actions: CompactionAction[];
  summary?: string;
  identityTokens?: number;
  sharedSession?: boolean;
}

export interface CompactionCommitResponse {
  ok: boolean;
  conflict?: 'revision_mismatch' | 'lease_lost' | 'validation_failed' | 'revert_conflict';
  errorCode?: string;
  message?: string;
  currentRevision?: number;
  newRevision?: number;
  run?: CompactionRunRecord;
  semanticPreserving?: boolean;
  archivedIds?: string[];
  createdMemories?: ImportantMemoryRecord[];
  demotedIds?: string[];
  flaggedConflictGroups?: string[];
}

export interface RevertCompactionResponse {
  ok: boolean;
  conflict?: 'revert_conflict';
  errorCode?: string;
  message?: string;
  conflictingIds?: string[];
  run?: CompactionRunRecord;
  restoredIds?: string[];
  archivedIds?: string[];
  clearedTopicCollisionIds?: string[];
  newRevision?: number;
}

export interface ConflictGroupSummary {
  groupId: string;
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  /** Members sorted newest-first by real updatedAt (tie-break createdAt desc, id desc). */
  members: ImportantMemoryRecord[];
}

export interface ResolveConflictRequest {
  resolution: ConflictResolutionKind;
  keepId?: string;
  /** Expected member updatedAt timestamps to reject stale resolutions. */
  expectedMembers?: Array<{ id: string; updatedAt: number }>;
  merged?: {
    title: string;
    content: string;
    category?: string;
    topicKey?: string | null;
    tier?: ImportantMemoryTier;
    expiresAt?: number | null;
  };
  sharedSession?: boolean;
}

export interface ResolveConflictResponse {
  ok: boolean;
  groupId: string;
  keptMemory?: ImportantMemoryRecord;
  archivedIds: string[];
  newRevision: number;
}

export type LegacyPreferenceReasonCode = 'duplicate' | 'fact_entity' | 'behavioral_rule' | 'decision_note';

export interface LegacyPreferenceCleanupItem {
  id: string;
  rawText: string;
  disposition: LegacyPreferenceCleanupDisposition;
  reasonCode: LegacyPreferenceReasonCode;
  reason: string;
  suggestedTitle: string;
  suggestedCategory: string;
}

export interface LegacyPreferenceCleanupPreview {
  items: LegacyPreferenceCleanupItem[];
  hasBlock: boolean;
  malformed?: boolean;
  classifiedBy?: 'llm' | 'deterministic';
  identityRevision?: number;
  identityContentHash?: string | null;
  scopeKey?: string;
  content?: string;
}

export interface CompactionValidationError {
  code: string;
  message: string;
  actionIndex?: number;
  missingIds?: string[];
  duplicateIds?: string[];
  unknownIds?: string[];
  missingEntities?: string[];
  lockedIds?: string[];
}

export interface CompactionValidationResult {
  ok: boolean;
  errors: CompactionValidationError[];
}

// ── Type guards & helpers ────────────────────────────────────────────────────

export function isCompactionActionType(raw: unknown): raw is CompactionActionType {
  return raw === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP
    || raw === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.MERGE
    || raw === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.COMPRESS
    || raw === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.SUPERSEDE
    || raw === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.FLAG_CONFLICT;
}

export function isCompactionTrigger(raw: unknown): raw is CompactionTrigger {
  return raw === IMPORTANT_MEMORY_COMPACTION_TRIGGERS.AUTO
    || raw === IMPORTANT_MEMORY_COMPACTION_TRIGGERS.MANUAL;
}

export function isConflictResolutionKind(raw: unknown): raw is ConflictResolutionKind {
  return raw === IMPORTANT_MEMORY_CONFLICT_RESOLUTIONS.KEEP_ONE
    || raw === IMPORTANT_MEMORY_CONFLICT_RESOLUTIONS.MERGE;
}

/**
 * Pure semantic-preserving runs emit ZERO `<memory-delta>` to live sessions.
 * Demotions, supersessions, and conflicts alter effective recall and notify.
 */
export function isSemanticPreservingCompaction(
  actions: readonly CompactionAction[],
  demotedCount = 0,
): boolean {
  if (demotedCount > 0) return false;
  return actions.every((action) => (
    action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP
    || action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.MERGE
    || action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.COMPRESS
  ));
}

export function computeCompactionActionCounts(
  actions: readonly CompactionAction[],
  demotedCount = 0,
): CompactionActionCounts {
  const counts: CompactionActionCounts = {
    kept: 0,
    merged: 0,
    compressed: 0,
    superseded: 0,
    conflicted: 0,
    demoted: demotedCount,
  };
  for (const a of actions) {
    if (a.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP) counts.kept += a.sourceIds.length;
    else if (a.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.MERGE) counts.merged += 1;
    else if (a.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.COMPRESS) counts.compressed += 1;
    else if (a.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.SUPERSEDE) counts.superseded += Math.max(0, a.sourceIds.length - 1);
    else if (a.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.FLAG_CONFLICT) counts.conflicted += 1;
  }
  return counts;
}

/**
 * Deterministic row fingerprint for safe rollback verification (runtime-neutral).
 * Detects edits, locks, scope moves, tier changes, or conflict resolution performed
 * after a compaction run committed.
 */
export function buildMemoryRowFingerprint(row: {
  scopeType: string;
  scopeId: string;
  title: string;
  content: string;
  category: string;
  topicKey: string | null;
  tier: string;
  status: string;
  locked: boolean;
  authority: string;
  expiresAt: number | null;
  conflictGroupId: string | null;
  supersededById: string | null;
}): string {
  const raw = JSON.stringify([
    row.scopeType,
    row.scopeId,
    row.title,
    row.content,
    row.category,
    row.topicKey ?? null,
    row.tier,
    row.status,
    Boolean(row.locked),
    row.authority,
    row.expiresAt ?? null,
    row.conflictGroupId ?? null,
    row.supersededById ?? null,
  ]);
  // Two independent 32-bit FNV-1a passes + length avoid Node crypto in shared/web bundles.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${raw.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/** Collapse multiple `keep` actions into a single aggregated keep action so large scopes stay compact. */
export function aggregateKeepActions(actions: readonly CompactionAction[]): CompactionAction[] {
  const nonKeep: CompactionAction[] = [];
  const keptIds: string[] = [];
  const seenKept = new Set<string>();
  for (const action of actions) {
    if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP) {
      for (const id of action.sourceIds) {
        const clean = id.trim();
        if (clean && !seenKept.has(clean)) {
          seenKept.add(clean);
          keptIds.push(clean);
        }
      }
    } else {
      nonKeep.push(action);
    }
  }
  if (keptIds.length > 0) {
    nonKeep.push({
      type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP,
      sourceIds: keptIds,
      reason: 'Preserved unchanged',
    });
  }
  return nonKeep;
}

/**
 * Cap mutating actions to `maxMutating` while keeping full coverage: overflow
 * mutating actions are converted into `keep` rows so bounded commits proceed
 * incrementally and remaining groups run on the next revision.
 */
export function capCompactionMutatingActions(
  inputIds: readonly string[],
  actions: readonly CompactionAction[],
  maxMutating = IMPORTANT_MEMORY_COMPACTION_MAX_ACTIONS,
): { actions: CompactionAction[]; hasDeferredMutations: boolean } {
  const safeLimit = Math.max(1, Math.trunc(maxMutating));
  let mutatingSeen = 0;
  let hasDeferredMutations = false;
  const kept: CompactionAction[] = [];

  for (const action of actions) {
    if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP) {
      kept.push(action);
      continue;
    }
    if (mutatingSeen < safeLimit) {
      mutatingSeen += 1;
      kept.push(action);
    } else {
      hasDeferredMutations = true;
      kept.push({
        type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP,
        sourceIds: [...action.sourceIds],
        reason: 'Deferred to next bounded compaction batch',
      });
    }
  }

  const aggregated = aggregateKeepActions(kept);
  if (!validateCompactionFullCoverage(inputIds, aggregated).ok) {
    return {
      actions: [{
        type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP,
        sourceIds: [...inputIds],
        reason: 'Fallback keep after batch cap guard',
      }],
      hasDeferredMutations: false,
    };
  }
  return { actions: aggregated, hasDeferredMutations };
}

// ── Strict Protected Entity Extraction & Preservation Guard ──────────────────

const URL_RE = /\b(?:https?|ssh|ftp):\/\/(?:\[[0-9a-fA-F:%._-]+\]|[^\s)\]>,"'`，。；：！？]+)(?::\d{1,5})?(?:[^\s)\]>,"'`，。；：！？]*)/giu;
const IPV6_BRACKETED_RE = /\[((?:[0-9a-fA-F]{1,4}:){1,7}[0-9a-fA-F]{0,4}|:(?::[0-9a-fA-F]{1,4}){1,7}|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,5}(?::[0-9a-fA-F]{1,4}){1,2}|(?:[0-9a-fA-F]{1,4}:){1,4}(?::[0-9a-fA-F]{1,4}){1,3}|(?:[0-9a-fA-F]{1,4}:){1,3}(?::[0-9a-fA-F]{1,4}){1,4}|(?:[0-9a-fA-F]{1,4}:){1,2}(?::[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:(?::[0-9a-fA-F]{1,4}){1,6}|::)(?:%[0-9a-zA-Z._-]+)?\]/g;
const IPV6_BARE_RE = /(?<![0-9a-fA-F:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,7}:|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,5}(?::[0-9a-fA-F]{1,4}){1,2}|(?:[0-9a-fA-F]{1,4}:){1,4}(?::[0-9a-fA-F]{1,4}){1,3}|(?:[0-9a-fA-F]{1,4}:){1,3}(?::[0-9a-fA-F]{1,4}){1,4}|(?:[0-9a-fA-F]{1,4}:){1,2}(?::[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:(?::[0-9a-fA-F]{1,4}){1,6}|:(?::[0-9a-fA-F]{1,4}){1,7}|::)(?:%[0-9a-zA-Z._-]+)?(?![0-9a-fA-F:])/g;
const IPV4_RE = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g;
const PORT_COLON_RE = /(?<=[a-zA-Z0-9.\]]):([1-9]\d{0,4})(?!\d)/g;
const PORT_WORD_RE = /(?:\bport|端口)\s*[:=：]?\s*([1-9]\d{0,4})(?!\d)/giu;
const WIN_PATH_QUOTED_RE = /["']([A-Za-z]:\\[^"'<>|\r\n]+)["']/g;
const WIN_PATH_UNQUOTED_RE = /\b[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n\t]+\\)*[\p{L}\p{N}._-]+/gu;
const UNIX_PATH_QUOTED_RE = /["']((?:\/|\.{1,2}\/|~\/)[^"'\r\n]+)["']/gu;
const PATH_DELIM_PREFIX = '(?:^|[\\s([{"\'`=:,;：，；（）【】“”‘’「」『』、])';
const REL_OR_HOME_PATH_RE = new RegExp(`${PATH_DELIM_PREFIX}((?:\\.{1,2}|~)\\/[\\p{L}\\p{N}._@-]+(?:\\/[\\p{L}\\p{N}._@-]+)*)`, 'gu');
const UNIX_ABS_PATH_RE = new RegExp(`${PATH_DELIM_PREFIX}(\\/[\\p{L}\\p{N}._@-]+(?:\\/[\\p{L}\\p{N}._@-]+)*)`, 'gu');
const SEMVER_RE = /\bv?\d+\.\d+(?:\.\d+)+(?:-[a-zA-Z0-9.-]+)?\b/g;
const CANONICAL_ID_RE = /\b(?:cdoc|tsk|ou|qcaa|od|msg|mem|run|cg|grp)_[a-zA-Z0-9_-]{3,}\b/g;
const NODE_ID_RE = /\b\d{10}\b/g;
const SIGNED_NUMBER_RE = /(?<![\w./])([+-](?:\d{1,3}(?:[_,]\d{3})+(?:\.\d+)?|\d+\.\d+|\d+)(?:%|ms|s|m|h|d|KB|MB|GB|TB|B|px|p|K)?)(?![a-zA-Z0-9])/giu;
const EXACT_NUMBER_RE = /\b\d{1,3}(?:[_,]\d{3})+(?:\.\d+)?(?:%|ms|s|m|h|d|KB|MB|GB|TB|B|px|p|K)?(?![a-zA-Z0-9])|\b\d+\.\d+(?:%|ms|s|m|h|d|KB|MB|GB|TB|B|px|p|K)?(?![a-zA-Z0-9])|\b\d+(?:%|ms|s|m|h|d|KB|MB|GB|TB|B|px|p|K)(?![a-zA-Z0-9])|\b\d+\b/giu;

function normalizeUrlPreservingPathCase(raw: string): string {
  const cleaned = raw.trim().replace(/[.,;!?]+$/u, '');
  const match = /^(https?|ssh|ftp):\/\/([^/?#]+)([\s\S]*)$/iu.exec(cleaned);
  if (!match) return cleaned;
  // Scheme and host are case-insensitive; path/query/fragment preserve exact case!
  return `${match[1]!.toLowerCase()}://${match[2]!.toLowerCase()}${match[3] ?? ''}`;
}

function normalizeEntityToken(kind: string, raw: string): string {
  const trimmed = raw.trim();
  if (kind === 'url') {
    return normalizeUrlPreservingPathCase(trimmed);
  }
  if (kind === 'ipv6') {
    return trimmed.toLowerCase();
  }
  if (kind === 'num') {
    return trimmed.replace(/[_,]/g, '').toLowerCase();
  }
  if (kind === 'ver') {
    return trimmed.toLowerCase().replace(/^v/, '');
  }
  if (kind === 'port') {
    return String(Number(trimmed.replace(/[^0-9]/g, '')));
  }
  return trimmed;
}

function addUnique(target: Set<string>, kind: string, raw: string): void {
  const norm = normalizeEntityToken(kind, raw);
  if (norm) target.add(`${kind}:${norm}`);
}

/**
 * Extract deterministic typed protected entities from text (URLs with case-sensitive
 * path/query, IPv4 & IPv6 addresses, ports 1..65535 including single-digit port 9,
 * Windows paths including spaces, single-segment/relative/home Unix paths, semver,
 * canonical IDs, 10-digit node IDs, and signed/unsigned exact numbers).
 */
export function extractProtectedEntities(text: string): string[] {
  if (!text || typeof text !== 'string') return [];
  const found = new Set<string>();

  const urls = text.match(URL_RE) ?? [];
  for (const u of urls) addUnique(found, 'url', u);

  // Blank URLs before scanning addresses/paths/numbers so URL components do not collide.
  const withoutUrls = text.replace(URL_RE, ' ');

  // Extract IPv6 addresses before port/number matching (bracketed first, then bare).
  for (const m of withoutUrls.matchAll(IPV6_BRACKETED_RE)) {
    const inner = m[1]!;
    if (inner.includes(':')) addUnique(found, 'ipv6', inner);
  }
  const withoutBracketedV6 = withoutUrls.replace(IPV6_BRACKETED_RE, ']');
  // Preserve closing bracket placeholder so `]:8443` still matches PORT_COLON_RE.
  for (const m of withoutBracketedV6.matchAll(IPV6_BARE_RE)) {
    const candidate = m[0];
    if (candidate.includes(':') && (candidate.length >= 2 && candidate !== '::' || /(?:^|\s)::(?:$|\s)/.test(withoutBracketedV6))) {
      addUnique(found, 'ipv6', candidate);
    }
  }
  const withoutIpv6 = withoutBracketedV6.replace(IPV6_BARE_RE, ' ');

  for (const m of withoutIpv6.matchAll(IPV4_RE)) {
    addUnique(found, 'ip', m[0]);
  }
  for (const m of withoutIpv6.matchAll(PORT_COLON_RE)) {
    const port = Number(m[1]);
    if (port >= 1 && port <= 65535) addUnique(found, 'port', m[1]!);
  }
  for (const m of withoutIpv6.matchAll(PORT_WORD_RE)) {
    const port = Number(m[1]);
    if (port >= 1 && port <= 65535) addUnique(found, 'port', m[1]!);
  }

  for (const m of withoutIpv6.matchAll(WIN_PATH_QUOTED_RE)) {
    addUnique(found, 'path', m[1]!);
  }
  const withoutQuotedWinPaths = withoutIpv6.replace(WIN_PATH_QUOTED_RE, ' ');
  for (const m of withoutQuotedWinPaths.matchAll(UNIX_PATH_QUOTED_RE)) {
    const p = m[1]!.trim();
    if (p.length >= 2 && !p.startsWith('//')) addUnique(found, 'path', p);
  }
  const withoutQuotedPaths = withoutQuotedWinPaths.replace(UNIX_PATH_QUOTED_RE, ' ');
  for (const m of withoutQuotedPaths.matchAll(WIN_PATH_UNQUOTED_RE)) {
    addUnique(found, 'path', m[0]);
  }
  const withoutWinPaths = withoutQuotedPaths.replace(WIN_PATH_UNQUOTED_RE, ' ');

  for (const m of withoutWinPaths.matchAll(REL_OR_HOME_PATH_RE)) {
    const p = m[1]!.replace(/[.,;!?)]+$/u, '');
    if (p.length >= 3) addUnique(found, 'path', p);
  }
  const withoutRelPaths = withoutWinPaths.replace(REL_OR_HOME_PATH_RE, (full, p: string) => full.slice(0, full.length - p.length) + ' ');

  for (const m of withoutRelPaths.matchAll(UNIX_ABS_PATH_RE)) {
    const p = m[1]!.replace(/[.,;!?)]+$/u, '');
    if (p.length >= 2 && !p.startsWith('//')) addUnique(found, 'path', p);
  }

  const withoutIps = withoutRelPaths.replace(IPV4_RE, ' ');
  for (const m of withoutIps.matchAll(SEMVER_RE)) {
    addUnique(found, 'ver', m[0]);
  }
  for (const m of withoutIps.matchAll(CANONICAL_ID_RE)) {
    addUnique(found, 'id', m[0]);
  }
  for (const m of withoutIps.matchAll(NODE_ID_RE)) {
    addUnique(found, 'id', m[0]);
  }
  const maskedForNumbers = withoutIps
    .replace(PORT_COLON_RE, ' ')
    .replace(PORT_WORD_RE, ' ')
    .replace(SEMVER_RE, ' ')
    .replace(CANONICAL_ID_RE, ' ')
    .replace(NODE_ID_RE, ' ')
    .replace(UNIX_ABS_PATH_RE, (full, p: string) => full.slice(0, full.length - p.length) + ' ');

  for (const m of maskedForNumbers.matchAll(SIGNED_NUMBER_RE)) {
    addUnique(found, 'num', m[1]!);
  }
  const withoutSigned = maskedForNumbers.replace(SIGNED_NUMBER_RE, ' ');
  for (const m of withoutSigned.matchAll(EXACT_NUMBER_RE)) {
    addUnique(found, 'num', m[0]);
  }

  return [...found].sort();
}

/**
 * Exact typed-entity preservation check: every normalized entity token extracted
 * from the source entries must exist EXACTLY in the normalized entity set extracted
 * from the resulting title+content (never substring matching, so 1->10, v1.2.3->v1.2.30,
 * /srv/api->/srv/api2, URL path case flips, and deleted single digits are all caught).
 */
export function validateEntityPreservation(
  sources: readonly Pick<ImportantMemoryRecord, 'title' | 'content'>[],
  result: Pick<CompactionActionResultPayload, 'title' | 'content'> | undefined,
  actionType: CompactionActionType,
): { ok: boolean; missingEntities: string[] } {
  if (
    actionType !== IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.MERGE
    && actionType !== IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.COMPRESS
  ) {
    return { ok: true, missingEntities: [] };
  }
  if (!result || !result.title.trim() || !result.content.trim()) {
    return { ok: false, missingEntities: ['result:empty'] };
  }
  if ([...result.title.trim()].length > IMPORTANT_MEMORY_MAX_TITLE_CHARS) {
    return { ok: false, missingEntities: ['result:title_too_long'] };
  }
  if ([...result.content.trim()].length > IMPORTANT_MEMORY_MAX_CONTENT_CHARS) {
    return { ok: false, missingEntities: ['result:content_too_long'] };
  }
  const sourceText = sources.map((s) => `${s.title}\n${s.content}`).join('\n');
  const resultText = `${result.title}\n${result.content}`;

  const sourceEntities = extractProtectedEntities(sourceText);
  const resultEntitySet = new Set(extractProtectedEntities(resultText));
  const missing: string[] = [];
  for (const token of sourceEntities) {
    if (!resultEntitySet.has(token)) {
      missing.push(token);
    }
  }
  return { ok: missing.length === 0, missingEntities: missing };
}

// ── Full Coverage Validator ──────────────────────────────────────────────────

/**
 * Enforce strict full coverage: every input memory ID appears exactly once across
 * actions. `IMPORTANT_MEMORY_COMPACTION_MAX_ACTIONS` bounds MUTATING actions so
 * large scopes with hundreds of aggregated `keep` rows remain compactable.
 */
export function validateCompactionFullCoverage(
  inputIds: readonly string[],
  actions: readonly CompactionAction[],
): CompactionValidationResult {
  const errors: CompactionValidationError[] = [];
  const inputSet = new Set(inputIds.map((id) => id.trim()).filter(Boolean));
  const seenCounts = new Map<string, number>();
  const unknownIds = new Set<string>();

  if (inputSet.size > IMPORTANT_MEMORY_COMPACTION_MAX_INPUT_IDS) {
    return {
      ok: false,
      errors: [{ code: 'too_many_inputs', message: `input IDs exceed max ${IMPORTANT_MEMORY_COMPACTION_MAX_INPUT_IDS}` }],
    };
  }
  if (!Array.isArray(actions)) {
    return {
      ok: false,
      errors: [{ code: 'invalid_actions', message: 'actions must be an array' }],
    };
  }

  let mutatingCount = 0;
  actions.forEach((action, idx) => {
    if (!action || !isCompactionActionType(action.type)) {
      errors.push({ code: 'invalid_action_type', message: `Invalid action type at index ${idx}`, actionIndex: idx });
      return;
    }
    if (action.type !== IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP) {
      mutatingCount += 1;
    }
    if (!Array.isArray(action.sourceIds) || action.sourceIds.length === 0) {
      errors.push({ code: 'empty_source_ids', message: `Action at index ${idx} has no sourceIds`, actionIndex: idx });
      return;
    }
    const localSeen = new Set<string>();
    for (const rawId of action.sourceIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!id || !inputSet.has(id)) {
        unknownIds.add(id || '<empty>');
        continue;
      }
      if (localSeen.has(id)) {
        errors.push({ code: 'duplicate_source_id', message: `Duplicate sourceId ${id} in action ${idx}`, actionIndex: idx, duplicateIds: [id] });
      }
      localSeen.add(id);
      seenCounts.set(id, (seenCounts.get(id) ?? 0) + 1);
    }

    if (
      action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.MERGE
      || action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.FLAG_CONFLICT
    ) {
      if (localSeen.size < 2) {
        errors.push({ code: 'insufficient_sources', message: `Action ${action.type} at index ${idx} requires >= 2 sourceIds`, actionIndex: idx });
      }
    }
    if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.MERGE || action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.COMPRESS) {
      const title = action.result?.title?.trim() ?? '';
      const content = action.result?.content?.trim() ?? '';
      if (!title || !content) {
        errors.push({ code: 'missing_result', message: `Action ${action.type} at index ${idx} requires non-empty result title and content`, actionIndex: idx });
      } else {
        if ([...title].length > IMPORTANT_MEMORY_MAX_TITLE_CHARS) {
          errors.push({ code: 'title_too_long', message: `Result title exceeds ${IMPORTANT_MEMORY_MAX_TITLE_CHARS} chars at action ${idx}`, actionIndex: idx });
        }
        if ([...content].length > IMPORTANT_MEMORY_MAX_CONTENT_CHARS) {
          errors.push({ code: 'content_too_long', message: `Result content exceeds ${IMPORTANT_MEMORY_MAX_CONTENT_CHARS} chars at action ${idx}`, actionIndex: idx });
        }
      }
    }
    if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.SUPERSEDE) {
      const winnerId = typeof action.winnerId === 'string' ? action.winnerId.trim() : '';
      if (localSeen.size < 2) {
        errors.push({ code: 'insufficient_sources', message: `Action supersede at index ${idx} requires >= 2 sourceIds`, actionIndex: idx });
      }
      if (!winnerId || !localSeen.has(winnerId)) {
        errors.push({ code: 'invalid_winner_id', message: `Action supersede at index ${idx} winnerId must be included in sourceIds`, actionIndex: idx });
      }
    }
  });

  if (mutatingCount > IMPORTANT_MEMORY_COMPACTION_MAX_ACTIONS) {
    errors.push({
      code: 'too_many_actions',
      message: `mutating actions exceed max ${IMPORTANT_MEMORY_COMPACTION_MAX_ACTIONS}`,
    });
  }

  const missingIds: string[] = [];
  const duplicateIds: string[] = [];
  for (const id of inputSet) {
    const count = seenCounts.get(id) ?? 0;
    if (count === 0) missingIds.push(id);
    else if (count > 1) duplicateIds.push(id);
  }

  if (unknownIds.size > 0) {
    errors.push({ code: 'unknown_source_ids', message: 'Action references IDs outside input scope', unknownIds: [...unknownIds].sort() });
  }
  if (missingIds.length > 0) {
    errors.push({ code: 'missing_coverage', message: 'Compaction plan omitted input memory IDs', missingIds: missingIds.sort() });
  }
  if (duplicateIds.length > 0) {
    errors.push({ code: 'duplicate_coverage', message: 'Input memory ID appears in multiple actions', duplicateIds: duplicateIds.sort() });
  }

  return { ok: errors.length === 0, errors };
}

// ── 3-Tier Authority x Recency Conflict Scoring ──────────────────────────────

const AUTHORITY_RANK: Readonly<Record<ImportantMemoryAuthority, number>> = {
  [IMPORTANT_MEMORY_AUTHORITIES.USER_LOCKED]: 3,
  [IMPORTANT_MEMORY_AUTHORITIES.USER_EXPLICIT]: 2,
  [IMPORTANT_MEMORY_AUTHORITIES.AGENT_INFERRED]: 1,
};

const AGENT_INFERRED_RECENCY_GAP_MS = 60 * 60 * 1000; // 1 hour

export type AuthorityRecencyDecision = 'a_wins' | 'b_wins' | 'conflict';

export function scoreAuthorityRecency(
  a: Pick<ImportantMemoryRecord, 'locked' | 'authority' | 'updatedAt'>,
  b: Pick<ImportantMemoryRecord, 'locked' | 'authority' | 'updatedAt'>,
): AuthorityRecencyDecision {
  const rankA = a.locked ? 3 : AUTHORITY_RANK[a.authority] ?? 1;
  const rankB = b.locked ? 3 : AUTHORITY_RANK[b.authority] ?? 1;

  if (rankA === 3 && rankB === 3) return 'conflict';
  if (rankA === 2 && rankB === 2) return 'conflict';
  if (rankA > rankB) return 'a_wins';
  if (rankB > rankA) return 'b_wins';

  const diff = a.updatedAt - b.updatedAt;
  if (Math.abs(diff) <= AGENT_INFERRED_RECENCY_GAP_MS) return 'conflict';
  return diff > 0 ? 'a_wins' : 'b_wins';
}

// ── User-Locked Immunity, Pending-Conflict Guard, Authority & Expiry Checks ─

function isRowProtectedLocked(row: Pick<ImportantMemoryRecord, 'locked' | 'authority'>): boolean {
  return row.locked === true || row.authority === IMPORTANT_MEMORY_AUTHORITIES.USER_LOCKED;
}

type GuardrailInputRow = Pick<
  ImportantMemoryRecord,
  'id' | 'title' | 'content' | 'locked' | 'authority' | 'updatedAt'
> & {
  conflictGroupId?: string | null;
  expiresAt?: number | null;
};

export function enforceUserLockedImmunity(
  inputRows: readonly Pick<ImportantMemoryRecord, 'id' | 'locked' | 'authority'>[],
  actions: readonly CompactionAction[],
): CompactionValidationResult {
  const byId = new Map(inputRows.map((row) => [row.id, row]));
  const errors: CompactionValidationError[] = [];

  actions.forEach((action, idx) => {
    const lockedInAction = action.sourceIds
      .map((id) => byId.get(id))
      .filter((row): row is Pick<ImportantMemoryRecord, 'id' | 'locked' | 'authority'> => Boolean(row && isRowProtectedLocked(row)));

    if (lockedInAction.length === 0) return;
    if (
      action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP
      || action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.FLAG_CONFLICT
    ) {
      return;
    }
    if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.MERGE || action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.COMPRESS) {
      errors.push({
        code: 'locked_entry_mutation',
        message: `Cannot ${action.type} locked memory entries at action index ${idx}`,
        actionIndex: idx,
        lockedIds: lockedInAction.map((r) => r.id),
      });
      return;
    }
    if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.SUPERSEDE) {
      const winner = action.winnerId ? byId.get(action.winnerId) : undefined;
      const losers = action.sourceIds
        .filter((id) => id !== action.winnerId)
        .map((id) => byId.get(id))
        .filter((row): row is Pick<ImportantMemoryRecord, 'id' | 'locked' | 'authority'> => Boolean(row));
      if (!winner || !isRowProtectedLocked(winner) || losers.some((l) => isRowProtectedLocked(l))) {
        errors.push({
          code: 'locked_entry_superseded',
          message: `Locked memory cannot be superseded at action index ${idx}`,
          actionIndex: idx,
          lockedIds: lockedInAction.map((r) => r.id),
        });
      }
    }
  });

  return { ok: errors.length === 0, errors };
}

function resolveCommonExpiresAt(sources: readonly Pick<GuardrailInputRow, 'expiresAt'>[]): { ok: true; expiresAt: number | null } | { ok: false } {
  const unique = new Set(sources.map((s) => (typeof s.expiresAt === 'number' && Number.isFinite(s.expiresAt) ? s.expiresAt : null)));
  if (unique.size > 1) return { ok: false };
  const [only] = [...unique];
  return { ok: true, expiresAt: only ?? null };
}

/**
 * Full server/daemon validation gate combining:
 * 1. Full ID coverage & non-truncatable length limits.
 * 2. Pending-conflict lock (`conflictGroupId != null` -> `keep` only).
 * 3. User-locked permanent immunity.
 * 4. Strict 3-tier authority x recency enforcement on every `supersede`.
 * 5. Exact `expiresAt` preservation on every `merge` / `compress`.
 * 6. Exact typed entity preservation on every `merge` / `compress`.
 */
export function validateCompactionCommit(
  inputRows: readonly GuardrailInputRow[],
  actions: readonly CompactionAction[],
): CompactionValidationResult {
  const coverage = validateCompactionFullCoverage(inputRows.map((r) => r.id), actions);
  if (!coverage.ok) return coverage;

  const lockedCheck = enforceUserLockedImmunity(inputRows, actions);
  if (!lockedCheck.ok) return lockedCheck;

  const byId = new Map(inputRows.map((r) => [r.id, r]));
  const errors: CompactionValidationError[] = [];

  actions.forEach((action, idx) => {
    if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP) return;

    const sources = action.sourceIds
      .map((id) => byId.get(id))
      .filter((r): r is GuardrailInputRow => Boolean(r));

    // Pending conflict entries may ONLY be kept until the user resolves them explicitly.
    const alreadyConflicted = sources.filter((s) => Boolean(s.conflictGroupId));
    if (alreadyConflicted.length > 0) {
      errors.push({
        code: 'pending_conflict_mutated',
        message: `Unresolved conflict entries cannot be mutated at action index ${idx}`,
        actionIndex: idx,
        lockedIds: alreadyConflicted.map((s) => s.id),
      });
      return;
    }

    if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.SUPERSEDE) {
      const winner = action.winnerId ? byId.get(action.winnerId) : undefined;
      if (!winner) return;
      const losers = sources.filter((s) => s.id !== winner.id);
      for (const loser of losers) {
        const decision = scoreAuthorityRecency(winner, loser);
        if (decision !== 'a_wins') {
          errors.push({
            code: decision === 'conflict' ? 'authority_conflict_superseded' : 'authority_violation',
            message: `Winner ${winner.id} does not strictly outrank ${loser.id} (${decision}) at action index ${idx}`,
            actionIndex: idx,
          });
          break;
        }
      }
      return;
    }

    if (
      action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.MERGE
      || action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.COMPRESS
    ) {
      const expiryCheck = resolveCommonExpiresAt(sources);
      if (!expiryCheck.ok) {
        errors.push({
          code: 'expires_at_mismatch',
          message: `Cannot ${action.type} entries with different expiresAt values at action index ${idx}`,
          actionIndex: idx,
        });
        return;
      }
      if (action.result?.expiresAt !== undefined) {
        const normalizedRequested = action.result.expiresAt === null ? null : action.result.expiresAt;
        if (normalizedRequested !== expiryCheck.expiresAt) {
          errors.push({
            code: 'expires_at_mismatch',
            message: `Result expiresAt must preserve source expiresAt at action index ${idx}`,
            actionIndex: idx,
          });
          return;
        }
      }
      const entityCheck = validateEntityPreservation(sources, action.result, action.type);
      if (!entityCheck.ok) {
        errors.push({
          code: 'entity_dropped',
          message: `Action ${action.type} at index ${idx} dropped or altered protected entities`,
          actionIndex: idx,
          missingEntities: entityCheck.missingEntities,
        });
      }
    }
  });

  return { ok: errors.length === 0, errors };
}

/**
 * Client-side resilient sanitizer: converts any unsafe action (pending conflict,
 * authority tie/reversal, locked mutation, expiry mismatch, length overflow, or
 * entity alteration) into safe `flag_conflict` (for peer-authority ties) or `keep`
 * actions, then aggregates all `keep` rows into one compact action.
 */
export function sanitizeUnsafeCompactionActions(
  inputRows: readonly GuardrailInputRow[],
  actions: readonly CompactionAction[],
): CompactionAction[] {
  const byId = new Map(inputRows.map((r) => [r.id, r]));
  const safe: CompactionAction[] = [];

  for (const action of actions) {
    if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP) {
      safe.push(action);
      continue;
    }

    const sources = action.sourceIds
      .map((id) => byId.get(id))
      .filter((r): r is GuardrailInputRow => Boolean(r));

    // Pending conflict entries stay untouched until explicit user resolution.
    if (sources.some((s) => Boolean(s.conflictGroupId))) {
      for (const id of action.sourceIds) {
        safe.push({
          type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP,
          sourceIds: [id],
          reason: 'Preserved pending conflict awaiting user confirmation',
        });
      }
      continue;
    }

    if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.FLAG_CONFLICT) {
      safe.push(action);
      continue;
    }

    const lockedCheck = enforceUserLockedImmunity(inputRows, [action]);
    if (!lockedCheck.ok) {
      const lockedCount = sources.filter((r) => isRowProtectedLocked(r)).length;
      if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.SUPERSEDE && lockedCount >= 2 && action.sourceIds.length >= 2) {
        safe.push({
          type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.FLAG_CONFLICT,
          sourceIds: [...action.sourceIds],
          reason: 'Dual user-locked conflict requires manual confirmation',
        });
      } else {
        for (const id of action.sourceIds) {
          safe.push({
            type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP,
            sourceIds: [id],
            reason: 'Preserved due to user-locked immunity',
          });
        }
      }
      continue;
    }

    if (action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.SUPERSEDE) {
      const winner = action.winnerId ? byId.get(action.winnerId) : undefined;
      if (!winner) {
        for (const id of action.sourceIds) {
          safe.push({ type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP, sourceIds: [id], reason: 'Invalid supersede winner' });
        }
        continue;
      }
      const losers = sources.filter((s) => s.id !== winner.id);
      const decisions = losers.map((l) => scoreAuthorityRecency(winner, l));
      if (decisions.some((d) => d === 'conflict')) {
        safe.push({
          type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.FLAG_CONFLICT,
          sourceIds: [...action.sourceIds],
          reason: 'Peer-authority or near-tie conflict requires manual confirmation',
        });
        continue;
      }
      if (decisions.some((d) => d === 'b_wins')) {
        for (const id of action.sourceIds) {
          safe.push({
            type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP,
            sourceIds: [id],
            reason: 'Preserved because chosen winner does not outrank all entries',
          });
        }
        continue;
      }
    }

    if (
      action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.MERGE
      || action.type === IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.COMPRESS
    ) {
      const expiryCheck = resolveCommonExpiresAt(sources);
      if (!expiryCheck.ok) {
        for (const id of action.sourceIds) {
          safe.push({
            type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP,
            sourceIds: [id],
            reason: 'Preserved because source entries have different expirations',
          });
        }
        continue;
      }
      const entityCheck = validateEntityPreservation(sources, action.result, action.type);
      if (!entityCheck.ok) {
        for (const id of action.sourceIds) {
          safe.push({
            type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP,
            sourceIds: [id],
            reason: `Preserved because protected entities were dropped or altered: ${entityCheck.missingEntities.slice(0, 5).join(', ')}`,
          });
        }
        continue;
      }
      safe.push({
        ...action,
        result: {
          ...action.result!,
          expiresAt: expiryCheck.expiresAt,
        },
      });
      continue;
    }
    safe.push(action);
  }

  return aggregateKeepActions(safe);
}

// ── Legacy `IMCODES_PROJECT_PREFERENCES` Cleanup Helpers ─────────────────────

const STRICT_RULE_RE = /\b(?:always|never|must|forbid|forbidden|don't|dont|strictly)\b|严禁|禁止|必须|不要|不能|切勿|不得|确保/iu;
const BEHAVIORAL_RULE_RE = /\b(?:always|never|must|forbid|forbidden|don't|dont|avoid|prefer|require|strictly)\b|严禁|禁止|必须|不要|不能|切勿|优先|统一|默认|一律|不得|确保|需要/iu;

function deriveTitleFromPref(text: string): string {
  const firstLine = text.split('\n')[0]?.trim() ?? text.trim();
  const clean = firstLine.replace(/^[-*+]\s+/u, '').replace(/^\d+[.)、]\s+/u, '').trim();
  return [...clean].slice(0, 64).join('');
}

function classifySingleLegacyItem(
  item: string,
  index: number,
  seenNormalized: Set<string>,
): LegacyPreferenceCleanupItem {
  const norm = normalizePreferenceTextForCompare(item);
  // Positional ID guarantees uniqueness even when multiple Chinese-only items normalize identically.
  const id = `legacy_pref_${index}`;
  if (norm && seenNormalized.has(norm)) {
    return {
      id,
      rawText: item,
      disposition: LEGACY_PREF_CLEANUP_DISPOSITIONS.DISCARD,
      reasonCode: 'duplicate',
      reason: 'Duplicate entry',
      suggestedTitle: deriveTitleFromPref(item),
      suggestedCategory: 'other',
    };
  }
  if (norm) seenNormalized.add(norm);

  const entities = extractProtectedEntities(item);
  const hasFactEntities = entities.some((e) => (
    e.startsWith('ip:')
    || e.startsWith('port:')
    || e.startsWith('url:')
    || e.startsWith('path:')
    || e.startsWith('id:')
  ));
  if (hasFactEntities && !STRICT_RULE_RE.test(item)) {
    return {
      id,
      rawText: item,
      disposition: LEGACY_PREF_CLEANUP_DISPOSITIONS.MIGRATE_MEMORY,
      reasonCode: 'fact_entity',
      reason: 'Contains concrete fact / endpoint / path / ID',
      suggestedTitle: deriveTitleFromPref(item),
      suggestedCategory: 'fact',
    };
  }
  if (BEHAVIORAL_RULE_RE.test(item)) {
    return {
      id,
      rawText: item,
      disposition: LEGACY_PREF_CLEANUP_DISPOSITIONS.KEEP_IDENTITY,
      reasonCode: 'behavioral_rule',
      reason: 'Behavioral rule or constraint',
      suggestedTitle: deriveTitleFromPref(item),
      suggestedCategory: 'rule',
    };
  }
  return {
    id,
    rawText: item,
    disposition: LEGACY_PREF_CLEANUP_DISPOSITIONS.MIGRATE_MEMORY,
    reasonCode: 'decision_note',
    reason: 'Project decision or context note',
    suggestedTitle: deriveTitleFromPref(item),
    suggestedCategory: 'decision',
  };
}

export function buildLegacyPreferencesCleanupPreview(identityContent: string): LegacyPreferenceCleanupPreview {
  const parsed = extractProjectPreferencesBlock(identityContent);
  if (!parsed.hasBlock) {
    return { items: [], hasBlock: false, ...(parsed.malformed ? { malformed: true } : {}) };
  }
  const seen = new Set<string>();
  const items = parsed.items.map((item, index) => classifySingleLegacyItem(item, index, seen));
  return {
    items,
    hasBlock: true,
    classifiedBy: 'deterministic',
    ...(parsed.malformed ? { malformed: true } : {}),
  };
}

export function applyLegacyPreferencesCleanupToIdentity(
  identityContent: string,
  decisions: readonly Pick<LegacyPreferenceCleanupItem, 'rawText' | 'disposition'>[],
): { content: string; keptCount: number; migratedCount: number; discardedCount: number } {
  const parsed = extractProjectPreferencesBlock(identityContent);
  if (!parsed.hasBlock) {
    return { content: identityContent, keptCount: 0, migratedCount: 0, discardedCount: 0 };
  }

  const baseText = parsed.manualContent;
  const existingNorms = new Set(
    baseText
      .split('\n')
      .map((line) => normalizePreferenceTextForCompare(line))
      .filter(Boolean),
  );

  const keptLines: string[] = [];
  let migratedCount = 0;
  let discardedCount = 0;

  for (const d of decisions) {
    if (d.disposition === LEGACY_PREF_CLEANUP_DISPOSITIONS.KEEP_IDENTITY) {
      const clean = d.rawText.trim();
      const norm = normalizePreferenceTextForCompare(clean);
      if (clean && !existingNorms.has(norm)) {
        existingNorms.add(norm);
        keptLines.push(`- ${clean}`);
      }
    } else if (d.disposition === LEGACY_PREF_CLEANUP_DISPOSITIONS.MIGRATE_MEMORY) {
      migratedCount += 1;
    } else {
      discardedCount += 1;
    }
  }

  const before = parsed.prefix.replace(/\s+$/u, '');
  const after = parsed.suffix.replace(/^\s+/u, '');
  const segments: string[] = [];
  if (before) segments.push(before);
  if (keptLines.length > 0) segments.push(keptLines.join('\n'));
  if (after) segments.push(after);

  return {
    content: segments.join('\n\n'),
    keptCount: keptLines.length,
    migratedCount,
    discardedCount,
  };
}

export function pickCompactedTier(sources: readonly Pick<ImportantMemoryRecord, 'tier'>[]): ImportantMemoryTier {
  return sources.some((s) => s.tier === IMPORTANT_MEMORY_TIERS.ALWAYS)
    ? IMPORTANT_MEMORY_TIERS.ALWAYS
    : IMPORTANT_MEMORY_TIERS.ON_DEMAND;
}

export function pickCompactedAuthority(
  sources: readonly Pick<ImportantMemoryRecord, 'authority'>[],
): ImportantMemoryAuthority {
  if (sources.some((s) => s.authority === IMPORTANT_MEMORY_AUTHORITIES.USER_EXPLICIT)) {
    return IMPORTANT_MEMORY_AUTHORITIES.USER_EXPLICIT;
  }
  return IMPORTANT_MEMORY_AUTHORITIES.AGENT_INFERRED;
}

export function formatCompactionScopeKey(scopeType: ImportantMemoryScopeType, scopeId: string): string {
  return scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER ? 'user:' : `${scopeType}:${scopeId}`;
}

/**
 * Deterministic zero-LLM compaction planner shared across daemon and web (O(N)):
 * - Excludes pending conflict rows (`conflictGroupId != null`) completely.
 * - Merges exact duplicate unlocked rows sharing the same `(title, content, expiresAt, topicKey)`.
 * - Resolves same non-empty `topicKey` rows with differing content via authority x recency.
 * - Never auto-supersedes distinct `topicKey` or independent facts by lexical similarity.
 * - Aggregates untouched rows into a single `keep` action so large scopes stay valid.
 */
export function buildDeterministicCompactionPlan(items: readonly ImportantMemoryRecord[]): CompactionAction[] {
  const actions: CompactionAction[] = [];
  const consumed = new Set<string>();

  // 1. O(N) exact-duplicate grouping scoped by compatible topicKey & expiresAt.
  const byExact = new Map<string, ImportantMemoryRecord[]>();
  for (const item of items) {
    if (item.locked || item.conflictGroupId) continue;
    const expiryKey = typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt) ? String(item.expiresAt) : 'none';
    const topicKey = (item.topicKey ?? '').trim().toLowerCase();
    const key = `${item.title.trim().toLowerCase()}\0${item.content.trim().replace(/\s+/gu, ' ').toLowerCase()}\0${expiryKey}\0${topicKey}`;
    const bucket = byExact.get(key) ?? [];
    bucket.push(item);
    byExact.set(key, bucket);
  }
  for (const group of byExact.values()) {
    if (group.length < 2) continue;
    for (const r of group) consumed.add(r.id);
    const newest = [...group].sort((a, b) => b.updatedAt - a.updatedAt)[0]!;
    const expiry = typeof newest.expiresAt === 'number' && Number.isFinite(newest.expiresAt) ? newest.expiresAt : null;
    actions.push({
      type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.MERGE,
      sourceIds: group.map((r) => r.id),
      result: {
        title: newest.title,
        content: newest.content,
        category: newest.category,
        topicKey: newest.topicKey,
        tier: pickCompactedTier(group),
        expiresAt: expiry,
      },
      reason: 'Exact duplicate entries merged',
    });
  }

  // 2. O(N) same non-empty topicKey conflict/supersede grouping (distinct topics never collide).
  const byTopic = new Map<string, ImportantMemoryRecord[]>();
  for (const item of items) {
    if (consumed.has(item.id) || item.conflictGroupId) continue;
    const topic = (item.topicKey ?? '').trim().toLowerCase();
    if (!topic) continue;
    const bucket = byTopic.get(topic) ?? [];
    bucket.push(item);
    byTopic.set(topic, bucket);
  }
  for (const group of byTopic.values()) {
    if (group.length < 2) continue;
    const ordered = [...group].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const candidate = ordered[0]!;
    const others = ordered.slice(1);
    const decisions = others.map((o) => scoreAuthorityRecency(candidate, o));
    for (const r of group) consumed.add(r.id);
    if (decisions.every((d) => d === 'a_wins') && others.every((o) => !isRowProtectedLocked(o))) {
      actions.push({
        type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.SUPERSEDE,
        sourceIds: group.map((r) => r.id),
        winnerId: candidate.id,
        reason: 'Higher authority/recency entry supersedes same-topic item',
      });
    } else {
      actions.push({
        type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.FLAG_CONFLICT,
        sourceIds: group.map((r) => r.id),
        reason: 'Unresolved conflict between entries sharing the same topicKey',
      });
    }
  }

  const keptIds: string[] = [];
  for (const item of items) {
    if (!consumed.has(item.id)) keptIds.push(item.id);
  }
  if (keptIds.length > 0) {
    actions.push({
      type: IMPORTANT_MEMORY_COMPACTION_ACTION_TYPES.KEEP,
      sourceIds: keptIds,
      reason: 'Preserved unchanged',
    });
  }

  return actions;
}
