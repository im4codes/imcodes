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
  SWIPE_EARLY_PREVENT_DRIFT_PX,
  SWIPE_LEFT_EDGE_ZONE_PX,
  SWIPE_LOCK_DEADZONE_PX,
  SWIPE_MAX_TRIGGER_DISTANCE_PX,
  SWIPE_MIN_TRIGGER_DISTANCE_PX,
  SWIPE_RIGHT_EDGE_ZONE_PX,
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
    h('div', { 'data-testid': 'xterm-surface', class: 'xterm' }, h('textarea', {
      'data-testid': 'xterm-helper',
      class: 'xterm-helper-textarea',
    })),
    h('input', { 'data-testid': 'text-input', type: 'text' }),
    h('textarea', { 'data-testid': 'plain-textarea' }),
    props.showTaskMode
      ? h('div', { class: 'global-task-mode-overlay', 'data-testid': 'task-mode-overlay' }, [
          h('div', { 'data-testid': 'task-mode-body' }, 'cards'),
          h('div', { 'data-testid': 'task-mode-swipeable-card', 'data-task-card-swipeable': 'true' }, 'running card'),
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

    // Start at x = 60 (> 44px edge zone) -> ignored
    act(() => {
      dispatchTouch(workspace, 'touchstart', [{ identifier: 1, clientX: 60, clientY: 220, target: workspace }]);
      const moveEvt = dispatchTouch(workspace, 'touchmove', [{ identifier: 1, clientX: 210, clientY: 222, target: workspace }]);
      expect(moveEvt.defaultPrevented).toBe(false);
      dispatchTouch(workspace, 'touchend', []);
    });
    expect(onToggle).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();

    // Start inside extended iPhone 44pt thumb edge zone (x = 38 <= 44px) -> early drift calls preventDefault() before WebKit scroll takeover, locks after > 8px
    act(() => {
      dispatchTouch(workspace, 'touchstart', [{ identifier: 2, clientX: 38, clientY: 220, target: workspace }]);
      const tinyDrift = dispatchTouch(workspace, 'touchmove', [{ identifier: 2, clientX: 40, clientY: 220, target: workspace }]);
      expect(tinyDrift.defaultPrevented).toBe(false);

      // Early horizontal drift (>= 4px, < 8px deadzone) calls preventDefault early without emitting progress yet
      const earlyDrift = dispatchTouch(workspace, 'touchmove', [{ identifier: 2, clientX: 38 + SWIPE_EARLY_PREVENT_DRIFT_PX + 1, clientY: 221, target: workspace }]);
      expect(earlyDrift.defaultPrevented).toBe(true);
      expect(onProgress).not.toHaveBeenCalled();

      const midMove = dispatchTouch(workspace, 'touchmove', [{ identifier: 2, clientX: 90, clientY: 222, target: workspace }]);
      expect(midMove.defaultPrevented).toBe(true);

      const armedMove = dispatchTouch(workspace, 'touchmove', [{ identifier: 2, clientX: 164, clientY: 224, target: workspace }]);
      expect(armedMove.defaultPrevented).toBe(true);
    });

    expect(onProgress).toHaveBeenLastCalledWith({
      active: true,
      direction: 'enter',
      swipeSign: 1,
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
      swipeSign: 1,
      progress: 1,
      armed: true,
      triggered: true,
    });
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('enters Task Mode on right-edge leftward swipe with swipeSign=-1 and rejects outward right-edge drag', () => {
    const onToggle = vi.fn();
    const onProgress = vi.fn();
    const view = render(h(SwipeHarness, { enabled: true, showTaskMode: false, onToggle, onSwipeProgress: onProgress }));
    const workspace = view.getByTestId('workspace-surface');

    // Start inside right edge zone (390 - 44 = 346; x = 370) and drag RIGHT (outward) -> canceled
    act(() => {
      dispatchTouch(workspace, 'touchstart', [{ identifier: 10, clientX: 370, clientY: 220, target: workspace }]);
      dispatchTouch(workspace, 'touchmove', [{ identifier: 10, clientX: 385, clientY: 220, target: workspace }]);
      dispatchTouch(workspace, 'touchend', []);
    });
    expect(onToggle).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();

    // Start inside right edge zone (x = 370) and drag LEFT -> enters with swipeSign=-1
    act(() => {
      dispatchTouch(workspace, 'touchstart', [{ identifier: 11, clientX: 370, clientY: 220, target: workspace }]);
      const earlyDrift = dispatchTouch(workspace, 'touchmove', [
        { identifier: 11, clientX: 370 - SWIPE_EARLY_PREVENT_DRIFT_PX - 1, clientY: 221, target: workspace },
      ]);
      expect(earlyDrift.defaultPrevented).toBe(true);
      dispatchTouch(workspace, 'touchmove', [{ identifier: 11, clientX: 240, clientY: 222, target: workspace }]);
    });

    expect(onProgress).toHaveBeenLastCalledWith({
      active: true,
      direction: 'enter',
      swipeSign: -1,
      progress: 1,
      armed: true,
      triggered: false,
    });

    act(() => {
      dispatchTouch(workspace, 'touchend', []);
    });
    expect(onProgress).toHaveBeenLastCalledWith({
      active: false,
      direction: 'enter',
      swipeSign: -1,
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

    // Drag leftward inside non-scrollable Task Mode surface exits with swipeSign=-1
    act(() => {
      dispatchTouch(body, 'touchstart', [{ identifier: 2, clientX: 280, clientY: 200, target: body }]);
      dispatchTouch(body, 'touchmove', [{ identifier: 2, clientX: 140, clientY: 202, target: body }]);
      dispatchTouch(body, 'touchend', []);
    });
    expect(onProgress).toHaveBeenLastCalledWith({
      active: false,
      direction: 'exit',
      swipeSign: -1,
      progress: 1,
      armed: true,
      triggered: true,
    });
    expect(onToggle).toHaveBeenCalledTimes(1);

    // Drag rightward inside non-scrollable Task Mode surface ALSO exits circularly with swipeSign=1
    act(() => {
      dispatchTouch(body, 'touchstart', [{ identifier: 3, clientX: 80, clientY: 200, target: body }]);
      dispatchTouch(body, 'touchmove', [{ identifier: 3, clientX: 230, clientY: 202, target: body }]);
      dispatchTouch(body, 'touchend', []);
    });
    expect(onProgress).toHaveBeenLastCalledWith({
      active: false,
      direction: 'exit',
      swipeSign: 1,
      progress: 1,
      armed: true,
      triggered: true,
    });
    expect(onToggle).toHaveBeenCalledTimes(2);

    // Pullback after locking rightward exit disarms cleanly instead of flipping polarity on touchcancel
    act(() => {
      dispatchTouch(body, 'touchstart', [{ identifier: 4, clientX: 100, clientY: 200, target: body }]);
      dispatchTouch(body, 'touchmove', [{ identifier: 4, clientX: 230, clientY: 200, target: body }]);
      dispatchTouch(body, 'touchmove', [{ identifier: 4, clientX: 90, clientY: 200, target: body }]);
    });
    expect(onProgress).toHaveBeenLastCalledWith({
      active: true,
      direction: 'exit',
      swipeSign: 1,
      progress: 0,
      armed: false,
      triggered: false,
    });
    act(() => {
      dispatchTouch(body, 'touchcancel', []);
    });
    expect(onProgress).toHaveBeenLastCalledWith(null);
    expect(onToggle).toHaveBeenCalledTimes(2);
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

    // Excluded surfaces (remote desktop, text input, plain textarea — while left-edge .xterm/.xterm-helper-textarea ARE allowed)
    for (const testId of ['rd-surface', 'text-input', 'plain-textarea']) {
      const target = view.getByTestId(testId);
      act(() => {
        dispatchTouch(target, 'touchstart', [{ identifier: 4, clientX: 10, clientY: 200, target }]);
        dispatchTouch(target, 'touchmove', [{ identifier: 4, clientX: 150, clientY: 200, target }]);
        dispatchTouch(target, 'touchend', []);
      });
    }
    expect(onToggle).not.toHaveBeenCalled();

    // Left-edge swipe over .xterm and .xterm-helper-textarea (<= 44px) DOES open Task Mode cleanly, whereas > 44px over .xterm stays ignored
    for (const testId of ['xterm-surface', 'xterm-helper']) {
      const target = view.getByTestId(testId);
      act(() => {
        dispatchTouch(target, 'touchstart', [{ identifier: 40, clientX: 60, clientY: 200, target }]);
        dispatchTouch(target, 'touchmove', [{ identifier: 40, clientX: 200, clientY: 200, target }]);
        dispatchTouch(target, 'touchend', []);
      });
    }
    expect(onToggle).not.toHaveBeenCalled();

    for (const testId of ['xterm-surface', 'xterm-helper']) {
      const target = view.getByTestId(testId);
      act(() => {
        dispatchTouch(target, 'touchstart', [{ identifier: 41, clientX: 18, clientY: 200, target }]);
        dispatchTouch(target, 'touchmove', [{ identifier: 41, clientX: 155, clientY: 200, target }]);
        dispatchTouch(target, 'touchend', []);
      });
    }
    expect(onToggle).toHaveBeenCalledTimes(2);
    onToggle.mockClear();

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
        [{ identifier: 1, clientX: SWIPE_LEFT_EDGE_ZONE_PX, clientY: 200, target: workspace }],
        { enabled: true, inTaskMode: false, document },
      ),
    ).toBe(true);

    expect(
      canReserveTaskModeSwipeStart(
        workspace,
        [{ identifier: 1, clientX: SWIPE_LEFT_EDGE_ZONE_PX + 1, clientY: 200, target: workspace }],
        { enabled: true, inTaskMode: false, document, viewportWidth: 390 },
      ),
    ).toBe(false);

    // Right edge (within SWIPE_RIGHT_EDGE_ZONE_PX = 44px) also reserves Task Mode enter, across narrow & wide viewports
    expect(
      canReserveTaskModeSwipeStart(
        workspace,
        [{ identifier: 1, clientX: 390 - SWIPE_RIGHT_EDGE_ZONE_PX, clientY: 200, target: workspace }],
        { enabled: true, inTaskMode: false, document, viewportWidth: 390 },
      ),
    ).toBe(true);
    expect(
      canReserveTaskModeSwipeStart(
        workspace,
        [{ identifier: 1, clientX: 390 - SWIPE_RIGHT_EDGE_ZONE_PX - 1, clientY: 200, target: workspace }],
        { enabled: true, inTaskMode: false, document, viewportWidth: 390 },
      ),
    ).toBe(false);
    expect(
      canReserveTaskModeSwipeStart(
        workspace,
        [{ identifier: 1, clientX: 320 - SWIPE_RIGHT_EDGE_ZONE_PX, clientY: 200, target: workspace }],
        { enabled: true, inTaskMode: false, document, viewportWidth: 320 },
      ),
    ).toBe(true);
    expect(
      canReserveTaskModeSwipeStart(
        workspace,
        [{ identifier: 1, clientX: 1024 - SWIPE_RIGHT_EDGE_ZONE_PX, clientY: 200, target: workspace }],
        { enabled: true, inTaskMode: false, document, viewportWidth: 1024 },
      ),
    ).toBe(true);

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

    // Inside Task Mode: middle of swipeable card yields to card cancel; either left or right edge zone (<= 44px) reserves Task Mode exit
    view.rerender(h(SwipeHarness, { enabled: true, showTaskMode: true, onToggle: vi.fn() }));
    const swipeableCard = view.getByTestId('task-mode-swipeable-card');
    expect(
      canReserveTaskModeSwipeStart(
        swipeableCard,
        [{ identifier: 1, clientX: 200, clientY: 200, target: swipeableCard }],
        { enabled: true, inTaskMode: true, document, viewportWidth: 390 },
      ),
    ).toBe(false);
    expect(
      canReserveTaskModeSwipeStart(
        swipeableCard,
        [{ identifier: 1, clientX: 20, clientY: 200, target: swipeableCard }],
        { enabled: true, inTaskMode: true, document, viewportWidth: 390 },
      ),
    ).toBe(true);
    expect(
      canReserveTaskModeSwipeStart(
        swipeableCard,
        [{ identifier: 1, clientX: 360, clientY: 200, target: swipeableCard }],
        { enabled: true, inTaskMode: true, document, viewportWidth: 390 },
      ),
    ).toBe(true);

    swipeBackHost.remove();
  });
});
