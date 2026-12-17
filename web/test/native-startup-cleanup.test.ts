import { afterEach, describe, expect, it, vi } from 'vitest';
const { drain } = vi.hoisted(() => ({ drain: vi.fn(() => new Promise<never>(() => {})) }));
vi.mock('../src/biometric-auth-v3.js', () => ({
  drainPendingAccountCleanups: drain,
  getActiveV3AuthKey: async () => null,
  getActiveV3AuthKeyId: async () => null,
}));

describe('already migrated startup housekeeping', () => {
  afterEach(() => { vi.useRealTimers(); localStorage.clear(); });
  it('lets initialization settle before stalled cleanup starts', async () => {
    vi.useFakeTimers();
    localStorage.setItem('deck_auth_scope_migration_complete_v1', '1');
    const { initializeServerScopedAuth } = await import('../src/biometric-auth.js');
    await initializeServerScopedAuth('https://startup.example');
    expect(drain).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(drain).toHaveBeenCalledWith('https://startup.example');
  });
});
