import { forwardRef, memo } from 'preact/compat';
import { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { RefObject } from 'preact';
import {
  PRIMARY_SURFACES,
  type PrimarySurface,
  type PrimarySurfaceSwipeDirection,
} from '../primary-surface-navigation.js';
import type { PinchGestureProgress } from '../task-mode-pinch-gesture.js';
import type { SwipeGestureProgress } from '../task-mode-swipe-gesture.js';

const RING_CIRCUMFERENCE = 113.097;

export interface TaskModeGestureHudHandle {
  setPinchProgress: (state: PinchGestureProgress | null) => void;
  setSwipeProgress: (state: SwipeGestureProgress | null) => void;
  clearLayoutVars: () => void;
}

export interface TaskModeGestureHudProps {
  layoutRef: RefObject<HTMLDivElement>;
  showTaskMode: boolean;
  activeSurface?: PrimarySurface;
  onPinchStart?: () => void;
  onPinchTrigger?: (state: PinchGestureProgress) => void;
  onSwipeStart?: (direction: PrimarySurfaceSwipeDirection, swipeSign: 1 | -1, targetSurface?: PrimarySurface) => void;
  onSwipeTrigger?: (state: SwipeGestureProgress, swipeSign: 1 | -1) => void;
}

type HudState =
  | {
    kind: 'pinch';
    armed: boolean;
    inTaskMode: boolean;
    activeSurface?: PrimarySurface;
  }
  | {
    kind: 'swipe';
    direction: PrimarySurfaceSwipeDirection;
    swipeSign: 1 | -1;
    armed: boolean;
    inTaskMode: boolean;
    fromSurface?: PrimarySurface;
    targetSurface?: PrimarySurface;
  };

/**
 * Isolated 3-surface pinch/swipe HUD + rAF-coalesced DOM CSS variable controller.
 * Keeps 60/120Hz `touchmove` progress updates completely out of root `App` state so
 * active drags never re-render the workspace or overlay subtrees.
 */
export const TaskModeGestureHud = memo(
  forwardRef<TaskModeGestureHudHandle, TaskModeGestureHudProps>(function TaskModeGestureHud(
    {
      layoutRef,
      showTaskMode,
      activeSurface,
      onPinchStart,
      onPinchTrigger,
      onSwipeStart,
      onSwipeTrigger,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const [hudState, setHudState] = useState<HudState | null>(null);
    const hudStateRef = useRef<HudState | null>(null);
    const showTaskModeRef = useRef(showTaskMode);
    const activeSurfaceRef = useRef<PrimarySurface | undefined>(activeSurface);
    const onPinchStartRef = useRef(onPinchStart);
    const onPinchTriggerRef = useRef(onPinchTrigger);
    const onSwipeStartRef = useRef(onSwipeStart);
    const onSwipeTriggerRef = useRef(onSwipeTrigger);

    showTaskModeRef.current = showTaskMode;
    activeSurfaceRef.current = activeSurface;
    onPinchStartRef.current = onPinchStart;
    onPinchTriggerRef.current = onPinchTrigger;
    onSwipeStartRef.current = onSwipeStart;
    onSwipeTriggerRef.current = onSwipeTrigger;

    const ringCircleRef = useRef<SVGCircleElement | null>(null);
    const latestProgressRef = useRef(0);
    const pinchOriginLatchedRef = useRef(false);
    const pendingCssRef = useRef<{ kind: 'pinch' | 'swipe'; progress: number } | null>(null);
    const rafIdRef = useRef<number | null>(null);

    const cancelPendingRaf = useCallback(() => {
      if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafIdRef.current);
      }
      rafIdRef.current = null;
      pendingCssRef.current = null;
    }, []);

    const writeProgressVars = useCallback((kind: 'pinch' | 'swipe', progress: number) => {
      const el = layoutRef.current;
      if (el) {
        if (kind === 'pinch') {
          el.style.setProperty('--pinch-task-progress', progress.toFixed(4));
        } else {
          el.style.setProperty('--swipe-task-progress', progress.toFixed(4));
        }
      }
      if (ringCircleRef.current) {
        ringCircleRef.current.setAttribute(
          'stroke-dashoffset',
          (RING_CIRCUMFERENCE * (1 - progress)).toFixed(2),
        );
      }
    }, [layoutRef]);

    const flushPendingCss = useCallback(() => {
      rafIdRef.current = null;
      const pending = pendingCssRef.current;
      pendingCssRef.current = null;
      if (!pending) return;
      writeProgressVars(pending.kind, pending.progress);
    }, [writeProgressVars]);

    const scheduleProgressApply = useCallback((kind: 'pinch' | 'swipe', progress: number) => {
      latestProgressRef.current = progress;
      if (rafIdRef.current === null) {
        writeProgressVars(kind, progress);
        if (typeof requestAnimationFrame === 'function') {
          rafIdRef.current = requestAnimationFrame(flushPendingCss);
        }
        return;
      }
      pendingCssRef.current = { kind, progress };
    }, [flushPendingCss, writeProgressVars]);

    const clearPinchLayoutVars = useCallback(() => {
      pinchOriginLatchedRef.current = false;
      const el = layoutRef.current;
      if (!el) return;
      el.classList.remove('is-pinching-task-mode');
      el.style.removeProperty('--pinch-task-progress');
      el.style.removeProperty('--pinch-origin-x');
      el.style.removeProperty('--pinch-origin-y');
    }, [layoutRef]);

    const clearSwipeLayoutVars = useCallback(() => {
      const el = layoutRef.current;
      if (!el) return;
      el.classList.remove(
        'is-swiping-task-mode',
        'is-swiping-task-mode-enter',
        'is-swiping-task-mode-exit',
        'is-swiping-task-mode-switch',
      );
      el.style.removeProperty('--swipe-task-progress');
      el.style.removeProperty('--swipe-task-sign');
    }, [layoutRef]);

    const clearLayoutVars = useCallback(() => {
      cancelPendingRaf();
      clearPinchLayoutVars();
      clearSwipeLayoutVars();
      if (hudStateRef.current !== null) {
        hudStateRef.current = null;
        setHudState(null);
      }
    }, [cancelPendingRaf, clearPinchLayoutVars, clearSwipeLayoutVars]);

    const setPinchProgress = useCallback((state: PinchGestureProgress | null) => {
      const el = layoutRef.current;
      if (!state || (!state.active && !state.triggered)) {
        cancelPendingRaf();
        clearPinchLayoutVars();
        if (hudStateRef.current?.kind === 'pinch') {
          hudStateRef.current = null;
          setHudState(null);
        }
        return;
      }

      if (state.triggered) {
        cancelPendingRaf();
        pinchOriginLatchedRef.current = false;
        if (el) {
          const ox = `${state.centerXPercent.toFixed(2)}%`;
          const oy = `${state.centerYPercent.toFixed(2)}%`;
          el.style.setProperty('--task-mode-pinch-origin-x', ox);
          el.style.setProperty('--task-mode-pinch-origin-y', oy);
          el.classList.remove('is-pinching-task-mode');
          el.style.removeProperty('--pinch-task-progress');
          el.style.removeProperty('--pinch-origin-x');
          el.style.removeProperty('--pinch-origin-y');
        }
        if (hudStateRef.current !== null) {
          hudStateRef.current = null;
          setHudState(null);
        }
        onPinchTriggerRef.current?.(state);
        return;
      }

      const prev = hudStateRef.current;
      const currentSurface = activeSurfaceRef.current;
      const inTaskMode = currentSurface
        ? currentSurface !== PRIMARY_SURFACES.WORKSPACE
        : showTaskModeRef.current;
      if (prev?.kind !== 'pinch') {
        clearSwipeLayoutVars();
        onPinchStartRef.current?.();
      }
      if (el) {
        if (!pinchOriginLatchedRef.current) {
          pinchOriginLatchedRef.current = true;
          const ox = `${state.centerXPercent.toFixed(2)}%`;
          const oy = `${state.centerYPercent.toFixed(2)}%`;
          el.style.setProperty('--pinch-origin-x', ox);
          el.style.setProperty('--pinch-origin-y', oy);
          el.style.setProperty('--task-mode-pinch-origin-x', ox);
          el.style.setProperty('--task-mode-pinch-origin-y', oy);
        }
        el.classList.add('is-pinching-task-mode');
      }

      const clampedProgress = Math.min(1, Math.max(0, state.progress));
      scheduleProgressApply('pinch', clampedProgress);

      if (
        prev?.kind !== 'pinch'
        || prev.armed !== state.armed
        || prev.inTaskMode !== inTaskMode
        || prev.activeSurface !== currentSurface
      ) {
        const nextHud: HudState = {
          kind: 'pinch',
          armed: state.armed,
          inTaskMode,
          ...(currentSurface !== undefined ? { activeSurface: currentSurface } : {}),
        };
        hudStateRef.current = nextHud;
        setHudState(nextHud);
      }
    }, [cancelPendingRaf, clearPinchLayoutVars, clearSwipeLayoutVars, layoutRef, scheduleProgressApply]);

    const setSwipeProgress = useCallback((state: SwipeGestureProgress | null) => {
      const el = layoutRef.current;
      if (!state || (!state.active && !state.triggered)) {
        cancelPendingRaf();
        clearSwipeLayoutVars();
        if (hudStateRef.current?.kind === 'swipe') {
          hudStateRef.current = null;
          setHudState(null);
        }
        return;
      }

      const swipeSign: 1 | -1 = state.swipeSign ?? (state.direction === 'enter' ? 1 : -1);

      if (state.triggered) {
        cancelPendingRaf();
        clearSwipeLayoutVars();
        if (hudStateRef.current !== null) {
          hudStateRef.current = null;
          setHudState(null);
        }
        onSwipeTriggerRef.current?.(state, swipeSign);
        return;
      }

      const prev = hudStateRef.current;
      const currentSurface = state.fromSurface ?? activeSurfaceRef.current;
      const inTaskMode = currentSurface
        ? currentSurface !== PRIMARY_SURFACES.WORKSPACE
        : showTaskModeRef.current;
      if (prev?.kind !== 'swipe') {
        clearPinchLayoutVars();
        if (state.targetSurface !== undefined) {
          onSwipeStartRef.current?.(state.direction, swipeSign, state.targetSurface);
        } else {
          onSwipeStartRef.current?.(state.direction, swipeSign);
        }
      }
      if (el) {
        el.classList.add('is-swiping-task-mode');
        el.classList.toggle('is-swiping-task-mode-enter', state.direction === 'enter');
        el.classList.toggle('is-swiping-task-mode-exit', state.direction === 'exit');
        el.classList.toggle('is-swiping-task-mode-switch', state.direction === 'switch');
        if (prev?.kind !== 'swipe' || prev.swipeSign !== swipeSign) {
          el.style.setProperty('--swipe-task-sign', String(swipeSign));
        }
      }

      const clampedProgress = Math.min(1, Math.max(0, state.progress));
      scheduleProgressApply('swipe', clampedProgress);

      if (
        prev?.kind !== 'swipe'
        || prev.direction !== state.direction
        || prev.swipeSign !== swipeSign
        || prev.armed !== state.armed
        || prev.inTaskMode !== inTaskMode
        || prev.fromSurface !== state.fromSurface
        || prev.targetSurface !== state.targetSurface
      ) {
        const nextHud: HudState = {
          kind: 'swipe',
          direction: state.direction,
          swipeSign,
          armed: state.armed,
          inTaskMode,
          ...(state.fromSurface !== undefined ? { fromSurface: state.fromSurface } : {}),
          ...(state.targetSurface !== undefined ? { targetSurface: state.targetSurface } : {}),
        };
        hudStateRef.current = nextHud;
        setHudState(nextHud);
      }
    }, [cancelPendingRaf, clearPinchLayoutVars, clearSwipeLayoutVars, layoutRef, scheduleProgressApply]);

    useImperativeHandle(ref, () => ({
      setPinchProgress,
      setSwipeProgress,
      clearLayoutVars,
    }), [setPinchProgress, setSwipeProgress, clearLayoutVars]);

    useEffect(() => () => {
      cancelPendingRaf();
    }, [cancelPendingRaf]);

    if (!hudState) return null;

    const isSwipe = hudState.kind === 'swipe';
    let label: string;
    if (isSwipe) {
      if (hudState.targetSurface === PRIMARY_SURFACES.TASK_MODE) {
        label = t(hudState.armed ? 'taskMode.swipe_to_task_mode_release' : 'taskMode.swipe_to_task_mode_keep');
      } else if (hudState.targetSurface === PRIMARY_SURFACES.WORK_REPORTS) {
        label = t(hudState.armed ? 'taskMode.swipe_to_work_reports_release' : 'taskMode.swipe_to_work_reports_keep');
      } else if (hudState.targetSurface === PRIMARY_SURFACES.WORKSPACE) {
        label = t(hudState.armed ? 'taskMode.swipe_to_workspace_release' : 'taskMode.swipe_to_workspace_keep');
      } else {
        label = hudState.inTaskMode
          ? t(hudState.armed ? 'taskMode.swipe_exit_release' : 'taskMode.swipe_exit_keep')
          : t(hudState.armed ? 'taskMode.swipe_release_to_switch' : 'taskMode.swipe_keep_swiping');
      }
    } else {
      const pinchExiting = hudState.activeSurface
        ? hudState.activeSurface !== PRIMARY_SURFACES.WORKSPACE
        : hudState.inTaskMode;
      label = pinchExiting
        ? t(hudState.armed ? 'taskMode.pinch_exit_release' : 'taskMode.pinch_exit_keep')
        : t(hudState.armed ? 'taskMode.pinch_release_to_switch' : 'taskMode.pinch_keep_pinching');
    }

    const initialDashOffset = (RING_CIRCUMFERENCE * (1 - latestProgressRef.current)).toFixed(2);
    const showPreview = isSwipe && (hudState.direction === 'enter' || hudState.direction === 'switch');

    return (
      <>
        {isSwipe && (
          <div
            class={`task-mode-swipe-scrim is-${hudState.direction}${hudState.armed ? ' is-armed' : ''}`}
            data-testid="task-mode-swipe-scrim"
            data-swipe-sign={String(hudState.swipeSign)}
            data-target-surface={hudState.targetSurface}
            aria-hidden="true"
          />
        )}

        {showPreview && (
          <div
            class={`task-mode-swipe-preview${hudState.swipeSign < 0 ? ' is-from-right' : ' is-from-left'}${hudState.armed ? ' is-armed' : ''}`}
            data-testid="task-mode-swipe-preview"
            data-swipe-sign={String(hudState.swipeSign)}
            data-target-surface={hudState.targetSurface}
            aria-hidden="true"
          />
        )}

        <div
          class={`pinch-task-mode-indicator${hudState.armed ? ' is-armed' : ''}${isSwipe ? ' is-swipe-mode' : ''}`}
          data-testid="pinch-task-mode-indicator"
          data-gesture={isSwipe ? 'swipe' : 'pinch'}
          data-armed={hudState.armed ? 'true' : 'false'}
          data-target-surface={isSwipe ? hudState.targetSurface : undefined}
          role="status"
          aria-live="polite"
        >
          <span class="pinch-task-mode-indicator-ring" aria-hidden="true">
            <svg viewBox="0 0 44 44" width="44" height="44">
              <circle class="pinch-task-mode-ring-track" cx="22" cy="22" r="18" />
              <circle
                ref={ringCircleRef}
                class="pinch-task-mode-ring-fill"
                cx="22"
                cy="22"
                r="18"
                stroke-dasharray="113.097"
                stroke-dashoffset={initialDashOffset}
              />
            </svg>
            <span class="pinch-task-mode-indicator-dot" />
          </span>
          <span class="pinch-task-mode-indicator-label">{label}</span>
        </div>
      </>
    );
  }),
);
