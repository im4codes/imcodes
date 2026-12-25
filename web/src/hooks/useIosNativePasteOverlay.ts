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
    let pendingIntent: NativePasteSyncIntent | null = null;
    let pendingForce = false;
    const cancelPendingSync = () => {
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
      nativePasteSeqRef.current += 1;
      syncedSnapshotRef.current = null;
      setOverlayActiveSafe(false);
      void hideIosPasteOverlay(ownerId);
    };

    const hideForDocumentHidden = () => {
      cancelPendingSync();
      nativePasteSeqRef.current += 1;
      syncedSnapshotRef.current = null;
      setOverlayActiveSafe(false);
      void hideIosPasteOverlay(ownerId, { preservePreferredOwner: true });
    };

    const onWindowBlur = () => {
      cancelPendingSync();
      setOverlayActiveSafe(false);
      void hideIosPasteOverlay(ownerId, { preserveInFlight: true });
    };

    const runSync = () => {
      const intent: NativePasteSyncIntent = pendingIntent ?? 'refresh';
      const force = pendingForce;
      rafId = null;
      pendingIntent = null;
      pendingForce = false;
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
      if (intent === 'claim' || pendingIntent === null) {
        pendingIntent = intent;
      }
      if (force) {
        pendingForce = true;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(runSync);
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
          for (const rec of records) {
            const target = rec.target;
            if (focusEl && focusEl.contains(target)) continue;
            if (btnEl && (target === btnEl || btnEl.contains(target))) continue;
            scheduleRefreshSync();
            return;
          }
        })
      : null;
    mutationObs?.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'aria-modal'],
    });

    const focusEl = focusTargetRef?.current;
    focusEl?.addEventListener('focusin', scheduleClaimSync);
    window.addEventListener('resize', scheduleRefreshSync);
    window.addEventListener('scroll', scheduleRefreshSync, true);
    window.addEventListener('focus', scheduleForceRefreshSync);
    window.addEventListener('pageshow', scheduleForceRefreshSync);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('imcodes:mac-bottom-inset', scheduleRefreshSync);
    window.addEventListener('imcodes:native-host', scheduleRefreshSync);
    window.addEventListener(UI_SCALE_EVENT, scheduleRefreshSync);
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('transitionend', scheduleRefreshSync, true);
    document.addEventListener('animationend', scheduleRefreshSync, true);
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
      window.removeEventListener('scroll', scheduleRefreshSync, true);
      window.removeEventListener('focus', scheduleForceRefreshSync);
      window.removeEventListener('pageshow', scheduleForceRefreshSync);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('imcodes:mac-bottom-inset', scheduleRefreshSync);
      window.removeEventListener('imcodes:native-host', scheduleRefreshSync);
      window.removeEventListener(UI_SCALE_EVENT, scheduleRefreshSync);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('transitionend', scheduleRefreshSync, true);
      document.removeEventListener('animationend', scheduleRefreshSync, true);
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
