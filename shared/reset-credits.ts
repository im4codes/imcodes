/**
 * Shared provider reset-credit primitives reused by Codex reset credits and
 * Antigravity (AGY) banked quota resets. Must stay free of third-party imports.
 */

/** Generic non-secret reset credit item rendered by the shared web popover. */
export interface ResetCreditItem {
  id: string;
  /** e.g. 'available' | 'redeemed' | 'expired' | 'ineligible'. */
  status: string;
  /** ISO-8601 (or epoch-second) timestamps reported by backend. */
  grantedAt?: string;
  expiresAt?: string;
  title?: string;
  description?: string;
  /** Remaining count when multiple banked resets share one entry (AGY). */
  remainingCount?: number;
  /** Target quota bucket IDs covered by this reset (AGY). */
  bucketIds?: string[];
  /** Explicit claimability flag; undefined/true means claimable when status === 'available'. */
  claimable?: boolean;
  /** Backend reason code explaining why claimable === false (e.g. 'USAGE_BELOW_THRESHOLD'). */
  ineligibleReason?: string;
}

/** Normalized outcome shared across Codex and AGY reset-credit claims. */
export type ResetCreditConsumeOutcome =
  | 'reset'
  | 'nothing_to_reset'
  | 'already_redeemed'
  | 'no_credits'
  | 'ineligible'
  | 'error';
