/**
 * MinimizedDocDock — right-edge vertical dock for minimized document previews
 * (Cloud Docs and file previews). Supports one or multiple minimized entries
 * stacked vertically with prominent dark/light styling, restore/close controls,
 * and GPU-composited shrink/restore flight animations.
 */
import { createPortal } from 'preact/compat';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  clearMinimizedDocFlight,
  getMinimizedDocFlights,
  prefersReducedMotion,
  registerMinimizedDocDockConsumer,
  revealAndCaptureMinimizedDocDockItemRect,
  subscribeMinimizedDocFlights,
  type ActiveMinimizedDocFlight,
  type MinimizedDocFlightRect,
} from '../minimized-doc-flight.js';
import { CloudDocsGlyphIcon } from './CloudDocsGlyphIcon.js';

export interface MinimizedDocDockItem {
  key: string;
  kind: 'cloud_doc' | 'file';
  title: string;
  fullLabel?: string;
  onRestore: () => void;
  onClose: () => void;
}

export interface MinimizedDocDockProps {
  items: MinimizedDocDockItem[];
  zIndex?: number;
}

const MINIMIZE_FLIGHT_MS = 280;
const RESTORE_FLIGHT_MS = 200;
const FLIGHT_CLEANUP_BUFFER_MS = 170;
const ARRIVE_HIGHLIGHT_MS = 650;
const ARRIVE_FALLBACK_MS = 800;

function FilePreviewDockIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7l-5-5Z"
        stroke="currentColor"
        stroke-width="1.9"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
      <path
        d="M14 2v5h5M9 13h6M9 17h4"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

function RestoreCueIcon() {
  return (
    <svg
      class="minimized-doc-dock-restore-cue"
      width="11"
      height="11"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M9.5 3.5L5 8l4.5 4.5"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

function getViewportFallbackRect(direction: 'minimize' | 'restore'): MinimizedDocFlightRect {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 720;
  if (direction === 'minimize') {
    return {
      left: Math.max(8, vw - 176),
      top: Math.max(8, vh / 2 - 18),
      width: 164,
      height: 36,
    };
  }
  const w = Math.max(240, vw * 0.72);
  const h = Math.max(180, vh * 0.76);
  return {
    left: (vw - w) / 2,
    top: (vh - h) / 2,
    width: w,
    height: h,
  };
}

function buildFlightTransform(fromRect: MinimizedDocFlightRect, toRect: MinimizedDocFlightRect): string {
  const sx = Math.max(0.06, toRect.width / fromRect.width);
  const sy = Math.max(0.04, toRect.height / fromRect.height);
  return `translate3d(${toRect.left}px, ${toRect.top}px, 0) scale(${sx}, ${sy})`;
}

interface FlightGhostProps {
  flight: ActiveMinimizedDocFlight;
  zIndex?: number;
  onArrive: (key: string) => void;
}

function MinimizedDocFlightGhost({ flight, zIndex, onArrive }: FlightGhostProps) {
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const finishedRef = useRef(false);
  const durationMs = flight.direction === 'minimize' ? MINIMIZE_FLIGHT_MS : RESTORE_FLIGHT_MS;
  const fromRect = flight.fromRect;

  const finish = useCallback(() => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    clearMinimizedDocFlight(flight.key, flight.id);
    if (flight.direction === 'minimize') {
      onArrive(flight.key);
    }
  }, [flight.direction, flight.id, flight.key, onArrive]);

  useLayoutEffect(() => {
    finishedRef.current = false;
    if (!fromRect) {
      finish();
      return;
    }
    const el = ghostRef.current;
    if (!el) return;

    const targetRect = flight.direction === 'minimize'
      ? (revealAndCaptureMinimizedDocDockItemRect(flight.key) ?? getViewportFallbackRect('minimize'))
      : (flight.toRect ?? getViewportFallbackRect('restore'));

    const raf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame
      : (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 16);
    const caf = typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function'
      ? window.cancelAnimationFrame
      : (id: number) => window.clearTimeout(id);

    const frameId = raf(() => {
      if (finishedRef.current || !ghostRef.current) return;
      ghostRef.current.style.transition = `transform ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${durationMs}ms ease-out`;
      ghostRef.current.style.transform = buildFlightTransform(fromRect, targetRect);
      ghostRef.current.style.opacity = flight.direction === 'minimize' ? '0.42' : '0.08';
    });

    const fallbackTimer = window.setTimeout(finish, durationMs + FLIGHT_CLEANUP_BUFFER_MS);
    return () => {
      caf(frameId);
      window.clearTimeout(fallbackTimer);
    };
  }, [durationMs, finish, flight.direction, flight.key, flight.toRect, fromRect]);

  if (!fromRect) return null;

  const ghost = (
    <div
      ref={ghostRef}
      class={`minimized-doc-flight-ghost is-${flight.kind} is-${flight.direction}`}
      data-testid={`minimized-doc-flight-ghost-${flight.key}`}
      data-direction={flight.direction}
      aria-hidden="true"
      style={{
        width: `${fromRect.width}px`,
        height: `${fromRect.height}px`,
        transform: `translate3d(${fromRect.left}px, ${fromRect.top}px, 0) scale(1, 1)`,
        opacity: flight.direction === 'minimize' ? 0.96 : 0.92,
        zIndex: zIndex !== undefined ? Math.min(20050, zIndex + 10) : 10040,
      }}
      onTransitionEnd={(e) => {
        if (e.target === ghostRef.current && e.propertyName === 'transform') {
          finish();
        }
      }}
    >
      <div class="minimized-doc-flight-ghost-head">
        <span class="minimized-doc-flight-ghost-icon">
          {flight.kind === 'cloud_doc' ? <CloudDocsGlyphIcon size={13} /> : <FilePreviewDockIcon />}
        </span>
        <span class="minimized-doc-flight-ghost-title">{flight.title}</span>
      </div>
    </div>
  );

  return typeof document !== 'undefined' && document.body
    ? createPortal(ghost, document.body)
    : ghost;
}

export function MinimizedDocDock({ items, zIndex }: MinimizedDocDockProps) {
  const { t } = useTranslation();
  const [flights, setFlights] = useState<readonly ActiveMinimizedDocFlight[]>(getMinimizedDocFlights);
  const ownedFlightIdsRef = useRef<Set<number>>(new Set());
  for (const flight of flights) {
    ownedFlightIdsRef.current.add(flight.id);
  }
  const [arrivingKeys, setArrivingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const arriveTimersRef = useRef<Map<string, number>>(new Map());
  const prevItemKeysRef = useRef<Set<string> | null>(null);

  useLayoutEffect(() => {
    const unregister = registerMinimizedDocDockConsumer();
    const sync = () => {
      const next = getMinimizedDocFlights();
      for (const flight of next) {
        ownedFlightIdsRef.current.add(flight.id);
      }
      setFlights(next);
    };
    sync();
    const unsubscribe = subscribeMinimizedDocFlights(sync);
    return () => {
      unsubscribe();
      const ownedIds = ownedFlightIdsRef.current;
      ownedFlightIdsRef.current = new Set();
      unregister(ownedIds);
    };
  }, []);

  const clearArrive = useCallback((key: string) => {
    const timer = arriveTimersRef.current.get(key);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      arriveTimersRef.current.delete(key);
    }
    setArrivingKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const triggerArrive = useCallback((key: string) => {
    if (prefersReducedMotion()) return;
    const prevTimer = arriveTimersRef.current.get(key);
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
    }
    setArrivingKeys((prev) => {
      if (prev.has(key)) {
        const next = new Set(prev);
        return next;
      }
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    const timer = window.setTimeout(() => {
      clearArrive(key);
    }, ARRIVE_FALLBACK_MS);
    arriveTimersRef.current.set(key, timer);
  }, [clearArrive]);

  // Trigger a one-shot arrival cue when a new item joins the dock without a pending minimize flight,
  // and ensure the new pill is scrolled into view inside the dock container.
  useLayoutEffect(() => {
    const currentKeys = new Set(items.map((item) => item.key));
    const prevKeys = prevItemKeysRef.current;
    prevItemKeysRef.current = currentKeys;
    if (prevKeys === null) return;
    for (const key of currentKeys) {
      if (!prevKeys.has(key)) {
        const hasMinimizeFlight = flights.some((f) => f.key === key && f.direction === 'minimize');
        if (!hasMinimizeFlight) {
          revealAndCaptureMinimizedDocDockItemRect(key);
          triggerArrive(key);
        }
      }
    }
    for (const key of [...arriveTimersRef.current.keys()]) {
      if (!currentKeys.has(key)) {
        clearArrive(key);
      }
    }
  }, [items, flights, triggerArrive, clearArrive]);

  useEffect(() => () => {
    for (const timer of arriveTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    arriveTimersRef.current.clear();
  }, []);

  if (items.length === 0 && flights.length === 0) return null;

  return (
    <>
      {items.length > 0 && (
        <div
          class="minimized-doc-dock"
          data-testid="minimized-doc-dock"
          role="region"
          aria-label={t('docDock.aria_label')}
          style={zIndex !== undefined ? { zIndex } : undefined}
        >
          {items.map((item) => {
            const tooltip = item.fullLabel || item.title;
            const arriving = arrivingKeys.has(item.key);
            return (
              <div
                key={item.key}
                class={`minimized-doc-dock-item is-${item.kind}${arriving ? ' is-arriving' : ''}`}
                data-testid={`minimized-doc-dock-item-${item.key}`}
                data-arrive-ms={arriving ? String(ARRIVE_HIGHLIGHT_MS) : undefined}
                onAnimationEnd={arriving ? (e) => {
                  if (e.target === e.currentTarget) {
                    clearArrive(item.key);
                  }
                } : undefined}
              >
                <button
                  type="button"
                  class="minimized-doc-dock-restore"
                  data-testid={`minimized-doc-dock-restore-${item.key}`}
                  title={tooltip}
                  aria-label={t('docDock.restore_doc', { title: item.title })}
                  onClick={item.onRestore}
                >
                  <span class="minimized-doc-dock-icon" aria-hidden="true">
                    {item.kind === 'cloud_doc' ? <CloudDocsGlyphIcon size={13} /> : <FilePreviewDockIcon />}
                  </span>
                  <span class="minimized-doc-dock-label">{item.title}</span>
                  <RestoreCueIcon />
                </button>
                <button
                  type="button"
                  class="minimized-doc-dock-close"
                  data-testid={`minimized-doc-dock-close-${item.key}`}
                  title={t('docDock.close_doc', { title: item.title })}
                  aria-label={t('docDock.close_doc', { title: item.title })}
                  onClick={(e) => {
                    e.stopPropagation();
                    clearArrive(item.key);
                    item.onClose();
                  }}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}
      {flights.map((flight) => (
        <MinimizedDocFlightGhost
          key={`${flight.key}:${flight.id}`}
          flight={flight}
          zIndex={zIndex}
          onArrive={triggerArrive}
        />
      ))}
    </>
  );
}
