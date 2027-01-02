/**
 * Shared contract for 3-tier Important Memory (`user` -> `org_unit` -> `project`),
 * unified `memory_manage` MCP tool, KV-prefix-cache-safe prompt injection,
 * inline chat receipt capsules, and Web/Server/Daemon sync.
 *
 * All constants, types, budget math, precedence rules, and pure formatters live
 * here so daemon, server, and web share one canonical implementation.
 */

export const IMPORTANT_MEMORY_API_PATH = '/api/important-memories' as const;
export const IMPORTANT_MEMORY_WS_MSG = 'important_memories.updated' as const;
export const IMPORTANT_MEMORY_NOTIFY_CHANNEL = 'imcodes_important_memories_sync' as const;
export const IMPORTANT_MEMORY_MCP_TOOL = 'memory_manage' as const;
export const IMPORTANT_MEMORY_RECEIPT_TIMELINE_EVENT = 'memory.receipt' as const;

export const IMPORTANT_MEMORY_SCOPE_TYPES = Object.freeze({
  USER: 'user',
  ORG_UNIT: 'org_unit',
  PROJECT: 'project',
} as const);

export type ImportantMemoryScopeType =
  (typeof IMPORTANT_MEMORY_SCOPE_TYPES)[keyof typeof IMPORTANT_MEMORY_SCOPE_TYPES];

export const IMPORTANT_MEMORY_SCOPE_TYPE_LIST = Object.freeze([
  IMPORTANT_MEMORY_SCOPE_TYPES.USER,
  IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT,
  IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT,
] as const) as readonly ImportantMemoryScopeType[];

export const IMPORTANT_MEMORY_TIERS = Object.freeze({
  ALWAYS: 'always',
  ON_DEMAND: 'on_demand',
} as const);

export type ImportantMemoryTier =
  (typeof IMPORTANT_MEMORY_TIERS)[keyof typeof IMPORTANT_MEMORY_TIERS];

export const IMPORTANT_MEMORY_TIER_LIST = Object.freeze([
  IMPORTANT_MEMORY_TIERS.ALWAYS,
  IMPORTANT_MEMORY_TIERS.ON_DEMAND,
] as const) as readonly ImportantMemoryTier[];

export const IMPORTANT_MEMORY_STATUSES = Object.freeze({
  ACTIVE: 'active',
  ARCHIVED: 'archived',
  SUPERSEDED: 'superseded',
  TRASHED: 'trashed',
} as const);

export type ImportantMemoryStatus =
  (typeof IMPORTANT_MEMORY_STATUSES)[keyof typeof IMPORTANT_MEMORY_STATUSES];

export const IMPORTANT_MEMORY_STATUS_LIST = Object.freeze([
  IMPORTANT_MEMORY_STATUSES.ACTIVE,
  IMPORTANT_MEMORY_STATUSES.ARCHIVED,
  IMPORTANT_MEMORY_STATUSES.SUPERSEDED,
  IMPORTANT_MEMORY_STATUSES.TRASHED,
] as const) as readonly ImportantMemoryStatus[];

export const IMPORTANT_MEMORY_AUTHORITIES = Object.freeze({
  USER_LOCKED: 'user_locked',
  USER_EXPLICIT: 'user_explicit',
  AGENT_INFERRED: 'agent_inferred',
} as const);

export type ImportantMemoryAuthority =
  (typeof IMPORTANT_MEMORY_AUTHORITIES)[keyof typeof IMPORTANT_MEMORY_AUTHORITIES];

export const IMPORTANT_MEMORY_AUTHORITY_LIST = Object.freeze([
  IMPORTANT_MEMORY_AUTHORITIES.USER_LOCKED,
  IMPORTANT_MEMORY_AUTHORITIES.USER_EXPLICIT,
  IMPORTANT_MEMORY_AUTHORITIES.AGENT_INFERRED,
] as const) as readonly ImportantMemoryAuthority[];

export const IMPORTANT_MEMORY_ACTIONS = Object.freeze({
  SAVE: 'save',
  UPDATE: 'update',
  DELETE: 'delete',
  RESTORE: 'restore',
  LIST: 'list',
  COMPACT: 'compact',
} as const);

export type ImportantMemoryAction =
  (typeof IMPORTANT_MEMORY_ACTIONS)[keyof typeof IMPORTANT_MEMORY_ACTIONS];

export const IMPORTANT_MEMORY_ACTION_LIST = Object.freeze([
  IMPORTANT_MEMORY_ACTIONS.SAVE,
  IMPORTANT_MEMORY_ACTIONS.UPDATE,
  IMPORTANT_MEMORY_ACTIONS.DELETE,
  IMPORTANT_MEMORY_ACTIONS.RESTORE,
  IMPORTANT_MEMORY_ACTIONS.LIST,
  IMPORTANT_MEMORY_ACTIONS.COMPACT,
] as const) as readonly ImportantMemoryAction[];

export const IMPORTANT_MEMORY_CATEGORIES = Object.freeze([
  'rule',
  'preference',
  'fact',
  'decision',
  'workflow',
  'contact',
  'other',
] as const);

export type ImportantMemoryCategory = (typeof IMPORTANT_MEMORY_CATEGORIES)[number];

// Token budgets (combined Identity + Always Important Memory target <= 25,000 tokens,
// while Always Important Memory always retains an independent 4,000-token floor).
export const COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS = 25_000;
export const IMPORTANT_MEMORY_ALWAYS_FLOOR_TOKENS = 4_000;
export const IMPORTANT_MEMORY_SCOPE_SOFT_TOKENS = Object.freeze({
  [IMPORTANT_MEMORY_SCOPE_TYPES.USER]: 2_000,
  [IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT]: 2_000,
  [IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT]: 2_500,
} as const);
export const IMPORTANT_MEMORY_COMBINED_SOFT_TOKENS = 5_500;
export const IMPORTANT_MEMORY_COMBINED_HARD_TOKENS = 7_500;

// Field & list bounds.
export const IMPORTANT_MEMORY_MAX_TITLE_CHARS = 160;
export const IMPORTANT_MEMORY_MAX_LEGACY_CONTENT_CHARS = 200_000;
export const IMPORTANT_MEMORY_LEGACY_IMPORT_VERSION = 'v2' as const;
export const IMPORTANT_MEMORY_MAX_CONTENT_CHARS = 8_000;
export const IMPORTANT_MEMORY_MAX_TOPIC_KEY_CHARS = 128;
export const IMPORTANT_MEMORY_MAX_CATEGORY_CHARS = 48;
export const IMPORTANT_MEMORY_MAX_SCOPE_ID_CHARS = 256;
export const IMPORTANT_MEMORY_MAX_LIST_LIMIT = 200;
export const IMPORTANT_MEMORY_DEFAULT_LIST_LIMIT = 100;
export const IMPORTANT_MEMORY_MAX_IMPORT_BATCH = 200;
export const IMPORTANT_MEMORY_SIMILARITY_THRESHOLD = 0.45;
export const IMPORTANT_MEMORY_SIMILARITY_LIMIT = 3;
export const IMPORTANT_MEMORY_DELTA_MAX_TOKENS = 800;
export const IMPORTANT_MEMORY_DELTA_MAX_ALWAYS_CONTENT_CHARS = 240;

export const IMPORTANT_MEMORY_BLOCK_OPEN = '<important-memories>' as const;
export const IMPORTANT_MEMORY_BLOCK_CLOSE = '</important-memories>' as const;
export const IMPORTANT_MEMORY_DELTA_OPEN = '<memory-delta>' as const;
export const IMPORTANT_MEMORY_DELTA_CLOSE = '</memory-delta>' as const;

export interface ImportantMemoryRecord {
  id: string;
  userId: string;
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  title: string;
  content: string;
  category: string;
  topicKey: string | null;
  tier: ImportantMemoryTier;
  status: ImportantMemoryStatus;
  locked: boolean;
  authority: ImportantMemoryAuthority;
  expiresAt: number | null;
  sourceDocId: string | null;
  sourceDocVersion: number | null;
  sourceDocSha256: string | null;
  supersededById: string | null;
  conflictGroupId: string | null;
  legacySourceId: string | null;
  hitCount: number;
  lastHitAt: number | null;
  createdAt: number;
  updatedAt: number;
  trashedAt: number | null;
  /** Read-time flag when an accessible linked Cloud Doc has a newer version or hash. */
  sourceDocUpdated?: boolean;
  /** Read-time flag when a narrower active scope defines the same `topicKey`. */
  overriddenByLowerScope?: boolean;
  /** Optional read-time scope display label (e.g. department name or project name). */
  scopeLabel?: string | null;
}

export interface ImportantMemoryScopeState {
  userId: string;
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  revision: number;
  dirtyCount: number;
  lastCompactedAt: number | null;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  updatedAt: number;
}

export interface ImportantMemorySimilarityHint {
  id: string;
  title: string;
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  topicKey: string | null;
  score: number;
}

export interface ImportantMemoryNotifyPayload {
  userId: string;
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  revision?: number;
  action: 'save' | 'update' | 'delete' | 'restore' | 'import' | 'compact' | 'revert' | 'conflict_resolve';
  originPodId?: string;
  /** True for pure semantic-preserving compaction so live sessions emit ZERO `<memory-delta>`. */
  silentCompaction?: boolean;
  /** Run ID and affected row IDs for per-run silent compaction correlation during mixed writes. */
  compactionRunId?: string;
  affectedIds?: string[];
  afterIds?: string[];
}

export type ImportantMemoryReceiptOperation = 'save' | 'update' | 'delete' | 'restore';

export interface ImportantMemoryReceiptPayload {
  memoryId: string;
  operation: ImportantMemoryReceiptOperation;
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  scopeLabel?: string | null;
  title: string;
  tier: ImportantMemoryTier;
  locked: boolean;
  category: string;
  content?: string;
  topicKey?: string | null;
  ts: number;
}

export const IMPORTANT_MEMORY_SHARED_NAMESPACE_SCOPES = Object.freeze([
  'project_shared',
  'workspace_shared',
  'org_shared',
] as const);

export function isSharedMemoryNamespaceScope(scope?: string | null): boolean {
  const clean = scope?.trim();
  return clean === 'project_shared' || clean === 'workspace_shared' || clean === 'org_shared';
}

export function resolveEffectiveSharedSession(input: {
  participantTurn?: boolean;
  participantRestricted?: boolean;
  namespaceScope?: string | null;
}): boolean {
  return Boolean(
    input.participantTurn
    || input.participantRestricted
    || isSharedMemoryNamespaceScope(input.namespaceScope),
  );
}

export interface ImportantMemoryDeltaItem {
  id: string;
  change: 'added' | 'updated' | 'removed' | 'restored';
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  tier: ImportantMemoryTier;
  title: string;
  content?: string;
  category?: string;
  topicKey?: string | null;
  locked?: boolean;
  /** Optional revision/updatedAt timestamp used for cross-process & reconcile dedup. */
  updatedAt?: number;
  /** Prior scope when a memory moved across scopes so old-scope sessions revoke it. */
  previousScopeType?: ImportantMemoryScopeType;
  previousScopeId?: string;
  /** Prior title for leak-free revocation notices (never falls back to a new private title). */
  previousTitle?: string;
}

export interface ImportantMemorySelectionOptions {
  /** Estimated tokens consumed by active Identity sections. */
  identityTokens?: number;
  /** Current timestamp in epoch ms (defaults to `Date.now()`). */
  now?: number;
  /** When true (multi-user shared session), `user` scope is strictly excluded. */
  sharedSession?: boolean;
  /** Org-unit ancestor IDs ordered from root (broadest) to leaf (narrowest). */
  orgUnitAncestorIds?: readonly string[];
  /** Current project scope key. */
  projectKey?: string | null;
}

export interface ImportantMemorySelectionResult {
  effectiveAlways: ImportantMemoryRecord[];
  effectiveOnDemand: ImportantMemoryRecord[];
  overriddenIds: string[];
  expiredIds: string[];
  demotedIds: string[];
  budgetTokens: number;
  usedTokens: number;
  identityTokens: number;
}

export interface ImportantMemoryListResponse {
  memories: ImportantMemoryRecord[];
  scopeState?: ImportantMemoryScopeState | null;
  sharedSession?: boolean;
}

export interface LegacyObservationImportItemDto {
  legacySourceId: string;
  projectKey: string;
  title: string;
  content: string;
  category?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface ImportantMemoryImportRejectedItem {
  legacySourceId?: string;
  reason: string;
}

export interface ImportantMemoryImportResponse {
  imported: number;
  duplicates: number;
  rejected: number;
  /** Back-compat total (`duplicates + rejected`) for older callers. */
  skipped: number;
  rejectedItems?: ImportantMemoryImportRejectedItem[];
  affectedScopes: string[];
}

export interface ImportantMemoryAffectedScope {
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  revision: number;
}

export function isImportantMemoryScopeType(raw: unknown): raw is ImportantMemoryScopeType {
  return raw === IMPORTANT_MEMORY_SCOPE_TYPES.USER
    || raw === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT
    || raw === IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT;
}

export function isImportantMemoryTier(raw: unknown): raw is ImportantMemoryTier {
  return raw === IMPORTANT_MEMORY_TIERS.ALWAYS || raw === IMPORTANT_MEMORY_TIERS.ON_DEMAND;
}

export function isImportantMemoryStatus(raw: unknown): raw is ImportantMemoryStatus {
  return raw === IMPORTANT_MEMORY_STATUSES.ACTIVE
    || raw === IMPORTANT_MEMORY_STATUSES.ARCHIVED
    || raw === IMPORTANT_MEMORY_STATUSES.SUPERSEDED
    || raw === IMPORTANT_MEMORY_STATUSES.TRASHED;
}

export function isImportantMemoryAuthority(raw: unknown): raw is ImportantMemoryAuthority {
  return raw === IMPORTANT_MEMORY_AUTHORITIES.USER_LOCKED
    || raw === IMPORTANT_MEMORY_AUTHORITIES.USER_EXPLICIT
    || raw === IMPORTANT_MEMORY_AUTHORITIES.AGENT_INFERRED;
}

export function normalizeImportantMemoryScopeId(
  scopeType: ImportantMemoryScopeType,
  scopeId?: string | null,
): string {
  if (scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) return '';
  return typeof scopeId === 'string' ? scopeId.trim() : '';
}

export function normalizeImportantMemoryTopicKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase().replace(/\s+/gu, '-');
  if (!cleaned) return null;
  const chars = [...cleaned];
  return chars.length <= IMPORTANT_MEMORY_MAX_TOPIC_KEY_CHARS
    ? cleaned
    : chars.slice(0, IMPORTANT_MEMORY_MAX_TOPIC_KEY_CHARS).join('');
}

export function normalizeImportantMemoryCategory(raw: unknown): string {
  if (typeof raw !== 'string') return 'other';
  const cleaned = raw.trim().toLowerCase().replace(/[\r\n\t]+/gu, ' ');
  if (!cleaned) return 'other';
  const chars = [...cleaned];
  return chars.length <= IMPORTANT_MEMORY_MAX_CATEGORY_CHARS
    ? cleaned
    : chars.slice(0, IMPORTANT_MEMORY_MAX_CATEGORY_CHARS).join('');
}

/**
 * Fast, dependency-free token estimate matching typical BPE density:
 * CJK/non-ASCII ideographs ~1 token each; ASCII ~1 token per 4 chars.
 */
export function estimateMemoryTokens(text: string | null | undefined): number {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3040 && code <= 0x30ff)
      || (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjkCount += 1;
    } else {
      otherCount += 1;
    }
  }
  return Math.ceil(cjkCount + otherCount / 4);
}

export function estimateImportantMemoryItemTokens(
  item: Pick<ImportantMemoryRecord, 'title' | 'content' | 'category' | 'scopeType'>,
): number {
  return estimateMemoryTokens(`${item.scopeType} ${item.category} ${item.title}: ${item.content}`) + 6;
}

/**
 * Effective token budget for Always Important Memory: uses remaining headroom
 * under the 25,000-token combined ceiling (capped at 7,500 tokens) while
 * guaranteeing at least a 4,000-token independent floor even for large identities.
 */
export function computeEffectiveAlwaysBudget(identityTokens = 0): number {
  const safeIdentity = Math.max(0, Number.isFinite(identityTokens) ? Math.ceil(identityTokens) : 0);
  const remaining = COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS - safeIdentity;
  return Math.min(
    IMPORTANT_MEMORY_COMBINED_HARD_TOKENS,
    Math.max(IMPORTANT_MEMORY_ALWAYS_FLOOR_TOKENS, remaining),
  );
}

export interface AlwaysMemoryBudgetInput {
  poolAlwaysTokens?: number;
  combinedAlwaysTokens?: number;
  identityTokens?: number;
}

/**
 * Resolve Always Important Memory pool tokens from a compaction lease payload,
 * falling back to `combinedAlwaysTokens - identityTokens` for older servers that
 * omit `poolAlwaysTokens`.
 */
export function resolvePoolAlwaysTokens(input: AlwaysMemoryBudgetInput): number {
  if (typeof input.poolAlwaysTokens === 'number' && Number.isFinite(input.poolAlwaysTokens)) {
    return Math.max(0, input.poolAlwaysTokens);
  }
  const safeCombined = typeof input.combinedAlwaysTokens === 'number' && Number.isFinite(input.combinedAlwaysTokens)
    ? Math.max(0, input.combinedAlwaysTokens)
    : 0;
  const safeIdentity = typeof input.identityTokens === 'number' && Number.isFinite(input.identityTokens)
    ? Math.max(0, input.identityTokens)
    : 0;
  return Math.max(0, safeCombined - safeIdentity);
}

/**
 * True when the effective Always Important Memory pool exceeds its allowed budget
 * (honoring the guaranteed independent floor even when Identity alone is large).
 */
export function isAlwaysMemoryPoolOverBudget(input: AlwaysMemoryBudgetInput): boolean {
  const poolTokens = resolvePoolAlwaysTokens(input);
  const safeIdentity = typeof input.identityTokens === 'number' && Number.isFinite(input.identityTokens)
    ? Math.max(0, input.identityTokens)
    : 0;
  return poolTokens > computeEffectiveAlwaysBudget(safeIdentity);
}

function scopeSpecificityRank(
  item: Pick<ImportantMemoryRecord, 'scopeType' | 'scopeId'>,
  orgIndexById: ReadonlyMap<string, number>,
  projectKey: string | null,
): number {
  if (item.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) return 0;
  if (item.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT) {
    const idx = orgIndexById.get(item.scopeId);
    return idx === undefined ? -1 : 1 + idx;
  }
  if (item.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT) {
    if (!projectKey || item.scopeId === projectKey) return 10_000;
    return -1;
  }
  return -1;
}

/**
 * Select effective Always / On-Demand Important Memories for prompt injection:
 * - Strictly drops `user` scope when `sharedSession === true`.
 * - Auto-treats `expiresAt <= now` as `on_demand` (never drops data).
 * - Resolves `topicKey` conflicts with precedence `project > sub-org > parent-org > user`.
 * - Exempts `locked === true` items from overflow demotion; non-locked overflow
 *   entries move to `effectiveOnDemand` instead of being deleted.
 */
export interface EffectiveInheritedFilterResult {
  eligible: Array<{ item: ImportantMemoryRecord; rank: number }>;
  overriddenIds: string[];
  expiredIds: string[];
  alwaysCandidates: Array<{ item: ImportantMemoryRecord; rank: number; tokens: number }>;
  effectiveOnDemand: ImportantMemoryRecord[];
}

/**
 * Filter active records by scope visibility, narrower-scope `topicKey` override
 * (including `on_demand` entries shadowing broader `always` entries), and
 * expiration so prompt injection and compaction budget share one source of truth.
 */
export function filterEffectiveInheritedMemories(
  items: readonly ImportantMemoryRecord[],
  options: {
    orgUnitAncestorIds?: readonly string[];
    projectKey?: string | null;
    sharedSession?: boolean;
    now?: number;
  } = {},
): EffectiveInheritedFilterResult {
  const now = options.now ?? Date.now();
  const sharedSession = options.sharedSession === true;
  const projectKey = options.projectKey?.trim() || null;
  const orgIndexById = new Map<string, number>();
  (options.orgUnitAncestorIds ?? []).forEach((id, idx) => {
    const clean = id.trim();
    if (clean) orgIndexById.set(clean, idx);
  });

  const eligible: Array<{ item: ImportantMemoryRecord; rank: number }> = [];
  for (const item of items) {
    if (item.status !== IMPORTANT_MEMORY_STATUSES.ACTIVE) continue;
    if (sharedSession && item.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) continue;
    const rank = scopeSpecificityRank(item, orgIndexById, projectKey);
    if (rank < 0) continue;
    eligible.push({ item, rank });
  }

  // Track highest-specificity rank per topicKey so narrower scopes override broader ones.
  const winnerRankByTopic = new Map<string, number>();
  for (const { item, rank } of eligible) {
    const topic = normalizeImportantMemoryTopicKey(item.topicKey);
    if (!topic) continue;
    const prev = winnerRankByTopic.get(topic);
    if (prev === undefined || rank > prev) {
      winnerRankByTopic.set(topic, rank);
    }
  }

  const overriddenIds: string[] = [];
  const expiredIds: string[] = [];
  const alwaysCandidates: Array<{ item: ImportantMemoryRecord; rank: number; tokens: number }> = [];
  const effectiveOnDemand: ImportantMemoryRecord[] = [];

  for (const { item, rank } of eligible) {
    const topic = normalizeImportantMemoryTopicKey(item.topicKey);
    if (topic) {
      const winnerRank = winnerRankByTopic.get(topic);
      if (winnerRank !== undefined && winnerRank > rank) {
        overriddenIds.push(item.id);
        continue;
      }
    }
    const isExpired = typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt) && item.expiresAt <= now;
    if (isExpired && item.tier === IMPORTANT_MEMORY_TIERS.ALWAYS) {
      expiredIds.push(item.id);
      effectiveOnDemand.push(item);
      continue;
    }
    if (item.tier === IMPORTANT_MEMORY_TIERS.ALWAYS) {
      alwaysCandidates.push({
        item,
        rank,
        tokens: estimateImportantMemoryItemTokens(item),
      });
    } else {
      effectiveOnDemand.push(item);
    }
  }

  return { eligible, overriddenIds, expiredIds, alwaysCandidates, effectiveOnDemand };
}

export function selectEffectiveAlwaysMemories(
  items: readonly ImportantMemoryRecord[],
  options: ImportantMemorySelectionOptions = {},
): ImportantMemorySelectionResult {
  const identityTokens = Math.max(0, Math.ceil(options.identityTokens ?? 0));
  const budgetTokens = computeEffectiveAlwaysBudget(identityTokens);
  const { overriddenIds, expiredIds, alwaysCandidates, effectiveOnDemand } =
    filterEffectiveInheritedMemories(items, options);

  // Locked first, then narrower scope priority, then newest update, then stable id.
  alwaysCandidates.sort((a, b) => (
    (a.item.locked === b.item.locked ? 0 : a.item.locked ? -1 : 1)
    || (b.rank - a.rank)
    || (b.item.updatedAt - a.item.updatedAt)
    || a.item.id.localeCompare(b.item.id)
  ));

  const effectiveAlways: ImportantMemoryRecord[] = [];
  const demotedIds: string[] = [];
  const wrapperOverheadTokens = estimateMemoryTokens(`${IMPORTANT_MEMORY_BLOCK_OPEN}\n\n${IMPORTANT_MEMORY_BLOCK_CLOSE}`);
  let usedTokens = alwaysCandidates.length > 0 ? wrapperOverheadTokens : 0;

  for (const candidate of alwaysCandidates) {
    const renderedTokens = estimateMemoryTokens(renderImportantMemoriesBlock([candidate.item]));
    const itemTokens = Math.max(candidate.tokens, Math.max(1, renderedTokens - wrapperOverheadTokens));
    if (candidate.item.locked) {
      effectiveAlways.push(candidate.item);
      usedTokens += itemTokens;
      continue;
    }
    if (usedTokens + itemTokens <= budgetTokens) {
      effectiveAlways.push(candidate.item);
      usedTokens += itemTokens;
    } else {
      demotedIds.push(candidate.item.id);
      effectiveOnDemand.push(candidate.item);
    }
  }

  return {
    effectiveAlways,
    effectiveOnDemand,
    overriddenIds,
    expiredIds,
    demotedIds,
    budgetTokens,
    usedTokens: effectiveAlways.length > 0 ? usedTokens : 0,
    identityTokens,
  };
}

const SCOPE_ORDER: Readonly<Record<ImportantMemoryScopeType, number>> = {
  [IMPORTANT_MEMORY_SCOPE_TYPES.USER]: 0,
  [IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT]: 1,
  [IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT]: 2,
};

function escapeAttr(raw: string): string {
  return raw.replace(/&/gu, '&amp;').replace(/"/gu, '&quot;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

/**
 * Render a deterministic, KV-prefix-cache-safe `<important-memories>` block.
 * Ordering is strictly canonical (`scope -> category -> topicKey/title -> id`) so
 * unchanged memory sets produce byte-identical output across turns and restarts.
 * When `maxTokens` is supplied and locked items exceed the remaining budget,
 * content is compactly truncated in the rendered view ONLY (DB stays intact).
 */
export function renderImportantMemoriesBlock(
  items: readonly ImportantMemoryRecord[],
  options?: { maxTokens?: number },
): string {
  if (items.length === 0) return '';
  const ordered = [...items].sort((a, b) => (
    (SCOPE_ORDER[a.scopeType] - SCOPE_ORDER[b.scopeType])
    || a.scopeId.localeCompare(b.scopeId)
    || a.category.localeCompare(b.category)
    || (a.topicKey ?? a.title).localeCompare(b.topicKey ?? b.title)
    || a.id.localeCompare(b.id)
  ));
  const formatLines = (source: readonly ImportantMemoryRecord[], maxContentChars?: number): string => {
    const lines = source.map((item) => {
      const attrs = [
        `id="${escapeAttr(item.id)}"`,
        `scope="${item.scopeType}"`,
        ...(item.scopeId ? [`scopeId="${escapeAttr(item.scopeId)}"`] : []),
        `category="${escapeAttr(item.category)}"`,
        ...(item.topicKey ? [`topic="${escapeAttr(item.topicKey)}"`] : []),
        ...(item.locked ? ['locked="true"'] : []),
        ...(item.conflictGroupId ? [`conflict="unresolved" conflictGroup="${escapeAttr(item.conflictGroupId)}"`] : []),
      ].join(' ');
      let compactContent = item.content.trim().replace(/\r\n/gu, '\n');
      if (maxContentChars !== undefined && [...compactContent].length > maxContentChars) {
        const sliced = [...compactContent].slice(0, Math.max(0, maxContentChars)).join('');
        compactContent = `${sliced}… [truncated; use memory_manage list id=${item.id}]`;
      }
      const conflictNote = item.conflictGroupId ? ' [CONFLICT: unresolved — confirm with user before relying solely on this entry]' : '';
      return `- [${attrs}] ${item.title.trim()}: ${compactContent}${conflictNote}`;
    });
    return `${IMPORTANT_MEMORY_BLOCK_OPEN}\n${lines.join('\n')}\n${IMPORTANT_MEMORY_BLOCK_CLOSE}`;
  };

  const maxTokens = options?.maxTokens;
  if (maxTokens !== undefined && maxTokens <= 0) {
    return '';
  }
  const full = formatLines(ordered);
  if (maxTokens === undefined || estimateMemoryTokens(full) <= maxTokens) {
    return full;
  }

  const wrapperOnly = `${IMPORTANT_MEMORY_BLOCK_OPEN}\n${IMPORTANT_MEMORY_BLOCK_CLOSE}`;
  if (estimateMemoryTokens(wrapperOnly) > maxTokens) {
    return '';
  }

  // Try compact content truncation across all items.
  if (maxTokens > 24) {
    let perItemChars = Math.max(12, Math.floor((maxTokens * 2.5) / ordered.length));
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const compact = formatLines(ordered, perItemChars);
      if (estimateMemoryTokens(compact) <= maxTokens) return compact;
      perItemChars = Math.floor(perItemChars / 2);
      if (perItemChars < 8) break;
    }
  }

  // Try header-only lines with progressively shortened titles.
  for (const titleLimit of [80, 40, 20, 10]) {
    const lines: string[] = [];
    for (const item of ordered) {
      const titleChars = [...item.title.trim()];
      const shortTitle = titleChars.length > titleLimit
        ? `${titleChars.slice(0, titleLimit).join('')}…`
        : item.title.trim();
      const line = `- [${item.id}${item.locked ? ' locked' : ''}] ${shortTitle}`;
      const candidate = `${IMPORTANT_MEMORY_BLOCK_OPEN}\n${[...lines, line].join('\n')}\n${IMPORTANT_MEMORY_BLOCK_CLOSE}`;
      if (estimateMemoryTokens(candidate) > maxTokens) break;
      lines.push(line);
    }
    if (lines.length > 0) {
      const rendered = `${IMPORTANT_MEMORY_BLOCK_OPEN}\n${lines.join('\n')}\n${IMPORTANT_MEMORY_BLOCK_CLOSE}`;
      if (estimateMemoryTokens(rendered) <= maxTokens) return rendered;
    }
  }

  // Last resort: fit a minimal note if it still respects maxTokens, otherwise empty.
  const minimal = `${IMPORTANT_MEMORY_BLOCK_OPEN}\n- [truncated: use memory_manage list]\n${IMPORTANT_MEMORY_BLOCK_CLOSE}`;
  return estimateMemoryTokens(minimal) <= maxTokens ? minimal : '';
}

/**
 * Render a compact one-shot `<memory-delta>` note for mid-session mutations so
 * the stable prefix stays untouched and KV cache remains warm.
 */
export function renderMemoryDeltaBlock(
  changes: readonly ImportantMemoryDeltaItem[],
  options?: { maxTokens?: number },
): string {
  if (changes.length === 0) return '';
  const maxTokens = options?.maxTokens ?? IMPORTANT_MEMORY_DELTA_MAX_TOKENS;
  if (maxTokens <= 0) return '';
  const wrapperOnly = `${IMPORTANT_MEMORY_DELTA_OPEN}\n${IMPORTANT_MEMORY_DELTA_CLOSE}`;
  if (estimateMemoryTokens(wrapperOnly) > maxTokens) return '';

  const lines: string[] = [];
  let omitted = 0;
  for (let i = 0; i < changes.length; i += 1) {
    const c = changes[i]!;
    const scopeTag = c.scopeId ? `${c.scopeType}:${c.scopeId}` : c.scopeType;
    let line: string;
    if (c.change === 'removed') {
      line = `- removed [${scopeTag}] ${c.title} (id=${c.id})`;
    } else if (c.tier === IMPORTANT_MEMORY_TIERS.ON_DEMAND) {
      // Never dump full on_demand bodies into mid-session deltas; keep a compact pointer.
      line = `- ${c.change} [${scopeTag} · ${c.tier}${c.locked ? ' · locked' : ''}] ${c.title} (id=${c.id}; use memory_manage list)`;
    } else {
      const normalizedContent = c.content?.trim().replace(/\s+/gu, ' ') ?? '';
      const snippet = normalizedContent
        ? `: ${normalizedContent.length > IMPORTANT_MEMORY_DELTA_MAX_ALWAYS_CONTENT_CHARS
            ? `${normalizedContent.slice(0, IMPORTANT_MEMORY_DELTA_MAX_ALWAYS_CONTENT_CHARS)}…`
            : normalizedContent}`
        : '';
      line = `- ${c.change} [${scopeTag} · ${c.tier}${c.locked ? ' · locked' : ''}] ${c.title}${snippet} (id=${c.id})`;
    }
    const candidate = `${IMPORTANT_MEMORY_DELTA_OPEN}\n${[...lines, line].join('\n')}\n${IMPORTANT_MEMORY_DELTA_CLOSE}`;
    if (estimateMemoryTokens(candidate) > maxTokens) {
      omitted = changes.length - i;
      break;
    }
    lines.push(line);
  }
  if (omitted > 0) {
    const suffix = `- … (+${omitted} more; use memory_manage list)`;
    while (lines.length > 0) {
      const withSuffix = `${IMPORTANT_MEMORY_DELTA_OPEN}\n${[...lines, suffix].join('\n')}\n${IMPORTANT_MEMORY_DELTA_CLOSE}`;
      if (estimateMemoryTokens(withSuffix) <= maxTokens) return withSuffix;
      lines.pop();
      omitted += 1;
    }
    const fallback = `${IMPORTANT_MEMORY_DELTA_OPEN}\n- … (+${omitted} more; use memory_manage list)\n${IMPORTANT_MEMORY_DELTA_CLOSE}`;
    return estimateMemoryTokens(fallback) <= maxTokens ? fallback : '';
  }
  return `${IMPORTANT_MEMORY_DELTA_OPEN}\n${lines.join('\n')}\n${IMPORTANT_MEMORY_DELTA_CLOSE}`;
}

function tokenizeForSimilarity(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const tokens = new Set<string>();
  if (!normalized) return tokens;
  for (const part of normalized.split(/\s+/u)) {
    if (!part) continue;
    tokens.add(part);
    // Add character bigrams for CJK runs without whitespace segmentation.
    if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(part)) {
      const chars = [...part];
      for (let i = 0; i < chars.length - 1; i += 1) {
        tokens.add(`${chars[i]}${chars[i + 1]}`);
      }
    }
  }
  return tokens;
}

/** Lightweight zero-LLM Jaccard similarity (0..1) for `similarExisting` advisories. */
export function computeLexicalSimilarity(a: string, b: string): number {
  const setA = tokenizeForSimilarity(a);
  const setB = tokenizeForSimilarity(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** Render a readable Markdown export of Important Memories grouped by scope & category. */
export function exportImportantMemoriesMarkdown(
  items: readonly ImportantMemoryRecord[],
  heading = 'Important Memories',
): string {
  const lines: string[] = [`# ${heading}`, ''];
  if (items.length === 0) {
    lines.push('_No important memories._');
    return lines.join('\n');
  }
  const byScope = new Map<string, ImportantMemoryRecord[]>();
  for (const item of items) {
    const key = item.scopeId ? `${item.scopeType} (${item.scopeId})` : item.scopeType;
    const list = byScope.get(key) ?? [];
    list.push(item);
    byScope.set(key, list);
  }
  for (const [scopeKey, scopeItems] of byScope) {
    lines.push(`## ${scopeKey}`, '');
    const byCategory = new Map<string, ImportantMemoryRecord[]>();
    for (const item of scopeItems) {
      const list = byCategory.get(item.category) ?? [];
      list.push(item);
      byCategory.set(item.category, list);
    }
    for (const [cat, catItems] of byCategory) {
      lines.push(`### ${cat}`, '');
      for (const item of catItems) {
        const flags = [
          item.tier,
          ...(item.locked ? ['locked'] : []),
          ...(item.topicKey ? [`topic:${item.topicKey}`] : []),
          ...(item.sourceDocUpdated ? ['source_doc_updated'] : []),
        ].join(', ');
        lines.push(`- **${item.title}** _(${flags})_`);
        if (item.content.trim()) {
          lines.push(`  ${item.content.trim().replace(/\n/gu, '\n  ')}`);
        }
      }
      lines.push('');
    }
  }
  return lines.join('\n').trimEnd() + '\n';
}

/** Validate whether a timeline event payload can render a clickable Memory Receipt Capsule. */
export function hasRenderableImportantMemoryReceiptPayload(
  payload: Record<string, unknown> | null | undefined,
): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const memoryId = typeof payload.memoryId === 'string' ? payload.memoryId.trim() : '';
  const title = typeof payload.title === 'string' ? payload.title.trim() : '';
  const scopeType = payload.scopeType;
  const operation = payload.operation;
  if (!memoryId || !title) return false;
  if (!isImportantMemoryScopeType(scopeType)) return false;
  if (operation !== 'save' && operation !== 'update' && operation !== 'delete' && operation !== 'restore') return false;
  return true;
}
