/**
 * Lightweight loaded-module test reset registry.
 *
 * Lets `afterEach` teardown reset only modules that were actually loaded
 * instead of eagerly running dynamic `await import(...)` on every test file.
 * When `vi.resetModules()` causes a fresh module instance to re-register the
 * same key within a test, the prior instance's reset callback is retained in
 * `stale` and drained on the next `runRegisteredTestCacheResets()` call so:
 *   1. Mid-test reload simulations do not have prior localStorage state wiped
 *      before the new instance reads it.
 *   2. Module-local timers/listeners (e.g. `usePref` retry timers or
 *      `QuickInputPanel` debounces) from the replaced instance are still
 *      cleaned up on `afterEach` without unbounded registry growth.
 */
const TEST_CACHE_RESET_REGISTRY_KEY = Symbol.for('imcodes.webTestCacheResetRegistry');

interface ResetRegistryEntry {
  latest: () => void;
  stale: Array<() => void>;
}

type TestCacheResetRegistry = Map<string, ResetRegistryEntry>;

function isTestRuntime(): boolean {
  const mode = (import.meta as { env?: { MODE?: string } }).env?.MODE;
  if (mode === 'test') return true;
  try {
    return typeof process !== 'undefined' && Boolean(process.env?.VITEST);
  } catch {
    return false;
  }
}

function getRegistry(): TestCacheResetRegistry | null {
  if (!isTestRuntime()) return null;
  const host = globalThis as Record<PropertyKey, unknown>;
  const existing = host[TEST_CACHE_RESET_REGISTRY_KEY];
  if (existing instanceof Map) {
    return existing as TestCacheResetRegistry;
  }
  const created: TestCacheResetRegistry = new Map();
  host[TEST_CACHE_RESET_REGISTRY_KEY] = created;
  return created;
}

/** Register a module's test-only cache/timer reset hook (no-op outside tests). */
export function registerTestCacheReset(key: string, resetFn: () => void): void {
  const registry = getRegistry();
  if (!registry) return;
  const entry = registry.get(key);
  if (!entry) {
    registry.set(key, { latest: resetFn, stale: [] });
    return;
  }
  if (entry.latest !== resetFn) {
    entry.stale.push(entry.latest);
    entry.latest = resetFn;
  }
}

/** Run every registered reset hook, draining replaced-instance hooks after use. */
export function runRegisteredTestCacheResets(): void {
  const registry = getRegistry();
  if (!registry) return;
  for (const entry of Array.from(registry.values())) {
    const stale = entry.stale.splice(0, entry.stale.length);
    for (const fn of stale) {
      try {
        fn();
      } catch { /* never let one mocked/stale module break other resets */ }
    }
    try {
      entry.latest();
    } catch { /* never let one mocked/stale module break other resets */ }
  }
}

/** Test-only snapshot of active registry keys and pending stale callbacks. */
export function __getTestCacheResetRegistryStatsForTests(): { keys: number; staleCallbacks: number } {
  const registry = getRegistry();
  if (!registry) return { keys: 0, staleCallbacks: 0 };
  let staleCallbacks = 0;
  for (const entry of registry.values()) staleCallbacks += entry.stale.length;
  return { keys: registry.size, staleCallbacks };
}

/** Test-only helper to clear a single registry entry (used by registry unit tests). */
export function __unregisterTestCacheResetForTests(key: string): void {
  getRegistry()?.delete(key);
}
