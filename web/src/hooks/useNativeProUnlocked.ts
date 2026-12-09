import { useEffect, useState } from 'preact/hooks';
import {
  getNativeProStatus,
  hasNativeProPlugin,
  PRO_ENTITLEMENT_CHANGED_EVENT,
  resolveProUnlockedFromPayload,
} from '../pro-extension.js';

/**
 * Tracks live native Pro entitlement state (`unlocked === true`).
 * Fails closed (`false`) whenever native Pro is unavailable, unverified, or not unlocked.
 */
export function useNativeProUnlocked(explicitUnlocked?: boolean): boolean {
  const [detectedUnlocked, setDetectedUnlocked] = useState(false);

  useEffect(() => {
    if (explicitUnlocked !== undefined) return;
    if (!hasNativeProPlugin()) {
      setDetectedUnlocked(false);
      return;
    }

    let cancelled = false;
    const refreshStatus = () => {
      void getNativeProStatus().then((status) => {
        if (!cancelled) {
          setDetectedUnlocked(status.unlocked === true);
        }
      });
    };

    refreshStatus();

    const onEntitlementChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ unlocked?: boolean; active?: boolean } | null | undefined>).detail;
      if (detail && (typeof detail.unlocked === 'boolean' || typeof detail.active === 'boolean')) {
        setDetectedUnlocked(resolveProUnlockedFromPayload(detail));
        return;
      }
      refreshStatus();
    };

    window.addEventListener(PRO_ENTITLEMENT_CHANGED_EVENT, onEntitlementChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(PRO_ENTITLEMENT_CHANGED_EVENT, onEntitlementChanged);
    };
  }, [explicitUnlocked]);

  return explicitUnlocked !== undefined ? explicitUnlocked : detectedUnlocked;
}
