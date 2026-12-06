import { useEffect, useRef } from 'preact/hooks';
import { isMobileDevice } from './mobile-device.js';

export const PINCH_TASK_MODE_HINT_USED_KEY = 'imcodes_pinch_task_mode_hint_used_v1';
export const PINCH_MIN_START_DISTANCE_PX = 30;
export const PINCH_TRIGGER_MAX_RATIO = 0.74;
export const PINCH_TRIGGER_MIN_DELTA_PX = 36;
export const PINCH_MAX_CENTER_DRIFT_BASE_PX = 120;

const EXCLUDED_PINCH_SELECTORS = [
  '[data-pinch-zoom-surface]',
  '.fb-lightbox',
  '.image-lightbox-overlay',
  '.remote-desktop-panel',
  '.remote-desktop-surface',
  '.xterm',
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '.ask-dialog-overlay',
  '.global-task-brief-hud-backdrop',
  '.global-task-brief-modal',
].join(', ');

export interface PinchTargetEligibilityOptions {
  inTaskMode: boolean;
}

function isElementLike(value: EventTarget | null | undefined): value is Element {
  return Boolean(value && typeof (value as Element).closest === 'function');
}

/**
 * Determine whether a touch target is eligible to trigger the Task Mode pinch gesture.
 * Excludes image lightboxes, remote desktop canvases, terminals, editable controls,
 * and nested modals so their own gestures and scrolling remain intact.
 */
export function isPinchTaskModeEligibleTarget(
  target: EventTarget | null,
  _options: PinchTargetEligibilityOptions = { inTaskMode: false },
): boolean {
  if (!isElementLike(target)) return false;
  if (target.closest(EXCLUDED_PINCH_SELECTORS)) return false;
  return true;
}

/**
 * Evaluate whether two-finger finger separation shrunk cleanly enough to trigger pinch-in toggle.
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

export interface UseTaskModePinchGestureOptions {
  enabled: boolean;
  showTaskMode: boolean;
  onToggleTaskMode: () => void;
  onPinchUsed?: () => void;
}

/**
 * Listen for a two-finger pinch-in gesture on `document` and toggle Task Mode once per gesture.
 * Never calls `preventDefault()` on single-finger touches so native vertical/horizontal scrolling is unaffected.
 */
export function useTaskModePinchGesture({
  enabled,
  showTaskMode,
  onToggleTaskMode,
  onPinchUsed,
}: UseTaskModePinchGestureOptions): void {
  const enabledRef = useRef(enabled);
  const showTaskModeRef = useRef(showTaskMode);
  const onToggleRef = useRef(onToggleTaskMode);
  const onPinchUsedRef = useRef(onPinchUsed);

  enabledRef.current = enabled;
  showTaskModeRef.current = showTaskMode;
  onToggleRef.current = onToggleTaskMode;
  onPinchUsedRef.current = onPinchUsed;

  const gestureRef = useRef<{
    active: boolean;
    startDistance: number;
    startCenterX: number;
    startCenterY: number;
    triggered: boolean;
  } | null>(null);

  useEffect(() => {
    if (!enabled) {
      gestureRef.current = null;
    }
  }, [enabled]);

  useEffect(() => {
    if (typeof document === 'undefined') return;

    const handleTouchStart = (e: TouchEvent) => {
      if (!enabledRef.current) {
        gestureRef.current = null;
        return;
      }
      if (e.touches.length !== 2) {
        if (e.touches.length > 2) {
          gestureRef.current = null;
        }
        return;
      }
      if (gestureRef.current?.triggered) {
        return;
      }
      const first = e.touches[0];
      const second = e.touches[1];
      const inTaskMode = showTaskModeRef.current;
      if (
        !isPinchTaskModeEligibleTarget(e.target, { inTaskMode })
        || !isPinchTaskModeEligibleTarget(first?.target ?? null, { inTaskMode })
        || !isPinchTaskModeEligibleTarget(second?.target ?? null, { inTaskMode })
      ) {
        gestureRef.current = null;
        return;
      }
      const { distance, centerX, centerY } = measureTwoTouchGeometry(first, second);
      if (distance < PINCH_MIN_START_DISTANCE_PX) {
        gestureRef.current = null;
        return;
      }
      gestureRef.current = {
        active: true,
        startDistance: distance,
        startCenterX: centerX,
        startCenterY: centerY,
        triggered: false,
      };
    };

    const handleTouchMove = (e: TouchEvent) => {
      const gesture = gestureRef.current;
      if (!enabledRef.current || !gesture || !gesture.active || gesture.triggered) return;
      if (e.touches.length !== 2) return;

      const first = e.touches[0];
      const second = e.touches[1];
      const { distance, centerX, centerY } = measureTwoTouchGeometry(first, second);
      const centerDriftPx = Math.hypot(centerX - gesture.startCenterX, centerY - gesture.startCenterY);

      if (distance < gesture.startDistance * 0.9 && e.cancelable) {
        e.preventDefault();
      }
      if (evaluatePinchInTrigger(gesture.startDistance, distance, centerDriftPx)) {
        gesture.triggered = true;
        gesture.active = false;
        if (e.cancelable) {
          e.preventDefault();
        }
        onToggleRef.current();
        onPinchUsedRef.current?.();
      }
    };

    const handleTouchEnd = (e: TouchEvent) => {
      if (e.touches.length === 0) {
        gestureRef.current = null;
        return;
      }
      if (e.touches.length < 2 && gestureRef.current) {
        gestureRef.current.active = false;
      }
    };

    document.addEventListener('touchstart', handleTouchStart, { passive: true });
    document.addEventListener('touchmove', handleTouchMove, { passive: false });
    document.addEventListener('touchend', handleTouchEnd, { passive: true });
    document.addEventListener('touchcancel', handleTouchEnd, { passive: true });

    return () => {
      document.removeEventListener('touchstart', handleTouchStart);
      document.removeEventListener('touchmove', handleTouchMove);
      document.removeEventListener('touchend', handleTouchEnd);
      document.removeEventListener('touchcancel', handleTouchEnd);
    };
  }, []);
}
