import { useEffect, useRef } from 'preact/hooks';
import { hasDomBlockingOverlay, hasVisibleDomMatch } from './keyboard-shortcuts.js';
import { isMobileDevice } from './mobile-device.js';
import {
  PRIMARY_SURFACES,
  resolvePrimarySurfacePinchTarget,
  type PrimarySurface,
} from './primary-surface-navigation.js';
import { triggerHaptic } from './util/haptics.js';

export const PINCH_TASK_MODE_HINT_USED_KEY = 'imcodes_pinch_task_mode_hint_used_v1';
export const PINCH_MIN_START_DISTANCE_PX = 30;
export const PINCH_TRIGGER_MAX_RATIO = 0.56;
export const PINCH_TRIGGER_MIN_DELTA_PX = 84;
export const PINCH_DISARM_MIN_RATIO = 0.64;
export const PINCH_DISARM_MAX_DELTA_PX = 64;
export const PINCH_MAX_CENTER_DRIFT_BASE_PX = 120;
export const PINCH_PROGRESS_NOISE_DEADZONE_PX = 12;

export interface PinchGestureProgress {
  active: boolean;
  progress: number;
  armed: boolean;
  centerXPercent: number;
  centerYPercent: number;
  triggered: boolean;
}

const EXCLUDED_PINCH_CORE_SELECTORS = [
  '[data-pinch-zoom-surface]',
  '[data-shortcut-recording="true"]',
  '[aria-modal="true"]',
  '[role="dialog"]:not([aria-modal="false"]):not(.feature-announcement)',
  '[role="alertdialog"]',
  '.modal-overlay',
  '.dialog-backdrop',
  '.dialog-overlay',
  '.fb-lightbox',
  '.image-lightbox-overlay',
  '.remote-desktop-panel',
  '.remote-desktop-surface',
  '.remote-desktop-canvas',
  '[data-remote-desktop-surface="true"]',
  'input',
  'textarea:not(.xterm-helper-textarea)',
  'select',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[contenteditable="plaintext-only"]',
  '.cm-editor',
  '.fb-editor-cm',
  '.ask-dialog-overlay',
  '.global-task-modal-backdrop',
  '.global-task-composer-dialog',
  '.global-task-brief-hud-backdrop',
  '.global-task-brief-modal',
  '.work-report-drawer-backdrop.is-open',
  '.work-plan-modal-backdrop.is-open',
].join(', ');

const EXCLUDED_TERMINAL_SELECTORS = '.xterm, .xterm-helper-textarea';

const PINCH_BLOCKING_DOM_SELECTOR = [
  '.global-task-modal-backdrop',
  '.global-task-composer-dialog',
  '.global-task-brief-hud-backdrop',
  '.global-task-brief-modal',
  '.work-report-drawer-backdrop.is-open',
  '.work-plan-modal-backdrop.is-open',
  '.ask-dialog-overlay',
  '.fb-lightbox',
  '.image-lightbox-overlay',
].join(', ');

export interface PinchTargetEligibilityOptions {
  inTaskMode: boolean;
  allowTerminal?: boolean;
}

export function resolveTouchElement(value: EventTarget | null | undefined): Element | null {
  if (!value) return null;
  if (typeof (value as Element).closest === 'function') return value as Element;
  if (typeof (value as Node).parentElement === 'object') {
    return (value as Node).parentElement;
  }
  return null;
}

function getTargetDocument(target: EventTarget | null | undefined): Document | undefined {
  if (target && typeof (target as Node).ownerDocument === 'object' && (target as Node).ownerDocument) {
    return (target as Node).ownerDocument ?? undefined;
  }
  return typeof document !== 'undefined' ? document : undefined;
}

/**
 * Returns true when any blocking modal/dialog/lightbox/backdrop is mounted in the document,
 * including Task Mode's internal add-task and quick-reply composer modals.
 */
export function hasPinchBlockingOverlay(
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): boolean {
  if (!doc) return false;
  if (hasDomBlockingOverlay(doc)) return true;
  return hasVisibleDomMatch(doc, PINCH_BLOCKING_DOM_SELECTOR);
}

/**
 * Determine whether a touch target is eligible to trigger the Task Mode pinch gesture.
 * Excludes image lightboxes, remote desktop canvases, terminals, editable controls,
 * and blocking dialogs/backdrops (both ancestor elements and open document-level modals).
 */
export function isPinchTaskModeEligibleTarget(
  target: EventTarget | null,
  options: PinchTargetEligibilityOptions = { inTaskMode: false },
): boolean {
  const el = resolveTouchElement(target);
  if (!el) return false;
  if (el.closest(EXCLUDED_PINCH_CORE_SELECTORS)) return false;
  if (!options.allowTerminal && el.closest(EXCLUDED_TERMINAL_SELECTORS)) return false;
  const doc = getTargetDocument(el);
  if (hasPinchBlockingOverlay(doc)) return false;
  return true;
}

/**
 * Evaluate whether two-finger separation shrunk cleanly enough to trigger pinch-in toggle.
 */
export function evaluatePinchInTrigger(
  startDistance: number,
  currentDistance: number,
  centerDriftPx = 0,
): boolean {
  if (!Number.isFinite(startDistance) || !Number.isFinite(currentDistance)) return false;
  if (startDistance < PINCH_MIN_START_DISTANCE_PX || currentDistance < 0) return false;
  const inwardDelta = startDistance - currentDistance;
  if (inwardDelta < PINCH_TRIGGER_MIN_DELTA_PX) return false;
  if (currentDistance / startDistance > PINCH_TRIGGER_MAX_RATIO) return false;
  const maxAllowedDrift = Math.max(PINCH_MAX_CENTER_DRIFT_BASE_PX, inwardDelta * 2);
  if (Number.isFinite(centerDriftPx) && centerDriftPx > maxAllowedDrift) return false;
  return true;
}

/**
 * Compute normalized [0, 1] inward pinch progress between deadzone and trigger threshold.
 */
export function computePinchInProgress(
  startDistance: number,
  currentDistance: number,
): number {
  if (!Number.isFinite(startDistance) || !Number.isFinite(currentDistance)) return 0;
  if (startDistance < PINCH_MIN_START_DISTANCE_PX || currentDistance < 0) return 0;
  const inwardDelta = startDistance - currentDistance;
  if (inwardDelta <= PINCH_PROGRESS_NOISE_DEADZONE_PX) return 0;
  const triggerDistance = Math.max(
    0,
    Math.min(startDistance * PINCH_TRIGGER_MAX_RATIO, startDistance - PINCH_TRIGGER_MIN_DELTA_PX),
  );
  const triggerDelta = startDistance - triggerDistance;
  if (triggerDelta <= PINCH_PROGRESS_NOISE_DEADZONE_PX) {
    return inwardDelta >= triggerDelta ? 1 : 0;
  }
  const normalized = (inwardDelta - PINCH_PROGRESS_NOISE_DEADZONE_PX)
    / (triggerDelta - PINCH_PROGRESS_NOISE_DEADZONE_PX);
  return Math.min(1, Math.max(0, normalized));
}

function normalizePinchOriginPercent(centerX: number, centerY: number): {
  centerXPercent: number;
  centerYPercent: number;
} {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 0;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 0;
  const centerXPercent = Number.isFinite(vw) && vw > 0 && Number.isFinite(centerX)
    ? Math.min(100, Math.max(0, (centerX / vw) * 100))
    : 50;
  const centerYPercent = Number.isFinite(vh) && vh > 0 && Number.isFinite(centerY)
    ? Math.min(100, Math.max(0, (centerY / vh) * 100))
    : 50;
  return { centerXPercent, centerYPercent };
}

export function readPinchTaskModeHintUsed(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(PINCH_TASK_MODE_HINT_USED_KEY) === '1';
  } catch {
    return false;
  }
}

export function markPinchTaskModeHintUsed(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PINCH_TASK_MODE_HINT_USED_KEY, '1');
    }
  } catch {
    // Ignore storage quota/private-browsing errors
  }
}

export function isPinchTouchSupported(): boolean {
  if (typeof window === 'undefined') return false;
  if (isMobileDevice()) return true;
  if ('ontouchstart' in window) return true;
  if (typeof navigator !== 'undefined' && (navigator.maxTouchPoints ?? 0) > 0) return true;
  if (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) return true;
  return false;
}

interface TouchPointLike {
  identifier?: number;
  clientX: number;
  clientY: number;
  target: EventTarget | null;
}

function measureTwoTouchGeometry(a: TouchPointLike, b: TouchPointLike): {
  distance: number;
  centerX: number;
  centerY: number;
} {
  return {
    distance: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY),
    centerX: (a.clientX + b.clientX) / 2,
    centerY: (a.clientY + b.clientY) / 2,
  };
}

function isTargetEventTarget(value: unknown): value is EventTarget {
  return Boolean(
    value
    && typeof (value as EventTarget).addEventListener === 'function'
    && typeof (value as EventTarget).removeEventListener === 'function',
  );
}

export function collectTouchTargets(e: TouchEvent): EventTarget[] {
  const targets = new Set<EventTarget>();
  if (isTargetEventTarget(e.target)) targets.add(e.target);
  for (let i = 0; i < e.touches.length; i += 1) {
    const touchTarget = e.touches[i]?.target;
    if (isTargetEventTarget(touchTarget)) targets.add(touchTarget);
  }
  return Array.from(targets);
}

export interface UseTaskModePinchGestureOptions {
  enabled: boolean;
  showTaskMode?: boolean;
  activeSurface?: PrimarySurface;
  onToggleTaskMode?: () => void;
  onSwitchSurface?: (target: PrimarySurface) => void;
  onPinchUsed?: () => void;
  onPinchProgress?: (state: PinchGestureProgress | null) => void;
}

/**
 * Listen for a two-finger pinch-in gesture on `document` and toggle Task Mode once per gesture
 * (or return to Workspace when currently inside Work Reports).
 * Direct `touchend`/`touchcancel` listeners are bound to active touch targets so unmounting the
 * gesture surface mid-pinch (e.g. closing `.global-task-mode-overlay` or `.work-reports-overlay`)
 * still releases the latch, and fresh touchstarts with zero prior fingers reset any stale latch safely.
 * Never calls `preventDefault()` on single-finger touches so native vertical/horizontal scrolling is unaffected.
 */
export function useTaskModePinchGesture({
  enabled,
  showTaskMode = false,
  activeSurface,
  onToggleTaskMode,
  onSwitchSurface,
  onPinchUsed,
  onPinchProgress,
}: UseTaskModePinchGestureOptions): void {
  const enabledRef = useRef(enabled);
  const showTaskModeRef = useRef(showTaskMode);
  const activeSurfaceRef = useRef<PrimarySurface | undefined>(activeSurface);
  const onToggleRef = useRef(onToggleTaskMode);
  const onSwitchSurfaceRef = useRef(onSwitchSurface);
  const onPinchUsedRef = useRef(onPinchUsed);
  const onPinchProgressRef = useRef(onPinchProgress);
  const hasActiveProgressRef = useRef(false);

  enabledRef.current = enabled;
  showTaskModeRef.current = showTaskMode;
  activeSurfaceRef.current = activeSurface;
  onToggleRef.current = onToggleTaskMode;
  onSwitchSurfaceRef.current = onSwitchSurface;
  onPinchUsedRef.current = onPinchUsed;
  onPinchProgressRef.current = onPinchProgress;

  const gestureRef = useRef<{
    active: boolean;
    startDistance: number;
    startCenterX: number;
    startCenterY: number;
    lastCenterXPercent: number;
    lastCenterYPercent: number;
    armed: boolean;
    triggered: boolean;
  } | null>(null);

  useEffect(() => {
    if (!enabled) {
      gestureRef.current = null;
      if (hasActiveProgressRef.current) {
        hasActiveProgressRef.current = false;
        onPinchProgressRef.current?.(null);
      }
    }
  }, [enabled]);

  useEffect(() => {
    if (typeof document === 'undefined') return;

    const trackedTargets = new Set<EventTarget>();

    const clearProgress = () => {
      if (!hasActiveProgressRef.current) return;
      hasActiveProgressRef.current = false;
      onPinchProgressRef.current?.(null);
    };

    const emitProgress = (state: PinchGestureProgress) => {
      hasActiveProgressRef.current = true;
      onPinchProgressRef.current?.(state);
    };

    const commitArmedPinch = (gesture: NonNullable<typeof gestureRef.current>) => {
      gesture.triggered = true;
      gesture.active = false;
      gesture.armed = false;
      hasActiveProgressRef.current = false;
      triggerHaptic('success', 18);
      onPinchProgressRef.current?.({
        active: false,
        progress: 1,
        armed: true,
        centerXPercent: gesture.lastCenterXPercent,
        centerYPercent: gesture.lastCenterYPercent,
        triggered: true,
      });
      const currentSurface: PrimarySurface = activeSurfaceRef.current
        ?? (showTaskModeRef.current ? PRIMARY_SURFACES.TASK_MODE : PRIMARY_SURFACES.WORKSPACE);
      if (onSwitchSurfaceRef.current) {
        onSwitchSurfaceRef.current(resolvePrimarySurfacePinchTarget(currentSurface));
      } else {
        onToggleRef.current?.();
      }
      onPinchUsedRef.current?.();
    };

    const clearTrackedTargets = () => {
      for (const target of trackedTargets) {
        target.removeEventListener('touchend', handleTouchEnd as EventListener);
        target.removeEventListener('touchcancel', handleTouchCancel as EventListener);
      }
      trackedTargets.clear();
    };

    const trackTargetReleases = (e: TouchEvent) => {
      for (const target of collectTouchTargets(e)) {
        if (trackedTargets.has(target)) continue;
        trackedTargets.add(target);
        target.addEventListener('touchend', handleTouchEnd as EventListener, { passive: true });
        target.addEventListener('touchcancel', handleTouchCancel as EventListener, { passive: true });
      }
    };

    const handleTouchCancel = (e: TouchEvent) => {
      if (e.touches.length === 0) {
        gestureRef.current = null;
        clearTrackedTargets();
        clearProgress();
        return;
      }
      if (e.touches.length < 2 && gestureRef.current) {
        gestureRef.current.active = false;
        gestureRef.current.armed = false;
        clearProgress();
      }
    };

    const handleTouchEnd = (e: TouchEvent) => {
      const gesture = gestureRef.current;
      if (e.touches.length < 2 && gesture && gesture.active && gesture.armed && !gesture.triggered) {
        if (enabledRef.current && !hasPinchBlockingOverlay(document)) {
          commitArmedPinch(gesture);
        } else {
          gesture.active = false;
          gesture.armed = false;
          clearProgress();
        }
      } else if (e.touches.length < 2 && gesture) {
        gesture.active = false;
        gesture.armed = false;
        clearProgress();
      }
      if (e.touches.length === 0) {
        gestureRef.current = null;
        clearTrackedTargets();
        clearProgress();
      }
    };

    const handleTouchStart = (e: TouchEvent) => {
      // A touchstart starting from zero prior contacts always begins a brand-new touch sequence,
      // even if an earlier unmounted element swallowed its final touchend.
      const hadZeroPriorTouches = e.touches.length === 1
        || (e.changedTouches && e.changedTouches.length >= e.touches.length);
      if (hadZeroPriorTouches) {
        gestureRef.current = null;
        clearTrackedTargets();
        clearProgress();
      }

      if (!enabledRef.current || hasPinchBlockingOverlay(document)) {
        gestureRef.current = null;
        clearTrackedTargets();
        clearProgress();
        return;
      }
      if (e.touches.length !== 2) {
        if (e.touches.length > 2) {
          gestureRef.current = null;
          clearTrackedTargets();
          clearProgress();
        }
        return;
      }
      if (gestureRef.current?.triggered) {
        trackTargetReleases(e);
        return;
      }
      const first = e.touches[0];
      const second = e.touches[1];
      const currentSurface: PrimarySurface = activeSurfaceRef.current
        ?? (showTaskModeRef.current ? PRIMARY_SURFACES.TASK_MODE : PRIMARY_SURFACES.WORKSPACE);
      const inTaskMode = currentSurface !== PRIMARY_SURFACES.WORKSPACE;
      if (
        !isPinchTaskModeEligibleTarget(e.target, { inTaskMode })
        || !isPinchTaskModeEligibleTarget(first?.target ?? null, { inTaskMode })
        || !isPinchTaskModeEligibleTarget(second?.target ?? null, { inTaskMode })
      ) {
        gestureRef.current = null;
        clearTrackedTargets();
        clearProgress();
        return;
      }
      const { distance, centerX, centerY } = measureTwoTouchGeometry(first, second);
      if (distance < PINCH_MIN_START_DISTANCE_PX) {
        gestureRef.current = null;
        clearTrackedTargets();
        clearProgress();
        return;
      }
      const { centerXPercent, centerYPercent } = normalizePinchOriginPercent(centerX, centerY);
      trackTargetReleases(e);
      gestureRef.current = {
        active: true,
        startDistance: distance,
        startCenterX: centerX,
        startCenterY: centerY,
        lastCenterXPercent: centerXPercent,
        lastCenterYPercent: centerYPercent,
        armed: false,
        triggered: false,
      };
    };

    const handleTouchMove = (e: TouchEvent) => {
      const gesture = gestureRef.current;
      if (!enabledRef.current || !gesture || !gesture.active || gesture.triggered) return;
      if (hasPinchBlockingOverlay(document)) {
        gestureRef.current = null;
        clearTrackedTargets();
        clearProgress();
        return;
      }
      if (e.touches.length !== 2) return;

      const first = e.touches[0];
      const second = e.touches[1];
      const { distance, centerX, centerY } = measureTwoTouchGeometry(first, second);
      const centerDriftPx = Math.hypot(centerX - gesture.startCenterX, centerY - gesture.startCenterY);
      const { centerXPercent, centerYPercent } = normalizePinchOriginPercent(centerX, centerY);
      gesture.lastCenterXPercent = centerXPercent;
      gesture.lastCenterYPercent = centerYPercent;

      const inwardDelta = gesture.startDistance - distance;
      if ((inwardDelta > PINCH_PROGRESS_NOISE_DEADZONE_PX || gesture.armed) && e.cancelable) {
        e.preventDefault();
      }

      const crossedTrigger = evaluatePinchInTrigger(gesture.startDistance, distance, centerDriftPx);
      if (!gesture.armed && crossedTrigger) {
        gesture.armed = true;
        triggerHaptic('medium', 20);
      } else if (
        gesture.armed
        && (distance > gesture.startDistance * PINCH_DISARM_MIN_RATIO || inwardDelta < PINCH_DISARM_MAX_DELTA_PX)
      ) {
        gesture.armed = false;
        triggerHaptic('light', 10);
      }

      const progress = gesture.armed ? 1 : computePinchInProgress(gesture.startDistance, distance);
      if (progress > 0 || gesture.armed) {
        emitProgress({
          active: true,
          progress,
          armed: gesture.armed,
          centerXPercent,
          centerYPercent,
          triggered: false,
        });
      } else {
        clearProgress();
      }
    };

    document.addEventListener('touchstart', handleTouchStart, { passive: true });
    document.addEventListener('touchmove', handleTouchMove, { passive: false });
    document.addEventListener('touchend', handleTouchEnd, { passive: true });
    document.addEventListener('touchcancel', handleTouchCancel, { passive: true });

    return () => {
      gestureRef.current = null;
      clearTrackedTargets();
      clearProgress();
      document.removeEventListener('touchstart', handleTouchStart);
      document.removeEventListener('touchmove', handleTouchMove);
      document.removeEventListener('touchend', handleTouchEnd);
      document.removeEventListener('touchcancel', handleTouchCancel);
    };
  }, []);
}
