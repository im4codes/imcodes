/**
 * Pure gating and calm delayed scheduler for optional native Pro trial onboarding.
 * Stays completely inert when `hasNativeProPlugin()` is false (web, desktop, OSS builds).
 */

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
  proVerified: boolean;
  hasBlockingUi: boolean;
  locale?: string | null;
  delayMs?: number;
  isDomBlocked?: () => boolean;
  onOpenTrialGuide: (locale?: string) => Promise<{ unlocked?: boolean; dismissed?: boolean }>;
  onUnlockedChange?: (unlocked: boolean) => void;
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

export function isNativeProTrialDomBlocked(): boolean {
  try {
    if (typeof document === 'undefined') return false;
    return Boolean(document.querySelector('.voice-overlay, .voice-overlay-backdrop, .ui-scale-onboarding-card'));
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
 */
export function scheduleNativeProTrialOnboarding(
  options: ScheduleNativeProTrialOnboardingOptions,
): () => void {
  const cleanUserId = typeof options.userId === 'string' ? options.userId.trim() : '';
  const alreadyGuided = hasSeenNativeProTrialGuide(cleanUserId);
  if (!shouldOfferNativeProTrialOnboarding({
    hasNativePro: options.hasNativePro,
    userId: cleanUserId,
    sessionsLoaded: options.sessionsLoaded,
    mainSessionCount: options.mainSessionCount,
    subSessionCount: options.subSessionCount,
    proUnlocked: options.proUnlocked,
    proVerified: options.proVerified,
    alreadyGuided,
    hasBlockingUi: options.hasBlockingUi,
  })) {
    return () => {};
  }

  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const delay = Math.max(0, options.delayMs ?? PRO_TRIAL_ONBOARDING_DELAY_MS);
  const checkDomBlocked = options.isDomBlocked ?? isNativeProTrialDomBlocked;

  const arm = () => {
    if (cancelled) return;
    timer = setTimeout(() => {
      timer = null;
      if (cancelled) return;
      if (hasSeenNativeProTrialGuide(cleanUserId)) return;
      if (checkDomBlocked()) {
        arm();
        return;
      }
      markNativeProTrialGuideSeen(cleanUserId);
      const locale = typeof options.locale === 'string' && options.locale.trim()
        ? options.locale.trim()
        : undefined;
      void options.onOpenTrialGuide(locale).then((res) => {
        if (cancelled) return;
        if (typeof res?.unlocked === 'boolean') {
          options.onUnlockedChange?.(res.unlocked);
        }
      }).catch(() => {});
    }, delay);
  };

  arm();
  return () => {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
