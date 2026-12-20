/**
 * Shared policy constants and helpers for `recent_summary` materialization,
 * rolling-window bucket IDs, truncation caps, and local retention pruning.
 */

export const RECENT_SUMMARY_DEFAULT_MIN_INTERVAL_MS = 120_000;
export const RECENT_SUMMARY_DEFAULT_IDLE_COOLDOWN_MS = 5 * 60_000;
export const RECENT_SUMMARY_IDLE_MIN_TOKENS = 1_500;
export const RECENT_SUMMARY_BUCKET_WINDOW_MS = 2 * 60 * 60 * 1000;

export const RECENT_SUMMARY_DAEMON_MAX_CHARS = 4_000;
export const RECENT_SUMMARY_SERVER_MAX_CHARS = 8_000;

export const RECENT_SUMMARY_LOCAL_PROTECT_NEWEST = 10;
export const RECENT_SUMMARY_LOCAL_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const RECENT_SUMMARY_LOCAL_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const RECENT_SUMMARY_TRUNCATION_MARKER = '\n…[truncated]…\n';

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceHeadSafe(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  let end = Math.min(text.length, maxLen);
  if (end > 0 && end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
}

function sliceTailSafe(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  let start = Math.max(0, text.length - maxLen);
  if (start > 0 && start < text.length && isLowSurrogate(text.charCodeAt(start))) {
    start += 1;
  }
  return text.slice(start);
}

/**
 * Bound a `recent_summary` string to `maxChars` UTF-16 code units, preserving
 * both opening context (head) and latest outcome (tail) separated by a marker.
 */
export function truncateRecentSummary(summary: string, maxChars: number): string {
  const limit = Math.max(0, Math.floor(maxChars));
  if (summary.length <= limit) return summary;
  if (limit === 0) return '';
  if (limit <= RECENT_SUMMARY_TRUNCATION_MARKER.length) {
    return sliceHeadSafe(summary, limit);
  }
  const budget = limit - RECENT_SUMMARY_TRUNCATION_MARKER.length;
  const headBudget = Math.ceil(budget * 0.6);
  const tailBudget = budget - headBudget;
  return `${sliceHeadSafe(summary, headBudget)}${RECENT_SUMMARY_TRUNCATION_MARKER}${sliceTailSafe(summary, tailBudget)}`;
}

/** Compute the rolling-window bucket index for a timestamp. */
export function computeSummaryBucketIndex(timestampMs: number, windowMs = RECENT_SUMMARY_BUCKET_WINDOW_MS): number {
  const safeWindow = Math.max(1, Math.floor(windowMs));
  return Math.floor(timestampMs / safeWindow);
}
