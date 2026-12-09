import { useEffect, useRef, useState } from 'preact/hooks';
import {
  getNativeProStatus,
  hasNativeProPlugin,
  PRO_ENTITLEMENT_CHANGED_EVENT,
  resolveProUnlockedFromPayload,
} from '../pro-extension.js';

export interface NativeProEntitlementState {
  unlocked: boolean;
  verified: boolean;
}

/**
 * Tracks live native Pro entitlement state (`{ unlocked, verified }`).
 * Fails closed (`false`) whenever native Pro is unavailable, unverified, or not unlocked,
 * and enforces latest-generation-wins precedence across concurrent status reads and events.
 */
export function useNativeProEntitlement(explicitUnlocked?: boolean): NativeProEntitlementState {
  const [detectedEntitlement, setDetectedEntitlement] = useState<NativeProEntitlementState>({
    unlocked: false,
    verified: false,
  });
  const generationRef = useRef(0);

  useEffect(() => {
    const startGen = ++generationRef.current;
    if (explicitUnlocked !== undefined) return;
    if (!hasNativeProPlugin()) {
      setDetectedEntitlement({ unlocked: false, verified: false });
      return;
    }

    let cancelled = false;
    const runStatusRead = (preserveUnlockedUnlessMatched = false, expectedUnlocked = false) => {
      const requestGen = ++generationRef.current;
      void getNativeProStatus().then((status) => {
        if (cancelled || requestGen !== generationRef.current) return;
        const verified = status.verified === true;
        const nextUnlocked = status.unlocked === true;
        if (preserveUnlockedUnlessMatched && (!verified || nextUnlocked !== expectedUnlocked)) {
          setDetectedEntitlement({
            unlocked: expectedUnlocked,
            verified: false,
          });
          return;
        }
        setDetectedEntitlement({
          unlocked: nextUnlocked,
          verified,
        });
      });
    };

    if (startGen === generationRef.current) {
      runStatusRead();
    }

    const onEntitlementChanged = (event: Event) => {
      const detail = (
        event as CustomEvent<{ unlocked?: boolean; active?: boolean; verified?: boolean } | null | undefined>
      ).detail;
      if (detail && (typeof detail.unlocked === 'boolean' || typeof detail.active === 'boolean')) {
        const nextUnlocked = resolveProUnlockedFromPayload(detail);
        if (typeof detail.verified === 'boolean') {
          generationRef.current += 1;
          setDetectedEntitlement({
            unlocked: nextUnlocked,
            verified: detail.verified,
          });
          return;
        }
        // Apply live unlocked immediately, clear verification until StoreKit responds, and
        // confirm verification without letting an unverified fallback status clobber unlocked.
        setDetectedEntitlement({
          unlocked: nextUnlocked,
          verified: false,
        });
        runStatusRead(true, nextUnlocked);
        return;
      }
      runStatusRead();
    };

    window.addEventListener(PRO_ENTITLEMENT_CHANGED_EVENT, onEntitlementChanged);
    return () => {
      cancelled = true;
      generationRef.current += 1;
      window.removeEventListener(PRO_ENTITLEMENT_CHANGED_EVENT, onEntitlementChanged);
    };
  }, [explicitUnlocked]);

  return explicitUnlocked !== undefined
    ? { unlocked: explicitUnlocked, verified: false }
    : detectedEntitlement;
}

/**
 * Tracks live native Pro entitlement boolean (`unlocked === true`).
 */
export function useNativeProUnlocked(explicitUnlocked?: boolean): boolean {
  return useNativeProEntitlement(explicitUnlocked).unlocked;
}
