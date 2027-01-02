import { describe, expect, it } from 'vitest';
import {
  advanceReaderRetentionState,
  computeBlankTopGapRecovery,
  computeBoundedReaderRenderLimit,
  computeHeadTrimHeightDelta,
  computeLogicalScrollTop,
  computeMeasuredScrollCorrection,
  computeReaderAnchorDelta,
  computeVisualViewportReaderTargetTop,
  isVirtualSliceCompletelyOffscreen,
  pickReaderAnchor,
  READER_WINDOW_EXTRA_LIMIT_CAP,
  reconcileTopOffset,
  resolveLoadOlderTopDistance,
  shouldClearZeroScrollReaderState,
  topOffsetStyle,
} from '../src/chat-scroll-anchoring.js';

describe('chat scroll anchoring', () => {
  it('pins using the pre-growth bottom state, not the post-growth distance', () => {
    // The row grew while scrollTop still has the old bottom value.  The
    // post-growth distance is 120px, but this is still a pinned stream and
    // must advance to the new bottom rather than applying an anchor delta.
    expect(computeMeasuredScrollCorrection({
      wasAtBottom: true,
      autoFollow: true,
      currentTop: 1_000,
      scrollHeight: 1_320,
      clientHeight: 200,
      anchorDelta: 120,
    })).toEqual({ kind: 'pin', targetTop: 1_120 });
  });

  it('compensates a reader anchor exactly once when content grows above it', () => {
    expect(computeMeasuredScrollCorrection({
      wasAtBottom: false,
      autoFollow: false,
      currentTop: 640,
      scrollHeight: 1_800,
      clientHeight: 400,
      anchorDelta: 48,
    })).toEqual({ kind: 'anchor', delta: 48 });
  });

  it('does not snap back during iOS bottom rubber-band overscroll or sub-1px bottom offsets', () => {
    expect(computeMeasuredScrollCorrection({
      wasAtBottom: true,
      autoFollow: true,
      currentTop: 640,
      scrollHeight: 1_000,
      clientHeight: 400,
      anchorDelta: 0,
    })).toBeNull();

    expect(computeMeasuredScrollCorrection({
      wasAtBottom: true,
      autoFollow: true,
      currentTop: 600.5,
      scrollHeight: 1_000,
      clientHeight: 400,
      anchorDelta: 0,
    })).toBeNull();

    expect(computeMeasuredScrollCorrection({
      wasAtBottom: true,
      autoFollow: true,
      currentTop: 590,
      scrollHeight: 1_000,
      clientHeight: 400,
      anchorDelta: 0,
    })).toEqual({ kind: 'pin', targetTop: 600 });
  });

  it('does not re-engage a reader or fight an explicit scroll-away', () => {
    expect(computeMeasuredScrollCorrection({
      wasAtBottom: true,
      autoFollow: false,
      currentTop: 1_000,
      scrollHeight: 1_320,
      clientHeight: 200,
      anchorDelta: 120,
    })).toBeNull();
  });

  it('picks the first row that reaches into the viewport as the reader anchor, in scroll-content coordinates', () => {
    const rows = [
      { id: 'a', top: -300, bottom: -120 },
      { id: 'b', top: -40, bottom: 60 }, // straddles the viewport top
      { id: 'c', top: 60, bottom: 160 },
    ];
    // viewport top at 0, scrolled 900px down: row b's top sits at 900 - 40 in the content.
    expect(pickReaderAnchor(rows, 0, 900)).toEqual({ id: 'b', contentTop: 860 });
    // the viewport itself sits 80px down the page: viewport-relative tops are shifted by it
    expect(pickReaderAnchor(rows.map((r) => ({ ...r, top: r.top + 80, bottom: r.bottom + 80 })), 80, 900)).toEqual({ id: 'b', contentTop: 860 });
    expect(pickReaderAnchor([], 0, 0)).toBeNull();
    expect(pickReaderAnchor([{ id: 'x', top: -50, bottom: 0.5 }], 0, 0)).toBeNull();
  });

  it('a reader scrolling (touch, momentum, wheel) never looks like a layout shift', () => {
    // Anchor recorded at scrollTop 900 with the row 40px above the viewport top.
    const anchor = pickReaderAnchor([{ id: 'b', top: -40, bottom: 60 }], 0, 900)!;
    // The reader scrolls 500px further up: scrollTop 400 and the row is now 460px BELOW the viewport top.
    const currentContentTop = 460 + 400;
    expect(computeReaderAnchorDelta(anchor.contentTop, currentContentTop)).toBe(0);
  });

  it('measures the layout shift above the anchor exactly, once, ignoring sub-pixel noise', () => {
    expect(computeReaderAnchorDelta(860, 1010)).toBe(150); // pushed down by 150
    expect(computeReaderAnchorDelta(860, 860)).toBe(0);
    expect(computeReaderAnchorDelta(860, 860.3)).toBe(0);
    expect(computeReaderAnchorDelta(860, 828)).toBe(-32); // content above shrank
  });

  it('renders a top offset as a spacer height, or as a negative margin when it is below the scroll origin', () => {
    expect(topOffsetStyle(120)).toEqual({ height: 120, marginTop: 0 });
    expect(topOffsetStyle(0)).toEqual({ height: 0, marginTop: 0 });
    expect(topOffsetStyle(-300)).toEqual({ height: 0, marginTop: -300 });
  });

  it('reconciles an unreachable top offset with one compensating scrollTop delta', () => {
    expect(reconcileTopOffset(-300, false, 40)).toEqual({ x: 0, scrollTopDelta: 300 });
    // a blank gap above the first message is closed, taking it off scrollTop
    expect(reconcileTopOffset(200, true, 1_000)).toEqual({ x: 0, scrollTopDelta: -200 });
    // parked near the top: scrollTop gives what it has, the rest stays as top padding
    expect(reconcileTopOffset(200, true, 50)).toEqual({ x: 150, scrollTopDelta: -50 });
    // at the very top nothing can move without moving the message being read
    expect(reconcileTopOffset(15, true, 0)).toBeNull();
    // a positive offset with rows still above the mounted range is a normal spacer
    expect(reconcileTopOffset(200, false, 1_000)).toBeNull();
    expect(reconcileTopOffset(0, true, 1_000)).toBeNull();
  });

  it('computes evicted prefix height only for real head trims, never for prepend/append/replace/empty', () => {
    const heights = new Map<string, number>([
      ['k0', 120],
      ['k1', 80],
      ['k2', 200],
      ['k3', 100],
    ]);
    const h = (k: string) => heights.get(k) ?? 72;

    // Head trim removes k0 and k1
    expect(computeHeadTrimHeightDelta(['k0', 'k1', 'k2', 'k3'], ['k2', 'k3', 'k4'], h)).toBe(200);
    // Unmeasured key falls back to height getter default (72)
    expect(computeHeadTrimHeightDelta(['u0', 'k2', 'k3'], ['k2', 'k3'], h)).toBe(72);
    // Zero-height clamp protection (>= 1px per evicted row)
    expect(computeHeadTrimHeightDelta(['k0', 'k1'], ['k1'], () => 0)).toBe(1);
    // Prepend (k0 still in nextKeys) -> 0
    expect(computeHeadTrimHeightDelta(['k0', 'k1', 'k2'], ['older', 'k0', 'k1', 'k2'], h)).toBe(0);
    // Reorder (k0 moved after k1) -> 0
    expect(computeHeadTrimHeightDelta(['k0', 'k1', 'k2'], ['k1', 'k0', 'k2'], h)).toBe(0);
    // Tail append -> 0
    expect(computeHeadTrimHeightDelta(['k0', 'k1'], ['k0', 'k1', 'k2'], h)).toBe(0);
    // Full scope replacement -> 0
    expect(computeHeadTrimHeightDelta(['k0', 'k1'], ['x0', 'x1'], h)).toBe(0);
    // Empty inputs -> 0
    expect(computeHeadTrimHeightDelta([], ['k0'], h)).toBe(0);
    expect(computeHeadTrimHeightDelta(['k0'], [], h)).toBe(0);
  });

  it('keeps visualViewport reader target stable under tail streaming growth while matching keyboard open/close math', () => {
    // Baseline: scrollTop=600, clientHeight=800 -> savedVisibleBottom=1400, scrollHeight=2000
    // Keyboard opens (clientHeight: 800 -> 500), scrollHeight unchanged -> targetTop=900
    expect(computeVisualViewportReaderTargetTop({
      savedVisibleBottom: 1_400,
      clientHeight: 500,
      scrollHeight: 2_000,
    })).toBe(900);

    // Tail streams +600px while keyboard is open -> targetTop stays 900 (0px jump!)
    expect(computeVisualViewportReaderTargetTop({
      savedVisibleBottom: 1_400,
      clientHeight: 500,
      scrollHeight: 2_600,
    })).toBe(900);

    // Keyboard closes (clientHeight: 500 -> 800) with +600px streamed -> targetTop restores to 600
    expect(computeVisualViewportReaderTargetTop({
      savedVisibleBottom: 1_400,
      clientHeight: 800,
      scrollHeight: 2_600,
    })).toBe(600);

    // Clamps cleanly to [0, maxTop]
    expect(computeVisualViewportReaderTargetTop({
      savedVisibleBottom: 300,
      clientHeight: 500,
      scrollHeight: 1_000,
    })).toBe(0);
    expect(computeVisualViewportReaderTargetTop({
      savedVisibleBottom: 2_000,
      clientHeight: 500,
      scrollHeight: 900,
    })).toBe(400);
  });

  it('bounds reading-mode render limit growth when tail items arrive', () => {
    expect(computeBoundedReaderRenderLimit({
      currentLimit: 60,
      viewItemsLength: 63,
      appendedCount: 3,
      baseLimit: 60,
    })).toBe(63);

    // No growth when within current limit or nothing appended
    expect(computeBoundedReaderRenderLimit({
      currentLimit: 60,
      viewItemsLength: 58,
      appendedCount: 2,
      baseLimit: 60,
    })).toBe(60);
    expect(computeBoundedReaderRenderLimit({
      currentLimit: 60,
      viewItemsLength: 65,
      appendedCount: 0,
      baseLimit: 60,
    })).toBe(60);

    // Strictly capped at baseLimit + READER_WINDOW_EXTRA_LIMIT_CAP
    expect(computeBoundedReaderRenderLimit({
      currentLimit: 60 + READER_WINDOW_EXTRA_LIMIT_CAP - 2,
      viewItemsLength: 900,
      appendedCount: 10,
      baseLimit: 60,
    })).toBe(60 + READER_WINDOW_EXTRA_LIMIT_CAP);
  });

  it('advances synchronous reader auto-retention state with strict cap and resets when following', () => {
    const s0 = { extra: 0, lastTailKey: 'e59' };
    const keys = Array.from({ length: 65 }, (_, i) => `e${i}`);
    const s1 = advanceReaderRetentionState(s0, {
      active: true,
      tailKey: 'e64',
      findIndexByKey: (k) => keys.indexOf(k),
      length: keys.length,
    });
    expect(s1).toEqual({ extra: 5, lastTailKey: 'e64' });

    // Capped at READER_WINDOW_EXTRA_LIMIT_CAP regardless of repeated tail growth
    const big = Array.from({ length: 400 }, (_, i) => `e${i}`);
    const s2 = advanceReaderRetentionState({ extra: READER_WINDOW_EXTRA_LIMIT_CAP - 2, lastTailKey: 'e390' }, {
      active: true,
      tailKey: 'e399',
      findIndexByKey: (k) => big.indexOf(k),
      length: big.length,
    });
    expect(s2).toEqual({ extra: READER_WINDOW_EXTRA_LIMIT_CAP, lastTailKey: 'e399' });

    // Returning to follow mode resets extra back to 0 cleanly
    expect(advanceReaderRetentionState(s2, {
      active: false,
      tailKey: 'e399',
      findIndexByKey: (k) => big.indexOf(k),
      length: big.length,
    })).toEqual({ extra: 0, lastTailKey: 'e399' });
  });

  it('detects completely offscreen virtual slices including fractional scrollTop and full-spacer coverage', () => {
    expect(isVirtualSliceCompletelyOffscreen({
      clientHeight: 0,
      scrollTop: 0,
      effectiveTopOffset: 5_000,
      firstRowTop: 5_000,
      lastRowBottom: 6_000,
      hasMountedRows: true,
    })).toBe(false);
    // Fractional Retina offset at top with non-zero spacer
    expect(isVirtualSliceCompletelyOffscreen({
      clientHeight: 600,
      scrollTop: 0.5,
      effectiveTopOffset: 5_000,
      firstRowTop: 4_999.5,
      lastRowBottom: 6_000,
      hasMountedRows: true,
    })).toBe(true);
    // Small non-zero scrollTop where topSpacer covers entire viewport
    expect(isVirtualSliceCompletelyOffscreen({
      clientHeight: 600,
      scrollTop: 8,
      effectiveTopOffset: 5_000,
      firstRowTop: 0,
      lastRowBottom: 0,
      hasMountedRows: false,
    })).toBe(true);
    // Mounted rows pushed completely below or above viewport
    expect(isVirtualSliceCompletelyOffscreen({
      clientHeight: 600,
      scrollTop: 500,
      effectiveTopOffset: 400,
      firstRowTop: 620,
      lastRowBottom: 1_200,
      hasMountedRows: true,
    })).toBe(true);
    expect(isVirtualSliceCompletelyOffscreen({
      clientHeight: 600,
      scrollTop: 500,
      effectiveTopOffset: 400,
      firstRowTop: -800,
      lastRowBottom: -10,
      hasMountedRows: true,
    })).toBe(true);
    // Normal visible slice or parked at true top with no spacer
    expect(isVirtualSliceCompletelyOffscreen({
      clientHeight: 600,
      scrollTop: 500,
      effectiveTopOffset: 400,
      firstRowTop: -100,
      lastRowBottom: 700,
      hasMountedRows: true,
    })).toBe(false);
    expect(isVirtualSliceCompletelyOffscreen({
      clientHeight: 600,
      scrollTop: 0.5,
      effectiveTopOffset: 0,
      firstRowTop: -0.5,
      lastRowBottom: 800,
      hasMountedRows: true,
    })).toBe(false);
    // Small positive reader gap at top (< clientHeight) keeps rows visible on screen -> false
    expect(isVirtualSliceCompletelyOffscreen({
      clientHeight: 600,
      scrollTop: 0,
      effectiveTopOffset: 15,
      firstRowTop: 15,
      lastRowBottom: 800,
      hasMountedRows: true,
    })).toBe(false);
  });

  it('collapses only full-viewport blank top gaps while leaving small reader gaps intact', () => {
    expect(reconcileTopOffset(15, true, 0)).toBeNull();
    expect(computeBlankTopGapRecovery({ x: 15, atTop: true, scrollTop: 0, clientHeight: 600 })).toBeNull();
    expect(computeBlankTopGapRecovery({ x: 599, atTop: true, scrollTop: 0, clientHeight: 600 })).toBeNull();
    expect(computeBlankTopGapRecovery({ x: 600, atTop: true, scrollTop: 0, clientHeight: 600 })).toEqual({ x: 0, scrollTopDelta: 0 });
    expect(computeBlankTopGapRecovery({ x: 900, atTop: true, scrollTop: 0.5, clientHeight: 600 })).toEqual({ x: 0, scrollTopDelta: 0 });
    expect(computeBlankTopGapRecovery({ x: 900, atTop: true, scrollTop: 5, clientHeight: 600 })).toBeNull();
    expect(computeBlankTopGapRecovery({ x: 900, atTop: false, scrollTop: 0, clientHeight: 600 })).toBeNull();
    expect(computeBlankTopGapRecovery({ x: 900, atTop: true, scrollTop: 0, clientHeight: 0 })).toBeNull();
  });

  it('computes logical scrollTop accounting for negative reader bias without reducing positive spacers', () => {
    expect(computeLogicalScrollTop(120, -4000)).toBe(4120);
    expect(computeLogicalScrollTop(0, -1500)).toBe(1500);
    expect(computeLogicalScrollTop(240, 0)).toBe(240);
    expect(computeLogicalScrollTop(240, 80)).toBe(240);
  });

  it('resolves load-older top distance using logical distance only while unmounted rows remain above', () => {
    expect(resolveLoadOlderTopDistance(0, { bias: -5500, atTop: false })).toBe(5500);
    expect(resolveLoadOlderTopDistance(120, { bias: -5500, atTop: false })).toBe(5620);
    expect(resolveLoadOlderTopDistance(120, { bias: 80, atTop: false })).toBe(120);
    expect(resolveLoadOlderTopDistance(0, { bias: -5500, atTop: true })).toBe(0);
    expect(resolveLoadOlderTopDistance(40, { bias: -200, atTop: true })).toBe(40);
    expect(resolveLoadOlderTopDistance(40, null)).toBe(40);
    expect(resolveLoadOlderTopDistance(40, undefined)).toBe(40);
  });

  it('protects reader state from uncompensated zero-scroll clears when negative bias, pending targets, or hide snapshots exist', () => {
    const base = {
      followingNow: false,
      hasAnchoredPrepend: false,
      headTrimAppliedThisCommit: false,
      bias: 0,
      viewportHeight: 600,
      scrollTopRef: 1200,
      viewportAnchorPresent: true,
      pendingPrependBias: false,
      hasPendingBiasTarget: false,
      hasVisibilityHideSnapshot: false,
    };
    // Normal reader parked at top with no negative bias or snapshot clears state.
    expect(shouldClearZeroScrollReaderState(base)).toBe(true);
    // Negative reader bias must never be wiped uncompensated at domScrollTop === 0.
    expect(shouldClearZeroScrollReaderState({ ...base, bias: -3200 })).toBe(false);
    // Staged bias compensation target or pending prepend bias blocks clear.
    expect(shouldClearZeroScrollReaderState({ ...base, hasPendingBiasTarget: true })).toBe(false);
    expect(shouldClearZeroScrollReaderState({ ...base, pendingPrependBias: true })).toBe(false);
    // Keep-alive visibility hide snapshot blocks clear before first visible layout commit.
    expect(shouldClearZeroScrollReaderState({ ...base, hasVisibilityHideSnapshot: true })).toBe(false);
    // Head trim or anchored prepend blocks clear.
    expect(shouldClearZeroScrollReaderState({ ...base, headTrimAppliedThisCommit: true })).toBe(false);
    expect(shouldClearZeroScrollReaderState({ ...base, hasAnchoredPrepend: true })).toBe(false);
    // Small positive reader top gap (< clientHeight) stays intact.
    expect(shouldClearZeroScrollReaderState({ ...base, scrollTopRef: 0, bias: 15 })).toBe(false);
    // Full-viewport positive blank gap (>= clientHeight) is allowed to clear.
    expect(shouldClearZeroScrollReaderState({ ...base, scrollTopRef: 0, bias: 600 })).toBe(true);
    // Following mode clears stale non-zero reader refs (unless a hide snapshot is still active).
    expect(shouldClearZeroScrollReaderState({ ...base, followingNow: true, bias: -3200 })).toBe(true);
  });
});
