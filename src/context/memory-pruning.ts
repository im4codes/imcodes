import { getContextStoreClient } from '../store/context-store-worker-client.js';
import logger from '../util/logger.js';

/**
 * Archive stale local memories and log the result.
 * Called on daemon startup and can be invoked manually.
 */
export async function pruneLocalMemory(
  now?: number,
  options?: { protectNewestRecentSummaries?: number },
): Promise<{ archived: number }> {
  const result = await getContextStoreClient().run<{ archived: number }>('pruneLocalMemory', [now, options]);
  if (result.archived > 0) {
    logger.info({ archived: result.archived }, 'memory-pruning: archived stale local memories');
  }
  return result;
}

/**
 * Daily local cleanup that archives only stale `recent_summary` rows beyond
 * the newest `protectNewest` (default 10) per `(namespace, sessionName)` and
 * prunes expired rolling-window bucket rows. Leaves `durable_memory_candidate`
 * and `context_observations` untouched.
 */
export async function pruneStaleLocalRecentSummaries(options?: {
  now?: number;
  maxAgeMs?: number;
  protectNewest?: number;
}): Promise<{ archived: number; bucketsPruned: number }> {
  const result = await getContextStoreClient().run<{ archived: number; bucketsPruned: number }>(
    'pruneStaleLocalRecentSummaries',
    [options],
  );
  if (result.archived > 0 || result.bucketsPruned > 0) {
    logger.info(result, 'memory-pruning: archived stale local recent summaries');
  }
  return result;
}

/**
 * Restore a previously archived projection back to active status.
 */
export async function restoreArchivedMemory(id: string): Promise<boolean> {
  const restored = await getContextStoreClient().run<boolean>('restoreArchivedMemory', [id]);
  if (restored) {
    logger.info({ id }, 'memory-pruning: restored archived memory');
  }
  return restored;
}
