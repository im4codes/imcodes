import { useEffect, useState } from 'preact/hooks';
import { registerAuthScopedCleanup } from '../../stores/auth-scope.js';

export type OverlayYieldTarget = 'legacy_history' | 'cloud_docs';

const activeTargets = new Set<OverlayYieldTarget>();
const listeners = new Set<() => void>();
let cleanupRegistered = false;

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

function ensureCleanupRegistered(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(clearOverlayYields);
}

/** Temporarily yields high-stack modal overlays while a jumped-to panel is active. */
export function yieldOverlaysFor(target: OverlayYieldTarget): void {
  ensureCleanupRegistered();
  if (activeTargets.has(target)) return;
  activeTargets.add(target);
  emit();
}

/** Restores yielded modal overlays once the jumped-to panel closes or minimizes. */
export function releaseOverlayYield(target: OverlayYieldTarget): void {
  if (!activeTargets.delete(target)) return;
  emit();
}

export function clearOverlayYields(): void {
  if (activeTargets.size === 0) return;
  activeTargets.clear();
  emit();
}

export function isOverlayYielded(): boolean {
  return activeTargets.size > 0;
}

/**
 * Minimal boolean subscription so high-stack caller dialogs yield visibility,
 * pointer events, and Escape handling without unmounting or losing unsaved edits.
 */
export function useOverlayYielded(): boolean {
  ensureCleanupRegistered();
  const [yielded, setYielded] = useState<boolean>(() => activeTargets.size > 0);
  useEffect(() => {
    const sync = () => setYielded(activeTargets.size > 0);
    listeners.add(sync);
    sync();
    return () => {
      listeners.delete(sync);
    };
  }, []);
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
