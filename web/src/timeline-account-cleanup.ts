const timelineAccountCleanups = new Set<() => void>();

/**
 * Registers a callback invoked during account switching or full sign-out to
 * purge in-memory and storage-backed timeline caches without coupling app.tsx
 * directly to new exports on hooks/useTimeline.ts (preserving existing test mocks).
 */
export function registerTimelineAccountCleanup(cleanup: () => void): () => void {
  timelineAccountCleanups.add(cleanup);
  return () => {
    timelineAccountCleanups.delete(cleanup);
  };
}

/** Run all registered timeline cache purges for account isolation. */
export function runTimelineAccountCleanup(): void {
  for (const cleanup of timelineAccountCleanups) {
    try {
      cleanup();
    } catch {
      // Best-effort cleanup across account boundaries
    }
  }
}
