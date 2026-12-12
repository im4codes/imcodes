/**
 * Pure gating, calm delayed scheduler, and App lifecycle hook for optional native
 * Pro trial onboarding. Stays completely inert when `hasNativeProPlugin()` is false.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { hasDomBlockingOverlay } from './keyboard-shortcuts.js';
import {
  PRO_ENTITLEMENT_CHANGED_EVENT,
  PRO_UI_OPENED_EVENT,
  applyProEntitlementEvent,
  getNativeProStatus,
  hasNativeProPlugin,
  openNativeProTrialGuide,
  type NativeProStatus,
} from './pro-extension.js';

export const PRO_TRIAL_ONBOARDING_DELAY_MS = 6000;
const PRO_TRIAL_GUIDE_STORAGE_PREFIX = 'imcodes_pro_trial_guide_v1:';

export interface NativeProTrialOnboardingGateInput {
  hasNativePro: boolean;
  userId: string | null | undefined;
  sessionsLoaded: boolean;
  mainSessionCount: number;
  subSessionCount: number;
  proUnlocked: boolean;
  proVerified: boolean;
  alreadyGuided: boolean;
  hasBlockingUi: boolean;
}

export interface ScheduleNativeProTrialOnboardingOptions {
  hasNativePro: boolean;
  userId: string | null | undefined;
  sessionsLoaded: boolean;
  mainSessionCount: number;
  subSessionCount: number;
  proUnlocked: boolean;
  hasBlockingUi: boolean;
  locale?: string | null;
  delayMs?: number;
  isDomBlocked?: () => boolean;
  /** Synchronous latest-validity gate checked before status query and before markSeen/openTrialGuide. */
  canProceed?: () => boolean;
  fetchProStatus: () => Promise<NativeProStatus>;
  onOpenTrialGuide: (locale?: string) => Promise<{ unlocked?: boolean; dismissed?: boolean }>;
  onStatusResolved?: (status: NativeProStatus) => boolean | void;
  onUnlockedChange?: (unlocked: boolean) => void;
}

export interface UseNativeProTrialOnboardingOptions {
  userId: string | null | undefined;
  sessionsLoaded: boolean;
  mainSessionCount: number;
  subSessionCount: number;
  hasBlockingUi: boolean;
  locale: string | null | undefined;
}

export function getProTrialGuideStorageKey(userId: string): string {
  return `${PRO_TRIAL_GUIDE_STORAGE_PREFIX}${userId.trim()}`;
}

export function hasSeenNativeProTrialGuide(userId: string | null | undefined): boolean {
  const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
  if (!cleanUserId) return false;
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(getProTrialGuideStorageKey(cleanUserId)) === '1';
  } catch {
    return false;
  }
}

export function markNativeProTrialGuideSeen(userId: string | null | undefined): void {
  const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
  if (!cleanUserId) return;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(getProTrialGuideStorageKey(cleanUserId), '1');
    }
  } catch {
    // Ignore restricted localStorage environments.
  }
}

export function isNativeProTrialDomBlocked(
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): boolean {
  if (!doc) return false;
  try {
    if (hasDomBlockingOverlay(doc)) return true;
    return Boolean(
      doc.querySelector('.voice-overlay, .voice-overlay-backdrop, [data-testid="ui-scale-onboarding-card"]'),
    );
  } catch {
    return false;
  }
}

export function shouldOfferNativeProTrialOnboarding(
  input: NativeProTrialOnboardingGateInput,
): boolean {
  if (!input.hasNativePro) return false;
  if (!input.userId || !input.userId.trim()) return false;
  if (!input.sessionsLoaded) return false;
  if (input.mainSessionCount <= 0 && input.subSessionCount <= 0) return false;
  if (!input.proVerified || input.proUnlocked) return false;
  if (input.alreadyGuided) return false;
  if (input.hasBlockingUi) return false;
  return true;
}

/**
 * Schedule a calm, one-time native Pro trial onboarding prompt once login,
 * initial conversation creation, and verified non-Pro status settle.
 * Authoritative `fetchProStatus` verification runs only after the settle delay.
 */
export function scheduleNativeProTrialOnboarding(
  options: ScheduleNativeProTrialOnboardingOptions,
): () => void {
  const cleanUserId = typeof options.userId === 'string' ? options.userId.trim() : '';
  if (!shouldOfferNativeProTrialOnboarding({
    hasNativePro: options.hasNativePro,
    userId: cleanUserId,
    sessionsLoaded: options.sessionsLoaded,
    mainSessionCount: options.mainSessionCount,
    subSessionCount: options.subSessionCount,
    proUnlocked: options.proUnlocked,
    proVerified: true,
    alreadyGuided: hasSeenNativeProTrialGuide(cleanUserId),
    hasBlockingUi: options.hasBlockingUi,
  })) {
    return () => {};
  }

  let cancelled = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const delay = Math.max(0, options.delayMs ?? PRO_TRIAL_ONBOARDING_DELAY_MS);
  const checkDomBlocked = options.isDomBlocked ?? (() => isNativeProTrialDomBlocked());
  const checkCanProceed = (): boolean => !cancelled && (options.canProceed ? options.canProceed() : true);
  if (!checkCanProceed()) {
    return () => {};
  }

  const arm = () => {
    if (cancelled) return;
    timer = setTimeout(() => {
      timer = null;
      if (!checkCanProceed() || hasSeenNativeProTrialGuide(cleanUserId)) return;
      if (checkDomBlocked()) {
        arm();
        return;
      }
      const myGen = ++generation;
      void options.fetchProStatus().then(async (status) => {
        if (myGen !== generation || !checkCanProceed()) return;
        const resolvedAccepted = options.onStatusResolved?.(status);
        if (resolvedAccepted === false || myGen !== generation || !checkCanProceed()) return;
        if (hasSeenNativeProTrialGuide(cleanUserId)) return;
        if (checkDomBlocked()) {
          arm();
          return;
        }
        if (!shouldOfferNativeProTrialOnboarding({
          hasNativePro: options.hasNativePro,
          userId: cleanUserId,
          sessionsLoaded: options.sessionsLoaded,
          mainSessionCount: options.mainSessionCount,
          subSessionCount: options.subSessionCount,
          proUnlocked: status.unlocked,
          proVerified: status.verified,
          alreadyGuided: hasSeenNativeProTrialGuide(cleanUserId),
          hasBlockingUi: options.hasBlockingUi,
        })) {
          return;
        }
        markNativeProTrialGuideSeen(cleanUserId);
        const locale = typeof options.locale === 'string' && options.locale.trim()
          ? options.locale.trim()
          : undefined;
        const guideRes = await options.onOpenTrialGuide(locale);
        if (cancelled || myGen !== generation) return;
        if (typeof guideRes?.unlocked === 'boolean') {
          options.onUnlockedChange?.(guideRes.unlocked);
        }
      }).catch(() => {});
    }, delay);
  };

  arm();
  return () => {
    cancelled = true;
    generation += 1;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

/**
 * App-level hook syncing `nativeProStatus` / `nativeProUnlocked` from entitlement events
 * and running the delayed post-login, post-conversation trial onboarding trigger.
 */
export function useNativeProTrialOnboarding(
  options: UseNativeProTrialOnboardingOptions,
): { nativeProStatus: NativeProStatus; nativeProUnlocked: boolean } {
  const [nativeProStatus, setNativeProStatus] = useState<NativeProStatus>(() => ({
    unlocked: false,
    isTrialEligible: false,
    verified: false,
  }));
  const [manualSuppressVersion, setManualSuppressVersion] = useState(0);
  const [entitlementSeq, setEntitlementSeq] = useState(0);

  const cleanUserId = typeof options.userId === 'string' ? options.userId.trim() : '';
  const latestGateRef = useRef({
    userId: cleanUserId,
    sessionsLoaded: options.sessionsLoaded,
    mainSessionCount: options.mainSessionCount,
    subSessionCount: options.subSessionCount,
    hasBlockingUi: options.hasBlockingUi,
  });
  latestGateRef.current = {
    userId: cleanUserId,
    sessionsLoaded: options.sessionsLoaded,
    mainSessionCount: options.mainSessionCount,
    subSessionCount: options.subSessionCount,
    hasBlockingUi: options.hasBlockingUi,
  };

  const latestStatusRef = useRef<NativeProStatus>(nativeProStatus);
  const prevUserIdRef = useRef<string>(cleanUserId);
  const invalidationEpochRef = useRef(0);
  if (prevUserIdRef.current !== cleanUserId) {
    prevUserIdRef.current = cleanUserId;
    latestStatusRef.current = { unlocked: false, isTrialEligible: false, verified: false };
    invalidationEpochRef.current += 1;
  }

  useEffect(() => {
    invalidationEpochRef.current += 1;
    const resetStatus: NativeProStatus = { unlocked: false, isTrialEligible: false, verified: false };
    latestStatusRef.current = resetStatus;
    setNativeProStatus(resetStatus);
    if (!hasNativeProPlugin() || !cleanUserId) return;

    const onEntitlementChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<{ unlocked?: boolean; active?: boolean; trialEligible?: boolean; verified?: boolean }>).detail;
      const prev = latestStatusRef.current;
      const next = applyProEntitlementEvent(prev, detail);
      if (next !== prev) {
        latestStatusRef.current = next;
        // Synchronously invalidate any in-flight onboarding check upon unlock without waiting for passive cleanup.
        // Harmless `{ unlocked: false }` updates do not bump invalidationEpochRef so normal onboarding is not lost.
        if (next.unlocked) {
          invalidationEpochRef.current += 1;
        }
        if (next.unlocked !== prev.unlocked) {
          setEntitlementSeq((v) => v + 1);
        }
        setNativeProStatus(next);
      }
    };
    const onProUiOpened = () => {
      markNativeProTrialGuideSeen(cleanUserId);
      invalidationEpochRef.current += 1;
      setManualSuppressVersion((v) => v + 1);
    };

    window.addEventListener(PRO_ENTITLEMENT_CHANGED_EVENT, onEntitlementChanged);
    window.addEventListener(PRO_UI_OPENED_EVENT, onProUiOpened);
    return () => {
      invalidationEpochRef.current += 1;
      window.removeEventListener(PRO_ENTITLEMENT_CHANGED_EVENT, onEntitlementChanged);
      window.removeEventListener(PRO_UI_OPENED_EVENT, onProUiOpened);
    };
  }, [cleanUserId]);

  useEffect(() => {
    const startEpoch = invalidationEpochRef.current;
    const isStillValid = (): boolean => {
      if (invalidationEpochRef.current !== startEpoch) return false;
      if (latestStatusRef.current.unlocked) return false;
      const gate = latestGateRef.current;
      if (!hasNativeProPlugin()) return false;
      if (!gate.userId || gate.userId !== cleanUserId) return false;
      if (!gate.sessionsLoaded) return false;
      if (gate.mainSessionCount <= 0 && gate.subSessionCount <= 0) return false;
      if (gate.hasBlockingUi) return false;
      if (hasSeenNativeProTrialGuide(cleanUserId)) return false;
      return true;
    };

    return scheduleNativeProTrialOnboarding({
      hasNativePro: hasNativeProPlugin(),
      userId: cleanUserId,
      sessionsLoaded: options.sessionsLoaded,
      mainSessionCount: options.mainSessionCount,
      subSessionCount: options.subSessionCount,
      proUnlocked: latestStatusRef.current.unlocked,
      hasBlockingUi: options.hasBlockingUi,
      locale: options.locale,
      canProceed: isStillValid,
      fetchProStatus: getNativeProStatus,
      onOpenTrialGuide: openNativeProTrialGuide,
      onStatusResolved: (status) => {
        if (!isStillValid()) return false;
        const prev = latestStatusRef.current;
        const next = prev.unlocked && !status.unlocked ? prev : status;
        latestStatusRef.current = next;
        if (next.unlocked) {
          invalidationEpochRef.current += 1;
          if (next.unlocked !== prev.unlocked) {
            setEntitlementSeq((v) => v + 1);
          }
        }
        setNativeProStatus(next);
        return !next.unlocked && next.verified;
      },
      onUnlockedChange: (unlocked) => {
        const prev = latestStatusRef.current;
        if (unlocked) {
          invalidationEpochRef.current += 1;
        }
        latestStatusRef.current = { ...prev, unlocked };
        if (unlocked !== prev.unlocked) {
          setEntitlementSeq((v) => v + 1);
        }
        setNativeProStatus((curr) => ({ ...curr, unlocked }));
      },
    });
  }, [
    cleanUserId,
    entitlementSeq,
    manualSuppressVersion,
    nativeProStatus.unlocked,
    options.hasBlockingUi,
    options.locale,
    options.mainSessionCount,
    options.sessionsLoaded,
    options.subSessionCount,
  ]);

  return {
    nativeProStatus,
    nativeProUnlocked: nativeProStatus.unlocked,
  };
}
