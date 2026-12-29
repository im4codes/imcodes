/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { useRef } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

import {
  TaskModeGestureHud,
  type TaskModeGestureHudHandle,
} from '../src/components/TaskModeGestureHud.js';

describe('TaskModeGestureHud', () => {
  const rafCallbacks: Array<{ id: number; cb: FrameRequestCallback }> = [];
  let nextRafId = 1;
  let origRaf: typeof globalThis.requestAnimationFrame | undefined;
  let origCancelRaf: typeof globalThis.cancelAnimationFrame | undefined;

  beforeEach(() => {
    rafCallbacks.length = 0;
    nextRafId = 1;
    origRaf = globalThis.requestAnimationFrame;
    origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafCallbacks.push({ id, cb });
      return id;
    });
    globalThis.cancelAnimationFrame = vi.fn((id: number) => {
      const idx = rafCallbacks.findIndex((entry) => entry.id === id);
      if (idx >= 0) rafCallbacks.splice(idx, 1);
    });
  });

  afterEach(() => {
    cleanup();
    if (origRaf) globalThis.requestAnimationFrame = origRaf;
    if (origCancelRaf) globalThis.cancelAnimationFrame = origCancelRaf;
    vi.restoreAllMocks();
  });

  const flushRaf = () => {
    const batch = rafCallbacks.splice(0, rafCallbacks.length);
    for (const item of batch) {
      item.cb(16);
    }
  };

  it('coalesces continuous pinch & swipe touchmove progress via rAF without re-rendering the parent shell', () => {
    let parentRenderCount = 0;
    let hudHandle: TaskModeGestureHudHandle | null = null;
    const onPinchStart = vi.fn();
    const onPinchTrigger = vi.fn();
    const onSwipeStart = vi.fn();
    const onSwipeTrigger = vi.fn();

    function ParentShell({ showTaskMode = false }: { showTaskMode?: boolean }) {
      parentRenderCount += 1;
      const layoutRef = useRef<HTMLDivElement | null>(null);
      const hudRef = useRef<TaskModeGestureHudHandle | null>(null);
      return (
        <div ref={layoutRef} data-testid="layout" class="layout">
          <TaskModeGestureHud
            ref={(instance) => {
              hudRef.current = instance;
              hudHandle = instance;
            }}
            layoutRef={layoutRef}
            showTaskMode={showTaskMode}
            onPinchStart={onPinchStart}
            onPinchTrigger={onPinchTrigger}
            onSwipeStart={onSwipeStart}
            onSwipeTrigger={onSwipeTrigger}
          />
        </div>
      );
    }

    const view = render(<ParentShell showTaskMode={false} />);
    const layoutEl = view.getByTestId('layout');
    expect(parentRenderCount).toBe(1);
    expect(hudHandle).toBeTruthy();

    // Frame 1 pinch: leading edge applies immediately, origin latched once
    act(() => {
      hudHandle!.setPinchProgress({
        active: true,
        progress: 0.25,
        armed: false,
        centerXPercent: 40,
        centerYPercent: 60,
        triggered: false,
      });
    });
    expect(parentRenderCount).toBe(1);
    expect(onPinchStart).toHaveBeenCalledTimes(1);
    expect(layoutEl.classList.contains('is-pinching-task-mode')).toBe(true);
    expect(layoutEl.style.getPropertyValue('--pinch-task-progress')).toBe('0.2500');
    expect(layoutEl.style.getPropertyValue('--pinch-origin-x')).toBe('40.00%');

    // Burst of moves in the same animation frame: coalesced until rAF runs, zero parent re-renders
    act(() => {
      hudHandle!.setPinchProgress({
        active: true,
        progress: 0.4,
        armed: false,
        centerXPercent: 55,
        centerYPercent: 70,
        triggered: false,
      });
      hudHandle!.setPinchProgress({
        active: true,
        progress: 0.72,
        armed: false,
        centerXPercent: 58,
        centerYPercent: 72,
        triggered: false,
      });
    });
    expect(parentRenderCount).toBe(1);
    // Still at leading-edge value until rAF fires, and origin stayed latched
    expect(layoutEl.style.getPropertyValue('--pinch-task-progress')).toBe('0.2500');
    expect(layoutEl.style.getPropertyValue('--pinch-origin-x')).toBe('40.00%');

    act(() => {
      flushRaf();
    });
    expect(layoutEl.style.getPropertyValue('--pinch-task-progress')).toBe('0.7200');
    expect(view.getByTestId('pinch-task-mode-indicator').getAttribute('data-gesture')).toBe('pinch');
    const ring = view.getByTestId('pinch-task-mode-indicator').querySelector('.pinch-task-mode-ring-fill');
    expect(ring?.getAttribute('stroke-dashoffset')).toBe((113.097 * (1 - 0.72)).toFixed(2));
    expect(parentRenderCount).toBe(1);

    // Cancel clears pending rAF and removes all drag styles immediately
    act(() => {
      hudHandle!.setPinchProgress({
        active: true,
        progress: 0.85,
        armed: false,
        centerXPercent: 58,
        centerYPercent: 72,
        triggered: false,
      });
      hudHandle!.setPinchProgress(null);
      flushRaf();
    });
    expect(layoutEl.classList.contains('is-pinching-task-mode')).toBe(false);
    expect(layoutEl.style.getPropertyValue('--pinch-task-progress')).toBe('');
    expect(view.queryByTestId('pinch-task-mode-indicator')).toBeNull();
    expect(parentRenderCount).toBe(1);

    // Right-edge swipe enter sets swipeSign=-1 and .is-from-right preview class without parent re-renders
    act(() => {
      hudHandle!.setSwipeProgress({
        active: true,
        direction: 'enter',
        swipeSign: -1,
        progress: 0.5,
        armed: false,
        triggered: false,
      });
    });
    expect(parentRenderCount).toBe(1);
    expect(onSwipeStart).toHaveBeenCalledWith('enter', -1);
    expect(layoutEl.classList.contains('is-swiping-task-mode-enter')).toBe(true);
    expect(layoutEl.style.getPropertyValue('--swipe-task-sign')).toBe('-1');
    const preview = view.getByTestId('task-mode-swipe-preview');
    expect(preview.classList.contains('is-from-right')).toBe(true);
    expect(preview.getAttribute('data-swipe-sign')).toBe('-1');

    // Arm & trigger clears HUD and passes swipeSign to onSwipeTrigger
    act(() => {
      hudHandle!.setSwipeProgress({
        active: false,
        direction: 'enter',
        swipeSign: -1,
        progress: 1,
        armed: true,
        triggered: true,
      });
    });
    expect(layoutEl.classList.contains('is-swiping-task-mode-enter')).toBe(false);
    expect(layoutEl.style.getPropertyValue('--swipe-task-sign')).toBe('');
    expect(view.queryByTestId('task-mode-swipe-preview')).toBeNull();
    expect(onSwipeTrigger).toHaveBeenCalledTimes(1);
    expect(onSwipeTrigger.mock.calls[0]?.[1]).toBe(-1);
    expect(parentRenderCount).toBe(1);
  });

  it('shows explicit localized target-surface labels for 3-surface circular swipe and pinch exit in work_reports', () => {
    let parentRenderCount = 0;
    let hudHandle: TaskModeGestureHudHandle | null = null;

    function ParentShell({ activeSurface }: { activeSurface: 'workspace' | 'task_mode' | 'work_reports' }) {
      parentRenderCount += 1;
      const layoutRef = useRef<HTMLDivElement | null>(null);
      return (
        <div ref={layoutRef} data-testid="layout" class="layout">
          <TaskModeGestureHud
            ref={(instance) => { hudHandle = instance; }}
            layoutRef={layoutRef}
            showTaskMode={activeSurface === 'task_mode'}
            activeSurface={activeSurface}
          />
        </div>
      );
    }

    const view = render(<ParentShell activeSurface="workspace" />);
    const layoutEl = view.getByTestId('layout');
    expect(parentRenderCount).toBe(1);

    // workspace -> work_reports
    act(() => {
      hudHandle!.setSwipeProgress({
        active: true,
        direction: 'enter',
        swipeSign: -1,
        fromSurface: 'workspace',
        targetSurface: 'work_reports',
        progress: 0.4,
        armed: false,
        triggered: false,
      });
    });
    expect(view.getByTestId('pinch-task-mode-indicator').textContent).toBe('taskMode.swipe_to_work_reports_keep');
    expect(view.getByTestId('task-mode-swipe-preview').getAttribute('data-target-surface')).toBe('work_reports');
    expect(parentRenderCount).toBe(1);

    // task_mode -> work_reports (switch shows preview and .is-swiping-task-mode-switch without shifting .main)
    act(() => {
      hudHandle!.setSwipeProgress({
        active: true,
        direction: 'switch',
        swipeSign: 1,
        fromSurface: 'task_mode',
        targetSurface: 'work_reports',
        progress: 1,
        armed: true,
        triggered: false,
      });
    });
    expect(layoutEl.classList.contains('is-swiping-task-mode-switch')).toBe(true);
    expect(layoutEl.classList.contains('is-swiping-task-mode-exit')).toBe(false);
    expect(view.getByTestId('pinch-task-mode-indicator').textContent).toBe('taskMode.swipe_to_work_reports_release');
    expect(view.getByTestId('task-mode-swipe-preview')).toBeTruthy();

    // work_reports -> task_mode
    act(() => {
      hudHandle!.setSwipeProgress({
        active: true,
        direction: 'switch',
        swipeSign: -1,
        fromSurface: 'work_reports',
        targetSurface: 'task_mode',
        progress: 0.5,
        armed: false,
        triggered: false,
      });
    });
    expect(view.getByTestId('pinch-task-mode-indicator').textContent).toBe('taskMode.swipe_to_task_mode_keep');

    // work_reports -> workspace
    act(() => {
      hudHandle!.setSwipeProgress({
        active: true,
        direction: 'exit',
        swipeSign: 1,
        fromSurface: 'work_reports',
        targetSurface: 'workspace',
        progress: 1,
        armed: true,
        triggered: false,
      });
    });
    expect(view.getByTestId('pinch-task-mode-indicator').textContent).toBe('taskMode.swipe_to_workspace_release');
    expect(view.queryByTestId('task-mode-swipe-preview')).toBeNull();
    expect(parentRenderCount).toBe(1);

    // pinch inside work_reports shows exit label
    view.rerender(<ParentShell activeSurface="work_reports" />);
    act(() => {
      hudHandle!.setPinchProgress({
        active: true,
        progress: 0.5,
        armed: false,
        centerXPercent: 50,
        centerYPercent: 50,
        triggered: false,
      });
    });
    expect(view.getByTestId('pinch-task-mode-indicator').textContent).toBe('taskMode.pinch_exit_keep');
  });
});
