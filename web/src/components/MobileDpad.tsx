import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  clearKeyPressedTimers,
  flashKeyPressedElement,
  reapplyKeyPressedTimers,
} from './MobileComputerKeyboard.js';

/**
 * Standard xterm arrow-key escape sequences. These are intentionally the
 * "normal cursor keys" form (CSI). The daemon's `sendRawInput`
 * (`src/agent/tmux.ts`) maps each one to a tmux key NAME via `XTERM_KEY_MAP`
 * (`\x1b[A` → `Up`, `\x1b[D` → `Left`, …), then runs `tmux send-keys Up`.
 * tmux re-emits the app-correct sequence per the focused app's
 * application-cursor-keys mode (DECCKM) — e.g. `\x1bOA` for ncdu / vim /
 * less / fzf / htop, `\x1b[A` for a plain shell. So the D-pad inherits the
 * exact same TUI-aware handling as the desktop ↑/↓ buttons simply by
 * sending these standard sequences down the same `ws.sendInput` path. Left
 * and Right are already in `XTERM_KEY_MAP`, so no daemon change is needed.
 */
export const DPAD_ARROW_SEQUENCES = {
  up: '\x1b[A',
  down: '\x1b[B',
  left: '\x1b[D',
  right: '\x1b[C',
} as const;

export type DpadDirection = keyof typeof DPAD_ARROW_SEQUENCES;

/** Drag distance (px) before a direction registers — avoids accidental taps firing a key. */
const DEADZONE_PX = 8;

/**
 * Pure direction decision for a drag delta. Returns the dominant-axis
 * direction once the drag clears the deadzone, or `null` while still inside
 * it (a tap, or returned-to-center) or for non-finite input (defensive — real
 * pointer events always carry finite coordinates). Exported for unit testing
 * so the interaction logic is verified without synthetic-pointer harness quirks.
 */
export function resolveDpadDirection(dx: number, dy: number, deadzone: number = DEADZONE_PX): DpadDirection | null {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  if (Math.hypot(dx, dy) < deadzone) return null;
  return Math.abs(dx) >= Math.abs(dy)
    ? (dx > 0 ? 'right' : 'left')
    : (dy > 0 ? 'down' : 'up');
}
/** Delay before auto-repeat starts while a direction is held (matches keyboard repeat feel). */
const REPEAT_DELAY_MS = 400;
/** Interval between auto-repeat fires while a direction is held. */
const REPEAT_INTERVAL_MS = 110;

export interface MobileDpadProps {
  /** Called with the standard arrow escape sequence for the dragged direction. */
  onDirection: (sequence: string) => void;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
  /** Optional extra CSS classes appended after `shortcut-btn shortcut-dpad`. */
  className?: string;
}

/**
 * Mobile-only directional pad. Replaces the separate ↑/↓ shortcut buttons on
 * small screens with a single control: press and drag toward a direction to
 * send that arrow key (up/down/left/right). Holding a direction auto-repeats
 * (useful for scrolling lists in ncdu/less/etc.); dragging back through the
 * center re-arms so a wiggle fires again. Desktop keeps the discrete buttons.
 */
export function MobileDpad({ onDirection, disabled, title, ariaLabel, className }: MobileDpadProps) {
  const [activeDir, setActiveDir] = useState<DpadDirection | null>(null);
  const originRef = useRef<{ x: number; y: number } | null>(null);
  const pointerRef = useRef<number | null>(null);
  const dirRef = useRef<DpadDirection | null>(null);
  const repeatRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tapFlashTimersRef = useRef<Map<HTMLElement, ReturnType<typeof setTimeout>>>(new Map());
  const onDirectionRef = useRef(onDirection);
  onDirectionRef.current = onDirection;
  const disabledRef = useRef(Boolean(disabled));
  disabledRef.current = Boolean(disabled);

  const clearRepeat = useCallback(() => {
    if (repeatRef.current) {
      clearTimeout(repeatRef.current);
      repeatRef.current = null;
    }
  }, []);

  const recenter = useCallback(() => {
    clearRepeat();
    dirRef.current = null;
    setActiveDir(null);
  }, [clearRepeat]);

  const scheduleRepeat = useCallback((delay: number) => {
    clearRepeat();
    repeatRef.current = setTimeout(() => {
      if (disabledRef.current) {
        pointerRef.current = null;
        originRef.current = null;
        recenter();
        return;
      }
      const dir = dirRef.current;
      if (!dir) return;
      onDirectionRef.current(DPAD_ARROW_SEQUENCES[dir]);
      scheduleRepeat(REPEAT_INTERVAL_MS);
    }, delay);
  }, [clearRepeat, recenter]);

  const fireDirection = useCallback((dir: DpadDirection) => {
    if (disabledRef.current) return;
    dirRef.current = dir;
    setActiveDir(dir);
    onDirectionRef.current(DPAD_ARROW_SEQUENCES[dir]);
    scheduleRepeat(REPEAT_DELAY_MS);
  }, [scheduleRepeat]);

  const handlePointerDown = useCallback((e: PointerEvent) => {
    if (disabledRef.current) return;
    flashKeyPressedElement(e.currentTarget as HTMLElement, tapFlashTimersRef.current);
    if (pointerRef.current !== null) return;
    pointerRef.current = e.pointerId;
    originRef.current = { x: e.clientX, y: e.clientY };
    dirRef.current = null;
    setActiveDir(null);
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      /* setPointerCapture unsupported (or jsdom) — drag still tracked via move events */
    }
    e.preventDefault();
  }, []);

  const handlePointerMove = useCallback((e: PointerEvent) => {
    if (pointerRef.current !== e.pointerId) return;
    if (disabledRef.current) {
      pointerRef.current = null;
      originRef.current = null;
      recenter();
      return;
    }
    const origin = originRef.current;
    if (!origin) return;
    const dir = resolveDpadDirection(e.clientX - origin.x, e.clientY - origin.y);
    if (dir === null) {
      // Inside the deadzone (tap / returned to center) — re-arm so dragging
      // out again fires the next key.
      if (dirRef.current !== null) recenter();
      return;
    }
    if (dir !== dirRef.current) fireDirection(dir);
    e.preventDefault();
  }, [fireDirection, recenter]);

  const handlePointerEnd = useCallback((e: PointerEvent) => {
    if (pointerRef.current !== e.pointerId) return;
    pointerRef.current = null;
    originRef.current = null;
    if (!disabledRef.current && e.type !== 'pointercancel') {
      flashKeyPressedElement(e.currentTarget as HTMLElement, tapFlashTimersRef.current);
    }
    recenter();
  }, [recenter]);

  useEffect(() => {
    if (!disabled) return;
    pointerRef.current = null;
    originRef.current = null;
    clearKeyPressedTimers(tapFlashTimersRef.current);
    recenter();
  }, [disabled, recenter]);

  // Stop auto-repeat and clear instant tap-flash timers on unmount.
  useEffect(() => () => {
    clearRepeat();
    clearKeyPressedTimers(tapFlashTimersRef.current);
  }, [clearRepeat]);

  useLayoutEffect(() => {
    if (!disabledRef.current) {
      reapplyKeyPressedTimers(tapFlashTimersRef.current);
    }
  });

  return (
    <div
      class={`shortcut-btn shortcut-dpad${activeDir ? ` shortcut-dpad-active dpad-dir-${activeDir}` : ''}${className ? ` ${className}` : ''}`}
      role="button"
      aria-label={ariaLabel ?? title}
      title={title}
      aria-disabled={disabled ? 'true' : undefined}
      data-disabled={disabled ? 'true' : undefined}
      data-active-dir={activeDir ?? undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onLostPointerCapture={handlePointerEnd}
    >
      <span class="dpad-arrow dpad-arrow-up" aria-hidden="true">▲</span>
      <span class="dpad-arrow dpad-arrow-left" aria-hidden="true">◀</span>
      <span class="dpad-arrow dpad-arrow-right" aria-hidden="true">▶</span>
      <span class="dpad-arrow dpad-arrow-down" aria-hidden="true">▼</span>
    </div>
  );
}
