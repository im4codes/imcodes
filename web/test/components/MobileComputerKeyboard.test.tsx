/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, fireEvent, cleanup } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      (typeof opts?.key === 'string' ? `${key}:${opts.key}` : key),
  }),
}));

import {
  clearKeyPressedTimers,
  flashKeyPressedElement,
  MOBILE_KEY_TAP_FLASH_MS,
  MobileComputerKeyboard,
} from '../../src/components/MobileComputerKeyboard.js';
import { MobileDpad } from '../../src/components/MobileDpad.js';
import { RemoteDesktopVirtualMouseBar } from '../../src/components/RemoteDesktopVirtualMouseBar.js';

function dispatchPointerWithCoords(
  target: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  values: { pointerId: number; clientX: number; clientY: number },
): void {
  const eventName =
    type === 'pointerdown' && !('onpointerdown' in target)
      ? 'PointerDown'
      : type === 'pointermove' && !('onpointermove' in target)
        ? 'PointerMove'
        : type === 'pointerup' && !('onpointerup' in target)
          ? 'PointerUp'
          : type === 'pointercancel' && !('onpointercancel' in target)
            ? 'PointerCancel'
            : type;
  const event = new MouseEvent(eventName, {
    bubbles: true,
    cancelable: true,
    clientX: values.clientX,
    clientY: values.clientY,
  });
  Object.defineProperties(event, {
    pointerId: { value: values.pointerId },
    pointerType: { value: 'touch' },
  });
  target.dispatchEvent(event);
}

describe('MobileComputerKeyboard instant tap press feedback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('adds is-key-pressed immediately on pointerdown, resets timer on rapid re-tap, and removes after MOBILE_KEY_TAP_FLASH_MS', () => {
    const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
    const btn = document.createElement('button');
    flashKeyPressedElement(btn, timers);
    expect(btn.classList.contains('is-key-pressed')).toBe(true);

    vi.advanceTimersByTime(MOBILE_KEY_TAP_FLASH_MS - 20);
    expect(btn.classList.contains('is-key-pressed')).toBe(true);

    // Re-tap refreshes the hold duration instead of clearing early from the first timer.
    flashKeyPressedElement(btn, timers);
    vi.advanceTimersByTime(40);
    expect(btn.classList.contains('is-key-pressed')).toBe(true);

    vi.advanceTimersByTime(MOBILE_KEY_TAP_FLASH_MS);
    expect(btn.classList.contains('is-key-pressed')).toBe(false);
    expect(timers.size).toBe(0);

    // Unmount helper clears active timers and class synchronously.
    flashKeyPressedElement(btn, timers);
    expect(btn.classList.contains('is-key-pressed')).toBe(true);
    clearKeyPressedTimers(timers);
    expect(btn.classList.contains('is-key-pressed')).toBe(false);
    expect(timers.size).toBe(0);
  });

  it('flashes quick keys, modifiers, computer keys, and head buttons and clears cleanly on unmount', () => {
    const onKeyPress = vi.fn();
    const { container, unmount } = render(
      h(MobileComputerKeyboard, {
        inputEnabled: true,
        targetPlatform: 'darwin',
        tab: 'keys',
        onClose: vi.fn(),
        onImeText: vi.fn(),
        onKeyPress,
      }),
    );

    const quickEsc = container.querySelector('.remote-desktop-combo-quick-keys button') as HTMLButtonElement;
    const modBtn = container.querySelector('.remote-desktop-combo-modifiers button') as HTMLButtonElement;
    const keyCap = container.querySelector('.remote-desktop-computer-keyboard-row button') as HTMLButtonElement;

    expect(quickEsc).toBeTruthy();
    expect(modBtn).toBeTruthy();
    expect(keyCap).toBeTruthy();

    fireEvent.pointerDown(quickEsc);
    expect(quickEsc.classList.contains('is-key-pressed')).toBe(true);
    fireEvent.click(quickEsc);
    expect(onKeyPress).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(modBtn);
    expect(modBtn.classList.contains('is-key-pressed')).toBe(true);

    fireEvent.pointerDown(keyCap);
    expect(keyCap.classList.contains('is-key-pressed')).toBe(true);

    vi.advanceTimersByTime(MOBILE_KEY_TAP_FLASH_MS + 10);
    expect(quickEsc.classList.contains('is-key-pressed')).toBe(false);
    expect(modBtn.classList.contains('is-key-pressed')).toBe(false);
    expect(keyCap.classList.contains('is-key-pressed')).toBe(false);

    // Active flash must clear cleanly without leaked timers when component unmounts.
    fireEvent.pointerDown(keyCap);
    expect(keyCap.classList.contains('is-key-pressed')).toBe(true);
    unmount();
    expect(keyCap.classList.contains('is-key-pressed')).toBe(false);
  });

  it('does not add is-key-pressed to disabled buttons or aria-disabled dpad', () => {
    const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
    const btn = document.createElement('button');
    btn.disabled = true;
    flashKeyPressedElement(btn, timers);
    expect(btn.classList.contains('is-key-pressed')).toBe(false);
    expect(timers.size).toBe(0);

    const dpadEl = document.createElement('div');
    dpadEl.setAttribute('aria-disabled', 'true');
    flashKeyPressedElement(dpadEl, timers);
    expect(dpadEl.classList.contains('is-key-pressed')).toBe(false);
    expect(timers.size).toBe(0);
  });

  it('flashes MobileDpad with is-key-pressed on pointerdown and release, respects disabled, and cleans up on unmount', () => {
    const onDirection = vi.fn();
    const { container, unmount, rerender } = render(
      h(MobileDpad, {
        className: 'remote-desktop-combo-dpad',
        title: 'dpad',
        ariaLabel: 'dpad',
        onDirection,
      }),
    );

    const dpad = container.querySelector('.shortcut-dpad') as HTMLElement;
    expect(dpad).toBeTruthy();

    dispatchPointerWithCoords(dpad, 'pointerdown', { pointerId: 1, clientX: 50, clientY: 50 });
    expect(dpad.classList.contains('is-key-pressed')).toBe(true);

    // Drag up past deadzone and release after >180ms: release still refreshes tap flash cleanly.
    vi.advanceTimersByTime(MOBILE_KEY_TAP_FLASH_MS + 20);
    expect(dpad.classList.contains('is-key-pressed')).toBe(false);
    dispatchPointerWithCoords(dpad, 'pointermove', { pointerId: 1, clientX: 50, clientY: 20 });
    expect(onDirection).toHaveBeenCalledTimes(1);
    dispatchPointerWithCoords(dpad, 'pointerup', { pointerId: 1, clientX: 50, clientY: 20 });
    expect(dpad.classList.contains('is-key-pressed')).toBe(true);

    vi.advanceTimersByTime(MOBILE_KEY_TAP_FLASH_MS + 10);
    expect(dpad.classList.contains('is-key-pressed')).toBe(false);

    // Disabled guard ignores pointerDown and clears any active flash when disabled becomes true.
    dispatchPointerWithCoords(dpad, 'pointerdown', { pointerId: 2, clientX: 50, clientY: 50 });
    expect(dpad.classList.contains('is-key-pressed')).toBe(true);
    rerender(
      h(MobileDpad, {
        className: 'remote-desktop-combo-dpad',
        disabled: true,
        title: 'dpad',
        ariaLabel: 'dpad',
        onDirection,
      }),
    );
    expect(dpad.classList.contains('is-key-pressed')).toBe(false);
    dispatchPointerWithCoords(dpad, 'pointerdown', { pointerId: 3, clientX: 50, clientY: 50 });
    expect(dpad.classList.contains('is-key-pressed')).toBe(false);

    // Unmount clears active timers and class cleanly.
    rerender(
      h(MobileDpad, {
        className: 'remote-desktop-combo-dpad',
        disabled: false,
        title: 'dpad',
        ariaLabel: 'dpad',
        onDirection,
      }),
    );
    dispatchPointerWithCoords(dpad, 'pointerdown', { pointerId: 4, clientX: 50, clientY: 50 });
    expect(dpad.classList.contains('is-key-pressed')).toBe(true);
    unmount();
    expect(dpad.classList.contains('is-key-pressed')).toBe(false);
  });

  it('flashes RemoteDesktopVirtualMouseBar buttons on pointerdown, retains across re-render, clears on disable/unmount', () => {
    const onButtonPointer = vi.fn();
    const { container, unmount, rerender } = render(
      h(RemoteDesktopVirtualMouseBar, {
        inputEnabled: true,
        onButtonPointer,
      }),
    );

    const leftBtn = container.querySelector('[data-mouse-button="left"]') as HTMLButtonElement;
    const rightBtn = container.querySelector('[data-mouse-button="right"]') as HTMLButtonElement;
    const handleBtn = container.querySelector('.remote-desktop-virtual-mouse-handle') as HTMLButtonElement;
    expect(leftBtn).toBeTruthy();
    expect(rightBtn).toBeTruthy();
    expect(handleBtn).toBeTruthy();

    fireEvent.pointerDown(leftBtn, { pointerId: 1 });
    fireEvent.pointerUp(leftBtn, { pointerId: 1 });
    expect(leftBtn.classList.contains('is-key-pressed')).toBe(true);
    expect(onButtonPointer).toHaveBeenCalledTimes(2);

    // Re-rendering while flash is active preserves .is-key-pressed.
    rerender(h(RemoteDesktopVirtualMouseBar, { inputEnabled: true, onButtonPointer }));
    expect(leftBtn.classList.contains('is-key-pressed')).toBe(true);

    vi.advanceTimersByTime(MOBILE_KEY_TAP_FLASH_MS + 10);
    expect(leftBtn.classList.contains('is-key-pressed')).toBe(false);

    // Right button flashes and clears immediately when inputEnabled transitions to false.
    fireEvent.pointerDown(rightBtn, { pointerId: 2 });
    expect(rightBtn.classList.contains('is-key-pressed')).toBe(true);
    rerender(h(RemoteDesktopVirtualMouseBar, { inputEnabled: false, onButtonPointer }));
    expect(rightBtn.classList.contains('is-key-pressed')).toBe(false);
    fireEvent.pointerDown(handleBtn, { pointerId: 3 });
    expect(handleBtn.classList.contains('is-key-pressed')).toBe(false);

    // Unmount clears active timers and class synchronously.
    rerender(h(RemoteDesktopVirtualMouseBar, { inputEnabled: true, onButtonPointer }));
    fireEvent.pointerDown(handleBtn, { pointerId: 4 });
    expect(handleBtn.classList.contains('is-key-pressed')).toBe(true);
    unmount();
    expect(handleBtn.classList.contains('is-key-pressed')).toBe(false);
  });
});
