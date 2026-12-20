/**
 * Shared push relay timing/concurrency constants used by both `routes/push.ts`
 * and `services/live-activity-push.ts` so outer transport deadlines and inner
 * relay retry budgets stay strictly synchronized without circular imports.
 */
export const PUSH_RELAY_ATTEMPT_TIMEOUT_MS = 10_000;
export const PUSH_RELAY_MAX_ATTEMPTS = 3;
export const PUSH_RELAY_LIVE_ACTIVITY_MAX_ATTEMPTS = 2;
export const PUSH_RELAY_DEFAULT_BACKOFF_MS = [500, 1_500] as const;
export const PUSH_RELAY_LIVE_ACTIVITY_BUDGET_MARGIN_MS = 1_500;
export const PUSH_TOKEN_DISPATCH_CONCURRENCY = 6;

export function computePushRelayBudgetMs(
  maxAttempts: number,
  attemptTimeoutMs = PUSH_RELAY_ATTEMPT_TIMEOUT_MS,
  backoffMs: readonly number[] = PUSH_RELAY_DEFAULT_BACKOFF_MS,
): number {
  const safeAttempts = Math.max(1, Math.floor(maxAttempts));
  let total = safeAttempts * Math.max(0, attemptTimeoutMs);
  for (let i = 0; i < safeAttempts - 1; i += 1) {
    total += Math.max(0, backoffMs[Math.min(i, backoffMs.length - 1)] ?? 0);
  }
  return total;
}

export function computeLiveActivityRelayDeadlineMs(
  defaultDirectTimeoutMs: number,
  attemptTimeoutMs = PUSH_RELAY_ATTEMPT_TIMEOUT_MS,
  backoffMs: readonly number[] = PUSH_RELAY_DEFAULT_BACKOFF_MS,
): number {
  return Math.max(
    defaultDirectTimeoutMs,
    computePushRelayBudgetMs(PUSH_RELAY_LIVE_ACTIVITY_MAX_ATTEMPTS, attemptTimeoutMs, backoffMs)
      + PUSH_RELAY_LIVE_ACTIVITY_BUDGET_MARGIN_MS,
  );
}
