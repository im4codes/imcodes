/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { h } from 'preact';
import { act, cleanup, render } from '@testing-library/preact';
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
  }),
}));

import {
  formatMobileSwipeSessionLabel,
  splitMobileSwipeSessionLabel,
  MobileSwipeHud,
  MobileSwipeHudOverlay,
  resolveMobileSwipeTargets,
  type MobileSwipeHudOverlayHandle,
} from '../src/components/MobileSwipeHud.js';
import {
  getMobileSwipePreviewTab,
  setMobileSwipePreviewTab,
  subscribeMobileSwipePreviewTab,
  resolveMobileSwipePreviewTarget,
} from '../src/mobile-swipe-tab-preview.js';
import {
  MOBILE_DIRECT_SWIPE_DEFAULT_THRESHOLD_PX,
  MOBILE_DIRECT_SWIPE_START_PX,
  MOBILE_LONG_PRESS_DRAG_START_PX,
  MOBILE_LONG_PRESS_MS,
  MOBILE_LONG_PRESS_STILL_TOLERANCE_PX,
  MOBILE_NAV_GESTURE_ACTIVE_CLASS,
  MOBILE_NAVIGATION_GESTURE_KEYCAPS,
  MOBILE_SWIPE_HORIZONTAL_MAX_STEPS,
  MOBILE_SWIPE_PRIMARY_THRESHOLD_PX,
  MOBILE_SWIPE_STEP_BAND_HORIZONTAL_PX,
  MOBILE_SWIPE_STEP_BAND_VERTICAL_PX,
  MOBILE_SWIPE_STEP_HYSTERESIS_PX,
  MOBILE_SWIPE_VERTICAL_MAX_STEPS_DEFAULT,
  MOBILE_SWIPE_VERTICAL_MAX_STEPS_MEDIUM,
  MOBILE_SWIPE_VERTICAL_MAX_STEPS_TALL,
  TwoFingerSwipeTracker,
  attachMobileNavigationGestures,
  canHandleMobileNavigationGesture,
  canStartDirectHorizontalChatSwipe,
  getMobileNavigationGestureKeycaps,
  getMobileSwipeStepThresholdPx,
  isMobileNavigationGestureActive,
  resolveMobileDirectSwipeThresholdPx,
  resolveMobileSwipeVerticalMaxSteps,
  type MobileNavigationAction,
  type MobileNavigationGestureProgress,
  type TouchPointSnapshot,
} from '../src/mobile-navigation-gestures.js';

function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  touches: TouchPointSnapshot[],
  changedTouches: TouchPointSnapshot[] = [],
): Event {
  const evt = new Event(type, { bubbles: true, cancelable: true }) as Event & {
    touches: TouchPointSnapshot[];
    changedTouches: TouchPointSnapshot[];
  };
  Object.defineProperty(evt, 'touches', { configurable: true, value: touches });
  Object.defineProperty(evt, 'changedTouches', { configurable: true, value: changedTouches });
  target.dispatchEvent(evt);
  return evt;
}

describe('mobile-navigation-gestures', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
    document.documentElement.className = '';
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
  });

  it('removes 2F keycaps and formats single/multi-step keycaps cleanly', () => {
    expect(MOBILE_NAVIGATION_GESTURE_KEYCAPS).toEqual({
      serverPrev: ['↑'],
      serverNext: ['↓'],
      tabPrev: ['←'],
      tabNext: ['→'],
    });
    expect(JSON.stringify(MOBILE_NAVIGATION_GESTURE_KEYCAPS)).not.toContain('2F');
    expect(getMobileNavigationGestureKeycaps('serverPrev', 1)).toEqual(['↑']);
    expect(getMobileNavigationGestureKeycaps('serverNext', 3)).toEqual(['↓', '×3']);
    expect(getMobileNavigationGestureKeycaps('tabPrev', 2)).toEqual(['←', '×2']);
    expect(getMobileNavigationGestureKeycaps('tabNext', 1)).toEqual(['→']);
  });

  it('resolves vertical max steps from viewport height breakpoints', () => {
    expect(resolveMobileSwipeVerticalMaxSteps(undefined)).toBe(MOBILE_SWIPE_VERTICAL_MAX_STEPS_DEFAULT);
    expect(resolveMobileSwipeVerticalMaxSteps(568)).toBe(3);
    expect(resolveMobileSwipeVerticalMaxSteps(739)).toBe(3);
    expect(resolveMobileSwipeVerticalMaxSteps(740)).toBe(MOBILE_SWIPE_VERTICAL_MAX_STEPS_MEDIUM);
    expect(resolveMobileSwipeVerticalMaxSteps(799)).toBe(4);
    expect(resolveMobileSwipeVerticalMaxSteps(800)).toBe(MOBILE_SWIPE_VERTICAL_MAX_STEPS_TALL);
    expect(resolveMobileSwipeVerticalMaxSteps(932)).toBe(5);

    expect(getMobileSwipeStepThresholdPx(1, true)).toBe(MOBILE_SWIPE_PRIMARY_THRESHOLD_PX);
    expect(getMobileSwipeStepThresholdPx(2, true)).toBe(56 + MOBILE_SWIPE_STEP_BAND_VERTICAL_PX);
    expect(getMobileSwipeStepThresholdPx(5, true)).toBe(56 + 4 * MOBILE_SWIPE_STEP_BAND_VERTICAL_PX);
    expect(getMobileSwipeStepThresholdPx(2, false)).toBe(56 + MOBILE_SWIPE_STEP_BAND_HORIZONTAL_PX);
    expect(getMobileSwipeStepThresholdPx(3, false)).toBe(56 + 2 * MOBILE_SWIPE_STEP_BAND_HORIZONTAL_PX);
  });

  it.each([
    { label: 'swipe up -> serverPrev', direction: 'up' as const, dx: 0, dy: -70, expected: 'serverPrev' as const },
    { label: 'swipe down -> serverNext', direction: 'down' as const, dx: 0, dy: 70, expected: 'serverNext' as const },
    { label: 'swipe left -> tabPrev', direction: 'left' as const, dx: -70, dy: 0, expected: 'tabPrev' as const },
    { label: 'swipe right -> tabNext', direction: 'right' as const, dx: 70, dy: 0, expected: 'tabNext' as const },
  ])('recognizes 1-finger long-press + drag $label only on release past threshold', ({ direction, dx, dy, expected }) => {
    vi.useFakeTimers();
    const progressEvents: Array<MobileNavigationGestureProgress | null> = [];
    const tracker = new TwoFingerSwipeTracker({
      viewportHeight: 667,
      onProgress: (p) => progressEvents.push(p),
    });

    tracker.onTouchStart({ touches: [{ identifier: 1, clientX: 160, clientY: 300 }] });
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    expect(progressEvents).toEqual([]);

    // Move just past dragStartPx -> enters tracking unarmed
    const scaleStart = (MOBILE_LONG_PRESS_DRAG_START_PX + 4) / Math.hypot(dx, dy);
    expect(tracker.onTouchMove({
      touches: [{ identifier: 1, clientX: 160 + dx * scaleStart, clientY: 300 + dy * scaleStart }],
    })).toBeNull();
    expect(progressEvents.at(-1)).toMatchObject({
      direction,
      action: expected,
      threshold: MOBILE_SWIPE_PRIMARY_THRESHOLD_PX,
      armed: false,
      step: 0,
    });

    // Move past step-1 threshold -> arms step 1 without firing during touchmove
    expect(tracker.onTouchMove({
      touches: [{ identifier: 1, clientX: 160 + dx, clientY: 300 + dy }],
    })).toBeNull();
    expect(progressEvents.at(-1)).toMatchObject({
      direction,
      action: expected,
      progress: 1,
      armed: true,
      step: 1,
      maxSteps: 3,
    });

    // Triggers on release and clears HUD
    const trigger = tracker.evaluateTouchEnd({
      touches: [],
      changedTouches: [{ identifier: 1, clientX: 160 + dx, clientY: 300 + dy }],
    });
    expect(trigger).toEqual({ action: expected, step: 1 });
    expect(progressEvents.at(-1)).toBeNull();
  });

  it('triggers distinct edge-triggered haptics across long-press and direct horizontal state transitions, coalesced per frame', () => {
    vi.useFakeTimers();
    const vibrate = vi.fn(() => true);
    const originalVibrateDesc = Object.getOwnPropertyDescriptor(navigator, 'vibrate');
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });

    try {
      const tracker = new TwoFingerSwipeTracker({ viewportHeight: 844 });

      // 1) Long-press timer reaching long_press_ready without drag must NOT vibrate
      tracker.onTouchStart({ touches: [{ identifier: 1, clientX: 160, clientY: 300 }] });
      vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
      expect(vibrate).not.toHaveBeenCalled();

      // Drag past dragStartPx into unarmed step=0 -> medium (20ms) once
      tracker.onTouchMove({
        touches: [{ identifier: 1, clientX: 160 + MOBILE_LONG_PRESS_DRAG_START_PX + 4, clientY: 300 }],
      });
      expect(vibrate.mock.calls).toEqual([[20]]);

      // Moving further while staying unarmed in same direction does not repeat
      tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 196, clientY: 300 }] });
      expect(vibrate.mock.calls).toEqual([[20]]);

      // Cross step=1 threshold (56px) -> medium (16ms); staying in step=1 does not repeat
      tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 224, clientY: 300 }] }); // dx=64
      tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 230, clientY: 300 }] }); // dx=70
      expect(vibrate.mock.calls).toEqual([[20], [16]]);

      // Cross step=2 (100px) -> selection (12ms), step=3 (144px) -> selection (12ms)
      tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 266, clientY: 300 }] }); // dx=106 -> step 2
      tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 310, clientY: 300 }] }); // dx=150 -> step 3
      expect(vibrate.mock.calls).toEqual([[20], [16], [12], [12]]);

      // Jitter inside step-3 hysteresis (>= 144 - 8 = 136px) does not buzz
      tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 298, clientY: 300 }] }); // dx=138 -> still step 3
      expect(vibrate.mock.calls).toEqual([[20], [16], [12], [12]]);

      // Drop back to step=2 (< 136px) -> selection (12ms)
      tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 290, clientY: 300 }] }); // dx=130 -> step 2
      expect(vibrate.mock.calls).toEqual([[20], [16], [12], [12], [12]]);

      // Pull back inside primary threshold (< 48px, step 2 -> 0) -> light (10ms)
      tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 190, clientY: 300 }] }); // dx=30 -> step 0
      expect(vibrate.mock.calls).toEqual([[20], [16], [12], [12], [12], [10]]);

      // Change direction while unarmed (right -> up) -> light (10ms), then arm up -> medium (16ms), release -> success (18ms)
      tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 160, clientY: 270 }] }); // dy=-30 -> up, step 0
      tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 160, clientY: 230 }] }); // dy=-70 -> up, step 1
      expect(tracker.evaluateTouchEnd({
        touches: [],
        changedTouches: [{ identifier: 1, clientX: 160, clientY: 230 }],
      })).toEqual({ action: 'serverPrev', step: 1 });
      expect(vibrate.mock.calls).toEqual([[20], [16], [12], [12], [12], [10], [10], [16], [18]]);

      // 2) Single-frame jump from long_press_ready directly to step=2 emits ONLY ONE haptic (20ms), then success on release
      vibrate.mockClear();
      tracker.onTouchStart({ touches: [{ identifier: 2, clientX: 160, clientY: 400 }] });
      vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
      tracker.onTouchMove({ touches: [{ identifier: 2, clientX: 160, clientY: 280 }] }); // dy=-120 -> step 2
      expect(vibrate.mock.calls).toEqual([[20]]);
      expect(tracker.evaluateTouchEnd({
        touches: [],
        changedTouches: [{ identifier: 2, clientX: 160, clientY: 280 }],
      })).toEqual({ action: 'serverPrev', step: 2 });
      expect(vibrate.mock.calls).toEqual([[20], [18]]);

      // 3) Disarmed release, touchcancel, multi-finger lockout, and unavailable direction (maxSteps=0) emit NO commit/arm haptics
      vibrate.mockClear();
      tracker.onTouchStart({ touches: [{ identifier: 3, clientX: 160, clientY: 300 }] });
      vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
      tracker.onTouchMove({ touches: [{ identifier: 3, clientX: 160, clientY: 270 }] }); // tracking start (20)
      tracker.onTouchEnd({ touches: [], changedTouches: [{ identifier: 3, clientX: 160, clientY: 270 }] }); // disarmed -> no 18
      expect(vibrate.mock.calls).toEqual([[20]]);

      vibrate.mockClear();
      tracker.onTouchStart({ touches: [{ identifier: 4, clientX: 160, clientY: 300 }] });
      vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
      tracker.onTouchMove({ touches: [{ identifier: 4, clientX: 160, clientY: 220 }] }); // tracking start (20)
      tracker.onTouchCancel(); // cancel -> no 18
      expect(vibrate.mock.calls).toEqual([[20]]);

      // F1: Explicit unavailable direction (maxSteps=0) stays completely silent on HUD entry and when jumping from armed -> unavailable
      vibrate.mockClear();
      const lockedTracker = new TwoFingerSwipeTracker({
        viewportHeight: 844,
        getAvailableSteps: () => 0,
      });
      lockedTracker.onTouchStart({ touches: [{ identifier: 5, clientX: 160, clientY: 300 }] });
      vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
      lockedTracker.onTouchMove({ touches: [{ identifier: 5, clientX: 180, clientY: 300 }] }); // right maxSteps=0 -> silent
      lockedTracker.onTouchMove({ touches: [{ identifier: 5, clientX: 250, clientY: 300 }] }); // maxSteps=0 -> silent
      lockedTracker.onTouchMove({ touches: [{ identifier: 5, clientX: 160, clientY: 210 }] }); // up maxSteps=0 -> silent
      expect(lockedTracker.evaluateTouchEnd({ touches: [] })).toBeNull();
      expect(vibrate).not.toHaveBeenCalled();

      // Armed HUD jumping to an unavailable axis/direction stays silent, then resumes accurate feedback on return to an available direction
      vibrate.mockClear();
      const partialHudTracker = new TwoFingerSwipeTracker({
        viewportHeight: 844,
        getAvailableSteps: (dir) => (dir === 'right' ? 2 : 0),
      });
      partialHudTracker.onTouchStart({ touches: [{ identifier: 6, clientX: 160, clientY: 300 }] });
      vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
      partialHudTracker.onTouchMove({ touches: [{ identifier: 6, clientX: 180, clientY: 300 }] }); // tracking start right (20)
      partialHudTracker.onTouchMove({ touches: [{ identifier: 6, clientX: 230, clientY: 300 }] }); // arm right step=1 (16)
      partialHudTracker.onTouchMove({ touches: [{ identifier: 6, clientX: 160, clientY: 220 }] }); // jump to up (maxSteps=0) -> silent!
      expect(vibrate.mock.calls).toEqual([[20], [16]]);
      partialHudTracker.onTouchMove({ touches: [{ identifier: 6, clientX: 180, clientY: 300 }] }); // return to right step=0 -> light (10)
      partialHudTracker.onTouchMove({ touches: [{ identifier: 6, clientX: 230, clientY: 300 }] }); // re-arm right step=1 -> medium (16)
      partialHudTracker.onTouchMove({ touches: [{ identifier: 6, clientX: 160, clientY: 300 }] }); // center deadzone -> disarm light (10)
      expect(partialHudTracker.evaluateTouchEnd({ touches: [] })).toBeNull();
      expect(vibrate.mock.calls).toEqual([[20], [16], [10], [16], [10]]);

      // 4) Direct horizontal swipe inside .chat-view: engage -> arm -> disarm -> flip -> arm -> commit; vertical scroll & maxSteps=0 silent
      const chatPane = document.createElement('div');
      chatPane.className = 'chat-view';
      document.body.appendChild(chatPane);

      const directTracker = new TwoFingerSwipeTracker({
        viewportWidth: 390,
        canTrack: () => true,
        getAvailableSteps: (dir) => (dir === 'up' || dir === 'down' ? 0 : 1),
      });

      // Normal vertical scroll inside .chat-view -> ZERO haptics
      vibrate.mockClear();
      directTracker.onTouchStart({ touches: [{ identifier: 10, clientX: 200, clientY: 300, target: chatPane }] });
      directTracker.onTouchMove({ touches: [{ identifier: 10, clientX: 200, clientY: 200, target: chatPane }] });
      directTracker.evaluateTouchEnd({ touches: [], changedTouches: [{ identifier: 10, clientX: 200, clientY: 200, target: chatPane }] });
      expect(vibrate).not.toHaveBeenCalled();

      // Unavailable horizontal target -> ZERO haptics
      const blockedDirect = new TwoFingerSwipeTracker({
        viewportWidth: 390,
        getAvailableSteps: () => 0,
      });
      blockedDirect.onTouchStart({ touches: [{ identifier: 11, clientX: 280, clientY: 300, target: chatPane }] });
      blockedDirect.onTouchMove({ touches: [{ identifier: 11, clientX: 120, clientY: 300, target: chatPane }] });
      blockedDirect.evaluateTouchEnd({ touches: [], changedTouches: [{ identifier: 11, clientX: 120, clientY: 300, target: chatPane }] });
      expect(vibrate).not.toHaveBeenCalled();

      // Armed direct_horizontal jumping to unavailable opposite direction stays silent; center deadzone still disarms
      vibrate.mockClear();
      const oneWayDirect = new TwoFingerSwipeTracker({
        viewportWidth: 390,
        directSwipeThresholdPx: 110,
        getAvailableSteps: (dir) => (dir === 'right' ? 1 : 0), // only swipe left -> tabNext available
      });
      oneWayDirect.onTouchStart({ touches: [{ identifier: 16, clientX: 200, clientY: 300, target: chatPane }] });
      oneWayDirect.onTouchMove({ touches: [{ identifier: 16, clientX: 170, clientY: 300, target: chatPane }] }); // engage tabNext (10)
      oneWayDirect.onTouchMove({ touches: [{ identifier: 16, clientX: 80, clientY: 300, target: chatPane }] }); // arm tabNext (16)
      oneWayDirect.onTouchMove({ touches: [{ identifier: 16, clientX: 280, clientY: 300, target: chatPane }] }); // unavailable tabPrev -> silent!
      expect(vibrate.mock.calls).toEqual([[10], [16]]);
      oneWayDirect.onTouchMove({ touches: [{ identifier: 16, clientX: 80, clientY: 300, target: chatPane }] }); // re-arm tabNext (16)
      oneWayDirect.onTouchMove({ touches: [{ identifier: 16, clientX: 200, clientY: 300, target: chatPane }] }); // center deadzone -> disarm light (10)
      expect(oneWayDirect.evaluateTouchEnd({ touches: [] })).toBeNull();
      expect(vibrate.mock.calls).toEqual([[10], [16], [16], [10]]);

      // F2: Direct horizontal 8px hysteresis prevents oscillation at threshold=110 (111->109->111->109->111), disarms once <102, drops hysteresis on flip
      vibrate.mockClear();
      const hystProgress: Array<MobileNavigationGestureProgress | null> = [];
      const hystDirect = new TwoFingerSwipeTracker({
        viewportWidth: 390,
        directSwipeThresholdPx: 110,
        getAvailableSteps: () => 1,
        onProgress: (p) => hystProgress.push(p),
      });
      hystDirect.onTouchStart({ touches: [{ identifier: 17, clientX: 300, clientY: 300, target: chatPane }] });
      hystDirect.onTouchMove({ touches: [{ identifier: 17, clientX: 189, clientY: 300, target: chatPane }] }); // dx=-111 -> armed (16)
      hystDirect.onTouchMove({ touches: [{ identifier: 17, clientX: 191, clientY: 300, target: chatPane }] }); // dx=-109 (>=102) -> stays armed, silent
      hystDirect.onTouchMove({ touches: [{ identifier: 17, clientX: 189, clientY: 300, target: chatPane }] }); // dx=-111 -> stays armed, silent
      hystDirect.onTouchMove({ touches: [{ identifier: 17, clientX: 191, clientY: 300, target: chatPane }] }); // dx=-109 -> stays armed, silent
      hystDirect.onTouchMove({ touches: [{ identifier: 17, clientX: 189, clientY: 300, target: chatPane }] }); // dx=-111 -> stays armed, silent
      expect(hystProgress.at(-1)?.armed).toBe(true);
      expect(vibrate.mock.calls).toEqual([[16]]);

      // Pull below exit threshold (110 - 8 = 102) -> disarms once (light 10); micro-jitter back to 105 stays unarmed (needs 110)
      hystDirect.onTouchMove({ touches: [{ identifier: 17, clientX: 199, clientY: 300, target: chatPane }] }); // dx=-101 -> disarm (10)
      hystDirect.onTouchMove({ touches: [{ identifier: 17, clientX: 195, clientY: 300, target: chatPane }] }); // dx=-105 -> stays unarmed
      expect(hystProgress.at(-1)?.armed).toBe(false);
      expect(vibrate.mock.calls).toEqual([[16], [10]]);

      // Re-arm at 111 -> medium (16), then release inside hysteresis band at 105 -> commits tabNext + success (18)
      hystDirect.onTouchMove({ touches: [{ identifier: 17, clientX: 189, clientY: 300, target: chatPane }] }); // dx=-111 -> arm (16)
      hystDirect.onTouchMove({ touches: [{ identifier: 17, clientX: 195, clientY: 300, target: chatPane }] }); // dx=-105 -> still armed
      expect(hystProgress.at(-1)?.armed).toBe(true);
      expect(hystDirect.evaluateTouchEnd({
        touches: [],
        changedTouches: [{ identifier: 17, clientX: 195, clientY: 300, target: chatPane }],
      })).toEqual({ action: 'tabNext', step: 1 });
      expect(vibrate.mock.calls).toEqual([[16], [10], [16], [18]]);

      // Direction flip from armed left (-115) to right (+105 < 110) immediately drops hysteresis (unarmed), only arms at >=110 (+111)
      vibrate.mockClear();
      hystDirect.onTouchStart({ touches: [{ identifier: 18, clientX: 200, clientY: 300, target: chatPane }] });
      hystDirect.onTouchMove({ touches: [{ identifier: 18, clientX: 85, clientY: 300, target: chatPane }] }); // dx=-115 -> armed tabNext (16)
      hystDirect.onTouchMove({ touches: [{ identifier: 18, clientX: 305, clientY: 300, target: chatPane }] }); // dx=+105 -> flipped from armed to unarmed tabPrev -> light disarm (10)
      expect(hystProgress.at(-1)).toMatchObject({ swipeAction: 'tabPrev', armed: false, step: 0 });
      hystDirect.onTouchMove({ touches: [{ identifier: 18, clientX: 311, clientY: 300, target: chatPane }] }); // dx=+111 -> armed tabPrev (16)
      expect(hystProgress.at(-1)).toMatchObject({ swipeAction: 'tabPrev', armed: true, step: 1 });
      expect(hystDirect.evaluateTouchEnd({
        touches: [],
        changedTouches: [{ identifier: 18, clientX: 311, clientY: 300, target: chatPane }],
      })).toEqual({ action: 'tabPrev', step: 1 });
      expect(vibrate.mock.calls).toEqual([[16], [10], [16], [18]]);

      // Full direct horizontal lifecycle: engage (10) -> arm (16) -> disarm (10) -> flip unarmed (12) -> arm (16) -> commit (18)
      vibrate.mockClear();
      directTracker.onTouchStart({ touches: [{ identifier: 12, clientX: 200, clientY: 300, target: chatPane }] });
      directTracker.onTouchMove({ touches: [{ identifier: 12, clientX: 170, clientY: 300, target: chatPane }] }); // dx=-30 -> engage light (10)
      directTracker.onTouchMove({ touches: [{ identifier: 12, clientX: 80, clientY: 300, target: chatPane }] }); // dx=-120 -> arm medium (16)
      directTracker.onTouchMove({ touches: [{ identifier: 12, clientX: 140, clientY: 300, target: chatPane }] }); // dx=-60 -> disarm light (10)
      directTracker.onTouchMove({ touches: [{ identifier: 12, clientX: 240, clientY: 300, target: chatPane }] }); // dx=+40 -> flip tabPrev selection (12)
      directTracker.onTouchMove({ touches: [{ identifier: 12, clientX: 320, clientY: 300, target: chatPane }] }); // dx=+120 -> arm medium (16)
      expect(directTracker.evaluateTouchEnd({
        touches: [],
        changedTouches: [{ identifier: 12, clientX: 320, clientY: 300, target: chatPane }],
      })).toEqual({ action: 'tabPrev', step: 1 });
      expect(vibrate.mock.calls).toEqual([[10], [16], [10], [12], [16], [18]]);

      // Single-frame jump straight into armed direct_horizontal emits ONLY ONE medium (16ms), then success (18ms) on release
      vibrate.mockClear();
      directTracker.onTouchStart({ touches: [{ identifier: 13, clientX: 280, clientY: 300, target: chatPane }] });
      directTracker.onTouchMove({ touches: [{ identifier: 13, clientX: 140, clientY: 300, target: chatPane }] }); // dx=-140 -> armed immediately
      expect(vibrate.mock.calls).toEqual([[16]]);
      expect(directTracker.evaluateTouchEnd({
        touches: [],
        changedTouches: [{ identifier: 13, clientX: 140, clientY: 300, target: chatPane }],
      })).toEqual({ action: 'tabNext', step: 1 });
      expect(vibrate.mock.calls).toEqual([[16], [18]]);

      // Safe no-op when navigator.vibrate is missing or throws
      Object.defineProperty(navigator, 'vibrate', {
        configurable: true,
        value: () => { throw new Error('blocked'); },
      });
      expect(() => {
        directTracker.onTouchStart({ touches: [{ identifier: 14, clientX: 280, clientY: 300, target: chatPane }] });
        directTracker.onTouchMove({ touches: [{ identifier: 14, clientX: 140, clientY: 300, target: chatPane }] });
        directTracker.evaluateTouchEnd({
          touches: [],
          changedTouches: [{ identifier: 14, clientX: 140, clientY: 300, target: chatPane }],
        });
      }).not.toThrow();

      Object.defineProperty(navigator, 'vibrate', { configurable: true, value: undefined });
      expect(() => {
        directTracker.onTouchStart({ touches: [{ identifier: 15, clientX: 280, clientY: 300, target: chatPane }] });
        directTracker.onTouchMove({ touches: [{ identifier: 15, clientX: 140, clientY: 300, target: chatPane }] });
        directTracker.evaluateTouchEnd({
          touches: [],
          changedTouches: [{ identifier: 15, clientX: 140, clientY: 300, target: chatPane }],
        });
      }).not.toThrow();
    } finally {
      if (originalVibrateDesc) Object.defineProperty(navigator, 'vibrate', originalVibrateDesc);
      else delete (navigator as unknown as Record<string, unknown>).vibrate;
    }
  });

  it('tracks multi-level steps horizontally (max 3) and vertically (3 default, 4 at >=740px, 5 at >=800px)', () => {
    vi.useFakeTimers();
    const runDrag = (viewportHeight: number, dx: number, dy: number, availableSteps?: number) => {
      const progressEvents: Array<MobileNavigationGestureProgress | null> = [];
      const tracker = new TwoFingerSwipeTracker({
        viewportHeight,
        getAvailableSteps: availableSteps !== undefined ? () => availableSteps : undefined,
        onProgress: (p) => progressEvents.push(p),
      });
      tracker.onTouchStart({ touches: [{ identifier: 1, clientX: 180, clientY: 400 }] });
      vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
      tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 180 + dx, clientY: 400 + dy }] });
      const latest = progressEvents.at(-1);
      const trigger = tracker.evaluateTouchEnd({
        touches: [],
        changedTouches: [{ identifier: 1, clientX: 180 + dx, clientY: 400 + dy }],
      });
      return { latest, trigger };
    };

    // Horizontal maxes at 3 even on tall 900px screen
    expect(runDrag(900, 60, 0).trigger).toEqual({ action: 'tabNext', step: 1 });
    expect(runDrag(900, 105, 0).trigger).toEqual({ action: 'tabNext', step: 2 });
    expect(runDrag(900, 150, 0).trigger).toEqual({ action: 'tabNext', step: 3 });
    expect(runDrag(900, 260, 0).trigger).toEqual({ action: 'tabNext', step: 3 });
    expect(runDrag(900, -150, 0).latest?.horizontalMaxSteps).toBe(MOBILE_SWIPE_HORIZONTAL_MAX_STEPS);

    // Vertical: 667px -> 3 levels; 760px -> 4 levels; 844px -> 5 levels
    expect(runDrag(667, 0, 250).trigger).toEqual({ action: 'serverNext', step: 3 });
    expect(runDrag(760, 0, -250).trigger).toEqual({ action: 'serverPrev', step: 4 });
    expect(runDrag(844, 0, -245).trigger).toEqual({ action: 'serverPrev', step: 5 });

    // Available step count clamps max reached step cleanly and zero blocks triggers
    expect(runDrag(844, 0, 250, 2).trigger).toEqual({ action: 'serverNext', step: 2 });
    const zeroAvail = runDrag(844, 0, 150, 0);
    expect(zeroAvail.trigger).toBeNull();
    expect(zeroAvail.latest).toMatchObject({ direction: 'down', armed: false, step: 0, maxSteps: 0 });
  });

  it('applies boundary hysteresis so small hand jitter never oscillates tiers or falsely arms/disarms', () => {
    vi.useFakeTimers();
    const progressEvents: Array<MobileNavigationGestureProgress | null> = [];
    const tracker = new TwoFingerSwipeTracker({
      viewportHeight: 844,
      onProgress: (p) => progressEvents.push(p),
    });

    tracker.onTouchStart({ touches: [{ identifier: 1, clientX: 200, clientY: 400 }] });
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);

    // Cross into vertical step 2 (>= 102px)
    tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 200, clientY: 296 }] }); // dy = -104 -> step 2
    expect(progressEvents.at(-1)?.step).toBe(2);

    // Slight jitter back above 102 - 8 = 94px stays locked on step 2
    tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 200, clientY: 304 }] }); // dy = -96
    expect(progressEvents.at(-1)?.step).toBe(2);

    // Deliberate pull below hysteresis floor (93 < 94) drops to step 1
    tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 200, clientY: 307 }] }); // dy = -93
    expect(progressEvents.at(-1)?.step).toBe(1);

    // Minor jitter inside step-1 hysteresis (>= 56 - 8 = 48px) stays on step 1
    tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 200, clientY: 350 }] }); // dy = -50
    expect(progressEvents.at(-1)?.step).toBe(1);
    expect(progressEvents.at(-1)?.armed).toBe(true);

    // Pulling back further (< 48px) disarms cleanly and triggers nothing on release
    tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 200, clientY: 353 }] }); // dy = -47
    expect(progressEvents.at(-1)?.step).toBe(0);
    expect(progressEvents.at(-1)?.armed).toBe(false);
    expect(MOBILE_SWIPE_STEP_HYSTERESIS_PX).toBe(8);
    expect(tracker.evaluateTouchEnd({ touches: [] })).toBeNull();
    expect(progressEvents.at(-1)).toBeNull();
  });

  it('completely disables 2-finger and 3+ finger touches across idle, pending, ready, and active tracking', () => {
    vi.useFakeTimers();
    const progressEvents: Array<MobileNavigationGestureProgress | null> = [];
    const activeStates: boolean[] = [];
    const tracker = new TwoFingerSwipeTracker({
      viewportHeight: 844,
      onProgress: (p) => progressEvents.push(p),
      onActiveChange: (active) => activeStates.push(active),
    });

    // 1) Direct 2-finger swipe does nothing
    tracker.onTouchStart({
      touches: [
        { identifier: 1, clientX: 120, clientY: 200 },
        { identifier: 2, clientX: 180, clientY: 205 },
      ],
    });
    expect(tracker.onTouchMove({
      touches: [
        { identifier: 1, clientX: 120, clientY: 340 },
        { identifier: 2, clientX: 180, clientY: 345 },
      ],
    })).toBeNull();
    expect(tracker.evaluateTouchEnd({ touches: [] })).toBeNull();
    expect(progressEvents).toEqual([]);
    expect(activeStates).toEqual([]);

    // 2) Adding 2nd finger while actively tracking 1-finger drag immediately cancels HUD & locks out
    tracker.onTouchStart({ touches: [{ identifier: 1, clientX: 120, clientY: 200 }] });
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 120, clientY: 280 }] });
    expect(progressEvents.at(-1)?.armed).toBe(true);
    expect(tracker.isActive()).toBe(true);

    tracker.onTouchStart({
      touches: [
        { identifier: 1, clientX: 120, clientY: 280 },
        { identifier: 2, clientX: 180, clientY: 280 },
      ],
    });
    expect(tracker.isActive()).toBe(false);
    expect(progressEvents.at(-1)).toBeNull();
    expect(tracker.onTouchEnd({ touches: [{ identifier: 1, clientX: 120, clientY: 280 }] })).toBeNull();
    expect(tracker.onTouchEnd({ touches: [] })).toBeNull();

    // 3) 3-finger touch also locks out
    tracker.onTouchStart({
      touches: [
        { identifier: 1, clientX: 100, clientY: 200 },
        { identifier: 2, clientX: 150, clientY: 200 },
        { identifier: 3, clientX: 200, clientY: 200 },
      ],
    });
    expect(tracker.onTouchEnd({ touches: [] })).toBeNull();
  });

  it('ignores 1-finger scrolling, short jitter, diagonal ambiguity, and resets cleanly on touchcancel', () => {
    vi.useFakeTimers();
    const progressEvents: Array<MobileNavigationGestureProgress | null> = [];
    const tracker = new TwoFingerSwipeTracker({
      onProgress: (p) => progressEvents.push(p),
    });

    // Normal 1-finger scroll never shows HUD or triggers
    tracker.onTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 100 }] });
    expect(tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 100, clientY: 300 }] })).toBeNull();
    expect(tracker.onTouchEnd({ touches: [] })).toBeNull();
    expect(progressEvents).toEqual([]);

    // Diagonal ambiguity after long-press -> no direction, unarmed
    tracker.onTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 200 }] });
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 170, clientY: 265 }] });
    expect(progressEvents.at(-1)).toMatchObject({
      direction: null,
      action: null,
      armed: false,
      step: 0,
      progress: 0,
    });
    expect(tracker.onTouchEnd({ touches: [] })).toBeNull();

    // touchcancel while armed clears HUD and resets so next gesture works immediately
    tracker.onTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 200 }] });
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 100, clientY: 280 }] });
    expect(progressEvents.at(-1)?.armed).toBe(true);
    tracker.onTouchCancel();
    expect(progressEvents.at(-1)).toBeNull();

    tracker.onTouchStart({ touches: [{ identifier: 1, clientX: 100, clientY: 200 }] });
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    tracker.onTouchMove({ touches: [{ identifier: 1, clientX: 100, clientY: 280 }] });
    expect(tracker.onTouchEnd({ touches: [] })).toBe('serverNext');
  });

  it('blocks gestures when !isMobile or blocking overlays/surfaces are active', () => {
    const mainTarget = document.createElement('div');
    document.body.appendChild(mainTarget);

    expect(canHandleMobileNavigationGesture(mainTarget, { isMobile: false, document })).toBe(false);
    expect(canHandleMobileNavigationGesture(mainTarget, { isMobile: true, hasBlockingOverlay: true, document })).toBe(false);
    expect(canHandleMobileNavigationGesture(mainTarget, { isMobile: true, document })).toBe(true);

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    expect(canHandleMobileNavigationGesture(mainTarget, { isMobile: true, document })).toBe(false);
    dialog.remove();

    const sidebar = document.createElement('div');
    sidebar.className = 'mobile-sidebar-overlay open';
    document.body.appendChild(sidebar);
    expect(canHandleMobileNavigationGesture(mainTarget, { isMobile: true, document })).toBe(false);
    sidebar.remove();

    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: mainTarget });
    expect(canHandleMobileNavigationGesture(mainTarget, { isMobile: true, document })).toBe(false);
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });

    const input = document.createElement('textarea');
    document.body.appendChild(input);
    expect(canHandleMobileNavigationGesture(input, { isMobile: true, document })).toBe(false);
    input.remove();

    const serverBar = document.createElement('div');
    serverBar.className = 'mobile-server-bar';
    const serverBtn = document.createElement('button');
    serverBtn.className = 'mobile-server-btn';
    const latency = document.createElement('span');
    latency.className = 'mobile-server-latency';
    serverBtn.appendChild(latency);
    serverBar.appendChild(serverBtn);
    document.body.appendChild(serverBar);
    expect(canHandleMobileNavigationGesture(latency, { isMobile: true, document })).toBe(false);
    expect(canHandleMobileNavigationGesture(serverBtn, { isMobile: true, document })).toBe(false);
    expect(canHandleMobileNavigationGesture(mainTarget, { isMobile: true, document })).toBe(true);
    serverBar.remove();
  });

  it('attaches capture listeners only when isMobile is true and stays resilient to child stopPropagation', () => {
    vi.useFakeTimers();
    const desktopAction = vi.fn();
    const detachDesktop = attachMobileNavigationGestures({
      isMobile: false,
      onAction: desktopAction,
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    dispatchTouch(host, 'touchstart', [{ identifier: 1, clientX: 100, clientY: 200 }]);
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    dispatchTouch(host, 'touchmove', [{ identifier: 1, clientX: 100, clientY: 290 }]);
    dispatchTouch(host, 'touchend', []);
    expect(desktopAction).not.toHaveBeenCalled();
    detachDesktop();

    const mobileAction = vi.fn();
    host.addEventListener('touchend', (e) => e.stopPropagation());
    const detachMobile = attachMobileNavigationGestures({
      isMobile: true,
      viewportHeight: 844,
      onAction: mobileAction,
    });

    dispatchTouch(host, 'touchstart', [{ identifier: 1, clientX: 100, clientY: 300 }]);
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    dispatchTouch(host, 'touchmove', [{ identifier: 1, clientX: 100, clientY: 190 }]); // -110px -> step 2
    dispatchTouch(host, 'touchend', []);

    dispatchTouch(host, 'touchstart', [{ identifier: 2, clientX: 200, clientY: 200 }]);
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    dispatchTouch(host, 'touchmove', [{ identifier: 2, clientX: 280, clientY: 200 }]); // +80px -> step 1
    dispatchTouch(host, 'touchend', []);

    expect(mobileAction).toHaveBeenCalledTimes(2);
    expect(mobileAction).toHaveBeenNthCalledWith(1, 'serverPrev', 2);
    expect(mobileAction).toHaveBeenNthCalledWith(2, 'tabNext', 1);
    detachMobile();
  });

  it('F1: evaluates step from touchend changedTouches and never duplicates during touchmove', () => {
    vi.useFakeTimers();
    const actions: Array<{ action: MobileNavigationAction; step: number }> = [];
    const progressStates: Array<MobileNavigationGestureProgress | null> = [];
    const host = document.createElement('div');
    document.body.appendChild(host);
    const detach = attachMobileNavigationGestures({
      isMobile: true,
      viewportHeight: 844,
      onAction: (action, step) => actions.push({ action, step }),
      onProgress: (p) => progressStates.push(p),
    });

    dispatchTouch(host, 'touchstart', [{ identifier: 1, clientX: 120, clientY: 200 }]);
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    dispatchTouch(host, 'touchmove', [{ identifier: 1, clientX: 120, clientY: 225 }]);
    expect(actions).toEqual([]);
    expect(progressStates.at(-1)?.armed).toBe(false);
    dispatchTouch(host, 'touchend', [], [{ identifier: 1, clientX: 120, clientY: 355 }]); // 155px down -> step 3
    expect(actions).toEqual([{ action: 'serverNext', step: 3 }]);
    expect(progressStates.at(-1)).toBeNull();
    detach();
  });

  it('F2: blocks VoiceOverlay and sibling role-less fullscreen overlays/backdrops while allowing non-blocking chat-history-overlay', () => {
    const target = document.createElement('div');
    document.body.appendChild(target);

    const backdrop = document.createElement('div');
    backdrop.className = 'voice-overlay-backdrop';
    const overlay = document.createElement('div');
    overlay.className = 'voice-overlay';
    const ta = document.createElement('textarea');
    overlay.appendChild(ta);
    document.body.appendChild(backdrop);
    document.body.appendChild(overlay);
    expect(canHandleMobileNavigationGesture(ta, { isMobile: true, document })).toBe(false);
    overlay.remove();
    backdrop.remove();
    expect(canHandleMobileNavigationGesture(target, { isMobile: true, document })).toBe(true);

    for (const cls of [
      'mobile-server-menu',
      'ask-dialog-overlay',
      'fb-overlay',
      'mobile-fb-overlay',
      'fb-conflict-overlay',
      'html-fullscreen-preview',
      'onboarding-overlay',
      'openspec-auto-launcher-backdrop',
      'cloud-docs-modal-backdrop',
      'qp-backdrop',
      'controls-composer-backdrop',
      'peer-audit-overlay',
      'session-usage-backdrop',
      'modal-backdrop',
      'daemon-details-backdrop',
    ]) {
      const node = document.createElement('div');
      node.className = cls;
      document.body.appendChild(node);
      expect(canHandleMobileNavigationGesture(target, { isMobile: true, document })).toBe(false);
      node.remove();
    }

    const statusPill = document.createElement('div');
    statusPill.className = 'chat-history-overlay';
    document.body.appendChild(statusPill);
    expect(canHandleMobileNavigationGesture(target, { isMobile: true, document })).toBe(true);
  });

  it('decouples bottom drag/scroll control surfaces from mobile navigation', () => {
    const mainPane = document.createElement('div');
    mainPane.className = 'session-pane';
    document.body.appendChild(mainPane);

    for (const selectorSpec of [
      { cls: 'controls-wrapper' },
      { cls: 'mobile-controls' },
      { cls: 'subcard-bar' },
      { cls: 'subsession-bar' },
      { cls: 'subsession-strip' },
      { cls: 'subcard-scroll' },
      { cls: 'subsession-row-with-close' },
      { cls: 'subsession-close-all-strip' },
      { cls: 'team-discussion-bottom' },
      { cls: 'shortcuts-row' },
      { cls: 'shortcuts' },
      { cls: 'shortcuts-meta-scroll' },
      { cls: 'shortcut-dpad' },
      { cls: 'tab-bar' },
      { attr: ['data-mobile-gesture-ignore', 'true'] as const },
      { cls: 'resize-hover-surface' },
      { attr: ['data-resize-handle', 'true'] as const },
    ]) {
      const container = document.createElement('div');
      if ('cls' in selectorSpec && selectorSpec.cls) container.className = selectorSpec.cls;
      if ('attr' in selectorSpec && selectorSpec.attr) {
        container.setAttribute(selectorSpec.attr[0], selectorSpec.attr[1]);
      }
      const btn = document.createElement('button');
      const textNode = document.createTextNode('item');
      btn.appendChild(textNode);
      container.appendChild(btn);
      document.body.appendChild(container);

      expect(canHandleMobileNavigationGesture(container, { isMobile: true, document })).toBe(false);
      expect(canHandleMobileNavigationGesture(btn, { isMobile: true, document })).toBe(false);
      expect(canHandleMobileNavigationGesture(textNode, { isMobile: true, document })).toBe(false);
      expect(canHandleMobileNavigationGesture(mainPane, { isMobile: true, document })).toBe(true);
      container.remove();
    }
  });

  it('recovers across consecutive swipes on DOM unmount, blur, and visibilitychange', () => {
    vi.useFakeTimers();
    const actions: Array<{ action: MobileNavigationAction; step: number }> = [];
    let currentPane = document.createElement('div');
    currentPane.className = 'session-pane';
    document.body.appendChild(currentPane);

    const detach = attachMobileNavigationGestures({
      isMobile: true,
      viewportHeight: 844,
      onAction: (action, step) => {
        actions.push({ action, step });
        currentPane.remove();
        currentPane = document.createElement('div');
        currentPane.className = 'session-pane';
        document.body.appendChild(currentPane);
      },
    });

    dispatchTouch(currentPane, 'touchstart', [{ identifier: 1, clientX: 250, clientY: 300, target: currentPane }]);
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    dispatchTouch(currentPane, 'touchmove', [{ identifier: 1, clientX: 135, clientY: 300, target: currentPane }]); // 115px left -> step 2
    dispatchTouch(currentPane, 'touchend', []);
    expect(actions).toEqual([{ action: 'tabPrev', step: 2 }]);

    // Interrupted sequence heals cleanly on blur
    dispatchTouch(currentPane, 'touchstart', [{ identifier: 2, clientX: 100, clientY: 300, target: currentPane }]);
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    dispatchTouch(currentPane, 'touchmove', [{ identifier: 2, clientX: 100, clientY: 220, target: currentPane }]);
    expect(isMobileNavigationGestureActive(document)).toBe(true);
    window.dispatchEvent(new Event('blur'));
    expect(isMobileNavigationGestureActive(document)).toBe(false);

    // Next sequence heals after visibilitychange
    dispatchTouch(currentPane, 'touchstart', [{ identifier: 3, clientX: 100, clientY: 300, target: currentPane }]);
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    dispatchTouch(currentPane, 'touchmove', [{ identifier: 3, clientX: 100, clientY: 140, target: currentPane }]); // 160px up -> step 3
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(isMobileNavigationGestureActive(document)).toBe(false);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));

    dispatchTouch(currentPane, 'touchstart', [{ identifier: 4, clientX: 100, clientY: 300, target: currentPane }]);
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    dispatchTouch(currentPane, 'touchmove', [{ identifier: 4, clientX: 100, clientY: 380, target: currentPane }]);
    dispatchTouch(currentPane, 'touchend', []);
    expect(actions).toEqual([
      { action: 'tabPrev', step: 2 },
      { action: 'serverNext', step: 1 },
    ]);
    detach();
  });

  it('calls preventDefault and sets active class during 1-finger long-press drag while leaving normal scroll unintercepted', () => {
    vi.useFakeTimers();
    const pane = document.createElement('div');
    pane.className = 'chat-view';
    document.body.appendChild(pane);

    const actions: Array<{ action: MobileNavigationAction; step: number }> = [];
    const progressLog: Array<MobileNavigationGestureProgress | null> = [];
    const detach = attachMobileNavigationGestures({
      isMobile: true,
      viewportHeight: 667,
      onAction: (action, step) => actions.push({ action, step }),
      onProgress: (p) => progressLog.push(p),
    });

    // Normal 1-finger scroll -> NEVER calls preventDefault
    const s1 = dispatchTouch(pane, 'touchstart', [{ identifier: 1, clientX: 100, clientY: 300 }]);
    const m1 = dispatchTouch(pane, 'touchmove', [{ identifier: 1, clientX: 100, clientY: 200 }]);
    const e1 = dispatchTouch(pane, 'touchend', [], [{ identifier: 1, clientX: 100, clientY: 180 }]);
    expect(s1.defaultPrevented).toBe(false);
    expect(m1.defaultPrevented).toBe(false);
    expect(e1.defaultPrevented).toBe(false);
    expect(isMobileNavigationGestureActive(document)).toBe(false);
    expect(actions).toEqual([]);

    // Active 1-finger long-press + drag
    const startEvt = dispatchTouch(pane, 'touchstart', [{ identifier: 7, clientX: 160, clientY: 300 }]);
    expect(startEvt.defaultPrevented).toBe(false);
    dispatchTouch(pane, 'touchmove', [{ identifier: 7, clientX: 163, clientY: 297 }]);
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    expect(isMobileNavigationGestureActive(document)).toBe(false);

    const dragStartEvt = dispatchTouch(pane, 'touchmove', [{
      identifier: 7,
      clientX: 163,
      clientY: 297 - (MOBILE_LONG_PRESS_DRAG_START_PX + 6),
    }]);
    expect(dragStartEvt.defaultPrevented).toBe(true);
    expect(document.documentElement.classList.contains(MOBILE_NAV_GESTURE_ACTIVE_CLASS)).toBe(true);
    expect(progressLog.at(-1)?.direction).toBe('up');
    expect(progressLog.at(-1)?.armed).toBe(false);

    const dragArmEvt = dispatchTouch(pane, 'touchmove', [{ identifier: 7, clientX: 163, clientY: 297 - 80 }]);
    expect(dragArmEvt.defaultPrevented).toBe(true);
    expect(progressLog.at(-1)?.armed).toBe(true);

    const endEvt = dispatchTouch(pane, 'touchend', [], [{ identifier: 7, clientX: 163, clientY: 297 - 80 }]);
    expect(endEvt.defaultPrevented).toBe(true);
    expect(actions).toEqual([{ action: 'serverPrev', step: 1 }]);
    expect(isMobileNavigationGestureActive(document)).toBe(false);
    expect(progressLog.at(-1)).toBeNull();
    detach();
  });

  it('never triggers on long-press without swipe, sub-threshold drag, diagonal drag, or immediate swipe before long-press', () => {
    vi.useFakeTimers();
    const pane = document.createElement('div');
    pane.className = 'chat-view';
    document.body.appendChild(pane);

    const actions: string[] = [];
    const progressLog: Array<MobileNavigationGestureProgress | null> = [];
    const detach = attachMobileNavigationGestures({
      isMobile: true,
      onAction: (a) => actions.push(a),
      onProgress: (p) => progressLog.push(p),
    });

    // 1) Long-press hold without dragging
    dispatchTouch(pane, 'touchstart', [{ identifier: 1, clientX: 150, clientY: 300 }]);
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS + 100);
    dispatchTouch(pane, 'touchend', []);
    expect(actions).toEqual([]);
    expect(progressLog).toEqual([]);

    // 2) Drag past tolerance before timer expires
    dispatchTouch(pane, 'touchstart', [{ identifier: 2, clientX: 150, clientY: 300 }]);
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS - 100);
    dispatchTouch(pane, 'touchmove', [{ identifier: 2, clientX: 150, clientY: 300 - (MOBILE_LONG_PRESS_STILL_TOLERANCE_PX + 10) }]);
    vi.advanceTimersByTime(200);
    dispatchTouch(pane, 'touchmove', [{ identifier: 2, clientX: 150, clientY: 180 }]);
    dispatchTouch(pane, 'touchend', []);
    expect(actions).toEqual([]);
    expect(progressLog).toEqual([]);

    // 3) Long-press + drag < threshold -> HUD opens, release cancels without switch
    dispatchTouch(pane, 'touchstart', [{ identifier: 3, clientX: 150, clientY: 300 }]);
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    dispatchTouch(pane, 'touchmove', [{ identifier: 3, clientX: 150, clientY: 265 }]);
    expect(progressLog.at(-1)?.armed).toBe(false);
    dispatchTouch(pane, 'touchend', []);
    expect(actions).toEqual([]);
    expect(progressLog.at(-1)).toBeNull();

    // 4) Long-press + diagonal drag -> unarmed
    dispatchTouch(pane, 'touchstart', [{ identifier: 4, clientX: 150, clientY: 300 }]);
    vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS);
    dispatchTouch(pane, 'touchmove', [{ identifier: 4, clientX: 225, clientY: 370 }]);
    expect(progressEventsArmed(progressLog)).toBe(false);
    dispatchTouch(pane, 'touchend', []);
    expect(actions).toEqual([]);

    detach();
  });

  it('ignores 1-finger long-press + drag inside inputs, controls, and editable elements, and cleans timer on detach', () => {
    vi.useFakeTimers();
    const controls = document.createElement('div');
    controls.className = 'controls-wrapper';
    const controlsInput = document.createElement('div');
    controlsInput.className = 'controls-input';
    controls.appendChild(controlsInput);

    const standaloneInput = document.createElement('input');
    const standaloneTextarea = document.createElement('textarea');
    const standaloneSelect = document.createElement('select');
    const editableDiv = document.createElement('div');
    editableDiv.setAttribute('contenteditable', 'true');

    document.body.append(controls, standaloneInput, standaloneTextarea, standaloneSelect, editableDiv);

    const actions: string[] = [];
    const progressLog: Array<MobileNavigationGestureProgress | null> = [];
    const detach = attachMobileNavigationGestures({
      isMobile: true,
      onAction: (a) => actions.push(a),
      onProgress: (p) => progressLog.push(p),
    });

    for (const el of [controls, controlsInput, standaloneInput, standaloneTextarea, standaloneSelect, editableDiv]) {
      expect(canHandleMobileNavigationGesture(el, { isMobile: true, document })).toBe(false);
      const s = dispatchTouch(el, 'touchstart', [{ identifier: 1, clientX: 120, clientY: 300 }]);
      vi.advanceTimersByTime(MOBILE_LONG_PRESS_MS + 50);
      const m = dispatchTouch(el, 'touchmove', [{ identifier: 1, clientX: 120, clientY: 180 }]);
      const e = dispatchTouch(el, 'touchend', []);
      expect(s.defaultPrevented).toBe(false);
      expect(m.defaultPrevented).toBe(false);
      expect(e.defaultPrevented).toBe(false);
      expect(isMobileNavigationGestureActive(document)).toBe(false);
    }

    expect(actions).toEqual([]);
    expect(progressLog).toEqual([]);

    const pane = document.createElement('div');
    pane.className = 'chat-view';
    document.body.appendChild(pane);
    dispatchTouch(pane, 'touchstart', [{ identifier: 9, clientX: 120, clientY: 300 }]);
    vi.advanceTimersByTime(100);
    detach();
    vi.advanceTimersByTime(500);
    expect(isMobileNavigationGestureActive(document)).toBe(false);
  });

  it('resolves responsive direct horizontal swipe thresholds and rejects < threshold', () => {
    expect(resolveMobileDirectSwipeThresholdPx(undefined)).toBe(MOBILE_DIRECT_SWIPE_DEFAULT_THRESHOLD_PX);
    expect(resolveMobileDirectSwipeThresholdPx(320)).toBe(108);
    expect(resolveMobileDirectSwipeThresholdPx(375)).toBe(108);
    expect(resolveMobileDirectSwipeThresholdPx(390)).toBe(109);
    expect(resolveMobileDirectSwipeThresholdPx(430)).toBe(120);
    expect(resolveMobileDirectSwipeThresholdPx(768)).toBe(152);
    expect(resolveMobileDirectSwipeThresholdPx(390, 140)).toBe(140);
  });

  it('supports direct horizontal left/right tab swipe inside .chat-view without waiting 380ms and rejects sub-threshold, diagonal, and horizontal scrollers', () => {
    vi.useFakeTimers();
    const wrap = document.createElement('div');
    wrap.className = 'chat-view-wrap';
    const pane = document.createElement('div');
    pane.className = 'chat-view';
    const msg = document.createElement('div');
    msg.className = 'chat-event';
    const pre = document.createElement('pre');
    Object.defineProperty(pre, 'scrollWidth', { configurable: true, value: 640 });
    Object.defineProperty(pre, 'clientWidth', { configurable: true, value: 300 });
    msg.appendChild(pre);
    pane.appendChild(msg);
    wrap.appendChild(pane);

    const previewPane = document.createElement('div');
    previewPane.className = 'chat-view chat-view-preview';
    const nonChatPane = document.createElement('div');
    nonChatPane.className = 'session-pane';
    document.body.append(wrap, previewPane, nonChatPane);

    expect(canStartDirectHorizontalChatSwipe(msg)).toBe(true);
    expect(canStartDirectHorizontalChatSwipe(pre)).toBe(false);
    expect(canStartDirectHorizontalChatSwipe(previewPane)).toBe(false);
    expect(canStartDirectHorizontalChatSwipe(nonChatPane)).toBe(false);

    const actions: Array<{ action: MobileNavigationAction; step: number }> = [];
    const progressLog: Array<MobileNavigationGestureProgress | null> = [];
    const detach = attachMobileNavigationGestures({
      isMobile: true,
      viewportWidth: 390,
      onAction: (action, step) => actions.push({ action, step }),
      onProgress: (p) => progressLog.push(p),
    });

    // 1) Fast direct left swipe (dx = -130 in < 100ms) -> tabNext (right tab)
    dispatchTouch(msg, 'touchstart', [{ identifier: 1, clientX: 280, clientY: 300, target: msg }]);
    vi.advanceTimersByTime(30);
    // Intermediate horizontal movement past stillTolerance (14px) and past START_PX (24px) shows direct arrow immediately
    const earlyMove = dispatchTouch(msg, 'touchmove', [{ identifier: 1, clientX: 266, clientY: 300, target: msg }]);
    expect(earlyMove.defaultPrevented).toBe(false);
    const startDirect = dispatchTouch(msg, 'touchmove', [{
      identifier: 1,
      clientX: 280 - (MOBILE_DIRECT_SWIPE_START_PX + 6),
      clientY: 300,
      target: msg,
    }]);
    expect(startDirect.defaultPrevented).toBe(true);
    expect(progressLog.at(-1)).toMatchObject({
      mode: 'direct_horizontal',
      direction: 'left',
      swipeAction: 'tabNext',
      action: 'tabNext',
      armed: false,
      step: 0,
      threshold: 109,
    });

    // Cross commit threshold -> armed=true, step=1
    vi.advanceTimersByTime(50);
    dispatchTouch(msg, 'touchmove', [{ identifier: 1, clientX: 150, clientY: 305, target: msg }]);
    expect(progressLog.at(-1)).toMatchObject({
      mode: 'direct_horizontal',
      direction: 'left',
      swipeAction: 'tabNext',
      action: 'tabNext',
      armed: true,
      step: 1,
      progress: 1,
    });
    expect(actions).toEqual([]);
    const endLeft = dispatchTouch(msg, 'touchend', [], [{ identifier: 1, clientX: 150, clientY: 305, target: msg }]);
    expect(endLeft.defaultPrevented).toBe(true);
    expect(actions).toEqual([{ action: 'tabNext', step: 1 }]);
    expect(progressLog.at(-1)).toBeNull();

    // 2) Fast direct right swipe (dx = +130 in < 100ms) -> tabPrev (left tab)
    dispatchTouch(msg, 'touchstart', [{ identifier: 2, clientX: 80, clientY: 300, target: msg }]);
    vi.advanceTimersByTime(60);
    dispatchTouch(msg, 'touchmove', [{ identifier: 2, clientX: 210, clientY: 304, target: msg }]);
    expect(progressLog.at(-1)).toMatchObject({
      mode: 'direct_horizontal',
      direction: 'right',
      swipeAction: 'tabPrev',
      action: 'tabPrev',
      armed: true,
      step: 1,
    });
    dispatchTouch(msg, 'touchend', [], [{ identifier: 2, clientX: 210, clientY: 304, target: msg }]);
    expect(actions).toEqual([
      { action: 'tabNext', step: 1 },
      { action: 'tabPrev', step: 1 },
    ]);

    // 3) Small horizontal swipe (~56px < 109px threshold) shows unarmed indicator and never switches
    dispatchTouch(msg, 'touchstart', [{ identifier: 3, clientX: 220, clientY: 300, target: msg }]);
    vi.advanceTimersByTime(40);
    dispatchTouch(msg, 'touchmove', [{ identifier: 3, clientX: 164, clientY: 302, target: msg }]);
    expect(progressLog.at(-1)).toMatchObject({
      mode: 'direct_horizontal',
      swipeAction: 'tabNext',
      armed: false,
      step: 0,
    });
    dispatchTouch(msg, 'touchend', [], [{ identifier: 3, clientX: 164, clientY: 302, target: msg }]);
    expect(actions).toHaveLength(2);
    expect(progressLog.at(-1)).toBeNull();

    // 4) Diagonal scroll locks out immediately without triggering
    const logLenBeforeDiag = progressLog.length;
    dispatchTouch(msg, 'touchstart', [{ identifier: 4, clientX: 220, clientY: 300, target: msg }]);
    vi.advanceTimersByTime(40);
    const diagEvt = dispatchTouch(msg, 'touchmove', [{ identifier: 4, clientX: 150, clientY: 360, target: msg }]);
    expect(diagEvt.defaultPrevented).toBe(false);
    dispatchTouch(msg, 'touchend', []);
    expect(actions).toHaveLength(2);
    expect(progressLog.length).toBe(logLenBeforeDiag);

    // 5) Touch starting inside horizontally scrollable <pre> does NOT hijack scroll
    dispatchTouch(pre, 'touchstart', [{ identifier: 5, clientX: 280, clientY: 300, target: pre }]);
    vi.advanceTimersByTime(40);
    const preMove = dispatchTouch(pre, 'touchmove', [{ identifier: 5, clientX: 120, clientY: 300, target: pre }]);
    expect(preMove.defaultPrevented).toBe(false);
    dispatchTouch(pre, 'touchend', []);
    expect(actions).toHaveLength(2);

    // 6) Quick swipe outside .chat-view (.session-pane) stays locked out
    dispatchTouch(nonChatPane, 'touchstart', [{ identifier: 6, clientX: 280, clientY: 300, target: nonChatPane }]);
    vi.advanceTimersByTime(40);
    dispatchTouch(nonChatPane, 'touchmove', [{ identifier: 6, clientX: 120, clientY: 300, target: nonChatPane }]);
    dispatchTouch(nonChatPane, 'touchend', []);
    expect(actions).toHaveLength(2);

    detach();
  });

  it('does not arm or trigger direct horizontal swipe when getAvailableSteps returns 0 for target direction', () => {
    vi.useFakeTimers();
    const pane = document.createElement('div');
    pane.className = 'chat-view';
    document.body.appendChild(pane);

    const actions: Array<{ action: MobileNavigationAction; step: number }> = [];
    const progressLog: Array<MobileNavigationGestureProgress | null> = [];
    const detach = attachMobileNavigationGestures({
      isMobile: true,
      viewportWidth: 390,
      getAvailableSteps: () => 0,
      onAction: (action, step) => actions.push({ action, step }),
      onProgress: (p) => progressLog.push(p),
    });

    dispatchTouch(pane, 'touchstart', [{ identifier: 1, clientX: 280, clientY: 300, target: pane }]);
    vi.advanceTimersByTime(40);
    const moveEvt = dispatchTouch(pane, 'touchmove', [{ identifier: 1, clientX: 120, clientY: 300, target: pane }]);
    expect(moveEvt.defaultPrevented).toBe(false);
    dispatchTouch(pane, 'touchend', []);
    expect(actions).toEqual([]);
    expect(progressLog).toEqual([]);
    detach();
  });

  it('yields left-edge chat touches reserved by shouldYieldTouchStart while keeping non-edge swipe and long-press active', () => {
    vi.useFakeTimers();
    const pane = document.createElement('div');
    pane.className = 'chat-view';
    const msg = document.createElement('div');
    msg.className = 'chat-assistant';
    pane.appendChild(msg);
    document.body.appendChild(pane);

    const actions: Array<{ action: MobileNavigationAction; step: number }> = [];
    const progressLog: Array<MobileNavigationGestureProgress | null> = [];
    const detach = attachMobileNavigationGestures({
      isMobile: true,
      viewportWidth: 390,
      getAvailableSteps: () => 2,
      shouldYieldTouchStart: (event) => {
        const first = event.touches[0];
        return Boolean(first && first.clientX <= 44);
      },
      onAction: (action, step) => actions.push({ action, step }),
      onProgress: (p) => progressLog.push(p),
    });

    // Reserved 44pt left-edge drags (x = 14 and x = 38) in .chat-view must neither switch tabs nor emit HUD progress
    for (const edgeX of [14, 38]) {
      dispatchTouch(msg, 'touchstart', [{ identifier: edgeX, clientX: edgeX, clientY: 260, target: msg }]);
      vi.advanceTimersByTime(420);
      const edgeMove = dispatchTouch(msg, 'touchmove', [{ identifier: edgeX, clientX: 160, clientY: 260, target: msg }]);
      expect(edgeMove.defaultPrevented).toBe(false);
      dispatchTouch(msg, 'touchend', []);
    }
    expect(actions).toEqual([]);
    expect(progressLog).toEqual([]);

    // Non-edge direct swipe inside .chat-view still switches tabs cleanly
    dispatchTouch(msg, 'touchstart', [{ identifier: 2, clientX: 70, clientY: 260, target: msg }]);
    vi.advanceTimersByTime(40);
    dispatchTouch(msg, 'touchmove', [{ identifier: 2, clientX: 210, clientY: 260, target: msg }]);
    dispatchTouch(msg, 'touchend', []);
    expect(actions).toEqual([{ action: 'tabPrev', step: 1 }]);

    // Overlay .global-task-mode-overlay blocks mobile navigation gestures
    const overlay = document.createElement('div');
    overlay.className = 'global-task-mode-overlay';
    document.body.appendChild(overlay);
    expect(canHandleMobileNavigationGesture(msg, { isMobile: true, document })).toBe(false);
    overlay.remove();
    detach();
  });
});

function progressEventsArmed(log: Array<MobileNavigationGestureProgress | null>): boolean {
  return Boolean(log.at(-1)?.armed);
}

describe('Mobile swipe aggregate server labels & tab preview store', () => {
  afterEach(() => {
    setMobileSwipePreviewTab(null, false);
    cleanup();
  });

  it('appends (serverName) for aggregate workspace tabs without duplicating or polluting single-server labels', () => {
    expect(formatMobileSwipeSessionLabel('cd', 'server')).toBe('cd (server)');
    expect(formatMobileSwipeSessionLabel('cd (server)', 'server')).toBe('cd (server)');
    expect(formatMobileSwipeSessionLabel('cd', null)).toBe('cd');
    expect(formatMobileSwipeSessionLabel('cd', '   ')).toBe('cd');

    const aggTargets = resolveMobileSwipeTargets({
      servers: [{ id: 's1', name: 'server' }, { id: 's2', name: 'mini' }],
      currentServerId: 's1',
      tabs: [
        { name: 's1::deck_cd_brain', label: 'cd', project: 'cd', serverName: 'server' },
        { name: 's2::deck_cd_brain', label: 'cd', project: 'cd', serverName: 'mini' },
        { name: 's2::deck_cdn-m_brain', label: 'cdn-m', project: 'cdn-m', serverName: 'mini' },
        { name: 's1::deck_dup_brain', label: 'dup (server)', project: 'dup', serverName: 'server' },
      ],
      activeSession: 's1::deck_cd_brain',
      selectedServerId: 's1',
      manualDashboard: false,
      horizontalMaxSteps: 3,
    });
    expect(aggTargets.right.map((e) => e.label)).toEqual([
      'cd (mini)',
      'cdn-m (mini)',
      'dup (server)',
    ]);
    expect(aggTargets.left.map((e) => e.label)).toEqual([
      'dup (server)',
      'cdn-m (mini)',
      'cd (mini)',
    ]);

    const singleTargets = resolveMobileSwipeTargets({
      servers: [{ id: 's1', name: 'server' }],
      currentServerId: 's1',
      tabs: [
        { name: 'deck_cd_brain', label: 'cd', project: 'cd' },
        { name: 'deck_api_brain', label: 'api', project: 'api' },
      ],
      activeSession: 'deck_cd_brain',
      selectedServerId: 's1',
      manualDashboard: false,
    });
    expect(singleTargets.right[0]?.label).toBe('api');
    expect(singleTargets.left[0]?.label).toBe('api');
  });

  it('resolves preview targets across L1/L2/L3 long-press and direct_horizontal, and short-circuits duplicate store updates', () => {
    const targets = resolveMobileSwipeTargets({
      servers: [{ id: 's1', name: 'server' }, { id: 's2', name: 'mini' }],
      currentServerId: 's1',
      tabs: [
        { name: 's1::a', label: 'a', serverName: 'server' },
        { name: 's2::b', label: 'b', serverName: 'mini' },
        { name: 's2::c', label: 'c', serverName: 'mini' },
        { name: 's1::d', label: 'd', serverName: 'server' },
      ],
      activeSession: 's1::a',
      selectedServerId: 's1',
      manualDashboard: false,
      horizontalMaxSteps: 3,
    });

    const baseProgress: MobileNavigationGestureProgress = {
      dx: -90,
      dy: 0,
      direction: 'right',
      action: 'tabNext',
      distance: 90,
      threshold: 60,
      progress: 1,
      armed: true,
      step: 2,
      maxSteps: 3,
      horizontalMaxSteps: 3,
      verticalMaxSteps: 5,
    };

    expect(resolveMobileSwipePreviewTarget(baseProgress, targets)).toEqual({ tabKey: 's2::c', armed: true });
    expect(resolveMobileSwipePreviewTarget({ ...baseProgress, step: 3 }, targets)).toEqual({ tabKey: 's1::d', armed: true });
    expect(resolveMobileSwipePreviewTarget({ ...baseProgress, armed: false }, targets)).toEqual({ tabKey: null, armed: false });
    expect(resolveMobileSwipePreviewTarget({ ...baseProgress, direction: 'up', action: 'serverPrev' }, targets)).toEqual({ tabKey: null, armed: false });
    expect(resolveMobileSwipePreviewTarget({ ...baseProgress, mode: 'direct_horizontal', swipeAction: 'tabNext', armed: false, step: 1 }, targets)).toEqual({ tabKey: 's2::b', armed: false });
    expect(resolveMobileSwipePreviewTarget({ ...baseProgress, mode: 'direct_horizontal', swipeAction: 'tabPrev', armed: true, step: 1 }, targets)).toEqual({ tabKey: 's1::d', armed: true });

    const seen: Array<{ tabKey: string | null; armed: boolean; committed: boolean }> = [];
    const unsub = subscribeMobileSwipePreviewTab((s) => seen.push(s));
    setMobileSwipePreviewTab('s2::b', false);
    setMobileSwipePreviewTab('s2::b', false);
    setMobileSwipePreviewTab('s2::b', false);
    setMobileSwipePreviewTab('s2::b', true);
    setMobileSwipePreviewTab('s2::b', true);
    setMobileSwipePreviewTab(null, false, { committed: true });
    unsub();
    expect(seen).toEqual([
      { tabKey: 's2::b', armed: false, committed: false },
      { tabKey: 's2::b', armed: true, committed: false },
      { tabKey: null, armed: false, committed: true },
    ]);
  });

  it('renders server brackets in HUD and syncs preview store on direct_horizontal fast-path, commit, cancel, and unmount', () => {
    const navInputRef = {
      current: {
        servers: [{ id: 's1', name: 'server' }, { id: 's2', name: 'mini' }],
        currentServerId: 's1',
        tabs: [
          { name: 's1::cd', label: 'cd', serverName: 'server' },
          { name: 's2::cd', label: 'cd', serverName: 'mini' },
          { name: 's2::cdn', label: 'cdn-m', serverName: 'mini' },
        ],
        activeSession: 's1::cd',
        selectedServerId: 's1',
        manualDashboard: false,
      },
    };
    const targets = resolveMobileSwipeTargets({ ...navInputRef.current, horizontalMaxSteps: 3 });

    const hudView = render(h(MobileSwipeHud, {
      progress: {
        dx: -80,
        dy: 0,
        direction: 'right',
        action: 'tabNext',
        distance: 80,
        threshold: 60,
        progress: 1,
        armed: true,
        step: 1,
        maxSteps: 3,
        horizontalMaxSteps: 3,
        verticalMaxSteps: 5,
      },
      targets,
    }));
    expect(hudView.getByTestId('mobile-swipe-hud-dir-target-right').textContent).toBe('cd (mini)');
    expect(hudView.getByTestId('mobile-swipe-hud-dir-target-left').textContent).toBe('cdn-m (mini)');
    hudView.unmount();

    const ref: { current: MobileSwipeHudOverlayHandle | null } = { current: null };
    const overlayView = render(h(MobileSwipeHudOverlay, { ref, navInputRef }));

    act(() => {
      ref.current?.setProgress({
        dx: -30,
        dy: 0,
        direction: 'right',
        action: 'tabNext',
        swipeAction: 'tabNext',
        mode: 'direct_horizontal',
        distance: 30,
        threshold: 60,
        progress: 0.5,
        armed: false,
        step: 1,
        maxSteps: 1,
        horizontalMaxSteps: 3,
        verticalMaxSteps: 5,
      });
    });
    expect(overlayView.getByTestId('mobile-swipe-edge-indicator').className).toContain('has-server');
    expect(overlayView.getByTestId('mobile-swipe-edge-label').className).toContain('has-server');
    expect(overlayView.getByTestId('mobile-swipe-edge-label').textContent).toBe('cdmini');
    expect(overlayView.getByTestId('mobile-swipe-edge-label').querySelector('.mobile-swipe-hud-target-name')?.textContent).toBe('cd');
    expect(overlayView.getByTestId('mobile-swipe-edge-label').querySelector('.mobile-swipe-hud-target-server')?.textContent).toBe('mini');
    expect(getMobileSwipePreviewTab()).toEqual({ tabKey: 's2::cd', armed: false, committed: false });

    // direct_horizontal dead-zone (direction/action cleared, dx still non-zero) clears preview instead of falling back to dx
    expect(resolveMobileSwipePreviewTarget({
      dx: -12,
      dy: 0,
      direction: null,
      action: null,
      swipeAction: null,
      mode: 'direct_horizontal',
      distance: 0,
      threshold: 109,
      progress: 0,
      armed: false,
      step: 0,
      maxSteps: 0,
      horizontalMaxSteps: 1,
      verticalMaxSteps: 1,
    }, targets)).toEqual({ tabKey: null, armed: false });

    // splitMobileSwipeSessionLabel handles serverName, deduplicated trailing suffix, and single-server labels
    expect(splitMobileSwipeSessionLabel('very-long-session (mini)', 'mini')).toEqual({
      name: 'very-long-session',
      serverBadge: '(mini)',
    });
    expect(splitMobileSwipeSessionLabel('very-long-session', 'mini')).toEqual({
      name: 'very-long-session',
      serverBadge: '(mini)',
    });
    expect(splitMobileSwipeSessionLabel('solo-session', null)).toEqual({
      name: 'solo-session',
      serverBadge: null,
    });

    // Ref fast-path update (armed: false -> true) still updates preview store
    act(() => {
      ref.current?.setProgress({
        dx: -80,
        dy: 0,
        direction: 'right',
        action: 'tabNext',
        swipeAction: 'tabNext',
        mode: 'direct_horizontal',
        distance: 80,
        threshold: 60,
        progress: 1,
        armed: true,
        step: 1,
        maxSteps: 1,
        horizontalMaxSteps: 3,
        verticalMaxSteps: 5,
      });
    });
    expect(getMobileSwipePreviewTab()).toEqual({ tabKey: 's2::cd', armed: true, committed: false });

    // Switching nav target from multi-server to single-server mid-drag must bypass fast-path and drop has-server / server line
    const originalTabs = navInputRef.current.tabs;
    navInputRef.current.tabs = [
      { name: 's1::cd', label: 'cd', project: 'codedeck', serverName: null },
      { name: 's2::solo', label: 'solo', project: 'solo', serverName: null },
    ];
    act(() => {
      ref.current?.setProgress({
        dx: -80,
        dy: 0,
        direction: 'right',
        action: 'tabNext',
        swipeAction: 'tabNext',
        mode: 'direct_horizontal',
        distance: 80,
        threshold: 60,
        progress: 1,
        armed: true,
        step: 1,
        maxSteps: 1,
        horizontalMaxSteps: 3,
        verticalMaxSteps: 5,
      });
    });
    expect(overlayView.getByTestId('mobile-swipe-edge-indicator').className).not.toContain('has-server');
    expect(overlayView.getByTestId('mobile-swipe-edge-label').className).not.toContain('has-server');
    expect(overlayView.getByTestId('mobile-swipe-edge-label').querySelector('.mobile-swipe-hud-target-server')).toBeNull();
    expect(overlayView.getByTestId('mobile-swipe-edge-label').textContent).toBe('solo');

    // Direction flip left edge restores multi-server target cleanly
    navInputRef.current.tabs = originalTabs;
    act(() => {
      ref.current?.setProgress({
        dx: 80,
        dy: 0,
        direction: 'left',
        action: 'tabPrev',
        swipeAction: 'tabPrev',
        mode: 'direct_horizontal',
        distance: 80,
        threshold: 60,
        progress: 1,
        armed: true,
        step: 1,
        maxSteps: 1,
        horizontalMaxSteps: 3,
        verticalMaxSteps: 5,
      });
    });
    expect(overlayView.getByTestId('mobile-swipe-edge-indicator').getAttribute('data-edge')).toBe('left');
    expect(overlayView.getByTestId('mobile-swipe-edge-indicator').className).toContain('has-server');
    expect(overlayView.getByTestId('mobile-swipe-edge-label').querySelector('.mobile-swipe-hud-target-name')?.textContent).toBe('cdn-m');
    expect(overlayView.getByTestId('mobile-swipe-edge-label').querySelector('.mobile-swipe-hud-target-server')?.textContent).toBe('mini');

    // Commit clears with committed=true
    act(() => {
      ref.current?.commitPreviewTab();
      ref.current?.setProgress(null);
    });
    expect(getMobileSwipePreviewTab()).toEqual({ tabKey: null, armed: false, committed: true });

    // Start again then unmount clears cleanly
    act(() => {
      ref.current?.setProgress({
        dx: -30,
        dy: 0,
        direction: 'right',
        action: 'tabNext',
        swipeAction: 'tabNext',
        mode: 'direct_horizontal',
        distance: 30,
        threshold: 60,
        progress: 0.5,
        armed: false,
        step: 1,
        maxSteps: 1,
        horizontalMaxSteps: 3,
        verticalMaxSteps: 5,
      });
    });
    expect(getMobileSwipePreviewTab().tabKey).toBe('s2::cd');
    overlayView.unmount();
    expect(getMobileSwipePreviewTab()).toEqual({ tabKey: null, armed: false, committed: false });
  });

  it('invokes onCommit before onProgress(null) and onAction on confirmed touchend release', () => {
    vi.useFakeTimers();
    const pane = document.createElement('div');
    pane.className = 'session-pane';
    document.body.appendChild(pane);

    const events: string[] = [];
    const detach = attachMobileNavigationGestures({
      isMobile: true,
      longPressMs: 120,
      viewportWidth: 390,
      onCommit: (trigger) => events.push(`commit:${trigger.action}:${trigger.step}`),
      onProgress: (p) => {
        if (p === null) events.push('progress:null');
      },
      onAction: (action, step) => events.push(`action:${action}:${step}`),
    });

    try {
      dispatchTouch(pane, 'touchstart', [{ identifier: 7, clientX: 240, clientY: 300, target: pane }]);
      vi.advanceTimersByTime(140);
      dispatchTouch(pane, 'touchmove', [{ identifier: 7, clientX: 110, clientY: 300, target: pane }]);
      dispatchTouch(pane, 'touchend', [], [{ identifier: 7, clientX: 110, clientY: 300, target: pane }]);

      expect(events).toEqual([
        'commit:tabPrev:2',
        'progress:null',
        'action:tabPrev:2',
      ]);

      // Cancelled release must NOT invoke onCommit
      events.length = 0;
      dispatchTouch(pane, 'touchstart', [{ identifier: 8, clientX: 240, clientY: 300, target: pane }]);
      vi.advanceTimersByTime(140);
      dispatchTouch(pane, 'touchmove', [{ identifier: 8, clientX: 230, clientY: 300, target: pane }]);
      dispatchTouch(pane, 'touchcancel', [], [{ identifier: 8, clientX: 230, clientY: 300, target: pane }]);
      expect(events).toEqual(['progress:null']);
    } finally {
      detach();
      pane.remove();
      vi.useRealTimers();
    }
  });
});
