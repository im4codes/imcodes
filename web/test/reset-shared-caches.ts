import { runRegisteredTestCacheResets } from '../src/test-cache-reset-registry.js';

export async function resetWebSharedCachesForTests(): Promise<void> {
  runRegisteredTestCacheResets();
}
