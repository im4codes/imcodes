import { formatCloudDocCitation } from '@shared/cloud-docs.js';
import {
  DELIVERABLE_ITEM_KINDS,
  isSafeDeliverableUrl,
  type DeliverableItem,
  type DeliverableRecord,
} from '@shared/deliverables.js';

export interface DeliverableQuoteContext {
  currentServerId?: string | null;
  resolveServerName?: (serverId: string) => string | undefined;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const INVISIBLE_OBFUSCATION_RE = /[\u0000-\u001f\u007f\u200b-\u200f\ufeff]+/g;
// Reject dangerous URL schemes anywhere inside display text (including prefixed/parenthesized/mixed-case/obfuscated forms).
// Allows normal prose like "Data: Q4 Metrics" (space after colon) and words like "metadata:overview".
const UNSAFE_URL_SCHEME_RE = /(?:^|[^\p{L}\p{N}_-])(?:javascript|vbscript)\s*:|(?:^|[^\p{L}\p{N}_-])data:(?:[^\s]|$)/iu;

function hasUnsafeUrlScheme(value: string | null | undefined): boolean {
  if (typeof value !== 'string' || !value) return false;
  if (UNSAFE_URL_SCHEME_RE.test(value)) return true;
  const stripped = value.replace(INVISIBLE_OBFUSCATION_RE, '');
  return UNSAFE_URL_SCHEME_RE.test(stripped);
}

function cleanInlineText(value: string | null | undefined, maxLen = 200): string {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…` : cleaned;
}

function cleanSafeDisplayText(value: string | null | undefined, maxLen = 200): string {
  if (hasUnsafeUrlScheme(value)) return '';
  return cleanInlineText(value, maxLen);
}

/**
 * Format a local file/directory path without ever silently dropping characters.
 * Ordinary paths pass through unchanged; paths containing control characters or
 * already wrapped in double quotes are JSON-stringified so the exact path remains
 * uniquely recoverable via JSON.parse.
 */
function formatLocalPathTarget(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  if (!value.trim()) return '';
  if (CONTROL_CHAR_RE.test(value) || (value.startsWith('"') && value.endsWith('"'))) {
    return JSON.stringify(value);
  }
  return value;
}

function cleanSafeUrlTarget(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  // WHATWG URL parsing ignores embedded ASCII tabs/CR/LF; reject control characters so
  // multiline payloads like "https://ok\njavascript:alert(1)" can never enter quotes.
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return '';
  return isSafeDeliverableUrl(trimmed) ? trimmed : '';
}

function formatCrossServerPrefix(
  itemServerId: string | null | undefined,
  itemServerName: string | null | undefined,
  ctx?: DeliverableQuoteContext,
): string {
  const targetServerId = itemServerId?.trim() || '';
  const currentServerId = ctx?.currentServerId?.trim() || '';
  if (!targetServerId || !currentServerId || targetServerId === currentServerId) return '';
  const resolvedName = cleanInlineText(itemServerName || ctx?.resolveServerName?.(targetServerId), 80);
  const label = resolvedName && resolvedName !== targetServerId
    ? `${resolvedName} (${targetServerId})`
    : targetServerId;
  return `[${label}] `;
}

export function isDeliverableItemQuotable(item: DeliverableItem): boolean {
  if (item.kind === DELIVERABLE_ITEM_KINDS.URL) {
    return Boolean(cleanSafeUrlTarget(item.targetUrl));
  }
  if (item.kind === DELIVERABLE_ITEM_KINDS.CLOUD_DOC) {
    return Boolean(item.cloudDocId?.trim() || cleanInlineText(item.name, 255));
  }
  return Boolean(formatLocalPathTarget(item.targetPath) || formatLocalPathTarget(item.name));
}

export function isDeliverableQuotable(deliverable: DeliverableRecord): boolean {
  if (deliverable.items.length === 0) {
    return Boolean(cleanSafeDisplayText(deliverable.title) || cleanSafeDisplayText(deliverable.summary));
  }
  return deliverable.items.some((item) => isDeliverableItemQuotable(item));
}

/**
 * Format a single deliverable item into a clean, AI-actionable composer quote reference.
 * - CloudDoc items always preserve the canonical `[CloudDoc: <name> | id=<docId>]` token.
 * - Local file/dir items preserve exact paths (JSON-escaping control chars reversibly) and
 *   include machine context only when cross-server (never falling back from a null item.serverId
 *   to parent deliverable.serverId).
 * - URL items emit only http/https URLs passing `isSafeDeliverableUrl`; dangerous schemes are
 *   rejected everywhere inside URL display text, notes, titles, and summaries.
 */
export function formatDeliverableItemQuote(
  item: DeliverableItem,
  deliverable: DeliverableRecord,
  ctx?: DeliverableQuoteContext,
): string {
  const note = cleanSafeDisplayText(item.note, 160);
  const noteSuffix = note ? ` — ${note}` : '';

  if (item.kind === DELIVERABLE_ITEM_KINDS.CLOUD_DOC) {
    const docId = item.cloudDocId?.trim() || '';
    if (docId) {
      return `${formatCloudDocCitation(item.name || docId, docId)}${noteSuffix}`;
    }
    const fallback = cleanSafeDisplayText(item.name, 255) || cleanSafeDisplayText(deliverable.title, 200);
    return fallback ? `${fallback}${noteSuffix}` : '';
  }

  if (item.kind === DELIVERABLE_ITEM_KINDS.URL) {
    const safeUrl = cleanSafeUrlTarget(item.targetUrl);
    const safeName = cleanSafeDisplayText(item.name, 255);
    if (!safeUrl) {
      return safeName ? `${safeName}${noteSuffix}` : '';
    }
    const base = safeName && safeName !== safeUrl
      ? `${safeName}: ${safeUrl}`
      : safeUrl;
    return `${base}${noteSuffix}`;
  }

  const target = formatLocalPathTarget(item.targetPath)
    || formatLocalPathTarget(item.name)
    || cleanSafeDisplayText(deliverable.title, 200);
  if (!target) return '';
  const serverPrefix = formatCrossServerPrefix(item.serverId, item.serverName, ctx);
  return `${serverPrefix}${target}${noteSuffix}`;
}

/**
 * Format a whole deliverable (single item or multi-file bundle) into a clean, AI-actionable quote.
 * Returns empty string if no safe, non-empty content exists to quote.
 */
export function formatDeliverableQuote(
  deliverable: DeliverableRecord,
  ctx?: DeliverableQuoteContext,
): string {
  const title = cleanSafeDisplayText(deliverable.title, 200);
  const summary = cleanSafeDisplayText(deliverable.summary, 240);
  const summaryLine = summary && summary !== title ? summary : '';

  if (deliverable.items.length === 0) {
    return [title, summaryLine].filter(Boolean).join('\n');
  }

  if (deliverable.items.length === 1) {
    const item = deliverable.items[0]!;
    const itemLine = formatDeliverableItemQuote(item, deliverable, ctx);
    const cleanName = cleanSafeDisplayText(item.name, 255);
    const rawPath = formatLocalPathTarget(item.targetPath);
    const safeUrl = cleanSafeUrlTarget(item.targetUrl);
    const titleMatchesItem = Boolean(
      title && (title === cleanName || title === rawPath || (safeUrl && title === safeUrl)),
    );
    const lines: string[] = [];
    if (title && (!itemLine || !titleMatchesItem)) {
      lines.push(title);
    }
    if (itemLine) {
      lines.push(itemLine);
    }
    if (summaryLine) {
      lines.push(summaryLine);
    }
    return lines.join('\n');
  }

  const lines: string[] = [];
  if (title) {
    lines.push(title);
  }
  if (summaryLine) {
    lines.push(summaryLine);
  }
  for (const item of deliverable.items) {
    const formatted = formatDeliverableItemQuote(item, deliverable, ctx);
    if (formatted) {
      lines.push(`- ${formatted}`);
    }
  }
  return lines.join('\n');
}
