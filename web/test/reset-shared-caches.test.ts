/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __getTestCacheResetRegistryStatsForTests,
  __unregisterTestCacheResetForTests,
  registerTestCacheReset,
  runRegisteredTestCacheResets,
} from '../src/test-cache-reset-registry.js';
import { resetWebSharedCachesForTests } from './reset-shared-caches.js';

describe('resetWebSharedCachesForTests & loaded-module reset registry', () => {
  const testKeys: string[] = [];

  afterEach(() => {
    for (const key of testKeys.splice(0)) {
      __unregisterTestCacheResetForTests(key);
    }
    vi.useRealTimers();
    vi.resetModules();
  });

  it('contains zero dynamic await import() calls in reset-shared-caches.ts', () => {
    const source = readFileSync(resolve(__dirname, 'reset-shared-caches.ts'), 'utf8');
    expect(source).not.toMatch(/\bimport\s*\(/);
  });

  it('does not load or register unloaded modules when resetWebSharedCachesForTests runs', async () => {
    const before = __getTestCacheResetRegistryStatsForTests();
    await resetWebSharedCachesForTests();
    const after = __getTestCacheResetRegistryStatsForTests();
    expect(after.keys).toBe(before.keys);
    expect(after.staleCallbacks).toBe(0);
  });

  it('resets loaded modules synchronously through resetWebSharedCachesForTests', async () => {
    const mod = await import('../src/message-pin-navigation.js');
    mod.requestMessagePinNavigation(
      {
        id: 'pin-1',
        serverId: 'srv-1',
        sessionName: 'deck_test_main',
        eventId: 'ev-1',
        textPreview: 'hello',
        role: 'assistant',
        createdAt: 1,
      },
      'deck_test_main',
    );
    expect(mod.getPendingMessagePin('deck_test_main')).not.toBeNull();

    await resetWebSharedCachesForTests();
    expect(mod.getPendingMessagePin('deck_test_main')).toBeNull();
  });

  it('retains stale instance reset callbacks across vi.resetModules() without premature mid-test wipe and drains them on teardown', async () => {
    const key = 'test-registry-reimport-order';
    testKeys.push(key);
    const events: string[] = [];
    const baseKeys = __getTestCacheResetRegistryStatsForTests().keys;

    // Simulate module instance A loading and arming a module-local timer
    let timerA: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      events.push('timer-A-fired');
    }, 500);
    const resetA = () => {
      events.push('reset-A');
      if (timerA !== null) {
        clearTimeout(timerA);
        timerA = null;
      }
    };
    registerTestCacheReset(key, resetA);

    // Simulate vi.resetModules() followed by importing fresh instance B
    const resetB = () => {
      events.push('reset-B');
    };
    registerTestCacheReset(key, resetB);

    // Crucial: resetA MUST NOT have fired mid-test when B registered (so reload
    // simulations that rely on localStorage written by A stay intact until afterEach).
    expect(events).toEqual([]);
    const midStats = __getTestCacheResetRegistryStatsForTests();
    expect(midStats.keys).toBe(baseKeys + 1);
    expect(midStats.staleCallbacks).toBeGreaterThanOrEqual(1);

    // On afterEach teardown, BOTH resetA (clearing timerA) and resetB must run,
    // and staleCallbacks must drain straight back to 0 (bounded registry).
    runRegisteredTestCacheResets();
    expect(events).toEqual(['reset-A', 'reset-B']);
    expect(timerA).toBeNull();
    const afterStats = __getTestCacheResetRegistryStatsForTests();
    expect(afterStats.keys).toBe(baseKeys + 1);
    expect(afterStats.staleCallbacks).toBe(0);
  });

  it('cleans up module-local cache and listeners across real vi.resetModules() re-import of hover-preview-gate', async () => {
    const modA = await import('../src/hover-preview-gate.js');
    modA.suppressHoverPreviewsUntilPointerMove();
    expect(modA.isHoverPreviewSuppressed()).toBe(true);

    vi.resetModules();
    const modB = await import('../src/hover-preview-gate.js');
    expect(modB.isHoverPreviewSuppressed()).toBe(false);

    // Teardown must reset BOTH replaced instance A and fresh instance B.
    await resetWebSharedCachesForTests();
    expect(modA.isHoverPreviewSuppressed()).toBe(false);
    expect(modB.isHoverPreviewSuppressed()).toBe(false);
    expect(__getTestCacheResetRegistryStatsForTests().staleCallbacks).toBe(0);
  });

  it('isolates throwing reset callbacks so subsequent resets still run', () => {
    const keyThrow = 'test-registry-throw';
    const keyNext = 'test-registry-next';
    testKeys.push(keyThrow, keyNext);
    const nextReset = vi.fn();

    registerTestCacheReset(keyThrow, () => {
      throw new Error('narrow mock threw');
    });
    registerTestCacheReset(keyNext, nextReset);

    expect(() => runRegisteredTestCacheResets()).not.toThrow();
    expect(nextReset).toHaveBeenCalledTimes(1);
  });
});
