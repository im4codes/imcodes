/**
 * Shared contract, sanitization, incremental deduplication, and bounded
 * formatting helpers for `<imcodes-host-recent-context>` attached to
 * Quick-Collab deliveries.
 *
 * Pure browser- and Node-safe module (no Node builtins).
 */

export const QUICK_COLLAB_HOST_CONTEXT_OPEN_TAG_NAME = 'imcodes-host-recent-context';
export const QUICK_COLLAB_HOST_CONTEXT_OPEN_TAG = '<imcodes-host-recent-context note="read-only recent host window turns; incremental delta">';
export const QUICK_COLLAB_HOST_CONTEXT_CLOSE_TAG = '</imcodes-host-recent-context>';

export const QUICK_COLLAB_HOST_CONTEXT_LIMITS = {
  MAX_ITEMS: 6,
  FETCH_LIMIT: 10,
  MAX_BYTES: 4_096,
  MAX_ITEM_CHARS: 900,
  RPC_TIMEOUT_MS: 1_500,
  MAX_SEEN_KEYS_PER_TARGET: 128,
  SEEN_TTL_MS: 24 * 60 * 60 * 1_000,
  QUOTE_OVERLAP_MIN_CHARS: 20,
} as const;

export interface QuickCollabHostContextItem {
  id: string;
  role: 'user' | 'assistant';
  senderAlias?: string;
  text: string;
  ts: number;
}

export interface RawQuickCollabHostHistoryItem {
  eventId?: string;
  id?: string;
  role?: string;
  senderAlias?: string;
  text?: string;
  ts?: number;
}

export interface DeduplicateHostContextInput {
  items: readonly QuickCollabHostContextItem[] | undefined;
  seenIds: ReadonlySet<string> | ReadonlyMap<string, number>;
  seenFingerprints: ReadonlySet<string> | ReadonlyMap<string, number>;
  body: string;
  recentContext?: readonly { text: string }[];
}

export interface DeduplicateHostContextResult {
  itemsToEmit: QuickCollabHostContextItem[];
  idsToCommit: string[];
  fingerprintsToCommit: string[];
  suppressedIds: string[];
  suppressedFingerprints: string[];
}

const HOST_CTX_CONTROL_BIDI_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g;
const HOST_CTX_PROTOCOL_WRAPPER_RE = /^(?:<\/?imcodes-(?:quick-collab-inbound|group-roster|group-recent-context|host-recent-context|quick-collab-window-activity|advisory-council)(?=[\s>/]|$)|\[Quick-Collab\s+(?:Outbound|Reply|Vote)\b|\[Contract:\s*quick_collab_group_v1\])/i;
const HOST_CTX_OPEN_VOTE_RE = /(?:\bvote:qcv_[a-zA-Z0-9_-]+|\bquick_collab_vote\b)/i;
const HOST_CTX_RESERVED_TAG_RE = /<(\/?)(imcodes-(?:quick-collab-inbound|group-roster|group-recent-context|host-recent-context|quick-collab-window-activity|advisory-council))(?=[\s>/]|$)/gi;
const HOST_CTX_CLOSING_IMCODES_RE = /<\/imcodes-/gi;

const utf8Encoder = new TextEncoder();

function hostContextUtf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function clampChars(text: string, maxChars: number): string {
  if (maxChars <= 0 || !text) return '';
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return chars.slice(0, maxChars).join('');
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

/**
 * Deterministic 64-bit dual FNV-1a hex hash (no Node crypto dependency).
 */
function hashHex64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ ((i & 0xff) + 0x9e);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/** Normalize text for fingerprint and quote/overlap comparisons. */
export function normalizeHostContextMatchText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(HOST_CTX_CONTROL_BIDI_RE, ' ')
    .split('\n')
    .map((line) => line.replace(/^\s*>\s?/, ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function computeHostContextFingerprint(raw: string): string {
  const normalized = normalizeHostContextMatchText(raw);
  if (!normalized) return '';
  return `fp:${normalized.length}:${hashHex64(normalized)}`;
}

function sanitizeHostContextText(raw: string): string {
  const cleaned = raw
    .replace(/\r\n/g, '\n')
    .replace(HOST_CTX_CONTROL_BIDI_RE, ' ')
    // Neutralize any spoofed/embedded wrapper tags while preserving
    // [CloudDoc: ... | id=...] and [RemoteDesktop: ... | id=...] tokens verbatim.
    .replace(HOST_CTX_RESERVED_TAG_RE, '<$1\\$2')
    .replace(HOST_CTX_CLOSING_IMCODES_RE, '<\\/imcodes-')
    .replace(/\s+/g, ' ')
    .trim();
  return clampChars(cleaned, QUICK_COLLAB_HOST_CONTEXT_LIMITS.MAX_ITEM_CHARS);
}

function sanitizeSenderAlias(raw: string | undefined, maxChars = 48): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(HOST_CTX_CONTROL_BIDI_RE, ' ')
    .replace(HOST_CTX_RESERVED_TAG_RE, '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .replace(/^@+/, '');
  if (!cleaned) return undefined;
  return clampChars(cleaned, maxChars);
}

function isProtocolNoiseTurn(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed) return true;
  if (HOST_CTX_PROTOCOL_WRAPPER_RE.test(trimmed)) return true;
  if (HOST_CTX_OPEN_VOTE_RE.test(trimmed)) return true;
  return false;
}

/**
 * Sanitize raw SQLite host text-history items into bounded, protocol-clean
 * `QuickCollabHostContextItem` entries suitable for persistence and delivery.
 */
export function sanitizeHostContextSourceItems(
  rawItems: readonly RawQuickCollabHostHistoryItem[] | undefined,
  options?: { hostAlias?: string; maxItems?: number },
): QuickCollabHostContextItem[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return [];
  const hostAlias = sanitizeSenderAlias(options?.hostAlias);
  const maxItems = Math.max(
    1,
    Math.min(options?.maxItems ?? QUICK_COLLAB_HOST_CONTEXT_LIMITS.MAX_ITEMS, QUICK_COLLAB_HOST_CONTEXT_LIMITS.FETCH_LIMIT),
  );
  const out: QuickCollabHostContextItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const role = raw.role === 'user' ? 'user' : raw.role === 'assistant' ? 'assistant' : null;
    if (!role) continue;
    const rawText = typeof raw.text === 'string' ? raw.text : '';
    if (isProtocolNoiseTurn(rawText)) continue;
    const text = sanitizeHostContextText(rawText);
    if (!text) continue;
    const ts = typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? Math.floor(raw.ts) : 0;
    const explicitId = typeof raw.eventId === 'string' && raw.eventId.trim()
      ? raw.eventId.trim()
      : (typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '');
    const id = explicitId || `hc:${ts}:${role}:${hashHex64(normalizeHostContextMatchText(text))}`;
    const senderAlias = sanitizeSenderAlias(raw.senderAlias) ?? (role === 'assistant' ? hostAlias : undefined);
    out.push({
      id: clampChars(id, 160),
      role,
      ...(senderAlias ? { senderAlias } : {}),
      text,
      ts,
    });
  }
  out.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
  return out.length > maxItems ? out.slice(-maxItems) : out;
}

/**
 * Safely parse persisted `host_context_json` (string or already-decoded array).
 * Returns `undefined` when absent, empty, or malformed (legacy DB compatibility).
 */
export function parseStoredHostContextJson(raw: unknown): QuickCollabHostContextItem[] | undefined {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
  const items = sanitizeHostContextSourceItems(parsed as RawQuickCollabHostHistoryItem[], {
    maxItems: QUICK_COLLAB_HOST_CONTEXT_LIMITS.MAX_ITEMS,
  });
  return items.length > 0 ? items : undefined;
}

/**
 * Extract normalized quote segments from consecutive Markdown blockquote lines (`> ...`).
 */
export function extractNormalizedQuoteSegments(body: string): string[] {
  if (!body || !body.includes('>')) return [];
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const segments: string[] = [];
  let current: string[] = [];
  const flush = (): void => {
    if (current.length === 0) return;
    const normalized = normalizeHostContextMatchText(current.join('\n'));
    if (normalized) segments.push(normalized);
    current = [];
  };
  for (const line of lines) {
    if (/^\s*>/.test(line)) {
      current.push(line.replace(/^\s*>\s?/, ''));
    } else if (line.trim() === '' && current.length > 0) {
      flush();
    } else {
      flush();
    }
  }
  flush();
  return segments;
}

function hasKey(store: ReadonlySet<string> | ReadonlyMap<string, number>, key: string): boolean {
  return store.has(key);
}

function itemMatchesQuoteOrBody(
  normItem: string,
  quoteSegments: readonly string[],
  normBody: string,
): boolean {
  if (!normItem) return false;
  const minOverlap = QUICK_COLLAB_HOST_CONTEXT_LIMITS.QUOTE_OVERLAP_MIN_CHARS;
  const truncatedPrefix = normItem.endsWith('…') ? normItem.slice(0, -1).trimEnd() : '';
  const hasTruncatedPrefix = truncatedPrefix.length >= minOverlap;
  for (const quote of quoteSegments) {
    if (!quote) continue;
    if (quote === normItem) return true;
    if (quote.length >= minOverlap && normItem.includes(quote)) return true;
    if (normItem.length >= minOverlap && quote.includes(normItem)) return true;
    if (hasTruncatedPrefix) {
      if (quote.startsWith(truncatedPrefix) || quote.includes(truncatedPrefix)) return true;
      const clampedQuote = normalizeHostContextMatchText(
        clampChars(quote, QUICK_COLLAB_HOST_CONTEXT_LIMITS.MAX_ITEM_CHARS),
      );
      if (clampedQuote === normItem) return true;
    }
  }
  if (normBody === normItem) return true;
  if (normItem.length >= minOverlap && normBody.includes(normItem)) return true;
  if (hasTruncatedPrefix && normBody.includes(truncatedPrefix)) return true;
  return false;
}

/**
 * Format a single host context item as a protocol-safe bullet line.
 */
export function formatQuickCollabHostContextLine(item: QuickCollabHostContextItem): string {
  const label = item.role === 'user'
    ? 'User'
    : (item.senderAlias ? `Host (${item.senderAlias})` : 'Host');
  return `- ${label}: ${item.text}`;
}

/**
 * Select the newest items that fit within `MAX_ITEMS` and `MAX_BYTES` UTF-8.
 */
export function selectQuickCollabHostContextForBlock(
  items: readonly QuickCollabHostContextItem[] | undefined,
): QuickCollabHostContextItem[] {
  if (!items || items.length === 0) return [];
  const headerBytes = hostContextUtf8Bytes(`${QUICK_COLLAB_HOST_CONTEXT_OPEN_TAG}\n`);
  const footerBytes = hostContextUtf8Bytes(`\n${QUICK_COLLAB_HOST_CONTEXT_CLOSE_TAG}`);
  const maxBodyBytes = Math.max(0, QUICK_COLLAB_HOST_CONTEXT_LIMITS.MAX_BYTES - headerBytes - footerBytes);
  const candidates = items.slice(-QUICK_COLLAB_HOST_CONTEXT_LIMITS.MAX_ITEMS);
  const selectedRev: QuickCollabHostContextItem[] = [];
  let usedBytes = 0;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const item = candidates[i]!;
    const line = formatQuickCollabHostContextLine(item);
    const lineBytes = hostContextUtf8Bytes(line) + (selectedRev.length > 0 ? 1 : 0);
    if (usedBytes + lineBytes > maxBodyBytes) {
      if (selectedRev.length === 0) continue;
      break;
    }
    selectedRev.push(item);
    usedBytes += lineBytes;
  }
  selectedRev.reverse();
  return selectedRev;
}

/**
 * Deduplicate host context turns against:
 * 1. Already-seen IDs and fingerprints for this receiving target
 * 2. Explicit user quotes (`> ...`) and body text in this delivery (marking matched turns seen on commit!)
 * 3. Entries already carried in `<imcodes-group-recent-context>`
 * 4. Duplicate items within the same batch
 *
 * Returns only items actually selected within `MAX_ITEMS`/`MAX_BYTES` so commit
 * sets never swallow turns that were dropped purely due to size limits.
 */
export function deduplicateHostContextForDelivery(
  input: DeduplicateHostContextInput,
): DeduplicateHostContextResult {
  const { items, seenIds, seenFingerprints, body, recentContext } = input;
  if (!items || items.length === 0) {
    return {
      itemsToEmit: [],
      idsToCommit: [],
      fingerprintsToCommit: [],
      suppressedIds: [],
      suppressedFingerprints: [],
    };
  }
  const quoteSegments = extractNormalizedQuoteSegments(body);
  const normBody = normalizeHostContextMatchText(body);
  const recentNorms = new Set<string>();
  if (Array.isArray(recentContext)) {
    for (const rc of recentContext) {
      const norm = normalizeHostContextMatchText(rc.text);
      if (norm) recentNorms.add(norm);
    }
  }

  const batchSeenIds = new Set<string>();
  const batchSeenFps = new Set<string>();
  const candidates: Array<{ item: QuickCollabHostContextItem; fp: string }> = [];
  const suppressedIds: string[] = [];
  const suppressedFingerprints: string[] = [];

  for (const item of items) {
    if (!item?.id || !item.text) continue;
    const normItem = normalizeHostContextMatchText(item.text);
    const fp = computeHostContextFingerprint(item.text);
    if (!normItem || !fp) continue;
    if (hasKey(seenIds, item.id) || hasKey(seenFingerprints, fp)) continue;
    if (batchSeenIds.has(item.id) || batchSeenFps.has(fp)) {
      suppressedIds.push(item.id);
      continue;
    }
    if (recentNorms.has(normItem)) {
      suppressedIds.push(item.id);
      suppressedFingerprints.push(fp);
      batchSeenIds.add(item.id);
      batchSeenFps.add(fp);
      continue;
    }
    if (itemMatchesQuoteOrBody(normItem, quoteSegments, normBody)) {
      suppressedIds.push(item.id);
      suppressedFingerprints.push(fp);
      batchSeenIds.add(item.id);
      batchSeenFps.add(fp);
      continue;
    }
    batchSeenIds.add(item.id);
    batchSeenFps.add(fp);
    candidates.push({ item, fp });
  }

  const itemsToEmit = selectQuickCollabHostContextForBlock(candidates.map((c) => c.item));
  const emittedIdSet = new Set(itemsToEmit.map((i) => i.id));
  const emittedFps: string[] = [];
  const emittedIds: string[] = [];
  for (const c of candidates) {
    if (emittedIdSet.has(c.item.id)) {
      emittedIds.push(c.item.id);
      emittedFps.push(c.fp);
    }
  }

  return {
    itemsToEmit,
    idsToCommit: [...new Set([...emittedIds, ...suppressedIds])],
    fingerprintsToCommit: [...new Set([...emittedFps, ...suppressedFingerprints])],
    suppressedIds: [...new Set(suppressedIds)],
    suppressedFingerprints: [...new Set(suppressedFingerprints)],
  };
}

/**
 * Format bounded `<imcodes-host-recent-context>` block (returns `undefined` when empty).
 */
export function buildQuickCollabHostContextBlock(
  items: readonly QuickCollabHostContextItem[] | undefined,
): string | undefined {
  const selected = selectQuickCollabHostContextForBlock(items);
  if (selected.length === 0) return undefined;
  const lines = selected.map(formatQuickCollabHostContextLine);
  return `${QUICK_COLLAB_HOST_CONTEXT_OPEN_TAG}\n${lines.join('\n')}\n${QUICK_COLLAB_HOST_CONTEXT_CLOSE_TAG}`;
}

/**
 * Drop consecutive duplicate entries (matching normalized sender + text) from
 * `<imcodes-group-recent-context>` while preserving chronological order.
 */
export function dedupeConsecutiveRecentContextItems<T extends { senderAlias: string; text: string }>(
  items: readonly T[],
): T[] {
  if (items.length <= 1) return items.slice();
  const out: T[] = [];
  let prevKey = '';
  for (const item of items) {
    const key = `${item.senderAlias.trim().toLowerCase()}\0${normalizeHostContextMatchText(item.text)}`;
    if (key === prevKey) continue;
    prevKey = key;
    out.push(item);
  }
  return out;
}
