import { timelineProjection } from '../../src/daemon/timeline-projection.js';
import { timelineStore } from '../../src/daemon/timeline-store.js';
import { drainSessionStoreForTests } from '../../src/store/session-store.js';

/** Call after stopping session producers and before restoring the test home. */
export async function drainSessionTestPersistence(): Promise<void> {
  await drainSessionStoreForTests();
  // Appends enqueue projection writes, so finish JSONL before draining and
  // terminating the worker that owns the current test home's SQLite files.
  await timelineStore.drainAll();
  await timelineProjection.drain(5_000);
  await timelineProjection.shutdown();
}
