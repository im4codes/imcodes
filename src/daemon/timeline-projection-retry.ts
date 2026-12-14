import { TIMELINE_HISTORY_ERROR_REASONS } from '../../shared/timeline-history-errors.js';

export function isProjectionBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'TimelineProjectionBusyError'
    || (err as { reason?: unknown }).reason === TIMELINE_HISTORY_ERROR_REASONS.PROJECTION_BUSY
  );
}

/**
 * Bounded retry for transient SQLite projection busy failures before failing closed
 * or degrading. Never falls back to synchronous main-thread JSONL reads on busy.
 */
export async function withProjectionBusyRetry<T>(
  fn: () => Promise<T>,
  retryDelaysMs: readonly number[] = [100, 200],
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!isProjectionBusyError(err) || attempt >= retryDelaysMs.length) {
        throw err;
      }
      const delayMs = retryDelaysMs[attempt]!;
      if (delayMs > 0) {
        await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, delayMs));
      }
    }
  }
}
