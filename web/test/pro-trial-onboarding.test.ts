/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getProTrialGuideStorageKey,
  hasSeenNativeProTrialGuide,
  markNativeProTrialGuideSeen,
  PRO_TRIAL_ONBOARDING_DELAY_MS,
  scheduleNativeProTrialOnboarding,
  shouldOfferNativeProTrialOnboarding,
} from '../src/pro-trial-onboarding.js';

describe('pro-trial-onboarding gating and delayed scheduling', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it('never offers onboarding when native Pro plugin is absent, before login, before session load, or with zero sessions', () => {
    const base = {
      hasNativePro: true,
      userId: 'user-1',
      sessionsLoaded: true,
      mainSessionCount: 1,
      subSessionCount: 0,
      proUnlocked: false,
      proVerified: true,
      alreadyGuided: false,
      hasBlockingUi: false,
    };

    expect(shouldOfferNativeProTrialOnboarding(base)).toBe(true);
    expect(shouldOfferNativeProTrialOnboarding({ ...base, hasNativePro: false })).toBe(false);
    expect(shouldOfferNativeProTrialOnboarding({ ...base, userId: null })).toBe(false);
    expect(shouldOfferNativeProTrialOnboarding({ ...base, userId: '   ' })).toBe(false);
    expect(shouldOfferNativeProTrialOnboarding({ ...base, sessionsLoaded: false })).toBe(false);
    expect(shouldOfferNativeProTrialOnboarding({ ...base, mainSessionCount: 0, subSessionCount: 0 })).toBe(false);
    // Having a sub-session counts as an active conversation
    expect(shouldOfferNativeProTrialOnboarding({ ...base, mainSessionCount: 0, subSessionCount: 1 })).toBe(true);
    // Already unlocked or unverified fails closed
    expect(shouldOfferNativeProTrialOnboarding({ ...base, proUnlocked: true })).toBe(false);
    expect(shouldOfferNativeProTrialOnboarding({ ...base, proVerified: false })).toBe(false);
    // Blocking modal or already guided suppresses onboarding
    expect(shouldOfferNativeProTrialOnboarding({ ...base, alreadyGuided: true })).toBe(false);
    expect(shouldOfferNativeProTrialOnboarding({ ...base, hasBlockingUi: true })).toBe(false);
  });

  it('waits the calm settle delay before invoking openTrialGuide(locale), marks user guided, and never repeats', async () => {
    const onOpenTrialGuide = vi.fn(async () => ({ unlocked: false, dismissed: true }));
    const onUnlockedChange = vi.fn();

    const cancel = scheduleNativeProTrialOnboarding({
      hasNativePro: true,
      userId: 'user-abc',
      sessionsLoaded: true,
      mainSessionCount: 1,
      subSessionCount: 0,
      proUnlocked: false,
      proVerified: true,
      hasBlockingUi: false,
      locale: 'zh-CN',
      onOpenTrialGuide,
      onUnlockedChange,
    });

    // Must not open immediately at t=0 or before the 6s settle delay
    expect(onOpenTrialGuide).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS - 100);
    expect(onOpenTrialGuide).not.toHaveBeenCalled();
    expect(hasSeenNativeProTrialGuide('user-abc')).toBe(false);

    // At 6s it opens once with locale and persists per-user flag
    await vi.advanceTimersByTimeAsync(100);
    await Promise.resolve();
    expect(onOpenTrialGuide).toHaveBeenCalledTimes(1);
    expect(onOpenTrialGuide).toHaveBeenCalledWith('zh-CN');
    expect(onUnlockedChange).toHaveBeenCalledWith(false);
    expect(hasSeenNativeProTrialGuide('user-abc')).toBe(true);
    expect(localStorage.getItem(getProTrialGuideStorageKey('user-abc'))).toBe('1');
    cancel();

    // Subsequent scheduling for same user is a no-op
    scheduleNativeProTrialOnboarding({
      hasNativePro: true,
      userId: 'user-abc',
      sessionsLoaded: true,
      mainSessionCount: 2,
      subSessionCount: 1,
      proUnlocked: false,
      proVerified: true,
      hasBlockingUi: false,
      locale: 'zh-CN',
      onOpenTrialGuide,
    });
    await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS * 2);
    expect(onOpenTrialGuide).toHaveBeenCalledTimes(1);

    // A second account (user-xyz) has its own per-user storage scope
    expect(hasSeenNativeProTrialGuide('user-xyz')).toBe(false);
    scheduleNativeProTrialOnboarding({
      hasNativePro: true,
      userId: 'user-xyz',
      sessionsLoaded: true,
      mainSessionCount: 1,
      subSessionCount: 0,
      proUnlocked: false,
      proVerified: true,
      hasBlockingUi: false,
      locale: 'en',
      onOpenTrialGuide,
    });
    await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS);
    expect(onOpenTrialGuide).toHaveBeenCalledTimes(2);
    expect(onOpenTrialGuide).toHaveBeenLastCalledWith('en');
  });

  it('cancels pending onboarding cleanly on logout/unmount and defers while transient DOM overlay is visible', async () => {
    const onOpenTrialGuide = vi.fn(async () => ({ unlocked: true }));

    const cancelOnLogout = scheduleNativeProTrialOnboarding({
      hasNativePro: true,
      userId: 'user-cancel',
      sessionsLoaded: true,
      mainSessionCount: 1,
      subSessionCount: 0,
      proUnlocked: false,
      proVerified: true,
      hasBlockingUi: false,
      locale: 'en',
      onOpenTrialGuide,
    });
    await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS / 2);
    cancelOnLogout();
    await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS * 2);
    expect(onOpenTrialGuide).not.toHaveBeenCalled();
    expect(hasSeenNativeProTrialGuide('user-cancel')).toBe(false);

    // Defer cleanly while DOM overlay (e.g. VoiceOverlay) is temporarily open, then trigger once closed
    let domBlocked = true;
    scheduleNativeProTrialOnboarding({
      hasNativePro: true,
      userId: 'user-defer',
      sessionsLoaded: true,
      mainSessionCount: 1,
      subSessionCount: 0,
      proUnlocked: false,
      proVerified: true,
      hasBlockingUi: false,
      locale: 'ja',
      isDomBlocked: () => domBlocked,
      onOpenTrialGuide,
    });
    await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS);
    expect(onOpenTrialGuide).not.toHaveBeenCalled();
    expect(hasSeenNativeProTrialGuide('user-defer')).toBe(false);

    domBlocked = false;
    await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS);
    expect(onOpenTrialGuide).toHaveBeenCalledTimes(1);
    expect(onOpenTrialGuide).toHaveBeenCalledWith('ja');

    // markNativeProTrialGuideSeen ignores empty/null userIds
    markNativeProTrialGuideSeen(null);
    markNativeProTrialGuideSeen('  ');
    expect(hasSeenNativeProTrialGuide(null)).toBe(false);
  });
});
