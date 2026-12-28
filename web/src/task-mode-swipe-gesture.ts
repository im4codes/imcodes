import { useEffect, useRef } from 'preact/hooks';
import { isMobileNavigationGestureActive, isSwipeBackEdgeTouch } from './mobile-navigation-gestures.js';
import {
  PRIMARY_SURFACES,
  resolvePrimarySurfaceOverlaySelector,
  resolvePrimarySurfaceSwipeDirection,
  resolvePrimarySurfaceSwipeTarget,
  type PrimarySurface,
  type PrimarySurfaceSwipeDirection,
} from './primary-surface-navigation.js';
import {
  collectTouchTargets,
  hasPinchBlockingOverlay,
  isPinchTaskModeEligibleTarget,
  resolveTouchElement,
} from './task-mode-pinch-gesture.js';
import { triggerHaptic } from './util/haptics.js';

export const SWIPE_LEFT_EDGE_ZONE_PX = 44;
export const SWIPE_RIGHT_EDGE_ZONE_PX = 44;
export const SWIPE_RIGHT_EXIT_EDGE_ZONE_PX = SWIPE_RIGHT_EDGE_ZONE_PX;
export const SWIPE_LOCK_DEADZONE_PX = 8;
export const SWIPE_HORIZONTAL_INTENT_RATIO = 1.2;
export const SWIPE_EARLY_PREVENT_DRIFT_PX = 4;
export const SWIPE_DISARM_RATIO = 0.72;
export const SWIPE_MIN_TRIGGER_DISTANCE_PX = 84;
export const SWIPE_MAX_TRIGGER_DISTANCE_PX = 140;
export const SWIPE_VIEWPORT_DISTANCE_RATIO = 0.28;

export interface SwipeGestureProgress {
  active: boolean;
  direction: PrimarySurfaceSwipeDirection;
  swipeSign?: 1 | -1;
  fromSurface?: PrimarySurface;
  targetSurface?: PrimarySurface;
  progress: number;
  armed: boolean;
  triggered: boolean;
}

/**
 * Compute bounded horizontal drag distance required to arm a Task Mode swipe toggle.
 */
export function computeSwipeTriggerDistance(viewportWidth?: number): number {
  const width = viewportWidth === undefined
    ? (typeof window !== 'undefined' ? window.innerWidth : 390)
    : viewportWidth;
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) {
    return SWIPE_MIN_TRIGGER_DISTANCE_PX;
  }
  return Math.min(
    SWIPE_MAX_TRIGGER_DISTANCE_PX,
    Math.max(SWIPE_MIN_TRIGGER_DISTANCE_PX, width * SWIPE_VIEWPORT_DISTANCE_RATIO),
  );
}

/**
 * Return true when an ancestor between `target` and `boundary` (exclusive) can scroll horizontally.
 */
export function hasHorizontallyScrollableAncestor(
  target: EventTarget | null,
  boundary: Element | null = null,
): boolean {
  let current = resolveTouchElement(target);
  while (current && current !== boundary) {
    const style = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(current)
      : null;
    const overflowX = style?.overflowX;
    if (
      (overflowX === 'auto' || overflowX === 'scroll')
      && current.clientWidth > 0
      && current.scrollWidth > current.clientWidth + 1
    ) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

interface TouchPointLike {
  identifier?: number;
  clientX: number;
  clientY: number;
  target?: EventTarget | null;
}

function findTrackedTouch(
  touches: TouchList,
  identifier: number | undefined,
): TouchPointLike | null {
  if (touches.length === 0) return null;
  if (typeof identifier === 'number') {
    for (let i = 0; i < touches.length; i += 1) {
      const candidate = touches[i];
      if (candidate && candidate.identifier === identifier) return candidate;
    }
  }
  return touches[0] ?? null;
}

function resolveSwipeViewportWidth(doc?: Document, explicitWidth?: number): number {
  if (typeof explicitWidth === 'number' && Number.isFinite(explicitWidth) && explicitWidth > 0) {
    return explicitWidth;
  }
  const winWidth = doc?.defaultView?.innerWidth ?? (typeof window !== 'undefined' ? window.innerWidth : undefined);
  if (typeof winWidth === 'number' && Number.isFinite(winWidth) && winWidth > 0) {
    return winWidth;
  }
  return 390;
}

export interface TaskModeSwipeReservationOptions {
  enabled: boolean;
  inTaskMode: boolean;
  activeSurface?: PrimarySurface;
  document?: Document;
  viewportWidth?: number;
}

/**
 * Shared arbitration predicate determining whether a 1-finger touchstart sequence should be
 * reserved exclusively for the 3-surface circular swipe recognizer instead of
 * mobile workspace tab/server navigation or in-card cancel gestures.
 */
export function canReserveTaskModeSwipeStart(
  target: EventTarget | null | undefined,
  touches: ArrayLike<TouchPointLike>,
  options: TaskModeSwipeReservationOptions,
): boolean {
  if (!options.enabled || touches.length !== 1) return false;
  const doc = options.document ?? (typeof document !== 'undefined' ? document : undefined);
  if (hasPinchBlockingOverlay(doc) || isMobileNavigationGestureActive(doc)) return false;

  const touch = touches[0];
  if (!touch) return false;
  const touchTarget = touch.target ?? target ?? null;

  const viewportWidth = resolveSwipeViewportWidth(doc, options.viewportWidth);
  const currentSurface: PrimarySurface = options.activeSurface
    ?? (options.inTaskMode ? PRIMARY_SURFACES.TASK_MODE : PRIMARY_SURFACES.WORKSPACE);

  if (currentSurface === PRIMARY_SURFACES.WORKSPACE) {
    const inLeftEdge = Number.isFinite(touch.clientX)
      && touch.clientX >= 0
      && touch.clientX <= SWIPE_LEFT_EDGE_ZONE_PX;
    const inRightEdge = Number.isFinite(touch.clientX)
      && touch.clientX <= viewportWidth
      && touch.clientX >= Math.max(0, viewportWidth - SWIPE_RIGHT_EDGE_ZONE_PX);
    if (!inLeftEdge && !inRightEdge) {
      return false;
    }
    if (
      !isPinchTaskModeEligibleTarget(target ?? null, { inTaskMode: false, allowTerminal: true })
      || !isPinchTaskModeEligibleTarget(touchTarget, { inTaskMode: false, allowTerminal: true })
    ) {
      return false;
    }
    if (isSwipeBackEdgeTouch(touchTarget, touch.clientX) || isSwipeBackEdgeTouch(target, touch.clientX)) {
      return false;
    }
    return true;
  }

  if (
    !isPinchTaskModeEligibleTarget(target ?? null, { inTaskMode: true })
    || !isPinchTaskModeEligibleTarget(touchTarget, { inTaskMode: true })
  ) {
    return false;
  }

  const overlaySelector = resolvePrimarySurfaceOverlaySelector(currentSurface);
  const el = resolveTouchElement(touchTarget) ?? resolveTouchElement(target);
  const overlayEl = overlaySelector ? (el?.closest(overlaySelector) ?? null) : null;
  if (!overlayEl) return false;
  if (hasHorizontallyScrollableAncestor(touchTarget, overlayEl)) return false;

  const inLeftExitEdge = Number.isFinite(touch.clientX)
    && touch.clientX >= 0
    && touch.clientX <= SWIPE_LEFT_EDGE_ZONE_PX;
  const inRightExitEdge = Number.isFinite(touch.clientX)
    && touch.clientX <= viewportWidth
    && touch.clientX >= Math.max(0, viewportWidth - SWIPE_RIGHT_EXIT_EDGE_ZONE_PX);
  const onSwipeableCard = Boolean(
    resolveTouchElement(touchTarget)?.closest('[data-task-card-swipeable="true"]')
    ?? resolveTouchElement(target)?.closest('[data-task-card-swipeable="true"]'),
  );
  if (onSwipeableCard && !inLeftExitEdge && !inRightExitEdge) return false;
  return true;
}

export interface UseTaskModeSwipeGestureOptions {
  enabled: boolean;
  showTaskMode?: boolean;
  activeSurface?: PrimarySurface;
  onToggleTaskMode?: () => void;
  onSwitchSurface?: (target: PrimarySurface) => void;
  onSwipeProgress?: (state: SwipeGestureProgress | null) => void;
}

/**
 * Listen for single-finger 3-surface circular swipe gestures on `document`:
 * - From `workspace`: left edge swipe right (1) -> `task_mode`, right edge swipe left (-1) -> `work_reports`.
 * - From `task_mode`: swipe left (-1) -> `workspace`, swipe right (1) -> `work_reports`.
 * - From `work_reports`: swipe right (1) -> `workspace`, swipe left (-1) -> `task_mode`.
 * Vertical scrolling is never prevented (`preventDefault` is called only after horizontal intent locks).
 */
export function useTaskModeSwipeGesture({
  enabled,
  showTaskMode = false,
  activeSurface,
  onToggleTaskMode,
  onSwitchSurface,
  onSwipeProgress,
}: UseTaskModeSwipeGestureOptions): void {
  const enabledRef = useRef(enabled);
  const showTaskModeRef = useRef(showTaskMode);
  const activeSurfaceRef = useRef<PrimarySurface | undefined>(activeSurface);
  const onToggleRef = useRef(onToggleTaskMode);
  const onSwitchSurfaceRef = useRef(onSwitchSurface);
  const onSwipeProgressRef = useRef(onSwipeProgress);
  const hasActiveProgressRef = useRef(false);

  enabledRef.current = enabled;
  showTaskModeRef.current = showTaskMode;
  activeSurfaceRef.current = activeSurface;
  onToggleRef.current = onToggleTaskMode;
  onSwitchSurfaceRef.current = onSwitchSurface;
  onSwipeProgressRef.current = onSwipeProgress;

  const gestureRef = useRef<{
    identifier: number | undefined;
    fromSurface: PrimarySurface;
    threeSurfaceMode: boolean;
    direction: PrimarySurfaceSwipeDirection;
    swipeSign: 1 | -1 | null;
    startX: number;
    startY: number;
    triggerDistance: number;
    locked: boolean;
    canceled: boolean;
    armed: boolean;
    triggered: boolean;
  } | null>(null);

  useEffect(() => {
    if (!enabled) {
      gestureRef.current = null;
      if (hasActiveProgressRef.current) {
        hasActiveProgressRef.current = false;
        onSwipeProgressRef.current?.(null);
      }
    }
  }, [enabled]);

  useEffect(() => {
    if (typeof document === 'undefined') return;

    const trackedTargets = new Set<EventTarget>();

    const clearProgress = () => {
      if (!hasActiveProgressRef.current) return;
      hasActiveProgressRef.current = false;
      onSwipeProgressRef.current?.(null);
    };

    const emitProgress = (state: SwipeGestureProgress) => {
      hasActiveProgressRef.current = true;
      onSwipeProgressRef.current?.(state);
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

    const resetSequence = () => {
      gestureRef.current = null;
      clearTrackedTargets();
      clearProgress();
    };

    const buildProgressPayload = (
      gesture: NonNullable<typeof gestureRef.current>,
      swipeSign: 1 | -1,
      fields: { active: boolean; progress: number; armed: boolean; triggered: boolean },
    ): SwipeGestureProgress => {
      if (gesture.threeSurfaceMode) {
        const targetSurface = resolvePrimarySurfaceSwipeTarget(gesture.fromSurface, swipeSign);
        const direction = resolvePrimarySurfaceSwipeDirection(gesture.fromSurface, targetSurface);
        return {
          ...fields,
          direction,
          swipeSign,
          fromSurface: gesture.fromSurface,
          targetSurface,
        };
      }
      return {
        ...fields,
        direction: gesture.direction,
        swipeSign,
      };
    };

    const commitArmedSwipe = (gesture: NonNullable<typeof gestureRef.current>) => {
      gesture.triggered = true;
      gesture.armed = false;
      hasActiveProgressRef.current = false;
      triggerHaptic('success', 18);
      const swipeSign: 1 | -1 = gesture.swipeSign ?? (gesture.direction === 'enter' ? 1 : -1);
      const payload = buildProgressPayload(gesture, swipeSign, {
        active: false,
        progress: 1,
        armed: true,
        triggered: true,
      });
      onSwipeProgressRef.current?.(payload);
      if (onSwitchSurfaceRef.current) {
        onSwitchSurfaceRef.current(resolvePrimarySurfaceSwipeTarget(gesture.fromSurface, swipeSign));
      } else {
        onToggleRef.current?.();
      }
    };

    const handleTouchCancel = (e: TouchEvent) => {
      if (e.touches.length === 0) {
        resetSequence();
        return;
      }
      if (e.touches.length !== 1) {
        resetSequence();
      }
    };

    const handleTouchEnd = (e: TouchEvent) => {
      const gesture = gestureRef.current;
      if (e.touches.length === 0) {
        if (
          gesture
          && gesture.locked
          && !gesture.canceled
          && !gesture.triggered
          && gesture.armed
          && enabledRef.current
          && !hasPinchBlockingOverlay(document)
        ) {
          commitArmedSwipe(gesture);
          gestureRef.current = null;
          clearTrackedTargets();
          return;
        }
        resetSequence();
      }
    };

    const handleTouchStart = (e: TouchEvent) => {
      const hadZeroPriorTouches = e.touches.length === 1
        || (e.changedTouches && e.changedTouches.length >= e.touches.length);
      if (hadZeroPriorTouches) {
        resetSequence();
      }

      const threeSurfaceMode = activeSurfaceRef.current !== undefined || onSwitchSurfaceRef.current !== undefined;
      const fromSurface: PrimarySurface = activeSurfaceRef.current
        ?? (showTaskModeRef.current ? PRIMARY_SURFACES.TASK_MODE : PRIMARY_SURFACES.WORKSPACE);
      if (
        !canReserveTaskModeSwipeStart(e.target, e.touches, {
          enabled: enabledRef.current,
          inTaskMode: fromSurface !== PRIMARY_SURFACES.WORKSPACE,
          activeSurface: fromSurface,
          document,
        })
      ) {
        if (!enabledRef.current || hasPinchBlockingOverlay(document) || e.touches.length !== 1) {
          resetSequence();
        }
        return;
      }

      const touch = e.touches[0];
      if (!touch) return;
      const inOverlay = fromSurface !== PRIMARY_SURFACES.WORKSPACE;
      const viewportWidth = resolveSwipeViewportWidth(document);
      let initialSwipeSign: 1 | -1 | null = null;
      if (!inOverlay) {
        const inLeftEdge = touch.clientX <= SWIPE_LEFT_EDGE_ZONE_PX;
        const inRightEdge = touch.clientX >= Math.max(0, viewportWidth - SWIPE_RIGHT_EDGE_ZONE_PX);
        initialSwipeSign = inLeftEdge && (!inRightEdge || touch.clientX <= viewportWidth / 2) ? 1 : -1;
      }

      trackTargetReleases(e);
      gestureRef.current = {
        identifier: touch.identifier,
        fromSurface,
        threeSurfaceMode,
        direction: inOverlay ? 'exit' : 'enter',
        swipeSign: initialSwipeSign,
        startX: touch.clientX,
        startY: touch.clientY,
        triggerDistance: computeSwipeTriggerDistance(viewportWidth),
        locked: false,
        canceled: false,
        armed: false,
        triggered: false,
      };
    };

    const handleTouchMove = (e: TouchEvent) => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.canceled || gesture.triggered) return;
      if (!enabledRef.current || hasPinchBlockingOverlay(document) || isMobileNavigationGestureActive(document) || e.touches.length !== 1) {
        resetSequence();
        return;
      }

      const touch = findTrackedTouch(e.touches, gesture.identifier);
      if (!touch) return;

      const dx = touch.clientX - gesture.startX;
      const dy = touch.clientY - gesture.startY;
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);

      if (!gesture.locked) {
        if (absDy >= SWIPE_LOCK_DEADZONE_PX && absDy * SWIPE_HORIZONTAL_INTENT_RATIO >= absDx) {
          gesture.canceled = true;
          clearProgress();
          return;
        }
        if (gesture.swipeSign !== null) {
          const signedDx = dx * gesture.swipeSign;
          if (signedDx < -SWIPE_LOCK_DEADZONE_PX) {
            gesture.canceled = true;
            clearProgress();
            return;
          }
          if (
            gesture.direction === 'enter'
            && signedDx >= SWIPE_EARLY_PREVENT_DRIFT_PX
            && signedDx > absDy
            && e.cancelable
          ) {
            e.preventDefault();
          }
          if (signedDx > SWIPE_LOCK_DEADZONE_PX && signedDx > absDy * SWIPE_HORIZONTAL_INTENT_RATIO) {
            gesture.locked = true;
          } else {
            return;
          }
        } else if (absDx > SWIPE_LOCK_DEADZONE_PX && absDx > absDy * SWIPE_HORIZONTAL_INTENT_RATIO) {
          gesture.swipeSign = dx >= 0 ? 1 : -1;
          gesture.locked = true;
        } else {
          return;
        }
      }

      if (e.cancelable) {
        e.preventDefault();
      }

      const swipeSign: 1 | -1 = gesture.swipeSign ?? (gesture.direction === 'enter' ? 1 : -1);
      const signedDx = dx * swipeSign;
      const effectiveRange = Math.max(1, gesture.triggerDistance - SWIPE_LOCK_DEADZONE_PX);
      const rawProgress = Math.min(1, Math.max(0, (signedDx - SWIPE_LOCK_DEADZONE_PX) / effectiveRange));

      if (!gesture.armed && rawProgress >= 1) {
        gesture.armed = true;
        triggerHaptic('medium', 20);
      } else if (gesture.armed && rawProgress < SWIPE_DISARM_RATIO) {
        gesture.armed = false;
        triggerHaptic('light', 10);
      }

      emitProgress(buildProgressPayload(gesture, swipeSign, {
        active: true,
        progress: gesture.armed ? 1 : rawProgress,
        armed: gesture.armed,
        triggered: false,
      }));
    };

    document.addEventListener('touchstart', handleTouchStart, { capture: true, passive: true });
    document.addEventListener('touchmove', handleTouchMove, { capture: true, passive: false });
    document.addEventListener('touchend', handleTouchEnd, { capture: true, passive: true });
    document.addEventListener('touchcancel', handleTouchCancel, { capture: true, passive: true });

    return () => {
      resetSequence();
      document.removeEventListener('touchstart', handleTouchStart, { capture: true });
      document.removeEventListener('touchmove', handleTouchMove, { capture: true });
      document.removeEventListener('touchend', handleTouchEnd, { capture: true });
      document.removeEventListener('touchcancel', handleTouchCancel, { capture: true });
    };
  }, []);
}
