import { useEffect, useRef, useState } from 'preact/hooks';
import { registerAuthScopedCleanup } from '../../stores/auth-scope.js';

export type OverlayYieldTarget = 'legacy_history' | 'cloud_docs';

interface YieldSubscriber {
  targets: Set<OverlayYieldTarget>;
  notify: (yielded: boolean) => void;
}

let nextSubscriberId = 1;
const subscribers = new Map<number, YieldSubscriber>();
let cleanupRegistered = false;

function ensureCleanupRegistered(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(clearOverlayYields);
}

/**
 * Temporarily yields only the currently mounted high-stack caller overlays
 * for `target`. Later-mounted dialogs always start visible and never inherit
 * a yield from an earlier jump.
 */
export function yieldOverlaysFor(target: OverlayYieldTarget): void {
  ensureCleanupRegistered();
  for (const sub of [...subscribers.values()]) {
    if (!sub.targets.has(target)) {
      sub.targets.add(target);
      sub.notify(true);
    }
  }
}

/** Restores yielded caller overlays once `target` closes or minimizes. */
export function releaseOverlayYield(target: OverlayYieldTarget): void {
  for (const sub of [...subscribers.values()]) {
    if (sub.targets.delete(target) && sub.targets.size === 0) {
      sub.notify(false);
    }
  }
}

/** Clears all per-instance yields (e.g. auth switch or explicit identity jump). */
export function clearOverlayYields(): void {
  for (const sub of [...subscribers.values()]) {
    if (sub.targets.size > 0) {
      sub.targets.clear();
      sub.notify(false);
    }
  }
}

/**
 * Returns true if ANY currently mounted overlay instance is yielded.
 * Intended primarily for diagnostics and unit tests.
 */
export function hasAnyYieldedOverlay(): boolean {
  for (const sub of subscribers.values()) {
    if (sub.targets.size > 0) return true;
  }
  return false;
}

/**
 * Per-instance subscription so high-stack caller dialogs yield visibility,
 * pointer events, and Escape handling without unmounting or losing unsaved edits.
 * Newly mounted instances and instances whose `resetKey` changes start visible.
 */
export function useOverlayYielded(resetKey?: string): boolean {
  ensureCleanupRegistered();
  const [yielded, setYielded] = useState<boolean>(false);
  const subRef = useRef<YieldSubscriber | null>(null);

  useEffect(() => {
    const id = nextSubscriberId++;
    const sub: YieldSubscriber = {
      targets: new Set<OverlayYieldTarget>(),
      notify: (next) => setYielded(next),
    };
    subRef.current = sub;
    subscribers.set(id, sub);
    setYielded(false);
    return () => {
      subscribers.delete(id);
      sub.targets.clear();
      if (subRef.current === sub) subRef.current = null;
    };
  }, [resetKey]);

  return yielded;
}

/** Coordinates an active navigation jump from MemoryCenterPanel to Legacy History. */
export function jumpFromMemoryCenterToLegacyHistory(deps: {
  closeMemoryCenter: () => void;
  openLegacyHistory: () => void;
}): void {
  yieldOverlaysFor('legacy_history');
  deps.closeMemoryCenter();
  deps.openLegacyHistory();
}

/** Coordinates an active navigation jump from MemoryCenterPanel to Cloud Docs preview. */
export function jumpFromMemoryCenterToCloudDoc(
  docId: string,
  deps: {
    closeMemoryCenter: () => void;
    openCloudDocPreview: (trimmedDocId: string) => void;
  },
): void {
  const trimmed = docId.trim();
  if (!trimmed) return;
  yieldOverlaysFor('cloud_docs');
  deps.closeMemoryCenter();
  deps.openCloudDocPreview(trimmed);
}
