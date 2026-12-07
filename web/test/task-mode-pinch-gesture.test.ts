/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/preact';
import * as haptics from '../src/util/haptics.js';
import {
  computePinchInProgress,
  evaluatePinchInTrigger,
  hasPinchBlockingOverlay,
  isPinchTaskModeEligibleTarget,
  isPinchTouchSupported,
  markPinchTaskModeHintUsed,
  PINCH_TASK_MODE_HINT_USED_KEY,
  readPinchTaskModeHintUsed,
  type PinchGestureProgress,
  useTaskModePinchGesture,
} from '../src/task-mode-pinch-gesture.js';

interface MockTouchPoint {
  identifier?: number;
  clientX: number;
  clientY: number;
  target: EventTarget;
}

function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  touches: MockTouchPoint[],
  changedTouches?: MockTouchPoint[],
  cancelable = true,
): Event {
  const ev = new Event(type, { bubbles: true, cancelable });
  Object.defineProperty(ev, 'touches', {
    configurable: true,
    value: touches,
  });
  if (changedTouches) {
    Object.defineProperty(ev, 'changedTouches', {
      configurable: true,
      value: changedTouches,
    });
  }
  target.dispatchEvent(ev);
  return ev;
}

function PinchHarness({
  enabled = true,
  showTaskMode = false,
  withOpenModal = false,
  onToggle,
  onPinchUsed,
  onPinchProgress,
}: {
  enabled?: boolean;
  showTaskMode?: boolean;
  withOpenModal?: boolean;
  onToggle: () => void;
  onPinchUsed?: () => void;
  onPinchProgress?: (state: PinchGestureProgress | null) => void;
}) {
  useTaskModePinchGesture({
    enabled,
    showTaskMode,
    onToggleTaskMode: onToggle,
    onPinchUsed,
    onPinchProgress,
  });

  return h(
    'div',
    { 'data-testid': 'pinch-root' },
    h('div', { class: 'workspace-area', 'data-testid': 'workspace-surface' }, 'Workspace'),
    h('div', { class: 'remote-desktop-surface', 'data-testid': 'rd-surface' }, 'Remote'),
    h('div', { class: 'xterm', 'data-testid': 'xterm-surface' }, 'Terminal'),
    withOpenModal
      ? h('div', { class: 'fb-lightbox', 'data-testid': 'lightbox-surface' }, 'Lightbox')
      : null,
    withOpenModal
      ? h('div', { class: 'global-task-brief-hud-backdrop', 'data-testid': 'brief-surface' }, 'Brief')
      : null,
    withOpenModal
      ? h('div', { class: 'global-task-modal-backdrop', 'data-testid': 'tm-modal-backdrop' },
          h('div', { class: 'global-task-composer-dialog', role: 'dialog', 'data-testid': 'tm-composer-dialog' },
            h('div', { class: 'global-task-composer-header', 'data-testid': 'tm-composer-title' }, 'Quick Reply'),
          ),
        )
      : null,
    h('input', { 'data-testid': 'text-input', type: 'text' }),
  );
}

function UnmountingOverlayHarness({ onToggleSpy }: { onToggleSpy: (next: boolean) => void }) {
  const [open, setOpen] = useState(true);
  useTaskModePinchGesture({
    enabled: true,
    showTaskMode: open,
    onToggleTaskMode: () => {
      setOpen((prev) => {
        const next = !prev;
        onToggleSpy(next);
        return next;
      });
    },
  });

  return h(
    'div',
    { 'data-testid': 'harness-root' },
    h('div', { class: 'workspace-area', 'data-testid': 'workspace-surface' }, 'Workspace'),
    open
      ? h('div', { class: 'global-task-mode-overlay', 'data-testid': 'overlay-surface' }, 'Overlay')
      : null,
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
    // Deliberate threshold: ratio <= 0.56 AND delta >= 84px
    expect(evaluatePinchInTrigger(200, 110, 10)).toBe(true);
    expect(evaluatePinchInTrigger(200, 112, 10)).toBe(true);
    expect(evaluatePinchInTrigger(180, 96, 20)).toBe(true);
    // Slight pinches (old 0.74 ratio / 36px delta) must NOT trigger
    expect(evaluatePinchInTrigger(200, 148, 0)).toBe(false);
    expect(evaluatePinchInTrigger(200, 160, 0)).toBe(false);
    expect(evaluatePinchInTrigger(180, 100, 0)).toBe(false);
    expect(evaluatePinchInTrigger(140, 125, 0)).toBe(false);
    expect(evaluatePinchInTrigger(120, 210, 0)).toBe(false);
    expect(evaluatePinchInTrigger(24, 4, 0)).toBe(false);
    expect(evaluatePinchInTrigger(200, 100, 220)).toBe(false);
    expect(evaluatePinchInTrigger(Number.NaN, 50, 0)).toBe(false);
    expect(evaluatePinchInTrigger(200, -1, 0)).toBe(false);
  });

  it('filters eligible touch targets and excludes zoom/scroll/input/Task Mode modals and document-level blocking overlays', () => {
    const view = render(
      h(
        'div',
        null,
        h('div', { class: 'chat-log', 'data-testid': 'ok-chat' }),
        h('div', { class: 'global-task-mode-view', 'data-testid': 'ok-tm' }),
        h('div', { 'data-pinch-zoom-surface': 'true' }, h('div', { 'data-testid': 'no-zoom' })),
        h('div', { class: 'remote-desktop-panel' }, h('canvas', { 'data-testid': 'no-rd' })),
        h('div', { class: 'xterm' }, h('span', { 'data-testid': 'no-xterm' })),
        h('textarea', { 'data-testid': 'no-textarea' }),
        h('div', { contentEditable: 'true', 'data-testid': 'no-ce' }),
      ),
    );

    // Without any blocking modal open, workspace/task-mode surfaces are eligible while inline exclusions fail
    expect(hasPinchBlockingOverlay(document)).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('ok-chat'))).toBe(true);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('ok-tm'), { inTaskMode: true })).toBe(true);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('no-zoom'))).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('no-rd'))).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('no-xterm'))).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('no-textarea'))).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('no-ce'))).toBe(false);
    expect(isPinchTaskModeEligibleTarget(null)).toBe(false);

    // Mount a Task Mode quick-reply/add modal in the document -> blocks both the modal AND background surfaces
    const modalBackdrop = document.createElement('div');
    modalBackdrop.className = 'global-task-modal-backdrop';
    const composerDialog = document.createElement('div');
    composerDialog.className = 'global-task-composer-dialog';
    composerDialog.setAttribute('role', 'dialog');
    const modalTitle = document.createElement('strong');
    modalTitle.textContent = 'Add / Dispatch';
    composerDialog.appendChild(modalTitle);
    modalBackdrop.appendChild(composerDialog);
    document.body.appendChild(modalBackdrop);

    expect(hasPinchBlockingOverlay(document)).toBe(true);
    expect(isPinchTaskModeEligibleTarget(modalBackdrop, { inTaskMode: true })).toBe(false);
    expect(isPinchTaskModeEligibleTarget(modalTitle, { inTaskMode: true })).toBe(false);
    expect(isPinchTaskModeEligibleTarget(modalTitle.firstChild, { inTaskMode: true })).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('ok-tm'), { inTaskMode: true })).toBe(false);
    modalBackdrop.remove();
    expect(hasPinchBlockingOverlay(document)).toBe(false);
    expect(isPinchTaskModeEligibleTarget(view.getByTestId('ok-tm'), { inTaskMode: true })).toBe(true);

    // Mount lightbox / ask dialog / brief modal transiently and verify each blocks document-wide
    for (const cls of ['fb-lightbox', 'ask-dialog-overlay', 'global-task-brief-hud-backdrop']) {
      const overlay = document.createElement('div');
      overlay.className = cls;
      document.body.appendChild(overlay);
      expect(hasPinchBlockingOverlay(document)).toBe(true);
      expect(isPinchTaskModeEligibleTarget(overlay)).toBe(false);
      expect(isPinchTaskModeEligibleTarget(view.getByTestId('ok-chat'))).toBe(false);
      overlay.remove();
      expect(hasPinchBlockingOverlay(document)).toBe(false);
    }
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

  it('arms with haptic detent, supports hysteresis un-arming, commits on release, and leaves single-finger/pinch-out/slight-pinch untouched', () => {
    const onToggle = vi.fn();
    const onPinchUsed = vi.fn();
    const onPinchProgress = vi.fn();
    const hapticSpy = vi.spyOn(haptics, 'triggerHaptic').mockImplementation(() => {});
    const view = render(
      h(PinchHarness, { enabled: true, showTaskMode: false, onToggle, onPinchUsed, onPinchProgress }),
    );
    const surface = view.getByTestId('workspace-surface');

    // Single-finger scroll must not call preventDefault or trigger
    dispatchTouch(surface, 'touchstart', [{ clientX: 100, clientY: 100, target: surface }]);
    const singleMove = dispatchTouch(surface, 'touchmove', [{ clientX: 100, clientY: 220, target: surface }]);
    expect(singleMove.defaultPrevented).toBe(false);
    expect(onToggle).not.toHaveBeenCalled();
    expect(hapticSpy).not.toHaveBeenCalled();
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
    expect(hapticSpy).not.toHaveBeenCalled();
    dispatchTouch(surface, 'touchend', []);

    // Slight accidental pinch (200 -> 148, old threshold) does NOT arm or toggle on release
    dispatchTouch(surface, 'touchstart', [
      { clientX: 60, clientY: 200, target: surface },
      { clientX: 260, clientY: 200, target: surface },
    ]);
    dispatchTouch(surface, 'touchmove', [
      { clientX: 86, clientY: 200, target: surface },
      { clientX: 234, clientY: 200, target: surface },
    ]);
    expect(onPinchProgress).toHaveBeenLastCalledWith(expect.objectContaining({ active: true, armed: false }));
    expect(hapticSpy).not.toHaveBeenCalled();
    dispatchTouch(surface, 'touchend', []);
    expect(onToggle).not.toHaveBeenCalled();

    // Backing off after arming (hysteresis disarm) emits light haptic and does NOT switch on lift
    dispatchTouch(surface, 'touchstart', [
      { clientX: 60, clientY: 200, target: surface },
      { clientX: 260, clientY: 200, target: surface },
    ]);
    dispatchTouch(surface, 'touchmove', [
      { clientX: 110, clientY: 200, target: surface },
      { clientX: 210, clientY: 200, target: surface },
    ]);
    expect(hapticSpy).toHaveBeenCalledTimes(1);
    expect(hapticSpy).toHaveBeenLastCalledWith('medium', 20);
    expect(onPinchProgress).toHaveBeenLastCalledWith(expect.objectContaining({ active: true, armed: true, progress: 1 }));
    // Still inside hysteresis band (distance = 122 <= 128, delta = 78 >= 64) -> stays armed without duplicate haptic
    dispatchTouch(surface, 'touchmove', [
      { clientX: 99, clientY: 200, target: surface },
      { clientX: 221, clientY: 200, target: surface },
    ]);
    expect(hapticSpy).toHaveBeenCalledTimes(1);
    expect(onPinchProgress).toHaveBeenLastCalledWith(expect.objectContaining({ active: true, armed: true, progress: 1 }));
    // Spread past disarm band (distance = 140 > 128) -> un-arms with light haptic
    dispatchTouch(surface, 'touchmove', [
      { clientX: 90, clientY: 200, target: surface },
      { clientX: 230, clientY: 200, target: surface },
    ]);
    expect(hapticSpy).toHaveBeenCalledTimes(2);
    expect(hapticSpy).toHaveBeenLastCalledWith('light', 10);
    expect(onPinchProgress).toHaveBeenLastCalledWith(expect.objectContaining({ active: true, armed: false }));
    dispatchTouch(surface, 'touchend', []);
    expect(onToggle).not.toHaveBeenCalled();

    // System touchcancel while armed cancels safely without switching
    hapticSpy.mockClear();
    dispatchTouch(surface, 'touchstart', [
      { clientX: 60, clientY: 200, target: surface },
      { clientX: 260, clientY: 200, target: surface },
    ]);
    dispatchTouch(surface, 'touchmove', [
      { clientX: 110, clientY: 200, target: surface },
      { clientX: 210, clientY: 200, target: surface },
    ]);
    expect(hapticSpy).toHaveBeenCalledWith('medium', 20);
    dispatchTouch(surface, 'touchcancel', []);
    expect(onToggle).not.toHaveBeenCalled();

    // Deliberate two-finger pinch-in arms once (medium haptic), holds until finger lift, then commits toggle once
    hapticSpy.mockClear();
    dispatchTouch(surface, 'touchstart', [
      { identifier: 1, clientX: 60, clientY: 200, target: surface },
      { identifier: 2, clientX: 260, clientY: 200, target: surface },
    ]);
    const pinchInMove1 = dispatchTouch(surface, 'touchmove', [
      { identifier: 1, clientX: 120, clientY: 200, target: surface },
      { identifier: 2, clientX: 200, clientY: 200, target: surface },
    ]);
    const pinchInMove2 = dispatchTouch(surface, 'touchmove', [
      { identifier: 1, clientX: 130, clientY: 200, target: surface },
      { identifier: 2, clientX: 190, clientY: 200, target: surface },
    ]);
    expect(pinchInMove1.defaultPrevented).toBe(true);
    expect(pinchInMove2.defaultPrevented).toBe(true);
    expect(hapticSpy).toHaveBeenCalledTimes(1);
    expect(hapticSpy).toHaveBeenLastCalledWith('medium', 20);
    expect(onToggle).not.toHaveBeenCalled();

    // Lifting 1 finger commits toggle once with completion haptic
    dispatchTouch(surface, 'touchend', [{ identifier: 1, clientX: 130, clientY: 200, target: surface }]);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onPinchUsed).toHaveBeenCalledTimes(1);
    expect(hapticSpy).toHaveBeenCalledWith('success', 18);

    // Re-touching 2nd finger without lifting all fingers does not re-trigger
    dispatchTouch(
      surface,
      'touchstart',
      [
        { identifier: 1, clientX: 60, clientY: 200, target: surface },
        { identifier: 2, clientX: 260, clientY: 200, target: surface },
      ],
      [{ identifier: 2, clientX: 260, clientY: 200, target: surface }],
    );
    const ignoredMoveAfterTrigger = dispatchTouch(surface, 'touchmove', [
      { identifier: 1, clientX: 130, clientY: 200, target: surface },
      { identifier: 2, clientX: 190, clientY: 200, target: surface },
    ]);
    expect(ignoredMoveAfterTrigger.defaultPrevented).toBe(false);
    expect(onToggle).toHaveBeenCalledTimes(1);

    // Lifting all fingers allows a second pinch-in + release to toggle back
    dispatchTouch(surface, 'touchend', []);
    dispatchTouch(surface, 'touchstart', [
      { clientX: 60, clientY: 200, target: surface },
      { clientX: 260, clientY: 200, target: surface },
    ]);
    dispatchTouch(surface, 'touchmove', [
      { clientX: 130, clientY: 200, target: surface },
      { clientX: 190, clientY: 200, target: surface },
    ]);
    dispatchTouch(surface, 'touchend', []);
    expect(onToggle).toHaveBeenCalledTimes(2);
  });

  it('resets latch cleanly when the touched overlay unmounts mid-release and touchend only fires on the detached node (or is dropped before next touch)', async () => {
    const onToggleSpy = vi.fn();
    const view = render(h(UnmountingOverlayHarness, { onToggleSpy }));
    const overlay = view.getByTestId('overlay-surface');

    // Pinch inside overlay arms, then lifting 1 finger triggers & unmounts overlay before 2nd finger lifts
    await act(async () => {
      dispatchTouch(overlay, 'touchstart', [{ identifier: 1, clientX: 60, clientY: 200, target: overlay }], [{ identifier: 1, clientX: 60, clientY: 200, target: overlay }]);
      dispatchTouch(
        overlay,
        'touchstart',
        [
          { identifier: 1, clientX: 60, clientY: 200, target: overlay },
          { identifier: 2, clientX: 260, clientY: 200, target: overlay },
        ],
        [{ identifier: 2, clientX: 260, clientY: 200, target: overlay }],
      );
      dispatchTouch(overlay, 'touchmove', [
        { identifier: 1, clientX: 120, clientY: 200, target: overlay },
        { identifier: 2, clientX: 200, clientY: 200, target: overlay },
      ]);
      dispatchTouch(overlay, 'touchend', [{ identifier: 2, clientX: 200, clientY: 200, target: overlay }]);
    });

    expect(onToggleSpy).toHaveBeenCalledTimes(1);
    expect(onToggleSpy).toHaveBeenLastCalledWith(false);
    expect(overlay.isConnected).toBe(false);
    expect(view.queryByTestId('overlay-surface')).toBeNull();

    // Browser delivers final touchend(0) ONLY to the now-detached overlay node (never reaching document)
    await act(async () => {
      dispatchTouch(overlay, 'touchend', []);
    });

    // Next normal pinch + release on workspace must immediately re-open overlay
    const workspace = view.getByTestId('workspace-surface');
    await act(async () => {
      dispatchTouch(workspace, 'touchstart', [{ identifier: 3, clientX: 60, clientY: 200, target: workspace }], [{ identifier: 3, clientX: 60, clientY: 200, target: workspace }]);
      dispatchTouch(
        workspace,
        'touchstart',
        [
          { identifier: 3, clientX: 60, clientY: 200, target: workspace },
          { identifier: 4, clientX: 260, clientY: 200, target: workspace },
        ],
        [{ identifier: 4, clientX: 260, clientY: 200, target: workspace }],
      );
      dispatchTouch(workspace, 'touchmove', [
        { identifier: 3, clientX: 120, clientY: 200, target: workspace },
        { identifier: 4, clientX: 200, clientY: 200, target: workspace },
      ]);
      dispatchTouch(workspace, 'touchend', []);
    });
    expect(onToggleSpy).toHaveBeenCalledTimes(2);
    expect(onToggleSpy).toHaveBeenLastCalledWith(true);

    // Even if final touchend(0) is never delivered at all after unmount, a fresh touchstart(1) -> touchstart(2) recovers
    const secondOverlay = view.getByTestId('overlay-surface');
    await act(async () => {
      dispatchTouch(secondOverlay, 'touchstart', [{ identifier: 5, clientX: 60, clientY: 200, target: secondOverlay }], [{ identifier: 5, clientX: 60, clientY: 200, target: secondOverlay }]);
      dispatchTouch(
        secondOverlay,
        'touchstart',
        [
          { identifier: 5, clientX: 60, clientY: 200, target: secondOverlay },
          { identifier: 6, clientX: 260, clientY: 200, target: secondOverlay },
        ],
        [{ identifier: 6, clientX: 260, clientY: 200, target: secondOverlay }],
      );
      dispatchTouch(secondOverlay, 'touchmove', [
        { identifier: 5, clientX: 120, clientY: 200, target: secondOverlay },
        { identifier: 6, clientX: 200, clientY: 200, target: secondOverlay },
      ]);
      dispatchTouch(secondOverlay, 'touchend', [{ identifier: 6, clientX: 200, clientY: 200, target: secondOverlay }]);
    });
    expect(secondOverlay.isConnected).toBe(false);
    await act(async () => {
      dispatchTouch(workspace, 'touchstart', [{ identifier: 7, clientX: 60, clientY: 200, target: workspace }], [{ identifier: 7, clientX: 60, clientY: 200, target: workspace }]);
      dispatchTouch(
        workspace,
        'touchstart',
        [
          { identifier: 7, clientX: 60, clientY: 200, target: workspace },
          { identifier: 8, clientX: 260, clientY: 200, target: workspace },
        ],
        [{ identifier: 8, clientX: 260, clientY: 200, target: workspace }],
      );
      dispatchTouch(workspace, 'touchmove', [
        { identifier: 7, clientX: 120, clientY: 200, target: workspace },
        { identifier: 8, clientX: 200, clientY: 200, target: workspace },
      ]);
      dispatchTouch(workspace, 'touchend', []);
    });
    expect(onToggleSpy).toHaveBeenCalledTimes(4);
    expect(onToggleSpy).toHaveBeenLastCalledWith(true);
  });

  it('ignores pinch-in on excluded surfaces, open Task Mode modals, or when disabled', () => {
    const onToggle = vi.fn();
    const view = render(h(PinchHarness, { enabled: true, withOpenModal: false, onToggle }));

    for (const testId of ['rd-surface', 'xterm-surface', 'text-input']) {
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

    // Open blocking Task Mode modal/lightbox surfaces block even workspace background touches
    view.rerender(h(PinchHarness, { enabled: true, withOpenModal: true, onToggle }));
    for (const testId of [
      'workspace-surface',
      'lightbox-surface',
      'brief-surface',
      'tm-modal-backdrop',
      'tm-composer-dialog',
      'tm-composer-title',
    ]) {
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

    view.rerender(h(PinchHarness, { enabled: false, withOpenModal: false, onToggle }));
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

  it('computes normalized [0, 1] pinch-in progress accurately across valid, deadzone, pinch-out, and invalid inputs', () => {
    expect(computePinchInProgress(200, 200)).toBe(0);
    expect(computePinchInProgress(200, 240)).toBe(0);
    expect(computePinchInProgress(200, 189)).toBe(0);
    expect(computePinchInProgress(200, 188)).toBe(0);
    expect(computePinchInProgress(200, 150)).toBeCloseTo(0.5, 5);
    expect(computePinchInProgress(200, 112)).toBe(1);
    expect(computePinchInProgress(200, 80)).toBe(1);
    expect(computePinchInProgress(150, 66)).toBe(1);
    expect(computePinchInProgress(29, 10)).toBe(0);
    expect(computePinchInProgress(200, -5)).toBe(0);
    expect(computePinchInProgress(Number.NaN, 120)).toBe(0);
    expect(computePinchInProgress(200, Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('emits live onPinchProgress during inward pinch, falls back safely on zero viewport size, and clears on cancel/early-lift/overlay/disabled/unmount', () => {
    const onToggle = vi.fn();
    const onPinchProgress = vi.fn();
    const origW = window.innerWidth;
    const origH = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });

    try {
      const view = render(
        h(PinchHarness, { enabled: true, showTaskMode: false, onToggle, onPinchProgress }),
      );
      const surface = view.getByTestId('workspace-surface');

      // 1. Pinch-out emits zero progress events
      dispatchTouch(surface, 'touchstart', [
        { clientX: 140, clientY: 200, target: surface },
        { clientX: 260, clientY: 200, target: surface },
      ]);
      dispatchTouch(surface, 'touchmove', [
        { clientX: 100, clientY: 200, target: surface },
        { clientX: 300, clientY: 200, target: surface },
      ]);
      expect(onPinchProgress).not.toHaveBeenCalled();
      dispatchTouch(surface, 'touchend', []);

      // 2. Partial inward pinch emits normalized progress + armed: false + viewport % origin, then clears to null on early lift
      dispatchTouch(surface, 'touchstart', [
        { identifier: 1, clientX: 100, clientY: 400, target: surface },
        { identifier: 2, clientX: 300, clientY: 400, target: surface },
      ]);
      dispatchTouch(surface, 'touchmove', [
        { identifier: 1, clientX: 125, clientY: 400, target: surface },
        { identifier: 2, clientX: 275, clientY: 400, target: surface },
      ]);
      expect(onPinchProgress).toHaveBeenLastCalledWith({
        active: true,
        progress: expect.closeTo(0.5, 5),
        armed: false,
        centerXPercent: 50,
        centerYPercent: 50,
        triggered: false,
      });
      dispatchTouch(surface, 'touchend', [{ identifier: 1, clientX: 125, clientY: 400, target: surface }]);
      expect(onPinchProgress).toHaveBeenLastCalledWith(null);
      dispatchTouch(surface, 'touchend', []);

      // 3. Three fingers (>2) clears active progress cleanly
      dispatchTouch(surface, 'touchstart', [
        { identifier: 1, clientX: 100, clientY: 400, target: surface },
        { identifier: 2, clientX: 300, clientY: 400, target: surface },
      ]);
      dispatchTouch(surface, 'touchmove', [
        { identifier: 1, clientX: 125, clientY: 400, target: surface },
        { identifier: 2, clientX: 275, clientY: 400, target: surface },
      ]);
      dispatchTouch(surface, 'touchstart', [
        { identifier: 1, clientX: 125, clientY: 400, target: surface },
        { identifier: 2, clientX: 275, clientY: 400, target: surface },
        { identifier: 3, clientX: 200, clientY: 450, target: surface },
      ]);
      expect(onPinchProgress).toHaveBeenLastCalledWith(null);
      dispatchTouch(surface, 'touchend', []);

      // 4. Blocking overlay appearing mid-pinch clears progress without toggling
      dispatchTouch(surface, 'touchstart', [
        { identifier: 1, clientX: 100, clientY: 400, target: surface },
        { identifier: 2, clientX: 300, clientY: 400, target: surface },
      ]);
      dispatchTouch(surface, 'touchmove', [
        { identifier: 1, clientX: 125, clientY: 400, target: surface },
        { identifier: 2, clientX: 275, clientY: 400, target: surface },
      ]);
      view.rerender(h(PinchHarness, { enabled: true, withOpenModal: true, onToggle, onPinchProgress }));
      dispatchTouch(surface, 'touchmove', [
        { identifier: 1, clientX: 150, clientY: 400, target: surface },
        { identifier: 2, clientX: 250, clientY: 400, target: surface },
      ]);
      expect(onPinchProgress).toHaveBeenLastCalledWith(null);
      expect(onToggle).not.toHaveBeenCalled();
      dispatchTouch(surface, 'touchend', []);

      // 5. enabled=false mid-pinch clears progress cleanly
      view.rerender(h(PinchHarness, { enabled: true, withOpenModal: false, onToggle, onPinchProgress }));
      dispatchTouch(surface, 'touchstart', [
        { identifier: 1, clientX: 100, clientY: 400, target: surface },
        { identifier: 2, clientX: 300, clientY: 400, target: surface },
      ]);
      dispatchTouch(surface, 'touchmove', [
        { identifier: 1, clientX: 125, clientY: 400, target: surface },
        { identifier: 2, clientX: 275, clientY: 400, target: surface },
      ]);
      view.rerender(h(PinchHarness, { enabled: false, withOpenModal: false, onToggle, onPinchProgress }));
      expect(onPinchProgress).toHaveBeenLastCalledWith(null);
      dispatchTouch(surface, 'touchend', []);

      // 6. Zero viewport fallback defaults to 50% without NaN/Infinity & unmount clears progress
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 0 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 0 });
      view.rerender(h(PinchHarness, { enabled: true, withOpenModal: false, onToggle, onPinchProgress }));
      dispatchTouch(surface, 'touchstart', [
        { identifier: 1, clientX: 100, clientY: 400, target: surface },
        { identifier: 2, clientX: 300, clientY: 400, target: surface },
      ]);
      dispatchTouch(surface, 'touchmove', [
        { identifier: 1, clientX: 125, clientY: 400, target: surface },
        { identifier: 2, clientX: 275, clientY: 400, target: surface },
      ]);
      expect(onPinchProgress).toHaveBeenLastCalledWith({
        active: true,
        progress: expect.closeTo(0.5, 5),
        armed: false,
        centerXPercent: 50,
        centerYPercent: 50,
        triggered: false,
      });
      view.unmount();
      expect(onPinchProgress).toHaveBeenLastCalledWith(null);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origW });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origH });
    }
  });
});
