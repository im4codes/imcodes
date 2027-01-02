export const PASSIVE_FOLLOW_TRANSITION_MS = 600;
export const BANNER_TOGGLE_SUPPRESS_MS = 300;
export const TOUCH_SCROLL_UP_THRESHOLD_PX = 10;
export const TOUCH_SCROLL_UP_REVERSAL_THRESHOLD_PX = 14;
export const TOUCH_SCROLL_DOWN_THRESHOLD_PX = 10;
export const TOUCH_HORIZONTAL_MIN_DX_PX = 8;
export const TOUCH_HORIZONTAL_DOMINANCE_RATIO = 1.15;

export interface PointerScrollbarIntentInput {
  pointerType: string;
  isOnScrollbarTrack: boolean;
  isTargetSelf: boolean;
}

/**
 * Mobile touch taps never grab a desktop scrollbar thumb. Treating touch
 * pointerdown events as scrollbar drags locks out auto-follow for 400-800ms
 * after every tap on empty space in `.chat-view`.
 */
export function shouldIgnorePointerScrollbarIntent(input: PointerScrollbarIntentInput): boolean {
  if (input.pointerType === 'touch') return true;
  return !(input.isOnScrollbarTrack || input.isTargetSelf);
}

export type TouchMoveDirection = 'horizontal' | 'scroll-up' | 'scroll-down' | 'none';

export interface TouchMoveDirectionInput {
  startX: number;
  startY: number;
  anchorX: number;
  minY: number;
  currentX: number;
  currentY: number;
  hadScrollUp: boolean;
}

/**
 * Classify a single-finger touchmove gesture so horizontal pans across wide
 * code blocks/tables and tiny thumb lift-off bounce after pulling down never
 * disengage auto-follow, while genuine upward drags disengage immediately.
 */
export function classifyTouchMoveDirection(input: TouchMoveDirectionInput): TouchMoveDirection {
  const dx = Math.abs(input.currentX - input.anchorX);
  const dyFromStart = input.currentY - input.startY;
  const dyFromMin = input.currentY - input.minY;
  const absDyFromStart = Math.abs(dyFromStart);
  const absDy = Math.max(absDyFromStart, Math.abs(dyFromMin));

  if (
    !input.hadScrollUp
    && dx > TOUCH_HORIZONTAL_MIN_DX_PX
    && dx > absDyFromStart * TOUCH_HORIZONTAL_DOMINANCE_RATIO
    && dx > absDy * TOUCH_HORIZONTAL_DOMINANCE_RATIO
  ) {
    return 'horizontal';
  }

  const pulledDownFirst = input.minY < input.startY - 1;
  const upThreshold = pulledDownFirst
    ? TOUCH_SCROLL_UP_REVERSAL_THRESHOLD_PX
    : TOUCH_SCROLL_UP_THRESHOLD_PX;
  if (dyFromMin > upThreshold) {
    return 'scroll-up';
  }

  if (!input.hadScrollUp && -dyFromStart > TOUCH_SCROLL_DOWN_THRESHOLD_PX) {
    return 'scroll-down';
  }

  return 'none';
}

export type FollowingScrollAction = 'disengage' | 'repin' | 'repin-sync' | 'keep';

export interface FollowingScrollInput {
  scrollTop: number;
  lastScrollTop: number;
  scrollHeight: number;
  lastScrollHeight: number;
  clientHeight: number;
  lastClientHeight: number;
  disengageThreshold: number;
  hasExplicitUserScrollUp: boolean;
  touchInteracting: boolean;
  touchMomentumActive: boolean;
  touchScrollUpActive: boolean;
  touchGestureClass?: TouchMoveDirection;
  pointerScrollActive: boolean;
  locateSmoothActive: boolean;
  anchorLocked: boolean;
  awaitingInitialPin: boolean;
  pendingGrowthRepin: boolean;
  inPassiveTransitionWindow: boolean;
  preview: boolean;
}

/**
 * Decide how `handleScroll` should react while auto-follow is currently on.
 *
 * Invariant: never disengage auto-follow unless the user actually scrolled
 * upward (either via an explicit upward gesture/key/scrollbar drag, or by a
 * real upward `scrollTop` move exceeding `disengageThreshold` outside any
 * horizontal pan or passive transition window).
 */
export function classifyFollowingScrollEvent(input: FollowingScrollInput): FollowingScrollAction {
  const distance = input.scrollHeight - input.scrollTop - input.clientHeight;
  const movedUpStrict = input.scrollTop < input.lastScrollTop;
  const movedUp = input.scrollTop < input.lastScrollTop - 1;
  const explicitUpward = (
    input.hasExplicitUserScrollUp
    || input.touchScrollUpActive
    || input.pointerScrollActive
  );

  if (explicitUpward && movedUpStrict && distance > 1) {
    return 'disengage';
  }

  if (distance <= 1) {
    return 'keep';
  }

  const canAutoRecover = (
    !input.hasExplicitUserScrollUp
    && !input.touchInteracting
    && !input.touchMomentumActive
    && !input.touchScrollUpActive
    && !input.pointerScrollActive
    && !input.locateSmoothActive
    && !input.anchorLocked
  );

  const geometryChanged = input.scrollHeight !== input.lastScrollHeight
    || (input.lastClientHeight > 0 && input.clientHeight !== input.lastClientHeight);
  const passiveShift = geometryChanged
    || input.pendingGrowthRepin
    || input.awaitingInitialPin
    || input.inPassiveTransitionWindow;

  if (canAutoRecover) {
    const spuriousTopReset = input.scrollHeight > input.clientHeight
      && (input.scrollTop === 0 || (input.scrollTop < 100 && input.lastScrollTop > 100));
    if (spuriousTopReset) {
      return 'repin-sync';
    }

    if (!input.preview && (passiveShift || !movedUp)) {
      return input.inPassiveTransitionWindow ? 'repin-sync' : 'repin';
    }

    if (input.awaitingInitialPin && input.scrollTop < 100) {
      return 'repin';
    }
  }

  const isHorizontalTouch = input.touchInteracting && input.touchGestureClass === 'horizontal';
  // While a finger is held down without a touchmove classification yet, only disengage
  // on a large upward displacement across stable geometry outside passive transitions.
  // Post-touchend inertia (`!touchInteracting && touchMomentumActive`) stays protected.
  const allowTouchFallbackDisengage = !input.touchInteracting
    || (!isHorizontalTouch && !passiveShift);
  if (
    allowTouchFallbackDisengage
    && !input.touchMomentumActive
    && !input.locateSmoothActive
    && !input.anchorLocked
    && movedUp
    && distance > input.disengageThreshold
  ) {
    return 'disengage';
  }

  return 'keep';
}

export interface ProgrammaticPinScrollGuardInput {
  ignoreCount: number;
  ignoreUntil: number;
  nowMs: number;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  expectedTop: number | null;
  hasExplicitUserScrollUp: boolean;
  touchScrollUpActive: boolean;
  pointerScrollActive: boolean;
}

/**
 * Only swallow a synthetic scroll event triggered by a programmatic bottom pin
 * when there is no explicit user upward intent AND the reported scrollTop is
 * actually at the bottom (or matches the recorded pin target within 1px).
 */
export function shouldSwallowProgrammaticPinScroll(input: ProgrammaticPinScrollGuardInput): boolean {
  if (input.ignoreCount <= 0 || input.nowMs >= input.ignoreUntil) return false;
  if (input.hasExplicitUserScrollUp || input.touchScrollUpActive || input.pointerScrollActive) {
    return false;
  }
  const distance = input.scrollHeight - input.scrollTop - input.clientHeight;
  if (distance <= 1) return true;
  if (input.expectedTop !== null && Math.abs(input.scrollTop - input.expectedTop) <= 1) {
    return true;
  }
  return false;
}

export interface BannerToggleRepinInput {
  inViewportTransition: boolean;
  sinceBannerToggleMs: number;
  bannerJustMounted: boolean;
  autoFollowing: boolean;
  hasExplicitUserScrollUp: boolean;
  touchInteracting: boolean;
  scrollTop: number;
  lastScrollTop: number;
}

/**
 * Suppress ResizeObserver re-pinning when the "last sent" banner toggles due
 * to the user scrolling upward, while allowing re-pin when streaming output
 * pushes the last-sent bubble above the viewport during passive auto-follow.
 */
export function shouldSuppressBannerToggleRepin(input: BannerToggleRepinInput): boolean {
  if (input.inViewportTransition) return false;
  if (input.sinceBannerToggleMs >= BANNER_TOGGLE_SUPPRESS_MS) return false;
  if (
    input.bannerJustMounted
    && input.autoFollowing
    && !input.hasExplicitUserScrollUp
    && !input.touchInteracting
    && input.scrollTop >= input.lastScrollTop - 1
  ) {
    return false;
  }
  return true;
}

/**
 * True when a following virtualized viewport is not actually pinned at the
 * bottom (covering both WebKit scrollTop=0 resets and stale mid-list offsets).
 */
export function isFollowingViewportLagging(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  tolerancePx = 2,
): boolean {
  return clientHeight > 0
    && scrollHeight > clientHeight
    && scrollHeight - scrollTop - clientHeight > tolerancePx;
}
