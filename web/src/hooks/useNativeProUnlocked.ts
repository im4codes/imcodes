import { useEffect, useRef, useState } from 'preact/hooks';
import {
  getNativeProStatus,
  hasNativeProPlugin,
  PRO_ENTITLEMENT_CHANGED_EVENT,
  resolveProUnlockedFromPayload,
} from '../pro-extension.js';

/**
 * Tracks live native Pro entitlement state (`unlocked === true`).
 * Fails closed (`false`) whenever native Pro is unavailable, unverified, or not unlocked,
 * and enforces latest-generation-wins precedence across concurrent status reads and events.
 */
export function useNativeProUnlocked(explicitUnlocked?: boolean): boolean {
  const [detectedUnlocked, setDetectedUnlocked] = useState(false);
  const generationRef = useRef(0);

  useEffect(() => {
    const startGen = ++generationRef.current;
    if (explicitUnlocked !== undefined) return;
    if (!hasNativeProPlugin()) {
      setDetectedUnlocked(false);
      return;
    }

    let cancelled = false;
    const refreshStatus = () => {
      const requestGen = ++generationRef.current;
      void getNativeProStatus().then((status) => {
        if (cancelled || requestGen !== generationRef.current) return;
        setDetectedUnlocked(status.unlocked === true);
      });
    };

    if (startGen === generationRef.current) {
      refreshStatus();
    }

    const onEntitlementChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ unlocked?: boolean; active?: boolean } | null | undefined>).detail;
      if (detail && (typeof detail.unlocked === 'boolean' || typeof detail.active === 'boolean')) {
        generationRef.current += 1;
        setDetectedUnlocked(resolveProUnlockedFromPayload(detail));
        return;
      }
      refreshStatus();
    };

    window.addEventListener(PRO_ENTITLEMENT_CHANGED_EVENT, onEntitlementChanged);
    return () => {
      cancelled = true;
      generationRef.current += 1;
      window.removeEventListener(PRO_ENTITLEMENT_CHANGED_EVENT, onEntitlementChanged);
    };
  }, [explicitUnlocked]);

  return explicitUnlocked !== undefined ? explicitUnlocked : detectedUnlocked;
}
