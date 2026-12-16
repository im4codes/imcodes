/** Duration (ms) a momentary keycap/mouse/D-pad tap stays visibly highlighted. */
export const MOBILE_KEY_TAP_FLASH_MS = 180;

/** Remove `.is-key-pressed` and cancel all pending tap-flash timers. */
export function clearKeyPressedTimers(
  timers: Map<HTMLElement, ReturnType<typeof setTimeout>>,
): void {
  for (const [el, timer] of timers.entries()) {
    clearTimeout(timer);
    el.classList.remove('is-key-pressed');
  }
  timers.clear();
}

/** Re-apply `.is-key-pressed` to still-active elements after a Preact DOM re-render. */
export function reapplyKeyPressedTimers(
  timers: ReadonlyMap<HTMLElement, ReturnType<typeof setTimeout>>,
): void {
  for (const el of timers.keys()) {
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
      continue;
    }
    el.classList.add('is-key-pressed');
  }
}

/** Flash `.is-key-pressed` on an interactive control for `durationMs` unless disabled. */
export function flashKeyPressedElement(
  el: HTMLElement | null | undefined,
  timers: Map<HTMLElement, ReturnType<typeof setTimeout>>,
  durationMs = MOBILE_KEY_TAP_FLASH_MS,
): void {
  if (!el || (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') return;
  const existing = timers.get(el);
  if (existing !== undefined) {
    clearTimeout(existing);
  }
  el.classList.add('is-key-pressed');
  const timer = setTimeout(() => {
    timers.delete(el);
    el.classList.remove('is-key-pressed');
  }, durationMs);
  timers.set(el, timer);
}
