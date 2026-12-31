import { isMobileDevice, subscribeDeviceLayoutChange } from './mobile-device.js';

/**
 * Viewport detection helper for ONLYOFFICE embedded preview/editor.
 * Kept separate from OfficePreview.tsx so callers like CloudDocsPanel can detect
 * mobile viewports without eagerly importing OfficePreview or local fallback parsers.
 * Combines `isMobileDevice()` (covers landscape phones, UI-scaled phones, iPads, and
 * Capacitor mobile while excluding Mac Catalyst, Electron PC App, and Windows touch
 * laptops) with a narrow viewport width fallback (`<= 768px`).
 */
export function isMobileOnlyOfficeViewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (isMobileDevice()) return true;
  if (typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 768px)').matches) {
    return true;
  }
  return typeof window.innerWidth === 'number' && window.innerWidth <= 768;
}

/**
 * Subscribe to runtime signals that can change `isMobileOnlyOfficeViewport()`,
 * including native host bridge injection, pointer/hover capability changes,
 * viewport resize, and the 768px media query boundary.
 */
export function subscribeOnlyOfficeViewportChange(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const unsubscribeDevice = subscribeDeviceLayoutChange(listener, { includeResize: true });
  const mql = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 768px)') : null;
  mql?.addEventListener?.('change', listener);
  return () => {
    mql?.removeEventListener?.('change', listener);
    unsubscribeDevice();
  };
}
