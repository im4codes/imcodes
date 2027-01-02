/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import {
  classifyFollowingScrollEvent,
  classifyTouchMoveDirection,
  isFollowingViewportLagging,
  shouldIgnorePointerScrollbarIntent,
  shouldSuppressBannerToggleRepin,
  shouldSwallowProgrammaticPinScroll,
  type FollowingScrollInput,
} from '../src/chat-scroll-follow-guard.js';

function baseFollowInput(overrides: Partial<FollowingScrollInput> = {}): FollowingScrollInput {
  return {
    scrollTop: 12_000,
    lastScrollTop: 12_000,
    scrollHeight: 13_000,
    lastScrollHeight: 13_000,
    clientHeight: 600,
    lastClientHeight: 600,
    disengageThreshold: 180,
    hasExplicitUserScrollUp: false,
    touchInteracting: false,
    touchMomentumActive: false,
    touchScrollUpActive: false,
    pointerScrollActive: false,
    locateSmoothActive: false,
    anchorLocked: false,
    awaitingInitialPin: false,
    pendingGrowthRepin: false,
    inPassiveTransitionWindow: false,
    preview: false,
    ...overrides,
  };
}

describe('chat-scroll-follow-guard', () => {
  describe('shouldIgnorePointerScrollbarIntent', () => {
    it('always ignores mobile touch pointerdown even on target self or track edge', () => {
      expect(shouldIgnorePointerScrollbarIntent({
        pointerType: 'touch',
        isOnScrollbarTrack: false,
        isTargetSelf: true,
      })).toBe(true);
      expect(shouldIgnorePointerScrollbarIntent({
        pointerType: 'touch',
        isOnScrollbarTrack: true,
        isTargetSelf: true,
      })).toBe(true);
    });

    it('keeps desktop mouse and legacy empty pointerType scrollbar drag detection', () => {
      expect(shouldIgnorePointerScrollbarIntent({
        pointerType: 'mouse',
        isOnScrollbarTrack: true,
        isTargetSelf: false,
      })).toBe(false);
      expect(shouldIgnorePointerScrollbarIntent({
        pointerType: 'mouse',
        isOnScrollbarTrack: false,
        isTargetSelf: true,
      })).toBe(false);
      expect(shouldIgnorePointerScrollbarIntent({
        pointerType: 'mouse',
        isOnScrollbarTrack: false,
        isTargetSelf: false,
      })).toBe(true);
      expect(shouldIgnorePointerScrollbarIntent({
        pointerType: '',
        isOnScrollbarTrack: true,
        isTargetSelf: false,
      })).toBe(false);
    });
  });

  describe('classifyTouchMoveDirection', () => {
    it('classifies wide horizontal code-block swipes with minor vertical drift as horizontal', () => {
      expect(classifyTouchMoveDirection({
        startX: 100,
        startY: 400,
        anchorX: 100,
        minY: 400,
        currentX: 190,
        currentY: 412,
        hadScrollUp: false,
      })).toBe('horizontal');
    });

    it('absorbs small lift-off bounce after pulling down toward bottom', () => {
      // Returning 'scroll-down' (not 'scroll-up') keeps auto-follow active.
      expect(classifyTouchMoveDirection({
        startX: 120,
        startY: 500,
        anchorX: 120,
        minY: 260,
        currentX: 122,
        currentY: 269,
        hadScrollUp: false,
      })).toBe('scroll-down');
    });

    it('detects genuine upward swipe and larger same-touch upward reversal immediately', () => {
      expect(classifyTouchMoveDirection({
        startX: 120,
        startY: 400,
        anchorX: 120,
        minY: 400,
        currentX: 122,
        currentY: 424,
        hadScrollUp: false,
      })).toBe('scroll-up');
      expect(classifyTouchMoveDirection({
        startX: 120,
        startY: 500,
        anchorX: 120,
        minY: 260,
        currentX: 120,
        currentY: 280,
        hadScrollUp: false,
      })).toBe('scroll-up');
    });

    it('detects downward drag toward bottom when not reversed', () => {
      expect(classifyTouchMoveDirection({
        startX: 120,
        startY: 500,
        anchorX: 120,
        minY: 500,
        currentX: 121,
        currentY: 470,
        hadScrollUp: false,
      })).toBe('scroll-down');
    });
  });

  describe('classifyFollowingScrollEvent', () => {
    it('repins when scrollTop did not move up even if lastScrollHeight already synced', () => {
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 12_000,
        lastScrollTop: 12_000,
        scrollHeight: 13_000,
        lastScrollHeight: 13_000,
      }))).toBe('repin');
    });

    it('synchronously repins stale non-zero mid-list scrollTop during passive transition window', () => {
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 12_000,
        lastScrollTop: 18_000,
        scrollHeight: 18_600,
        lastScrollHeight: 18_600,
        inPassiveTransitionWindow: true,
      }))).toBe('repin-sync');
    });

    it('synchronously repins spurious top reset', () => {
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 0,
        lastScrollTop: 12_000,
        scrollHeight: 12_600,
        lastScrollHeight: 12_600,
      }))).toBe('repin-sync');
    });

    it('disengages immediately on explicit user scroll-up even inside passive transition window', () => {
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 11_950,
        lastScrollTop: 12_000,
        scrollHeight: 12_600,
        lastScrollHeight: 12_600,
        hasExplicitUserScrollUp: true,
        inPassiveTransitionWindow: true,
      }))).toBe('disengage');
    });

    it('disengages on real upward scrollTop jump exceeding disengageThreshold on stable geometry', () => {
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 700,
        lastScrollTop: 1_200,
        scrollHeight: 1_200,
        lastScrollHeight: 1_200,
        clientHeight: 200,
        lastClientHeight: 200,
      }))).toBe('disengage');
    });

    it('keeps gesture untouched during bottom rubber-band, horizontal pan, or small touch bounce', () => {
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 1_040,
        lastScrollTop: 1_000,
        scrollHeight: 1_200,
        lastScrollHeight: 1_200,
        clientHeight: 200,
        lastClientHeight: 200,
        touchInteracting: true,
      }))).toBe('keep');
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 996,
        lastScrollTop: 1_000,
        scrollHeight: 1_200,
        lastScrollHeight: 1_200,
        clientHeight: 200,
        lastClientHeight: 200,
        touchInteracting: true,
        touchGestureClass: 'horizontal',
      }))).toBe('keep');
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 991,
        lastScrollTop: 1_000,
        scrollHeight: 1_200,
        lastScrollHeight: 1_200,
        clientHeight: 200,
        lastClientHeight: 200,
        touchInteracting: true,
        touchGestureClass: 'scroll-down',
      }))).toBe('keep');
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 950,
        lastScrollTop: 1_000,
        scrollHeight: 1_200,
        lastScrollHeight: 1_200,
        clientHeight: 200,
        lastClientHeight: 200,
        touchMomentumActive: true,
      }))).toBe('keep');
      // Large native upward scroll with touchstart only (no touchmove) on stable
      // geometry still disengages (post-touchend inertia flag is false while touching).
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 700,
        lastScrollTop: 1_000,
        scrollHeight: 1_200,
        lastScrollHeight: 1_200,
        clientHeight: 200,
        lastClientHeight: 200,
        touchInteracting: true,
        touchMomentumActive: false,
        touchGestureClass: 'none',
      }))).toBe('disengage');
      // Same touchstart-only state while geometry changed or in transition window stays protected.
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 700,
        lastScrollTop: 1_000,
        scrollHeight: 1_400,
        lastScrollHeight: 1_200,
        clientHeight: 200,
        lastClientHeight: 200,
        touchInteracting: true,
        touchMomentumActive: false,
        touchGestureClass: 'none',
      }))).toBe('keep');
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 700,
        lastScrollTop: 1_000,
        scrollHeight: 1_200,
        lastScrollHeight: 1_200,
        clientHeight: 200,
        lastClientHeight: 200,
        touchInteracting: true,
        touchMomentumActive: false,
        touchGestureClass: 'none',
        inPassiveTransitionWindow: true,
      }))).toBe('keep');
    });

    it('handles viewport shrink and growth without disengaging auto-follow', () => {
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 1_000,
        lastScrollTop: 1_000,
        scrollHeight: 1_200,
        lastScrollHeight: 1_200,
        clientHeight: 140,
        lastClientHeight: 200,
      }))).toBe('repin');
      expect(classifyFollowingScrollEvent(baseFollowInput({
        scrollTop: 800,
        lastScrollTop: 1_000,
        scrollHeight: 1_600,
        lastScrollHeight: 1_600,
        clientHeight: 400,
        lastClientHeight: 200,
      }))).toBe('repin');
    });
  });

  describe('shouldSuppressBannerToggleRepin', () => {
    it('allows repin when streaming mounts banner while following with unmoved scrollTop', () => {
      expect(shouldSuppressBannerToggleRepin({
        inViewportTransition: false,
        sinceBannerToggleMs: 20,
        bannerJustMounted: true,
        autoFollowing: true,
        hasExplicitUserScrollUp: false,
        touchInteracting: false,
        scrollTop: 1_000,
        lastScrollTop: 1_000,
      })).toBe(false);
    });

    it('keeps suppression when user scrolled up or banner unmounted', () => {
      expect(shouldSuppressBannerToggleRepin({
        inViewportTransition: false,
        sinceBannerToggleMs: 20,
        bannerJustMounted: true,
        autoFollowing: true,
        hasExplicitUserScrollUp: false,
        touchInteracting: false,
        scrollTop: 600,
        lastScrollTop: 1_200,
      })).toBe(true);
      expect(shouldSuppressBannerToggleRepin({
        inViewportTransition: false,
        sinceBannerToggleMs: 20,
        bannerJustMounted: false,
        autoFollowing: true,
        hasExplicitUserScrollUp: false,
        touchInteracting: false,
        scrollTop: 1_000,
        lastScrollTop: 1_000,
      })).toBe(true);
    });
  });

  describe('shouldSwallowProgrammaticPinScroll', () => {
    it('swallows only matching synthetic bottom pin events with no user upward intent', () => {
      expect(shouldSwallowProgrammaticPinScroll({
        ignoreCount: 1,
        ignoreUntil: 2_000,
        nowMs: 1_900,
        scrollTop: 13_400,
        scrollHeight: 14_000,
        clientHeight: 600,
        expectedTop: 13_400,
        hasExplicitUserScrollUp: false,
        touchScrollUpActive: false,
        pointerScrollActive: false,
      })).toBe(true);
      expect(shouldSwallowProgrammaticPinScroll({
        ignoreCount: 1,
        ignoreUntil: 2_000,
        nowMs: 1_900,
        scrollTop: 13_360,
        scrollHeight: 14_000,
        clientHeight: 600,
        expectedTop: 13_400,
        hasExplicitUserScrollUp: false,
        touchScrollUpActive: false,
        pointerScrollActive: false,
      })).toBe(false);
      expect(shouldSwallowProgrammaticPinScroll({
        ignoreCount: 1,
        ignoreUntil: 2_000,
        nowMs: 1_900,
        scrollTop: 13_399,
        scrollHeight: 14_000,
        clientHeight: 600,
        expectedTop: 13_400,
        hasExplicitUserScrollUp: true,
        touchScrollUpActive: false,
        pointerScrollActive: false,
      })).toBe(false);
    });
  });

  describe('isFollowingViewportLagging', () => {
    it('detects both zero resets and stale non-zero offsets beyond tolerance', () => {
      expect(isFollowingViewportLagging(18_000, 0, 600)).toBe(true);
      expect(isFollowingViewportLagging(18_000, 12_000, 600)).toBe(true);
      expect(isFollowingViewportLagging(18_000, 17_399, 600)).toBe(false);
      expect(isFollowingViewportLagging(400, 0, 600)).toBe(false);
    });
  });
});
