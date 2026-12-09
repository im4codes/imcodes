/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { render, act, cleanup } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRO_ENTITLEMENT_CHANGED_EVENT } from '../src/pro-extension.js';
import {
  getProTrialGuideStorageKey,
  hasSeenNativeProTrialGuide,
  markNativeProTrialGuideSeen,
  PRO_TRIAL_ONBOARDING_DELAY_MS,
  scheduleNativeProTrialOnboarding,
  shouldOfferNativeProTrialOnboarding,
  useNativeProTrialOnboarding,
  type UseNativeProTrialOnboardingOptions,
} from '../src/pro-trial-onboarding.js';

function HookHarness(
  props: UseNativeProTrialOnboardingOptions & { onState?: (unlocked: boolean) => void },
) {
  const { onState, ...hookOpts } = props;
  const res = useNativeProTrialOnboarding(hookOpts);
  onState?.(res.nativeProUnlocked);
  return h('div', { 'data-unlocked': String(res.nativeProUnlocked) });
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('pro-trial-onboarding gating, delayed status check, and DOM modal safety', () => {
  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '';
    vi.useFakeTimers();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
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
    expect(shouldOfferNativeProTrialOnboarding({ ...base, mainSessionCount: 0, subSessionCount: 1 })).toBe(true);
    expect(shouldOfferNativeProTrialOnboarding({ ...base, proUnlocked: true })).toBe(false);
    expect(shouldOfferNativeProTrialOnboarding({ ...base, proVerified: false })).toBe(false);
    expect(shouldOfferNativeProTrialOnboarding({ ...base, alreadyGuided: true })).toBe(false);
    expect(shouldOfferNativeProTrialOnboarding({ ...base, hasBlockingUi: true })).toBe(false);
  });

  it('defers getProStatus until after login + conversation + 6s delay, and stays closed on legacy/unverified + false events', async () => {
    const getProStatus = vi.fn(async () => ({ unlocked: false, verified: false, isTrialEligible: true }));
    const openTrialGuide = vi.fn(async () => ({ unlocked: false, dismissed: true }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { getProStatus, openTrialGuide } },
    });

    const view = render(
      h(HookHarness, {
        userId: 'user-boot',
        sessionsLoaded: true,
        mainSessionCount: 0,
        subSessionCount: 0,
        hasBlockingUi: false,
        locale: 'en',
      }),
    );

    // Zero conversations -> never queries getProStatus or opens trial guide even after long wait
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS * 2);
    });
    expect(getProStatus).not.toHaveBeenCalled();
    expect(openTrialGuide).not.toHaveBeenCalled();

    // First conversation appears, but t < 6s -> still must NOT query getProStatus yet
    view.rerender(
      h(HookHarness, {
        userId: 'user-boot',
        sessionsLoaded: true,
        mainSessionCount: 1,
        subSessionCount: 0,
        hasBlockingUi: false,
        locale: 'en',
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS - 100);
    });
    expect(getProStatus).not.toHaveBeenCalled();
    expect(openTrialGuide).not.toHaveBeenCalled();

    // False or empty entitlement events while waiting must NOT skip/break normal onboarding or promote verified
    act(() => {
      window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, { detail: {} }));
      window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, { detail: { unlocked: false } }));
      // Visibility changes during the initial 6s settle window must NOT query getProStatus early
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(getProStatus).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await flushMicrotasks();
    expect(getProStatus).toHaveBeenCalledTimes(1);
    expect(openTrialGuide).not.toHaveBeenCalled();
    expect(hasSeenNativeProTrialGuide('user-boot')).toBe(false);

    // Missing unlocked/active boolean (`{ verified: true }` only) fails closed
    getProStatus.mockResolvedValueOnce({ verified: true } as unknown as { unlocked: boolean; verified: boolean; isTrialEligible: boolean });
    view.rerender(
      h(HookHarness, {
        userId: 'user-missing-bool',
        sessionsLoaded: true,
        mainSessionCount: 1,
        subSessionCount: 0,
        hasBlockingUi: false,
        locale: 'en',
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS);
    });
    await flushMicrotasks();
    expect(openTrialGuide).not.toHaveBeenCalled();
    expect(hasSeenNativeProTrialGuide('user-missing-bool')).toBe(false);

    // Harmless false/empty events during wait MUST preserve normal onboarding when status resolves verified non-Pro
    getProStatus.mockResolvedValueOnce({ unlocked: false, verified: true, isTrialEligible: true });
    view.rerender(
      h(HookHarness, {
        userId: 'user-false-event-ok',
        sessionsLoaded: true,
        mainSessionCount: 1,
        subSessionCount: 0,
        hasBlockingUi: false,
        locale: 'en',
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, { detail: { unlocked: false } }));
    window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, { detail: {} }));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(getProStatus).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS - 2000);
    });
    await flushMicrotasks();
    expect(openTrialGuide).toHaveBeenCalledTimes(1);
    expect(openTrialGuide).toHaveBeenLastCalledWith({ locale: 'en' });

    // Legacy plugin lacking getProStatus also fails closed
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { openTrialGuide } },
    });
    view.rerender(
      h(HookHarness, {
        userId: 'user-legacy',
        sessionsLoaded: true,
        mainSessionCount: 1,
        subSessionCount: 0,
        hasBlockingUi: false,
        locale: 'en',
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS);
    });
    await flushMicrotasks();
    expect(openTrialGuide).toHaveBeenCalledTimes(1);
    expect(hasSeenNativeProTrialGuide('user-legacy')).toBe(false);
  });

  it('aborts pending getProStatus on same-tick unlocked:true without passive effect flush, and opens once per verified non-Pro user', async () => {
    let resolvePendingStatus: ((v: { unlocked: boolean; verified: boolean }) => void) | null = null;
    const getProStatus = vi.fn(() => new Promise<{ unlocked: boolean; verified: boolean }>((resolve) => {
      resolvePendingStatus = resolve;
    }));
    const openTrialGuide = vi.fn(async () => ({ unlocked: false, dismissed: true }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { getProStatus, openTrialGuide } },
    });

    let latestUnlocked = false;
    const view = render(
      h(HookHarness, {
        userId: 'user-race-unlock',
        sessionsLoaded: true,
        mainSessionCount: 1,
        subSessionCount: 0,
        hasBlockingUi: false,
        locale: 'zh-CN',
        onState: (u) => { latestUnlocked = u; },
      }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS);
    });
    expect(getProStatus).toHaveBeenCalledTimes(1);
    expect(resolvePendingStatus).toBeTruthy();

    // Same-tick race WITHOUT flushing Preact passive effects (`act`) between dispatchEvent and resolvePendingStatus
    window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, { detail: { unlocked: true } }));
    resolvePendingStatus!({ unlocked: false, verified: true });
    await flushMicrotasks();
    expect(latestUnlocked).toBe(true);
    expect(openTrialGuide).not.toHaveBeenCalled();
    expect(hasSeenNativeProTrialGuide('user-race-unlock')).toBe(false);

    // Pending status + logout race
    resolvePendingStatus = null;
    view.rerender(
      h(HookHarness, {
        userId: 'user-race-logout',
        sessionsLoaded: true,
        mainSessionCount: 1,
        subSessionCount: 0,
        hasBlockingUi: false,
        locale: 'zh-CN',
        onState: (u) => { latestUnlocked = u; },
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS);
    });
    expect(getProStatus).toHaveBeenCalledTimes(2);
    view.rerender(
      h(HookHarness, {
        userId: null,
        sessionsLoaded: false,
        mainSessionCount: 0,
        subSessionCount: 0,
        hasBlockingUi: false,
        locale: 'zh-CN',
        onState: (u) => { latestUnlocked = u; },
      }),
    );
    resolvePendingStatus!({ unlocked: false, verified: true });
    await flushMicrotasks();
    expect(openTrialGuide).not.toHaveBeenCalled();
    expect(hasSeenNativeProTrialGuide('user-race-logout')).toBe(false);

    // Clean verified non-Pro flow triggers openTrialGuide(locale) once and scopes storage per userId
    getProStatus.mockResolvedValue({ unlocked: false, verified: true });
    view.rerender(
      h(HookHarness, {
        userId: 'user-abc',
        sessionsLoaded: true,
        mainSessionCount: 1,
        subSessionCount: 0,
        hasBlockingUi: false,
        locale: 'zh-CN',
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS);
    });
    await flushMicrotasks();
    expect(openTrialGuide).toHaveBeenCalledTimes(1);
    expect(openTrialGuide).toHaveBeenCalledWith({ locale: 'zh-CN' });
    expect(localStorage.getItem(getProTrialGuideStorageKey('user-abc'))).toBe('1');

    // Second user triggers independently
    view.rerender(
      h(HookHarness, {
        userId: 'user-xyz',
        sessionsLoaded: true,
        mainSessionCount: 0,
        subSessionCount: 1,
        hasBlockingUi: false,
        locale: 'ja',
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS);
    });
    await flushMicrotasks();
    expect(openTrialGuide).toHaveBeenCalledTimes(2);
    expect(openTrialGuide).toHaveBeenLastCalledWith({ locale: 'ja' });
  });

  it('defers while real SubSessionRenameDialog aria-modal DOM is open and opens only after the dialog closes', async () => {
    const getProStatus = vi.fn(async () => ({ unlocked: false, verified: true, isTrialEligible: true }));
    const openTrialGuide = vi.fn(async () => ({ unlocked: false, dismissed: true }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { getProStatus, openTrialGuide } },
    });

    // Mount a realistic child-component SubSessionRenameDialog in document.body (outside App state)
    const renameDialog = document.createElement('div');
    renameDialog.setAttribute('role', 'dialog');
    renameDialog.setAttribute('aria-modal', 'true');
    renameDialog.className = 'subsession-rename-overlay';
    document.body.appendChild(renameDialog);

    render(
      h(HookHarness, {
        userId: 'user-rename-dom',
        sessionsLoaded: true,
        mainSessionCount: 1,
        subSessionCount: 0,
        hasBlockingUi: false,
        locale: 'en',
      }),
    );

    // Past initial 6s settle delay -> blocked by real aria-modal rename dialog in DOM
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS * 2);
    });
    await flushMicrotasks();
    expect(openTrialGuide).not.toHaveBeenCalled();
    expect(hasSeenNativeProTrialGuide('user-rename-dom')).toBe(false);

    // Close the rename dialog -> next settle interval completes and opens trial guide
    renameDialog.remove();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS);
    });
    await flushMicrotasks();
    expect(openTrialGuide).toHaveBeenCalledTimes(1);
    expect(openTrialGuide).toHaveBeenCalledWith({ locale: 'en' });

    // Empty/null userId guard check
    markNativeProTrialGuideSeen(null);
    markNativeProTrialGuideSeen('  ');
    expect(hasSeenNativeProTrialGuide(null)).toBe(false);

    // Direct scheduler abort check + synchronous canProceed gate abort without cleanup
    const abortCancel = scheduleNativeProTrialOnboarding({
      hasNativePro: false,
      userId: 'u',
      sessionsLoaded: true,
      mainSessionCount: 1,
      subSessionCount: 0,
      proUnlocked: false,
      hasBlockingUi: false,
      fetchProStatus: getProStatus,
      onOpenTrialGuide: openTrialGuide,
    });
    expect(() => abortCancel()).not.toThrow();

    let stillValid = true;
    let resolveGateStatus: ((v: { unlocked: boolean; isTrialEligible: boolean; verified: boolean }) => void) | null = null;
    const gateFetchStatus = vi.fn(() => new Promise<{ unlocked: boolean; isTrialEligible: boolean; verified: boolean }>((r) => {
      resolveGateStatus = r;
    }));
    const gateOpenGuide = vi.fn(async () => ({ unlocked: false, dismissed: true }));
    const cleanupGate = scheduleNativeProTrialOnboarding({
      hasNativePro: true,
      userId: 'user-sync-gate',
      sessionsLoaded: true,
      mainSessionCount: 1,
      subSessionCount: 0,
      proUnlocked: false,
      hasBlockingUi: false,
      canProceed: () => stillValid,
      fetchProStatus: gateFetchStatus,
      onOpenTrialGuide: gateOpenGuide,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PRO_TRIAL_ONBOARDING_DELAY_MS);
    });
    expect(gateFetchStatus).toHaveBeenCalledTimes(1);
    stillValid = false;
    resolveGateStatus!({ unlocked: false, isTrialEligible: true, verified: true });
    await flushMicrotasks();
    expect(gateOpenGuide).not.toHaveBeenCalled();
    expect(hasSeenNativeProTrialGuide('user-sync-gate')).toBe(false);
    cleanupGate();
  });
});
