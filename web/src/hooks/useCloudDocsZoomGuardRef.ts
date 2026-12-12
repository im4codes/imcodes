import { useCallback, useEffect, useRef } from 'preact/hooks';
import { installCloudDocsZoomGuard } from '../cloud-docs-zoom-guard.js';

/**
 * Returns a stable callback ref that binds `installCloudDocsZoomGuard` to whichever
 * DOM node is currently mounted and cleans up automatically on node swap or unmount.
 */
export function useCloudDocsZoomGuardRef<T extends HTMLElement>(): (el: T | null) => void {
  const activeElRef = useRef<T | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  const ref = useCallback((el: T | null) => {
    if (el === activeElRef.current) return;
    cleanupRef.current?.();
    cleanupRef.current = null;
    activeElRef.current = el;
    if (el) {
      cleanupRef.current = installCloudDocsZoomGuard(el);
    }
  }, []);

  useEffect(() => () => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    activeElRef.current = null;
  }, []);

  return ref;
}
