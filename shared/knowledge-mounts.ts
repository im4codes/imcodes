/**
 * Shared contract for 3-layer Knowledge Base / Cloud Docs mounting
 * (`user` -> `org_unit` ancestors -> `project`), zero-LLM L0/L1 rendering,
 * KV-prefix-cache-safe `<knowledge-docs>` / `<knowledge-delta>` envelopes,
 * and unified `search_memory` source selection.
 *
 * All constants, types, validators, and pure formatters live here so daemon,
 * server, and web share one canonical implementation.
 */

import { formatCloudDocCitation, sanitizeCloudDocAiSummary } from './cloud-docs.js';
import type { CloudDocVectorIndexStatus } from './cloud-doc-search.js';
import {
  IMPORTANT_MEMORY_SCOPE_TYPES,
  IMPORTANT_MEMORY_SCOPE_TYPE_LIST,
  estimateMemoryTokens,
  isImportantMemoryScopeType,
  type ImportantMemoryScopeType,
} from './important-memory.js';

export const KNOWLEDGE_MOUNT_API_PATH = '/api/knowledge-mounts' as const;
export const KNOWLEDGE_MOUNT_WS_MSG = 'knowledge_mounts.updated' as const;
export const KNOWLEDGE_MOUNT_NOTIFY_CHANNEL = 'imcodes_knowledge_mounts_sync' as const;

export const KNOWLEDGE_MOUNT_ORG_UNITS_HEADER = 'x-imcodes-org-unit-ids' as const;
export const KNOWLEDGE_MOUNT_PROJECT_KEY_HEADER = 'x-imcodes-project-key' as const;

export const KNOWLEDGE_MOUNT_SCOPE_TYPES = IMPORTANT_MEMORY_SCOPE_TYPES;
export type KnowledgeMountScopeType = ImportantMemoryScopeType;
export const KNOWLEDGE_MOUNT_SCOPE_TYPE_LIST = IMPORTANT_MEMORY_SCOPE_TYPE_LIST;

export const KNOWLEDGE_MOUNT_TARGET_TYPES = Object.freeze({
  CLOUD_DOC: 'cloud_doc',
  CLOUD_FOLDER: 'cloud_folder',
} as const);

export type KnowledgeMountTargetType =
  (typeof KNOWLEDGE_MOUNT_TARGET_TYPES)[keyof typeof KNOWLEDGE_MOUNT_TARGET_TYPES];

export const KNOWLEDGE_MOUNT_TARGET_TYPE_LIST = Object.freeze([
  KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC,
  KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER,
] as const) as readonly KnowledgeMountTargetType[];

export const KNOWLEDGE_MOUNT_MODES = Object.freeze({
  ACTIVE: 'active',
  EXCLUDE: 'exclude',
} as const);

export type KnowledgeMountMode =
  (typeof KNOWLEDGE_MOUNT_MODES)[keyof typeof KNOWLEDGE_MOUNT_MODES];

export const KNOWLEDGE_MOUNT_MODE_LIST = Object.freeze([
  KNOWLEDGE_MOUNT_MODES.ACTIVE,
  KNOWLEDGE_MOUNT_MODES.EXCLUDE,
] as const) as readonly KnowledgeMountMode[];

export const SEARCH_MEMORY_SOURCES = Object.freeze({
  MEMORY: 'memory',
  KNOWLEDGE: 'knowledge',
  HISTORY: 'history',
} as const);

export type SearchMemorySource =
  (typeof SEARCH_MEMORY_SOURCES)[keyof typeof SEARCH_MEMORY_SOURCES];

export const SEARCH_MEMORY_SOURCE_LIST = Object.freeze([
  SEARCH_MEMORY_SOURCES.MEMORY,
  SEARCH_MEMORY_SOURCES.KNOWLEDGE,
  SEARCH_MEMORY_SOURCES.HISTORY,
] as const) as readonly SearchMemorySource[];

export const DEFAULT_SEARCH_MEMORY_SOURCES = Object.freeze([
  SEARCH_MEMORY_SOURCES.MEMORY,
  SEARCH_MEMORY_SOURCES.KNOWLEDGE,
  SEARCH_MEMORY_SOURCES.HISTORY,
] as const) as readonly SearchMemorySource[];

// Zero-LLM L0 auto-fold & budget bounds.
export const KNOWLEDGE_MOUNT_INLINE_DOC_LIMIT = 15;
export const KNOWLEDGE_MOUNT_SAMPLE_DOCS_COUNT = 3;
export const KNOWLEDGE_MOUNT_L0_MAX_TOKENS = 2_000;
export const KNOWLEDGE_MOUNT_DELTA_MAX_TOKENS = 600;
export const KNOWLEDGE_MOUNT_MAX_NOTE_CHARS = 200;
export const KNOWLEDGE_MOUNT_MAX_SCOPE_ID_CHARS = 256;
export const KNOWLEDGE_MOUNT_MAX_TARGET_ID_CHARS = 128;
export const KNOWLEDGE_MOUNT_MAX_SUMMARY_CHARS = 160;
export const KNOWLEDGE_MOUNT_LEGACY_ID_PREFIX = 'legacy:' as const;

export const KNOWLEDGE_DOCS_BLOCK_OPEN = '<knowledge-docs>' as const;
export const KNOWLEDGE_DOCS_BLOCK_CLOSE = '</knowledge-docs>' as const;
export const KNOWLEDGE_DELTA_OPEN = '<knowledge-delta>' as const;
export const KNOWLEDGE_DELTA_CLOSE = '</knowledge-delta>' as const;

export const KNOWLEDGE_MOUNT_NOTIFY_ACTIONS = Object.freeze([
  'mount',
  'unmount',
  'prefs',
  'move',
  'migrate',
] as const);

export type KnowledgeMountNotifyAction = (typeof KNOWLEDGE_MOUNT_NOTIFY_ACTIONS)[number];

export interface KnowledgeMountRecord {
  id: string;
  userId: string;
  scopeType: KnowledgeMountScopeType;
  scopeId: string;
  targetType: KnowledgeMountTargetType;
  targetId: string;
  mountMode: KnowledgeMountMode;
  note: string;
  createdAt: number;
  updatedAt: number;
}

export interface KnowledgeMountEnrichedItem extends KnowledgeMountRecord {
  targetName: string;
  targetExt?: string | null;
  targetSummary?: string;
  folderPath?: string | null;
  indexStatus?: CloudDocVectorIndexStatus | null;
  indexedChunks?: number;
  accessibleDocCount?: number;
  missing?: boolean;
  shared?: boolean;
  fromLegacyPin?: boolean;
  sourceScopeType?: KnowledgeMountScopeType;
  sourceScopeId?: string;
  effectiveMode?: KnowledgeMountMode;
  overriddenByMountId?: string | null;
}

export interface KnowledgeScopePrefRecord {
  userId: string;
  scopeType: KnowledgeMountScopeType;
  scopeId: string;
  inheritUserMounts: boolean;
  updatedAt: number;
}

export interface KnowledgeL0DocEntry {
  kind: 'doc';
  docId: string;
  name: string;
  folderPath: string | null;
  summary: string;
  scopeType: KnowledgeMountScopeType;
  scopeId: string;
  scopeLabel?: string;
  shared: boolean;
  indexStatus: CloudDocVectorIndexStatus;
  updatedAt: number;
}

export interface KnowledgeL0FolderEntry {
  kind: 'folder';
  folderId: string;
  name: string;
  accessibleDocCount: number;
  sampleDocNames: string[];
  scopeType: KnowledgeMountScopeType;
  scopeId: string;
  scopeLabel?: string;
  shared: boolean;
}

export type KnowledgeL0Entry = KnowledgeL0DocEntry | KnowledgeL0FolderEntry;

export interface KnowledgeL0Resolution {
  entries: KnowledgeL0Entry[];
  effectiveDocIds: string[];
  effectiveDocCount: number;
  foldedFolderCount: number;
  inheritUserMounts: boolean;
  visibility: 'actor_private' | 'shared_common';
  audienceDigest?: string;
  fingerprint: string;
  renderedBlock: string;
  estimatedTokens: number;
}

export interface KnowledgeDeltaItem {
  key: string;
  change: 'added' | 'removed' | 'updated';
  kind: 'doc' | 'folder';
  targetId: string;
  name: string;
  scopeType: KnowledgeMountScopeType;
  scopeId: string;
  accessibleDocCount?: number;
  summary?: string;
  updatedAt?: number;
}

export interface KnowledgeMountNotifyPayload {
  userId: string;
  scopeType: KnowledgeMountScopeType;
  scopeId: string;
  action: KnowledgeMountNotifyAction;
  originPodId?: string;
}

export function isKnowledgeMountScopeType(value: unknown): value is KnowledgeMountScopeType {
  return isImportantMemoryScopeType(value);
}

export function isKnowledgeMountTargetType(value: unknown): value is KnowledgeMountTargetType {
  return value === KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC
    || value === KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER;
}

export function isKnowledgeMountMode(value: unknown): value is KnowledgeMountMode {
  return value === KNOWLEDGE_MOUNT_MODES.ACTIVE
    || value === KNOWLEDGE_MOUNT_MODES.EXCLUDE;
}

export function isKnowledgeMountNotifyAction(value: unknown): value is KnowledgeMountNotifyAction {
  return typeof value === 'string'
    && (KNOWLEDGE_MOUNT_NOTIFY_ACTIONS as readonly string[]).includes(value);
}

export function normalizeKnowledgeMountScopeId(
  scopeType: KnowledgeMountScopeType,
  rawScopeId: unknown,
): string {
  if (scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER) return '';
  if (typeof rawScopeId !== 'string') return '';
  return rawScopeId.trim().slice(0, KNOWLEDGE_MOUNT_MAX_SCOPE_ID_CHARS);
}

export function normalizeSearchMemorySources(
  rawSources: unknown,
  includeKnowledge?: unknown,
): SearchMemorySource[] {
  let out: SearchMemorySource[];
  if (Array.isArray(rawSources) && rawSources.length > 0) {
    const valid = new Set<SearchMemorySource>();
    for (const entry of rawSources) {
      if (typeof entry !== 'string') continue;
      const clean = entry.trim().toLowerCase();
      if ((SEARCH_MEMORY_SOURCE_LIST as readonly string[]).includes(clean)) {
        valid.add(clean as SearchMemorySource);
      }
    }
    out = valid.size > 0 ? [...valid] : [...DEFAULT_SEARCH_MEMORY_SOURCES];
  } else {
    out = [...DEFAULT_SEARCH_MEMORY_SOURCES];
  }
  if (includeKnowledge === false) {
    out = out.filter((s) => s !== SEARCH_MEMORY_SOURCES.KNOWLEDGE);
  } else if (includeKnowledge === true && !out.includes(SEARCH_MEMORY_SOURCES.KNOWLEDGE)) {
    out.push(SEARCH_MEMORY_SOURCES.KNOWLEDGE);
  }
  return out;
}

function sanitizeLabel(raw: string | undefined | null, maxChars = 64): string {
  return String(raw ?? '')
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/[<>[\]|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

export function formatKnowledgeBaseL0FolderLine(entry: {
  folderId: string;
  name: string;
  accessibleDocCount: number;
  sampleDocNames?: readonly string[];
  scopeLabel?: string;
  shared?: boolean;
}): string {
  const safeName = sanitizeLabel(entry.name, 80) || entry.folderId;
  const safeId = sanitizeLabel(entry.folderId, 80);
  const scopeParts: string[] = [];
  if (entry.scopeLabel) scopeParts.push(sanitizeLabel(entry.scopeLabel, 48));
  if (entry.shared) scopeParts.push('shared');
  const scopeSuffix = scopeParts.length > 0 ? ` [${scopeParts.join(', ')}]` : '';
  const samples = (entry.sampleDocNames ?? [])
    .map((s) => sanitizeLabel(s, 48))
    .filter(Boolean)
    .slice(0, KNOWLEDGE_MOUNT_SAMPLE_DOCS_COUNT);
  const samplePart = samples.length > 0 ? ` | sample: ${samples.join(', ')}` : '';
  return `- [KnowledgeBase: ${safeName} | folder=${safeId} | ${entry.accessibleDocCount} docs${samplePart}]${scopeSuffix}`;
}

export function formatKnowledgeDocL0Line(entry: {
  docId: string;
  name: string;
  folderPath?: string | null;
  summary?: string;
  scopeLabel?: string;
  shared?: boolean;
}): string {
  const safeName = sanitizeCloudDocAiSummary(entry.name, 160) || entry.docId;
  const citation = formatCloudDocCitation(safeName, entry.docId);
  const scopeParts: string[] = [];
  if (entry.scopeLabel) scopeParts.push(sanitizeLabel(entry.scopeLabel, 48));
  else if (entry.folderPath) scopeParts.push(sanitizeLabel(entry.folderPath, 48));
  if (entry.shared) scopeParts.push('shared');
  const scopeTag = scopeParts.length > 0 ? ` [${scopeParts.join(', ')}]` : '';
  const summary = sanitizeCloudDocAiSummary(entry.summary, KNOWLEDGE_MOUNT_MAX_SUMMARY_CHARS);
  return `- ${citation}${scopeTag}${summary ? `: ${summary}` : ''}`;
}

export function formatKnowledgeScopeLabel(
  scopeType: KnowledgeMountScopeType,
  scopeId?: string,
): string {
  if (scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER) return 'global';
  if (scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT) return scopeId ? `dept:${scopeId.slice(0, 24)}` : 'dept';
  return scopeId ? `project:${scopeId.slice(0, 32)}` : 'project';
}

export function formatKnowledgeL0Line(entry: KnowledgeL0Entry): string {
  const scopeLabel = entry.scopeLabel || formatKnowledgeScopeLabel(entry.scopeType, entry.scopeId);
  if (entry.kind === 'folder') {
    return formatKnowledgeBaseL0FolderLine({
      folderId: entry.folderId,
      name: entry.name,
      accessibleDocCount: entry.accessibleDocCount,
      sampleDocNames: entry.sampleDocNames,
      scopeLabel,
      shared: entry.shared,
    });
  }
  return formatKnowledgeDocL0Line({
    docId: entry.docId,
    name: entry.name,
    folderPath: entry.folderPath,
    summary: entry.summary,
    scopeLabel,
    shared: entry.shared,
  });
}

const KNOWLEDGE_DOCS_HEADER_NOTE =
  'Mounted knowledge catalog (L0). Inspect folder outlines via `cloud_docs(["mount", "outline", "<folderId>"])`, search contents via `search_memory`, or read full docs via `cloud_docs(["read", "<docId>"])`.';

/**
 * Render a deterministic, KV-prefix-cache-safe `<knowledge-docs>` block
 * strictly bounded by `maxTokens`.
 */
export function renderKnowledgeDocsBlock(
  entries: readonly KnowledgeL0Entry[],
  options?: {
    maxTokens?: number;
    visibility?: 'actor_private' | 'shared_common';
  },
): string {
  if (entries.length === 0) return '';
  const maxTokens = options?.maxTokens !== undefined
    ? Math.max(0, Math.trunc(options.maxTokens))
    : KNOWLEDGE_MOUNT_L0_MAX_TOKENS;
  if (maxTokens <= 0) return '';

  const scopeNote = options?.visibility === 'shared_common'
    ? 'Scope note: contains ONLY knowledge docs mutually authorized for all session participants.'
    : '';
  const headerLines = [
    KNOWLEDGE_DOCS_BLOCK_OPEN,
    KNOWLEDGE_DOCS_HEADER_NOTE,
    ...(scopeNote ? [scopeNote] : []),
  ];
  const baseOverhead = estimateMemoryTokens([...headerLines, KNOWLEDGE_DOCS_BLOCK_CLOSE].join('\n'));
  if (baseOverhead >= maxTokens) return '';

  const ordered = [...entries].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
    const aKey = a.kind === 'folder' ? a.folderId : a.docId;
    const bKey = b.kind === 'folder' ? b.folderId : b.docId;
    return aKey.localeCompare(bKey);
  });

  const kept: string[] = [];
  let omitted = 0;
  for (let i = 0; i < ordered.length; i += 1) {
    const line = formatKnowledgeL0Line(ordered[i]!);
    const remainingCount = ordered.length - (i + 1);
    const overflowLine = remainingCount > 0
      ? `- (+${remainingCount} more mounted entries omitted by budget; use search_memory or cloud_docs mount list)`
      : '';
    const candidateLines = [...headerLines, ...kept, line, ...(overflowLine ? [overflowLine] : []), KNOWLEDGE_DOCS_BLOCK_CLOSE];
    const cost = estimateMemoryTokens(candidateLines.join('\n'));
    if (cost <= maxTokens) {
      kept.push(line);
      continue;
    }
    omitted = ordered.length - i;
    break;
  }

  if (kept.length === 0) return '';
  const lines = [...headerLines, ...kept];
  if (omitted > 0) {
    lines.push(`- (+${omitted} more mounted entries omitted by budget; use search_memory or cloud_docs mount list)`);
  }
  lines.push(KNOWLEDGE_DOCS_BLOCK_CLOSE);
  return lines.join('\n');
}

export interface RenderedKnowledgeDeltaResult {
  text: string;
  deliveredSeqs: number[];
  truncated: boolean;
}

/**
 * Render a compact one-shot `<knowledge-delta>` block for mid-session mount changes
 * without rewriting the cached `<knowledge-docs>` startup prefix, and report the
 * exact sequence IDs actually rendered so callers never ACK undelivered updates.
 */
export function renderKnowledgeDeltaBlockWithMeta(
  entries: ReadonlyArray<KnowledgeDeltaItem | { seq: number; item: KnowledgeDeltaItem }>,
  options?: { maxTokens?: number },
): RenderedKnowledgeDeltaResult {
  if (entries.length === 0) return { text: '', deliveredSeqs: [], truncated: false };
  const maxTokens = options?.maxTokens !== undefined
    ? Math.max(0, Math.trunc(options.maxTokens))
    : KNOWLEDGE_MOUNT_DELTA_MAX_TOKENS;
  if (maxTokens <= 0) return { text: '', deliveredSeqs: [], truncated: true };

  const header = [
    KNOWLEDGE_DELTA_OPEN,
    'Mid-session knowledge mount update (supersedes matching prior <knowledge-docs> entries):',
  ];
  const baseCost = estimateMemoryTokens([...header, KNOWLEDGE_DELTA_CLOSE].join('\n'));
  if (baseCost >= maxTokens) return { text: '', deliveredSeqs: [], truncated: true };

  const lines: string[] = [...header];
  const deliveredSeqs: number[] = [];
  let truncated = false;
  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i]!;
    const item = 'item' in raw ? raw.item : raw;
    const seq = 'item' in raw ? raw.seq : i + 1;
    const safeId = sanitizeLabel(item.targetId, 64);
    const scope = formatKnowledgeScopeLabel(item.scopeType, item.scopeId);
    // Revocations emit sanitized invalidation hints without old titles, counts, or summaries.
    const line = item.key === 'baseline:refresh'
      ? `- [refresh] Mounted knowledge changed since resume [${scope}] (re-check catalog/search)`
      : item.change === 'removed'
        ? `- [removed] ${item.kind === 'folder' ? `folder=${safeId}` : `doc=${safeId}`} [${scope}] (no longer mounted or accessible)`
        : (() => {
            const label = item.kind === 'folder'
              ? `[KnowledgeBase: ${sanitizeLabel(item.name, 64) || safeId} | folder=${safeId}${item.accessibleDocCount !== undefined ? ` | ${item.accessibleDocCount} docs` : ''}]`
              : formatCloudDocCitation(sanitizeCloudDocAiSummary(item.name, 120) || safeId, item.targetId);
            const summaryPart = item.summary
              ? `: ${sanitizeCloudDocAiSummary(item.summary, 100)}`
              : '';
            return `- [${item.change}] ${label} [${scope}]${summaryPart}`;
          })();
    const remainingAfter = entries.length - (i + 1);
    const tailIfNextDropped = remainingAfter > 0
      ? `- (+${remainingAfter} more mount updates pending)`
      : '';
    const candidate = [
      ...lines,
      line,
      ...(tailIfNextDropped ? [tailIfNextDropped] : []),
      KNOWLEDGE_DELTA_CLOSE,
    ].join('\n');
    if (estimateMemoryTokens(candidate) <= maxTokens) {
      lines.push(line);
      deliveredSeqs.push(seq);
      continue;
    }
    truncated = true;
    const remaining = entries.length - i;
    const tail = `- (+${remaining} more mount updates pending)`;
    if (deliveredSeqs.length > 0 && estimateMemoryTokens([...lines, tail, KNOWLEDGE_DELTA_CLOSE].join('\n')) <= maxTokens) {
      lines.push(tail);
    }
    break;
  }
  if (deliveredSeqs.length === 0) return { text: '', deliveredSeqs: [], truncated: true };
  lines.push(KNOWLEDGE_DELTA_CLOSE);
  return {
    text: lines.join('\n'),
    deliveredSeqs,
    truncated,
  };
}

/**
 * Render a compact one-shot `<knowledge-delta>` block for mid-session mount changes
 * without rewriting the cached `<knowledge-docs>` startup prefix.
 */
export function renderKnowledgeDeltaBlock(
  items: readonly KnowledgeDeltaItem[],
  options?: { maxTokens?: number },
): string {
  return renderKnowledgeDeltaBlockWithMeta(items, options).text;
}
