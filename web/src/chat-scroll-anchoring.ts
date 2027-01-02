export type MeasuredScrollCorrection =
  | { kind: 'pin'; targetTop: number }
  | { kind: 'anchor'; delta: number };

/**
 * Decide the single scroll correction after a virtual row measurement.
 * `wasAtBottom` is sampled before the row grows; using post-growth geometry
 * here is the source of the streaming pin/anchor feedback loop.
 */
export function computeMeasuredScrollCorrection({
  wasAtBottom,
  autoFollow,
  currentTop,
  scrollHeight,
  clientHeight,
  anchorDelta,
}: {
  wasAtBottom: boolean;
  autoFollow: boolean;
  currentTop: number;
  scrollHeight: number;
  clientHeight: number;
  anchorDelta: number;
}): MeasuredScrollCorrection | null {
  if (wasAtBottom) {
    if (!autoFollow) return null;
    const targetTop = Math.max(0, scrollHeight - clientHeight);
    return targetTop - currentTop > 1 ? { kind: 'pin', targetTop } : null;
  }
  return !autoFollow && anchorDelta !== 0 ? { kind: 'anchor', delta: anchorDelta } : null;
}

/** A DOM row identity plus where its top edge sat in SCROLL-CONTENT coordinates. */
export interface ReaderAnchor {
  id: string;
  /**
   * row.top - viewport.top + scrollTop when recorded. Content coordinates do not
   * change when the reader scrolls (touch, momentum, wheel), only when layout above
   * the row changes - so a difference later is a layout shift by definition and
   * never needs a "did the reader move?" guess.
   */
  contentTop: number;
}

/**
 * Choose the reader's anchor: the first row that reaches into the viewport.
 * `rows` are in document order with viewport-relative tops/bottoms.
 */
export function pickReaderAnchor(
  rows: ReadonlyArray<{ id: string; top: number; bottom: number }>,
  viewportTop: number,
  scrollTop: number,
): ReaderAnchor | null {
  for (const row of rows) {
    if (row.bottom > viewportTop + 1) return { id: row.id, contentTop: row.top - viewportTop + scrollTop };
  }
  return null;
}

/**
 * How far layout above the anchor moved it (positive = pushed down). Sub-half-pixel
 * noise is ignored so fractional layout cannot make a correction oscillate.
 */
export function computeReaderAnchorDelta(recordedContentTop: number, currentContentTop: number): number {
  const delta = currentContentTop - recordedContentTop;
  return Math.abs(delta) > 0.5 ? delta : 0;
}

/**
 * The virtual list's top offset: `x = spacer + bias` where the spacer is the
 * estimated/measured height of every row above the mounted range and `bias`
 * absorbs layout shifts above the reader. `x >= 0` renders as a spacer height;
 * `x < 0` renders as a negative margin (the content above scroll origin is simply
 * out of reach until the viewport is idle and `reconcileTopOffset` moves it back).
 * Absorbing a shift here moves nothing on screen and writes no scrollTop, so a
 * reader is never fought while a finger or momentum owns the scroller.
 */
export function topOffsetStyle(x: number): { height: number; marginTop: number } {
  return x >= 0 ? { height: x, marginTop: 0 } : { height: 0, marginTop: x };
}

/**
 * Bring a top offset that cannot be shown as-is back to something a scroller can
 * represent, with ONE scrollTop compensation the caller applies once the viewport
 * is idle:
 *  - `x < 0`: content sits above the scroll origin (unreachable). Shift it back down
 *    by `-x` and add `-x` to scrollTop.
 *  - `x > 0` while nothing is above the mounted range (`atTop`): a blank gap above
 *    the first message. Take as much of it as scrollTop can give (`min(x, scrollTop)`)
 *    off scrollTop, moving content up by the same amount. What scrollTop cannot give
 *    stays as blank space above the first message: closing it would move the
 *    message the reader is looking at, so it is left as top padding.
 * Returns the new offset and the scrollTop delta, or null when nothing to do.
 */
export function reconcileTopOffset(x: number, atTop: boolean, scrollTop: number): { x: number; scrollTopDelta: number } | null {
  if (x < 0) return { x: 0, scrollTopDelta: -x };
  if (atTop && x > 0) {
    const take = Math.min(x, Math.max(0, scrollTop));
    return take > 0 ? { x: x - take, scrollTopDelta: 0 - take } : null;
  }
  return null;
}

/**
 * Detect a completely blank virtual viewport where no mounted row intersects the
 * visible scroll viewport (or where the top spacer covers the entire viewport
 * at the scroll origin, including fractional Retina offsets like `0.5px`).
 */
export function isVirtualSliceCompletelyOffscreen({
  clientHeight,
  scrollTop,
  effectiveTopOffset,
  firstRowTop,
  lastRowBottom,
  hasMountedRows,
}: {
  clientHeight: number;
  scrollTop: number;
  effectiveTopOffset: number;
  firstRowTop: number;
  lastRowBottom: number;
  hasMountedRows: boolean;
}): boolean {
  if (clientHeight <= 0) return false;
  if (effectiveTopOffset >= scrollTop + clientHeight) return true;
  if (hasMountedRows && (firstRowTop >= clientHeight || lastRowBottom <= 0)) return true;
  return false;
}

/**
 * Emergency recovery for `reconcileTopOffset`: small top gaps (`x < clientHeight`)
 * remain untouched when parked at `scrollTop <= 1` so a reader's line stays put,
 * while a full-viewport gap (`x >= clientHeight`) pushes the first message below
 * the screen (pure blank viewport) and must be collapsed back to `0`.
 */
export function computeBlankTopGapRecovery({
  x,
  atTop,
  scrollTop,
  clientHeight,
}: {
  x: number;
  atTop: boolean;
  scrollTop: number;
  clientHeight: number;
}): { x: number; scrollTopDelta: number } | null {
  if (!atTop || clientHeight <= 0 || scrollTop > 1 || x < clientHeight) {
    return null;
  }
  return { x: 0, scrollTopDelta: 0 };
}

/** Maximum extra items retained while scrolled up reading so tail streaming cannot evict the reader's head window unboundedly. */
export const READER_WINDOW_EXTRA_LIMIT_CAP = 250;

/**
 * Compute the height lost from the top of the virtual list when a head trim or
 * sliding-window eviction removes a leading prefix `[0..k-1]` of `prevKeys`.
 * Returns `0` for unchanged, empty, prepend, append, reorder, or full-replacement
 * transitions (including when `prevKeys[0]` is still present in `nextKeys`).
 */
export function computeHeadTrimHeightDelta(
  prevKeys: readonly string[],
  nextKeys: readonly string[],
  getHeight: (key: string) => number,
): number {
  if (prevKeys.length === 0 || nextKeys.length === 0) return 0;
  const prevFirst = prevKeys[0]!;
  const nextFirst = nextKeys[0]!;
  if (nextFirst === prevFirst) return 0;
  const evictedCount = prevKeys.indexOf(nextFirst);
  if (evictedCount <= 0) return 0;
  if (nextKeys.includes(prevFirst)) return 0;
  let total = 0;
  for (let i = 0; i < evictedCount; i += 1) {
    total += Math.max(1, getHeight(prevKeys[i]!));
  }
  return total;
}

/**
 * Compute the reader's scrollTop across visualViewport / keyboard resizes using
 * the saved visible bottom edge (`scrollTop + clientHeight`) instead of distance
 * from `scrollHeight`. Identical to `scrollHeight - clientHeight - savedBottomOffset`
 * when `scrollHeight` is unchanged, while completely immune to tail streaming growth.
 */
export function computeVisualViewportReaderTargetTop({
  savedVisibleBottom,
  clientHeight,
  scrollHeight,
}: {
  savedVisibleBottom: number;
  clientHeight: number;
  scrollHeight: number;
}): number {
  const maxTop = Math.max(0, scrollHeight - clientHeight);
  return Math.min(maxTop, Math.max(0, savedVisibleBottom - clientHeight));
}

/**
 * Keep the currently read head window pinned when tail items arrive in reading
 * mode, up to a strict upper bound above the baseline render limit captured when
 * entering reading mode so memory stays bounded during long idle sessions.
 */
export function computeBoundedReaderRenderLimit({
  currentLimit,
  viewItemsLength,
  appendedCount,
  baseLimit,
  maxExtra = READER_WINDOW_EXTRA_LIMIT_CAP,
}: {
  currentLimit: number;
  viewItemsLength: number;
  appendedCount: number;
  baseLimit: number;
  maxExtra?: number;
}): number {
  if (appendedCount <= 0 || viewItemsLength <= currentLimit) return currentLimit;
  const cap = Math.max(currentLimit, baseLimit + Math.max(0, maxExtra));
  const needed = Math.max(currentLimit, Math.min(viewItemsLength, currentLimit + appendedCount));
  return Math.min(cap, needed);
}

export interface ReaderRetentionState {
  extra: number;
  lastTailKey: string | null;
}

/**
 * Advance the bounded synchronous auto-retention offset used while scrolled up
 * reading history, keeping the manual `renderItemLimit` untouched. Resets to
 * `extra: 0` when inactive (follow mode / preview / scope change).
 */
export function advanceReaderRetentionState(
  prev: ReaderRetentionState,
  {
    active,
    tailKey,
    findIndexByKey,
    length,
    maxExtra = READER_WINDOW_EXTRA_LIMIT_CAP,
  }: {
    active: boolean;
    tailKey: string | null;
    findIndexByKey: (key: string) => number;
    length: number;
    maxExtra?: number;
  },
): ReaderRetentionState {
  if (!active) {
    return prev.extra === 0 && prev.lastTailKey === tailKey
      ? prev
      : { extra: 0, lastTailKey: tailKey };
  }
  if (!prev.lastTailKey || !tailKey || prev.lastTailKey === tailKey) {
    return prev.lastTailKey === tailKey ? prev : { extra: prev.extra, lastTailKey: tailKey };
  }
  const prevIdx = findIndexByKey(prev.lastTailKey);
  if (prevIdx < 0 || prevIdx >= length - 1) {
    return { extra: prev.extra, lastTailKey: tailKey };
  }
  const appended = length - 1 - prevIdx;
  const nextExtra = Math.min(Math.max(0, maxExtra), prev.extra + appended);
  return { extra: nextExtra, lastTailKey: tailKey };
}

/** Saved virtualizer viewport state across keep-alive tab hide/reveal transitions. */
export interface VisibilityHideSnapshot {
  scrollTop: number;
  atBottom: boolean;
  anchorKey: string | null;
  anchorTop: number | null;
  bias: number;
  wasVirtualized: boolean;
}

/**
 * Compute the reader's true logical distance from the start of the virtual list.
 * When negative `bias` collapses the top spacer while scrolling up through tall
 * unmeasured rows, raw `scrollTop` can fall below the load-older threshold even
 * though unmounted items still sit above the viewport.
 */
export function computeLogicalScrollTop(scrollTop: number, bias: number): number {
  return bias < 0 ? scrollTop - bias : scrollTop;
}

/**
 * Resolve the effective top distance used to gate `onLoadOlder` and local older-history
 * reveals. While unmounted rows remain above the viewport (`atTop === false`), negative
 * reader `bias` is restored so a collapsed spacer at raw `scrollTop < threshold` never
 * triggers premature prepends. Once item 0 is mounted (`atTop === true`), raw `scrollTop`
 * is authoritative even if a transient negative bias has not yet flushed.
 */
export function resolveLoadOlderTopDistance(
  scrollTop: number,
  virtualMetrics: { bias: number; atTop: boolean } | null | undefined,
): number {
  return virtualMetrics && !virtualMetrics.atTop
    ? computeLogicalScrollTop(scrollTop, virtualMetrics.bias)
    : scrollTop;
}

/**
 * Guard the virtualizer's render-phase `domScrollTop === 0` reset branch so it
 * never wipes negative reader `bias`, a staged bias-compensation target, or a
 * keep-alive visibility snapshot without compensating `scrollTop`.
 */
export function shouldClearZeroScrollReaderState({
  followingNow,
  hasAnchoredPrepend,
  headTrimAppliedThisCommit,
  bias,
  viewportHeight,
  scrollTopRef,
  viewportAnchorPresent,
  pendingPrependBias,
  hasPendingBiasTarget,
  hasVisibilityHideSnapshot,
}: {
  followingNow: boolean;
  hasAnchoredPrepend: boolean;
  headTrimAppliedThisCommit: boolean;
  bias: number;
  viewportHeight: number;
  scrollTopRef: number;
  viewportAnchorPresent: boolean;
  pendingPrependBias: boolean;
  hasPendingBiasTarget: boolean;
  hasVisibilityHideSnapshot: boolean;
}): boolean {
  if (hasAnchoredPrepend || headTrimAppliedThisCommit || hasVisibilityHideSnapshot) {
    return false;
  }
  const hasSmallReaderTopGap = (
    !followingNow
    && scrollTopRef === 0
    && bias > 0
    && viewportHeight > 0
    && bias < viewportHeight
  );
  if (hasSmallReaderTopGap) return false;
  if (!followingNow && (pendingPrependBias || hasPendingBiasTarget || bias < 0)) {
    return false;
  }
  return scrollTopRef > 0 || viewportAnchorPresent || bias !== 0;
}
