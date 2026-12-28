/** LocalStorage key prefix shared by synced-preference cache and auth cleanup. */
export const SYNCED_PREF_STORAGE_PREFIX = 'rcc_sync_' as const;
/** LocalStorage owner stamp used to detect out-of-band account swaps on cold start. */
export const SYNCED_PREF_OWNER_STORAGE_KEY = 'rcc_sync_owner_scope_v1' as const;
/** Sentinel scope for unauthenticated renders (never read/written/synced). */
export const SYNCED_PREF_ANONYMOUS_SCOPE = 'anonymous' as const;

/** Existing write-through preference envelope (whole-value last-write-wins). */
export interface SyncedPreferencePayload<T = unknown> {
  v: T;
  t: number;
}

/** Accept both historical JSON-string values and object values, never partial envelopes. */
export function parseSyncedPreference<T = unknown>(raw: unknown): SyncedPreferencePayload<T> | null {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const payload = value as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(payload, 'v')
      || typeof payload.t !== 'number' || !Number.isSafeInteger(payload.t) || payload.t < 0) return null;
    return { v: payload.v as T, t: payload.t };
  } catch {
    return null;
  }
}
