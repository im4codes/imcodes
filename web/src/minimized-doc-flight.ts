/**
 * minimized-doc-flight — lightweight external pub/sub store coordinating
 * GPU-composited shrink/restore flight animations between FloatingPanel windows
 * and MinimizedDocDock pills without placing animation state in App() root useState.
 */
import { useEffect, useState } from 'preact/hooks';

export interface MinimizedDocFlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type MinimizedDocFlightKind = 'cloud_doc' | 'file';
export type MinimizedDocFlightDirection = 'minimize' | 'restore';

export interface MinimizedDocFlightRequest {
  key: string;
  kind: MinimizedDocFlightKind;
  title: string;
  direction: MinimizedDocFlightDirection;
  fromRect: MinimizedDocFlightRect | null;
  toRect?: MinimizedDocFlightRect | null;
}

export interface ActiveMinimizedDocFlight extends MinimizedDocFlightRequest {
  id: number;
  createdAt: number;
}

export function toFlightRect(
  rect: Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'> | null | undefined,
): MinimizedDocFlightRect | null {
  if (!rect) return null;
  const { left, top, width, height } = rect;
  if (![left, top, width, height].every(Number.isFinite)) return null;
  if (width <= 0 || height <= 0) return null;
  return { left, top, width, height };
}

function findElementByTestId(testId: string): Element | null {
  if (typeof document === 'undefined') return null;
  const escaped = testId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  try {
    return document.querySelector(`[data-testid="${escaped}"]`);
  } catch {
    const candidates = document.querySelectorAll('[data-testid]');
    for (let i = 0; i < candidates.length; i += 1) {
      const el = candidates[i];
      if (el && el.getAttribute('data-testid') === testId) return el;
    }
    return null;
  }
}

export function captureFloatingPanelRect(panelId: string): MinimizedDocFlightRect | null {
  const el = findElementByTestId(`floating-panel-${panelId}`);
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  return toFlightRect(el.getBoundingClientRect());
}

export function captureMinimizedDocDockItemRect(key: string): MinimizedDocFlightRect | null {
  const el = findElementByTestId(`minimized-doc-dock-item-${key}`);
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  return toFlightRect(el.getBoundingClientRect());
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

let nextFlightId = 1;
const activeFlightsByKey = new Map<string, ActiveMinimizedDocFlight>();
let cachedSnapshot: readonly ActiveMinimizedDocFlight[] = [];
const listeners = new Set<() => void>();

function emitChange(): void {
  cachedSnapshot = Array.from(activeFlightsByKey.values());
  for (const listener of listeners) {
    listener();
  }
}

export function triggerMinimizedDocFlight(req: MinimizedDocFlightRequest): number | null {
  if (prefersReducedMotion()) {
    if (activeFlightsByKey.delete(req.key)) {
      emitChange();
    }
    return null;
  }
  const id = nextFlightId;
  nextFlightId += 1;
  activeFlightsByKey.set(req.key, {
    ...req,
    id,
    createdAt: Date.now(),
  });
  emitChange();
  return id;
}

/**
 * Convenience trigger used by minimize/restore handlers so host components stay thin.
 */
export function triggerMinimizedDocPanelFlight(
  direction: MinimizedDocFlightDirection,
  key: string,
  kind: MinimizedDocFlightKind,
  panelId: string,
  title: string,
): number | null {
  if (direction === 'minimize') {
    return triggerMinimizedDocFlight({
      key,
      kind,
      title,
      direction,
      fromRect: captureFloatingPanelRect(panelId),
    });
  }
  return triggerMinimizedDocFlight({
    key,
    kind,
    title,
    direction,
    fromRect: captureMinimizedDocDockItemRect(key),
    toRect: captureFloatingPanelRect(panelId),
  });
}

export function clearMinimizedDocFlight(key: string, id?: number): void {
  const existing = activeFlightsByKey.get(key);
  if (!existing) return;
  if (id !== undefined && existing.id !== id) return;
  activeFlightsByKey.delete(key);
  emitChange();
}

export function resetMinimizedDocFlights(): void {
  if (activeFlightsByKey.size === 0) return;
  activeFlightsByKey.clear();
  emitChange();
}

export function getMinimizedDocFlights(): readonly ActiveMinimizedDocFlight[] {
  return cachedSnapshot;
}

export function subscribeMinimizedDocFlights(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMinimizedDocFlights(): readonly ActiveMinimizedDocFlight[] {
  const [flights, setFlights] = useState<readonly ActiveMinimizedDocFlight[]>(getMinimizedDocFlights);
  useEffect(() => {
    setFlights(getMinimizedDocFlights());
    return subscribeMinimizedDocFlights(() => {
      setFlights(getMinimizedDocFlights());
    });
  }, []);
  return flights;
}
