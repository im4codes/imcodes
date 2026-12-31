import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { readClipboardContent, type ClipboardContentResult } from '../util/clipboard.js';
import {
  canSyncIosPasteOverlay,
  hideIosPasteOverlay,
  isElementTopmostForPasteOverlay,
  isIosPasteLifecycleSuspended,
  registerIosPasteConsumer,
  resolveOpaqueButtonColors,
  syncIosPasteOverlay,
  type NativePasteSyncIntent,
  type ParsedNativePasteEvent,
} from '../util/ios-paste-control.js';
import { UI_SCALE_EVENT } from '../ui-scale.js';

let iosPasteOverlayInstanceSeq = 0;

const NON_OVERLAY_SUBTREE_SELECTOR =
  '.daemon-local-clock, .chat-view, .chat-timeline, .tab-bar, .subsession-bar, .session-usage-footer, .sidebar-stats';
const OVERLAY_CANDIDATE_SELECTOR =
  '[role="dialog"], [aria-modal], [class*="overlay"], [class*="modal"], [class*="dialog"], [class*="popover"], [class*="menu"], [class*="drawer"], [class*="sheet"], [class*="toast"]';
const AMBIENT_ANIMATION_RE =
  /^(?:daemon-clock-tick|tab-busy-marquee|status-|shortcut-btn-|global-task-mode-|scan-sweep|repo-pulse)/;
const MUTATION_REFRESH_THROTTLE_MS = 150;

function asElement(node: Node | EventTarget | null | undefined): Element | null {
  if (!node || typeof node !== 'object') return null;
  if ((node as Node).nodeType === 1) return node as Element;
  if ((node as Node).parentElement) return (node as Node).parentElement;
  return null;
}

function isOverlayElement(node: Node | null | undefined): boolean {
  const el = asElement(node);
  if (!el) return false;
  if (el === document.body || el === document.documentElement) return false;
  if (typeof el.matches === 'function' && el.matches(OVERLAY_CANDIDATE_SELECTOR)) return true;
  if (typeof el.closest === 'function' && el.closest(OVERLAY_CANDIDATE_SELECTOR)) return true;
  return false;
}

function isOrContainsOverlayCandidate(node: Node | null | undefined): boolean {
  const el = asElement(node);
  if (!el) return false;
  if (el === document.body || el === document.documentElement) return false;
  if (typeof el.matches === 'function' && el.matches(OVERLAY_CANDIDATE_SELECTOR)) return true;
  if (typeof el.closest === 'function' && el.closest(OVERLAY_CANDIDATE_SELECTOR)) return true;
  if (typeof el.querySelector === 'function' && el.querySelector(OVERLAY_CANDIDATE_SELECTOR)) return true;
  return false;
}

function isInsideNonOverlaySubtree(node: Node | null | undefined): boolean {
  const el = asElement(node);
  if (!el || typeof el.closest !== 'function') return false;
  return el.closest(NON_OVERLAY_SUBTREE_SELECTOR) !== null;
}

export type IosPasteOutcome = ClipboardContentResult | { ok: false; reason: 'file_too_large' };

export interface UseIosNativePasteOverlayOptions<TOwnerSnapshot> {
  ownerIdPrefix: string;
  enabled: boolean;
  supported: boolean;
  blocked: boolean;
  disabled: boolean;
  buttonRef: { current: HTMLButtonElement | null };
  focusTargetRef?: { current: HTMLElement | null };
  ownerKey: string;
  captureOwnerSnapshot: () => TOwnerSnapshot;
  isCurrentOwnerSnapshot: (snap: TOwnerSnapshot) => boolean;
  onPasteResult: (result: IosPasteOutcome) => void;
  onBeforePaste?: () => void;
  layoutDepsKey?: string;
}

export interface UseIosNativePasteOverlayResult {
  overlayActive: boolean;
  handleWebPasteClick: () => Promise<void>;
  scheduleOverlaySync: () => void;
}

/**
 * Coordinates web clipboard paste (`readClipboardContent`) and native iOS
 * `UIPasteControl` overlay lifecycle, occlusion checks, stale-scope fencing,
 * and single-owner arbitration for a paste button.
 */
export function useIosNativePasteOverlay<TOwnerSnapshot>({
  ownerIdPrefix,
  enabled,
  supported,
  blocked,
  disabled,
  buttonRef,
  focusTargetRef,
  ownerKey,
  captureOwnerSnapshot,
  isCurrentOwnerSnapshot,
  onPasteResult,
  onBeforePaste,
  layoutDepsKey = '',
}: UseIosNativePasteOverlayOptions<TOwnerSnapshot>): UseIosNativePasteOverlayResult {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const captureOwnerSnapshotRef = useRef(captureOwnerSnapshot);
  captureOwnerSnapshotRef.current = captureOwnerSnapshot;
  const isCurrentOwnerSnapshotRef = useRef(isCurrentOwnerSnapshot);
  isCurrentOwnerSnapshotRef.current = isCurrentOwnerSnapshot;
  const onPasteResultRef = useRef(onPasteResult);
  onPasteResultRef.current = onPasteResult;
  const onBeforePasteRef = useRef(onBeforePaste);
  onBeforePasteRef.current = onBeforePaste;

  const ownerKeyRef = useRef(ownerKey);
  const scopeEpochRef = useRef(0);
  const webPasteSeqRef = useRef(0);
  const nativePasteSeqRef = useRef(0);
  const syncedSnapshotRef = useRef<{
    owner: TOwnerSnapshot;
    scopeEpoch: number;
    pasteSeq: number;
  } | null>(null);

  if (ownerKeyRef.current !== ownerKey) {
    ownerKeyRef.current = ownerKey;
    scopeEpochRef.current += 1;
    webPasteSeqRef.current += 1;
    nativePasteSeqRef.current += 1;
    syncedSnapshotRef.current = null;
  }

  const ownerIdRef = useRef('');
  if (!ownerIdRef.current) {
    ownerIdRef.current = `${ownerIdPrefix}-${++iosPasteOverlayInstanceSeq}`;
  }

  const [listenerReady, setListenerReady] = useState(false);
  const [overlayActive, setOverlayActive] = useState(false);
  const overlayActiveRef = useRef(false);
  const lastClaimedOwnerKeyRef = useRef<string | null>(null);
  const scheduleSyncRef = useRef<((opts?: { force?: boolean }) => void) | null>(null);
  const cancelPendingSyncRef = useRef<(() => void) | null>(null);

  const setOverlayActiveSafe = useCallback((active: boolean) => {
    if (overlayActiveRef.current === active) return;
    overlayActiveRef.current = active;
    setOverlayActive(active);
  }, []);

  const handleNativePasteEventRef = useRef<(event: ParsedNativePasteEvent) => void>(() => {});
  handleNativePasteEventRef.current = (event: ParsedNativePasteEvent) => {
    if (event.ownerId !== ownerIdRef.current) return;
    if (disabledRef.current || !mountedRef.current) return;
    const snap = syncedSnapshotRef.current;
    if (!snap) return;
    if (event.scopeEpoch !== snap.scopeEpoch || event.pasteSeq !== snap.pasteSeq) return;
    if (snap.scopeEpoch !== scopeEpochRef.current) return;
    if (nativePasteSeqRef.current !== snap.pasteSeq) return;
    if (!isCurrentOwnerSnapshotRef.current(snap.owner)) return;

    webPasteSeqRef.current += 1;
    nativePasteSeqRef.current += 1;
    syncedSnapshotRef.current = null;
    onBeforePasteRef.current?.();
    if (event.kind === 'files') {
      onPasteResultRef.current({ ok: true, kind: 'files', files: event.files });
    } else if (event.kind === 'text') {
      onPasteResultRef.current({ ok: true, kind: 'text', text: event.text });
    } else {
      const reason = event.error === 'file_too_large'
        ? 'file_too_large'
        : event.error === 'read_failed'
          ? 'unavailable'
          : 'empty';
      onPasteResultRef.current({ ok: false, reason });
    }
    scheduleSyncRef.current?.();
  };

  useEffect(() => {
    if (!supported || !enabled) {
      setListenerReady(false);
      setOverlayActiveSafe(false);
      return;
    }
    const ownerId = ownerIdRef.current;
    const { readyPromise, unregister } = registerIosPasteConsumer(ownerId, {
      onPaste: (event) => handleNativePasteEventRef.current(event),
      onOwnerChange: (confirmedOwnerId, meta) => {
        setOverlayActiveSafe(confirmedOwnerId === ownerId);
        if (confirmedOwnerId === null && (meta?.reason === 'willResignActive' || meta?.reason === 'didEnterBackground')) {
          cancelPendingSyncRef.current?.();
        }
        if (confirmedOwnerId === null && meta?.reason === 'didEnterBackground') {
          nativePasteSeqRef.current += 1;
          syncedSnapshotRef.current = null;
        }
        if (confirmedOwnerId === null && meta?.releasedOwnerId && meta.releasedOwnerId !== ownerId) {
          scheduleSyncRef.current?.();
        }
      },
      onResyncRequested: () => {
        scheduleSyncRef.current?.({ force: true });
      },
    });
    let cancelled = false;
    void readyPromise.then((ready) => {
      if (!cancelled) setListenerReady(ready);
    });
    return () => {
      cancelled = true;
      setListenerReady(false);
      setOverlayActiveSafe(false);
      unregister();
    };
  }, [enabled, setOverlayActiveSafe, supported]);

  const effectiveBlocked = !supported || !listenerReady || !enabled || blocked;

  useEffect(() => {
    const ownerId = ownerIdRef.current;
    if (effectiveBlocked) {
      scheduleSyncRef.current = null;
      nativePasteSeqRef.current += 1;
      syncedSnapshotRef.current = null;
      setOverlayActiveSafe(false);
      void hideIosPasteOverlay(ownerId);
      return;
    }

    let rafId: number | null = null;
    let throttleTimer: ReturnType<typeof setTimeout> | null = null;
    let lastKnownVisible: boolean | null = null;
    let lastSyncAt = 0;
    let pendingIntent: NativePasteSyncIntent | null = null;
    let pendingForce = false;
    const cancelPendingSync = () => {
      if (throttleTimer !== null) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      pendingIntent = null;
      pendingForce = false;
    };
    cancelPendingSyncRef.current = cancelPendingSync;

    const hideNow = () => {
      cancelPendingSync();
      lastKnownVisible = false;
      nativePasteSeqRef.current += 1;
      syncedSnapshotRef.current = null;
      setOverlayActiveSafe(false);
      void hideIosPasteOverlay(ownerId);
    };

    const hideForDocumentHidden = () => {
      cancelPendingSync();
      lastKnownVisible = false;
      nativePasteSeqRef.current += 1;
      syncedSnapshotRef.current = null;
      setOverlayActiveSafe(false);
      void hideIosPasteOverlay(ownerId, { preservePreferredOwner: true });
    };

    const onWindowBlur = () => {
      cancelPendingSync();
      lastKnownVisible = false;
      setOverlayActiveSafe(false);
      void hideIosPasteOverlay(ownerId, { preserveInFlight: true });
    };

    const runSync = () => {
      const intent: NativePasteSyncIntent = pendingIntent ?? 'refresh';
      const force = pendingForce;
      rafId = null;
      pendingIntent = null;
      pendingForce = false;
      lastSyncAt = Date.now();
      const btn = buttonRef.current;
      if (!btn || !mountedRef.current || disabledRef.current) {
        hideNow();
        return;
      }
      if (document.visibilityState === 'hidden') {
        hideForDocumentHidden();
        return;
      }
      if (isIosPasteLifecycleSuspended()) {
        return;
      }
      const check = isElementTopmostForPasteOverlay(btn);
      lastKnownVisible = check.visible;
      if (!check.visible || !check.rect) {
        hideNow();
        return;
      }
      if (!canSyncIosPasteOverlay(ownerId, intent)) {
        return;
      }
      const colors = resolveOpaqueButtonColors(btn);
      const scopeEpoch = scopeEpochRef.current;
      const pasteSeq = nativePasteSeqRef.current;
      syncedSnapshotRef.current = {
        owner: captureOwnerSnapshotRef.current(),
        scopeEpoch,
        pasteSeq,
      };
      void syncIosPasteOverlay({
        ownerId,
        scopeEpoch,
        pasteSeq,
        visible: true,
        x: check.rect.left,
        y: check.rect.top,
        width: check.rect.width,
        height: check.rect.height,
        cornerRadius: colors.cornerRadius,
        backgroundColor: colors.backgroundColor,
        foregroundColor: colors.foregroundColor,
        disabled: disabledRef.current,
        intent,
        force,
      });
    };

    const scheduleSync = (intent: NativePasteSyncIntent = 'refresh', force = false) => {
      if (throttleTimer !== null) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      if (intent === 'claim' || pendingIntent === null) {
        pendingIntent = intent;
      }
      if (force) {
        pendingForce = true;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(runSync);
    };
    const scheduleThrottledMutationRefresh = () => {
      if (rafId !== null || throttleTimer !== null) return;
      if (lastKnownVisible === null) {
        scheduleSync('refresh');
        return;
      }
      const elapsed = Date.now() - lastSyncAt;
      if (elapsed >= MUTATION_REFRESH_THROTTLE_MS) {
        scheduleSync('refresh');
        return;
      }
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        scheduleSync('refresh');
      }, MUTATION_REFRESH_THROTTLE_MS - elapsed);
    };
    const scheduleRefreshSync = () => scheduleSync('refresh');
    const scheduleForceRefreshSync = () => scheduleSync('refresh', true);
    const scheduleClaimSync = () => scheduleSync('claim');
    scheduleSyncRef.current = (opts) => scheduleSync('refresh', opts?.force === true);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') hideForDocumentHidden();
      else scheduleForceRefreshSync();
    };

    if (lastClaimedOwnerKeyRef.current !== ownerKey) {
      lastClaimedOwnerKeyRef.current = ownerKey;
      scheduleClaimSync();
    } else {
      scheduleRefreshSync();
    }

    const resizeObs = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => scheduleRefreshSync())
      : null;
    if (resizeObs) {
      if (buttonRef.current) resizeObs.observe(buttonRef.current);
      if (focusTargetRef?.current) resizeObs.observe(focusTargetRef.current);
    }

    const mutationObs = typeof MutationObserver === 'function' && document.body
      ? new MutationObserver((records) => {
          const focusEl = focusTargetRef?.current;
          const btnEl = buttonRef.current;
          let needsThrottledSync = false;
          for (const rec of records) {
            const target = rec.target;
            if (focusEl && focusEl.contains(target)) continue;
            if (btnEl && (target === btnEl || btnEl.contains(target))) continue;

            // Immediate sync for attribute changes on ancestors of the paste button (class/style/hidden/aria-hidden)
            // or any overlay/modal/dialog/popover/sheet/drawer/menu/toast mutation.
            // Do NOT treat unrelated childList appends on document.body as button-ancestor mutations.
            const isOverlayAttrToggle = rec.type === 'attributes'
              && (rec.attributeName === 'role' || rec.attributeName === 'aria-modal' || rec.attributeName === 'open');
            const touchesBtnAncestor = rec.type === 'attributes' && Boolean(btnEl && target.contains(btnEl));
            let touchesOverlay = isOverlayAttrToggle || isOverlayElement(target);
            if (!touchesOverlay && rec.type === 'childList') {
              for (const node of rec.addedNodes) {
                if (isOrContainsOverlayCandidate(node) || (btnEl && node.contains(btnEl))) {
                  touchesOverlay = true;
                  break;
                }
              }
              if (!touchesOverlay) {
                for (const node of rec.removedNodes) {
                  if (isOrContainsOverlayCandidate(node) || (btnEl && node.contains(btnEl))) {
                    touchesOverlay = true;
                    break;
                  }
                }
              }
            }
            if (touchesBtnAncestor || touchesOverlay) {
              scheduleRefreshSync();
              return;
            }

            // Ignore high-frequency non-overlay content subtrees (clock ticks, chat streaming, tab/subsession bars, stats)
            if (isInsideNonOverlaySubtree(target)) continue;
            // Also ignore non-overlay childList insertions/removals straight under document.body/documentElement
            // (we already inspected every added/removed node above for overlay candidates or button containment).
            if (rec.type === 'childList' && (target === document.body || target === document.documentElement)) continue;

            needsThrottledSync = true;
          }
          if (needsThrottledSync) {
            scheduleThrottledMutationRefresh();
          }
        })
      : null;
    mutationObs?.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'aria-modal', 'role', 'open'],
    });

    const onMotionEnd = (event: Event) => {
      const animName = (event as AnimationEvent).animationName;
      if (typeof animName === 'string' && AMBIENT_ANIMATION_RE.test(animName)) return;
      const targetEl = asElement(event.target);
      if (targetEl && isInsideNonOverlaySubtree(targetEl) && !isOrContainsOverlayCandidate(targetEl)) {
        return;
      }
      scheduleRefreshSync();
    };

    const onScroll = (event: Event) => {
      const target = event.target;
      if (target && target !== window && target !== document && target !== document.documentElement && target !== document.body) {
        const targetNode = target as Node;
        const btnEl = buttonRef.current;
        if (typeof targetNode.contains === 'function') {
          const containsBtn = Boolean(btnEl && targetNode.contains(btnEl));
          if (!containsBtn && !isOrContainsOverlayCandidate(targetNode)) {
            return;
          }
        }
      }
      scheduleRefreshSync();
    };

    const focusEl = focusTargetRef?.current;
    focusEl?.addEventListener('focusin', scheduleClaimSync);
    window.addEventListener('resize', scheduleRefreshSync);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('focus', scheduleForceRefreshSync);
    window.addEventListener('pageshow', scheduleForceRefreshSync);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('imcodes:mac-bottom-inset', scheduleRefreshSync);
    window.addEventListener('imcodes:native-host', scheduleRefreshSync);
    window.addEventListener(UI_SCALE_EVENT, scheduleRefreshSync);
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('transitionend', onMotionEnd, true);
    document.addEventListener('animationend', onMotionEnd, true);
    window.visualViewport?.addEventListener('resize', scheduleRefreshSync);
    window.visualViewport?.addEventListener('scroll', scheduleRefreshSync);

    return () => {
      cancelPendingSync();
      scheduleSyncRef.current = null;
      cancelPendingSyncRef.current = null;
      resizeObs?.disconnect();
      mutationObs?.disconnect();
      focusEl?.removeEventListener('focusin', scheduleClaimSync);
      window.removeEventListener('resize', scheduleRefreshSync);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('focus', scheduleForceRefreshSync);
      window.removeEventListener('pageshow', scheduleForceRefreshSync);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('imcodes:mac-bottom-inset', scheduleRefreshSync);
      window.removeEventListener('imcodes:native-host', scheduleRefreshSync);
      window.removeEventListener(UI_SCALE_EVENT, scheduleRefreshSync);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('transitionend', onMotionEnd, true);
      document.removeEventListener('animationend', onMotionEnd, true);
      window.visualViewport?.removeEventListener('resize', scheduleRefreshSync);
      window.visualViewport?.removeEventListener('scroll', scheduleRefreshSync);
      nativePasteSeqRef.current += 1;
      syncedSnapshotRef.current = null;
      setOverlayActiveSafe(false);
      void hideIosPasteOverlay(ownerId);
    };
  }, [
    buttonRef,
    effectiveBlocked,
    focusTargetRef,
    ownerKey,
    setOverlayActiveSafe,
  ]);

  useEffect(() => {
    if (!effectiveBlocked) {
      scheduleSyncRef.current?.();
    }
  }, [effectiveBlocked, layoutDepsKey]);

  const handleWebPasteClick = useCallback(async () => {
    if (disabledRef.current || !mountedRef.current) return;
    const capturedOwner = captureOwnerSnapshotRef.current();
    const pasteSeq = ++webPasteSeqRef.current;
    nativePasteSeqRef.current += 1;
    syncedSnapshotRef.current = null;
    onBeforePasteRef.current?.();
    const result = await readClipboardContent();
    if (webPasteSeqRef.current !== pasteSeq) return;
    if (!isCurrentOwnerSnapshotRef.current(capturedOwner)) return;
    onPasteResultRef.current(result);
    scheduleSyncRef.current?.();
  }, []);

  const scheduleOverlaySync = useCallback(() => {
    scheduleSyncRef.current?.();
  }, []);

  return {
    overlayActive,
    handleWebPasteClick,
    scheduleOverlaySync,
  };
}
