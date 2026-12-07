/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, cleanup, act } from '@testing-library/preact';

const { mockTriggerHaptic } = vi.hoisted(() => ({
  mockTriggerHaptic: vi.fn(),
}));

vi.mock('../src/util/haptics.js', () => ({
  triggerHaptic: mockTriggerHaptic,
}));

import {
  canReserveTaskModeSwipeStart,
  computeSwipeTriggerDistance,
  hasHorizontallyScrollableAncestor,
  SWIPE_LOCK_DEADZONE_PX,
  SWIPE_MAX_TRIGGER_DISTANCE_PX,
  SWIPE_MIN_TRIGGER_DISTANCE_PX,
  type SwipeGestureProgress,
  useTaskModeSwipeGesture,
} from '../src/task-mode-swipe-gesture.js';

interface TouchPointInit {
  identifier?: number;
  clientX: number;
  clientY: number;
  target?: EventTarget | null;
}

function makeTouchList(points: TouchPointInit[]): TouchList {
  const list = points.map((p, idx) => ({
    identifier: p.identifier ?? idx,
    clientX: p.clientX,
    clientY: p.clientY,
    target: p.target ?? document.body,
  })) as unknown as Touch[];
  const touchList = list as unknown as TouchList & Record<number, Touch>;
  Object.defineProperty(touchList, 'item', {
    value: (i: number) => list[i] ?? null,
    configurable: true,
  });
  return touchList;
}

function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  touches: TouchPointInit[],
  changedTouches: TouchPointInit[] = touches,
): TouchEvent {
  const evt = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  Object.defineProperty(evt, 'touches', { value: makeTouchList(touches), configurable: true });
  Object.defineProperty(evt, 'targetTouches', { value: makeTouchList(touches), configurable: true });
  Object.defineProperty(evt, 'changedTouches', { value: makeTouchList(changedTouches), configurable: true });
  target.dispatchEvent(evt);
  return evt;
}

function SwipeHarness(props: {
  enabled: boolean;
  showTaskMode?: boolean;
  withOpenModal?: boolean;
  onToggle: () => void;
  onSwipeProgress?: (state: SwipeGestureProgress | null) => void;
}) {
  useTaskModeSwipeGesture({
    enabled: props.enabled,
    showTaskMode: Boolean(props.showTaskMode),
    onToggleTaskMode: props.onToggle,
    onSwipeProgress: props.onSwipeProgress,
  });

  return h('div', { 'data-testid': 'root' }, [
    h('div', { 'data-testid': 'workspace-surface' }, 'workspace'),
    h('div', { 'data-testid': 'rd-surface', class: 'remote-desktop-surface' }, h('canvas')),
    h('div', { 'data-testid': 'xterm-surface', class: 'xterm' }, h('textarea')),
    h('input', { 'data-testid': 'text-input', type: 'text' }),
    props.showTaskMode
      ? h('div', { class: 'global-task-mode-overlay', 'data-testid': 'task-mode-overlay' }, [
          h('div', { 'data-testid': 'task-mode-body' }, 'cards'),
          h(
            'div',
            {
              'data-testid': 'task-mode-hscroll',
              style: 'overflow-x: auto; width: 200px;',
            },
            h('div', { 'data-testid': 'task-mode-hscroll-child' }, 'wide strip'),
          ),
        ])
      : null,
    props.withOpenModal
      ? h('div', { class: 'ask-dialog-overlay', 'data-testid': 'ask-modal' }, 'modal')
      : null,
  ]);
}

describe('task-mode-swipe-gesture', () => {
  const origInnerWidth = window.innerWidth;

  beforeEach(() => {
    mockTriggerHaptic.mockClear();
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true, writable: true });
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true, writable: true });
    vi.restoreAllMocks();
  });

  it('computes bounded horizontal swipe trigger distance across viewport widths and invalid inputs', () => {
    expect(computeSwipeTriggerDistance(240)).toBe(SWIPE_MIN_TRIGGER_DISTANCE_PX);
    expect(computeSwipeTriggerDistance(390)).toBeCloseTo(390 * 0.28, 5);
    expect(computeSwipeTriggerDistance(1200)).toBe(SWIPE_MAX_TRIGGER_DISTANCE_PX);
    expect(computeSwipeTriggerDistance(0)).toBe(SWIPE_MIN_TRIGGER_DISTANCE_PX);
    expect(computeSwipeTriggerDistance(Number.NaN)).toBe(SWIPE_MIN_TRIGGER_DISTANCE_PX);
  });

  it('enters Task Mode on left-edge rightward swipe and rejects swipes starting outside edge zone', () => {
    const onToggle = vi.fn();
    const onProgress = vi.fn();
    const view = render(h(SwipeHarness, { enabled: true, showTaskMode: false, onToggle, onSwipeProgress: onProgress }));
    const workspace = view.getByTestId('workspace-surface');

    // Start at x = 60 (> 28px edge zone) -> ignored
    act(() => {
      dispatchTouch(workspace, 'touchstart', [{ identifier: 1, clientX: 60, clientY: 220, target: workspace }]);
      const moveEvt = dispatchTouch(workspace, 'touchmove', [{ identifier: 1, clientX: 210, clientY: 222, target: workspace }]);
      expect(moveEvt.defaultPrevented).toBe(false);
      dispatchTouch(workspace, 'touchend', []);
    });
    expect(onToggle).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();

    // Start at left edge x = 14 -> drag rightward past trigger (~109.2px)
    act(() => {
      dispatchTouch(workspace, 'touchstart', [{ identifier: 2, clientX: 14, clientY: 220, target: workspace }]);
      const preLock = dispatchTouch(workspace, 'touchmove', [{ identifier: 2, clientX: 20, clientY: 221, target: workspace }]);
      expect(preLock.defaultPrevented).toBe(false);

      const midMove = dispatchTouch(workspace, 'touchmove', [{ identifier: 2, clientX: 70, clientY: 222, target: workspace }]);
      expect(midMove.defaultPrevented).toBe(true);

      const armedMove = dispatchTouch(workspace, 'touchmove', [{ identifier: 2, clientX: 140, clientY: 224, target: workspace }]);
      expect(armedMove.defaultPrevented).toBe(true);
    });

    expect(onProgress).toHaveBeenLastCalledWith({
      active: true,
      direction: 'enter',
      progress: 1,
      armed: true,
      triggered: false,
    });
    expect(mockTriggerHaptic).toHaveBeenCalledWith('medium', 20);

    act(() => {
      dispatchTouch(workspace, 'touchend', []);
    });
    expect(mockTriggerHaptic).toHaveBeenCalledWith('success', 18);
    expect(onProgress).toHaveBeenLastCalledWith({
      active: false,
      direction: 'enter',
      progress: 1,
      armed: true,
      triggered: true,
    });
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('preserves vertical scrolling when vertical drag starts inside left edge zone', () => {
    const onToggle = vi.fn();
    const onProgress = vi.fn();
    const view = render(h(SwipeHarness, { enabled: true, showTaskMode: false, onToggle, onSwipeProgress: onProgress }));
    const workspace = view.getByTestId('workspace-surface');

    act(() => {
      dispatchTouch(workspace, 'touchstart', [{ identifier: 1, clientX: 12, clientY: 160, target: workspace }]);
      const verticalMove = dispatchTouch(workspace, 'touchmove', [
        { identifier: 1, clientX: 18, clientY: 160 + SWIPE_LOCK_DEADZONE_PX + 10, target: workspace },
      ]);
      expect(verticalMove.defaultPrevented).toBe(false);
      // Even a subsequent diagonal rightward sweep remains unlocked for this touch sequence
      const laterMove = dispatchTouch(workspace, 'touchmove', [{ identifier: 1, clientX: 180, clientY: 210, target: workspace }]);
      expect(laterMove.defaultPrevented).toBe(false);
      dispatchTouch(workspace, 'touchend', []);
    });

    expect(onToggle).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
  });

  it('exits Task Mode on leftward swipe inside overlay and yields to horizontally scrollable ancestors', () => {
    const onToggle = vi.fn();
    const onProgress = vi.fn();
    const view = render(h(SwipeHarness, { enabled: true, showTaskMode: true, onToggle, onSwipeProgress: onProgress }));
    const body = view.getByTestId('task-mode-body');
    const hScroll = view.getByTestId('task-mode-hscroll');
    const hScrollChild = view.getByTestId('task-mode-hscroll-child');
    const overlay = view.getByTestId('task-mode-overlay');

    Object.defineProperty(hScroll, 'clientWidth', { value: 200, configurable: true });
    Object.defineProperty(hScroll, 'scrollWidth', { value: 480, configurable: true });
    expect(hasHorizontallyScrollableAncestor(hScrollChild, overlay)).toBe(true);
    expect(hasHorizontallyScrollableAncestor(body, overlay)).toBe(false);

    // Drag inside horizontal scroller does not trigger Task Mode exit
    act(() => {
      dispatchTouch(hScrollChild, 'touchstart', [{ identifier: 1, clientX: 260, clientY: 200, target: hScrollChild }]);
      dispatchTouch(hScrollChild, 'touchmove', [{ identifier: 1, clientX: 80, clientY: 200, target: hScrollChild }]);
      dispatchTouch(hScrollChild, 'touchend', []);
    });
    expect(onToggle).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();

    // Drag leftward inside non-scrollable Task Mode surface exits
    act(() => {
      dispatchTouch(body, 'touchstart', [{ identifier: 2, clientX: 280, clientY: 200, target: body }]);
      dispatchTouch(body, 'touchmove', [{ identifier: 2, clientX: 140, clientY: 202, target: body }]);
      dispatchTouch(body, 'touchend', []);
    });
    expect(onProgress).toHaveBeenLastCalledWith({
      active: false,
      direction: 'exit',
      progress: 1,
      armed: true,
      triggered: true,
    });
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('handles hysteresis disarm without toggling on early lift, and blocks excluded/modal/multi-touch/disabled states', () => {
    const onToggle = vi.fn();
    const onProgress = vi.fn();
    const view = render(h(SwipeHarness, { enabled: true, showTaskMode: false, onToggle, onSwipeProgress: onProgress }));
    const workspace = view.getByTestId('workspace-surface');

    // Arm then pull back below disarm ratio (< 0.72) -> light haptic & no toggle on release
    act(() => {
      dispatchTouch(workspace, 'touchstart', [{ identifier: 1, clientX: 10, clientY: 200, target: workspace }]);
      dispatchTouch(workspace, 'touchmove', [{ identifier: 1, clientX: 140, clientY: 200, target: workspace }]);
      dispatchTouch(workspace, 'touchmove', [{ identifier: 1, clientX: 65, clientY: 200, target: workspace }]);
    });
    expect(mockTriggerHaptic).toHaveBeenCalledWith('medium', 20);
    expect(mockTriggerHaptic).toHaveBeenCalledWith('light', 10);
    expect(onProgress).toHaveBeenLastCalledWith(
      expect.objectContaining({ active: true, armed: false, direction: 'enter' }),
    );
    act(() => {
      dispatchTouch(workspace, 'touchend', []);
    });
    expect(onToggle).not.toHaveBeenCalled();
    expect(onProgress).toHaveBeenLastCalledWith(null);

    // Multi-touch aborts active swipe
    act(() => {
      dispatchTouch(workspace, 'touchstart', [{ identifier: 2, clientX: 10, clientY: 200, target: workspace }]);
      dispatchTouch(workspace, 'touchmove', [{ identifier: 2, clientX: 90, clientY: 200, target: workspace }]);
      dispatchTouch(workspace, 'touchstart', [
        { identifier: 2, clientX: 90, clientY: 200, target: workspace },
        { identifier: 3, clientX: 220, clientY: 200, target: workspace },
      ], [{ identifier: 3, clientX: 220, clientY: 200, target: workspace }]);
    });
    expect(onProgress).toHaveBeenLastCalledWith(null);
    expect(onToggle).not.toHaveBeenCalled();

    // Excluded surfaces
    for (const testId of ['rd-surface', 'xterm-surface', 'text-input']) {
      const target = view.getByTestId(testId);
      act(() => {
        dispatchTouch(target, 'touchstart', [{ identifier: 4, clientX: 10, clientY: 200, target }]);
        dispatchTouch(target, 'touchmove', [{ identifier: 4, clientX: 150, clientY: 200, target }]);
        dispatchTouch(target, 'touchend', []);
      });
    }
    expect(onToggle).not.toHaveBeenCalled();

    // Open blocking modal prevents swipe
    view.rerender(h(SwipeHarness, { enabled: true, withOpenModal: true, onToggle, onSwipeProgress: onProgress }));
    act(() => {
      dispatchTouch(workspace, 'touchstart', [{ identifier: 5, clientX: 10, clientY: 200, target: workspace }]);
      dispatchTouch(workspace, 'touchmove', [{ identifier: 5, clientX: 150, clientY: 200, target: workspace }]);
      dispatchTouch(workspace, 'touchend', []);
    });
    expect(onToggle).not.toHaveBeenCalled();

    // Disabling mid-gesture clears active progress
    view.rerender(h(SwipeHarness, { enabled: true, withOpenModal: false, onToggle, onSwipeProgress: onProgress }));
    act(() => {
      dispatchTouch(workspace, 'touchstart', [{ identifier: 6, clientX: 10, clientY: 200, target: workspace }]);
      dispatchTouch(workspace, 'touchmove', [{ identifier: 6, clientX: 90, clientY: 200, target: workspace }]);
    });
    view.rerender(h(SwipeHarness, { enabled: false, withOpenModal: false, onToggle, onSwipeProgress: onProgress }));
    expect(onProgress).toHaveBeenLastCalledWith(null);
  });

  it('arbitrates start reservation accurately across edge, swipe-back surfaces, overlays, and scrollers', () => {
    const view = render(h(SwipeHarness, { enabled: true, showTaskMode: false, onToggle: vi.fn() }));
    const workspace = view.getByTestId('workspace-surface');
    const swipeBackHost = document.createElement('div');
    swipeBackHost.setAttribute('data-swipe-back-surface', 'true');
    const swipeBackChild = document.createElement('div');
    swipeBackHost.appendChild(swipeBackChild);
    document.body.appendChild(swipeBackHost);

    expect(
      canReserveTaskModeSwipeStart(
        workspace,
        [{ identifier: 1, clientX: 14, clientY: 200, target: workspace }],
        { enabled: true, inTaskMode: false, document },
      ),
    ).toBe(true);

    expect(
      canReserveTaskModeSwipeStart(
        workspace,
        [{ identifier: 1, clientX: 48, clientY: 200, target: workspace }],
        { enabled: true, inTaskMode: false, document },
      ),
    ).toBe(false);

    expect(
      canReserveTaskModeSwipeStart(
        swipeBackChild,
        [{ identifier: 1, clientX: 12, clientY: 200, target: swipeBackChild }],
        { enabled: true, inTaskMode: false, document },
      ),
    ).toBe(false);

    document.documentElement.classList.add('mobile-nav-gesture-active');
    expect(
      canReserveTaskModeSwipeStart(
        workspace,
        [{ identifier: 1, clientX: 12, clientY: 200, target: workspace }],
        { enabled: true, inTaskMode: false, document },
      ),
    ).toBe(false);
    document.documentElement.classList.remove('mobile-nav-gesture-active');

    swipeBackHost.remove();
  });
});
