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

const UNSAFE_SCHEME_RE = /^(?:javascript|data|vbscript):/i;

function cleanInlineText(value: string | null | undefined, maxLen = 200): string {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…` : cleaned;
}

function cleanTargetText(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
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
    return Boolean(item.targetUrl && isSafeDeliverableUrl(item.targetUrl));
  }
  if (item.kind === DELIVERABLE_ITEM_KINDS.CLOUD_DOC) {
    return Boolean(item.cloudDocId?.trim() || cleanTargetText(item.name));
  }
  return Boolean(cleanTargetText(item.targetPath) || cleanTargetText(item.name));
}

export function isDeliverableQuotable(deliverable: DeliverableRecord): boolean {
  if (deliverable.items.length === 0) {
    return Boolean(cleanInlineText(deliverable.title) || cleanInlineText(deliverable.summary));
  }
  return deliverable.items.some((item) => isDeliverableItemQuotable(item));
}

/**
 * Format a single deliverable item into a clean, AI-actionable composer quote reference.
 * - CloudDoc items always preserve the canonical `[CloudDoc: <name> | id=<docId>]` token.
 * - Local file/dir items preserve exact paths and include machine context only when cross-server
 *   (never falling back from a null item.serverId to parent deliverable.serverId).
 * - URL items emit only http/https URLs passing `isSafeDeliverableUrl`; unsafe URLs are never emitted.
 */
export function formatDeliverableItemQuote(
  item: DeliverableItem,
  deliverable: DeliverableRecord,
  ctx?: DeliverableQuoteContext,
): string {
  const note = cleanInlineText(item.note, 160);
  const noteSuffix = note ? ` — ${note}` : '';

  if (item.kind === DELIVERABLE_ITEM_KINDS.CLOUD_DOC) {
    const docId = item.cloudDocId?.trim() || '';
    if (docId) {
      return `${formatCloudDocCitation(item.name || docId, docId)}${noteSuffix}`;
    }
    const fallback = cleanInlineText(item.name, 255) || cleanInlineText(deliverable.title, 200);
    return fallback ? `${fallback}${noteSuffix}` : '';
  }

  if (item.kind === DELIVERABLE_ITEM_KINDS.URL) {
    const safeUrl = item.targetUrl && isSafeDeliverableUrl(item.targetUrl)
      ? cleanTargetText(item.targetUrl)
      : '';
    if (!safeUrl) {
      const safeName = cleanInlineText(item.name, 255);
      if (!safeName || UNSAFE_SCHEME_RE.test(safeName)) return '';
      return `${safeName}${noteSuffix}`;
    }
    const safeName = cleanInlineText(item.name, 255);
    const base = safeName && !UNSAFE_SCHEME_RE.test(safeName) && safeName !== safeUrl
      ? `${safeName}: ${safeUrl}`
      : safeUrl;
    return `${base}${noteSuffix}`;
  }

  const target = cleanTargetText(item.targetPath) || cleanTargetText(item.name) || cleanInlineText(deliverable.title, 200);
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
  const title = cleanInlineText(deliverable.title, 200);
  const summary = cleanInlineText(deliverable.summary, 240);
  const summaryLine = summary && summary !== title ? summary : '';

  if (deliverable.items.length === 0) {
    return [title, summaryLine].filter(Boolean).join('\n');
  }

  if (deliverable.items.length === 1) {
    const item = deliverable.items[0]!;
    const itemLine = formatDeliverableItemQuote(item, deliverable, ctx);
    const cleanName = cleanInlineText(item.name, 255);
    const cleanPath = cleanTargetText(item.targetPath);
    const safeUrl = item.targetUrl && isSafeDeliverableUrl(item.targetUrl)
      ? cleanTargetText(item.targetUrl)
      : '';
    const titleMatchesItem = Boolean(
      title && (title === cleanName || title === cleanPath || (safeUrl && title === safeUrl)),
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
