/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/preact';
import {
  evaluatePinchInTrigger,
  isPinchTaskModeEligibleTarget,
  isPinchTouchSupported,
  markPinchTaskModeHintUsed,
  PINCH_TASK_MODE_HINT_USED_KEY,
  readPinchTaskModeHintUsed,
  useTaskModePinchGesture,
} from '../src/task-mode-pinch-gesture.js';

interface MockTouchPoint {
  clientX: number;
  clientY: number;
  target: EventTarget;
}

function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  touches: MockTouchPoint[],
  cancelable = true,
): Event {
  const ev = new Event(type, { bubbles: true, cancelable });
  Object.defineProperty(ev, 'touches', {
    configurable: true,
    value: touches,
  });
  target.dispatchEvent(ev);
  return ev;
}

function PinchHarness({
  enabled = true,
  showTaskMode = false,
  onToggle,
  onPinchUsed,
}: {
  enabled?: boolean;
  showTaskMode?: boolean;
  onToggle: () => void;
  onPinchUsed?: () => void;
}) {
  useTaskModePinchGesture({
    enabled,
    showTaskMode,
    onToggleTaskMode: onToggle,
    onPinchUsed,
  });

  return h(
    'div',
    { 'data-testid': 'pinch-root' },
    h('div', { class: 'workspace-area', 'data-testid': 'workspace-surface' }, 'Workspace'),
    h('div', { class: 'fb-lightbox', 'data-testid': 'lightbox-surface' }, 'Lightbox'),
    h('div', { class: 'remote-desktop-surface', 'data-testid': 'rd-surface' }, 'Remote'),
    h('div', { class: 'xterm', 'data-testid': 'xterm-surface' }, 'Terminal'),
    h('div', { class: 'global-task-brief-hud-backdrop', 'data-testid': 'brief-surface' }, 'Brief'),
    h('input', { 'data-testid': 'text-input', type: 'text' }),
  );
}

describe('task-mode pinch gesture helpers', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    delete (window as { ontouchstart?: unknown }).ontouchstart;
    vi.restoreAllMocks();
  });

  it('evaluates pinch-in threshold, ratio, and pan drift accurately', () => {
    expect(evaluatePinchInTrigger(200, 120, 10)).toBe(true);
    expect(evaluatePinchInTrigger(160, 110, 20)).toBe(true);
    // Too small inward delta / jitter
    expect(evaluatePinchInTrigger(140, 125, 0)).toBe(false);
    // Pinch-out should never trigger
    expect(evaluatePinchInTrigger(120, 210, 0)).toBe(false);
    // Tiny initial touch separation should be ignored
    expect(evaluatePinchInTrigger(24, 4, 0)).toBe(false);
    // Large two-finger pan drift rejects accidental trigger
    expect(evaluatePinchInTrigger(200, 120, 220)).toBe(false);
    // Non-finite or negative inputs rejected
    expect(evaluatePinchInTrigger(Number.NaN, 50, 0)).toBe(false);
    expect(evaluatePinchInTrigger(200, -1, 0)).toBe(false);
  });

  it('filters eligible touch targets and excludes zoom/scroll/input/modal surfaces', () => {
    const view = render(
      h(
        'div',
        null,
        h('div', { class: 'chat-log', 'data-testid': 'ok-chat' }),
        h('div', { class: 'global-task-mode-view', 'data-testid': 'ok-tm' }),
        h('div', { class: 'fb-lightbox' }, h('img', { 'data-testid': 'no-lightbox' })),
        h('div', { 'data-pinch-zoom-surface': 'true' }, h('div', { 'data-testid': 'no-zoom' })),
        h('div', { class: 'remote-desktop-panel' }, h('canvas', { 'data-testid': 'no-rd' })),
        h('div', { class: 'xterm' }, h('span', { 'data-testid': 'no-xterm' })),
        h('div', { class: 'ask-dialog-overlay' }, h('div', { 'data-testid': 'no-ask' })),
        h('div', { class: 'global-task-brief-hud-backdrop' }, h('div', { 'data-testid': 'no-brief' })),
        h('textarea', { 'data-testid': 'no-textarea' }),
        h('div', { contentEditable: 'true', 'data-testid': 'no-ce' }),
      ),
    );

    expect(isPinchTaskModeEligibleTarget(view.getByTestId('ok-chat'))).toBe(true);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('ok-tm'), { inTaskMode: true })).toBe(true);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('no-lightbox'))).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('no-zoom'))).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('no-rd'))).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('no-xterm'))).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('no-ask'))).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('no-brief'))).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('no-textarea'))).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('no-ce'))).toBe(false);
    expect(isPinchTaskModeEligibleTarget(null)).toBe(false);
  });

  it('persists one-time hint dismissal in localStorage', () => {
    expect(readPinchTaskModeHintUsed()).toBe(false);
    markPinchTaskModeHintUsed();
    expect(localStorage.getItem(PINCH_TASK_MODE_HINT_USED_KEY)).toBe('1');
    expect(readPinchTaskModeHintUsed()).toBe(true);
  });

  it('detects touch/coarse-pointer support only when available', () => {
    expect(isPinchTouchSupported()).toBe(false);
    (window as { ontouchstart?: unknown }).ontouchstart = null;
    expect(isPinchTouchSupported()).toBe(true);
  });

  it('toggles once per two-finger pinch-in, resets on lift, and leaves single-finger/pinch-out untouched', () => {
    const onToggle = vi.fn();
    const onPinchUsed = vi.fn();
    const view = render(
      h(PinchHarness, { enabled: true, showTaskMode: false, onToggle, onPinchUsed }),
    );
    const surface = view.getByTestId('workspace-surface');

    // Single-finger scroll must not call preventDefault or trigger
    dispatchTouch(surface, 'touchstart', [{ clientX: 100, clientY: 100, target: surface }]);
    const singleMove = dispatchTouch(surface, 'touchmove', [{ clientX: 100, clientY: 220, target: surface }]);
    expect(singleMove.defaultPrevented).toBe(false);
    expect(onToggle).not.toHaveBeenCalled();
    dispatchTouch(surface, 'touchend', []);

    // Two-finger pinch-out must not call preventDefault or trigger
    dispatchTouch(surface, 'touchstart', [
      { clientX: 120, clientY: 200, target: surface },
      { clientX: 190, clientY: 200, target: surface },
    ]);
    const pinchOutMove = dispatchTouch(surface, 'touchmove', [
      { clientX: 80, clientY: 200, target: surface },
      { clientX: 250, clientY: 200, target: surface },
    ]);
    expect(pinchOutMove.defaultPrevented).toBe(false);
    expect(onToggle).not.toHaveBeenCalled();
    dispatchTouch(surface, 'touchend', []);

    // Two-finger pinch-in latches once even across repeated moves before fingers lift
    dispatchTouch(surface, 'touchstart', [
      { clientX: 60, clientY: 200, target: surface },
      { clientX: 260, clientY: 200, target: surface },
    ]);
    const pinchInMove1 = dispatchTouch(surface, 'touchmove', [
      { clientX: 120, clientY: 200, target: surface },
      { clientX: 200, clientY: 200, target: surface },
    ]);
    const pinchInMove2 = dispatchTouch(surface, 'touchmove', [
      { clientX: 140, clientY: 200, target: surface },
      { clientX: 180, clientY: 200, target: surface },
    ]);
    expect(pinchInMove1.defaultPrevented).toBe(true);
    expect(pinchInMove2.defaultPrevented).toBe(false);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onPinchUsed).toHaveBeenCalledTimes(1);

    // Lifting 1 finger then re-touching without lifting all fingers does not re-trigger
    dispatchTouch(surface, 'touchend', [{ clientX: 140, clientY: 200, target: surface }]);
    dispatchTouch(surface, 'touchstart', [
      { clientX: 60, clientY: 200, target: surface },
      { clientX: 260, clientY: 200, target: surface },
    ]);
    dispatchTouch(surface, 'touchmove', [
      { clientX: 130, clientY: 200, target: surface },
      { clientX: 190, clientY: 200, target: surface },
    ]);
    expect(onToggle).toHaveBeenCalledTimes(1);

    // Lifting all fingers allows a second pinch-in to toggle back
    dispatchTouch(surface, 'touchend', []);
    dispatchTouch(surface, 'touchstart', [
      { clientX: 60, clientY: 200, target: surface },
      { clientX: 260, clientY: 200, target: surface },
    ]);
    dispatchTouch(surface, 'touchmove', [
      { clientX: 130, clientY: 200, target: surface },
      { clientX: 190, clientY: 200, target: surface },
    ]);
    expect(onToggle).toHaveBeenCalledTimes(2);
  });

  it('ignores pinch-in on excluded surfaces or when disabled', () => {
    const onToggle = vi.fn();
    const view = render(h(PinchHarness, { enabled: true, onToggle }));

    for (const testId of ['lightbox-surface', 'rd-surface', 'xterm-surface', 'brief-surface', 'text-input']) {
      const target = view.getByTestId(testId);
      dispatchTouch(target, 'touchstart', [
        { clientX: 50, clientY: 180, target },
        { clientX: 250, clientY: 180, target },
      ]);
      dispatchTouch(target, 'touchmove', [
        { clientX: 120, clientY: 180, target },
        { clientX: 180, clientY: 180, target },
      ]);
      dispatchTouch(target, 'touchend', []);
    }
    expect(onToggle).not.toHaveBeenCalled();

    view.rerender(h(PinchHarness, { enabled: false, onToggle }));
    const workspace = view.getByTestId('workspace-surface');
    dispatchTouch(workspace, 'touchstart', [
      { clientX: 50, clientY: 180, target: workspace },
      { clientX: 250, clientY: 180, target: workspace },
    ]);
    dispatchTouch(workspace, 'touchmove', [
      { clientX: 120, clientY: 180, target: workspace },
      { clientX: 180, clientY: 180, target: workspace },
    ]);
    expect(onToggle).not.toHaveBeenCalled();
  });
});
