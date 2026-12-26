/**
 * Non-intrusive floating prompt for non-PC clients (mobile native / browsers)
 * when an account-shared, ready Qwen3-ASR 1.7B desktop provider is available
 * and not yet selected as the primary voice provider.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { REMOTE_VOICE_MODEL_LABELS, type RemoteVoiceProviderInfo } from '@shared/remote-voice.js';
import { isPcAppDesktop } from '../native-platform.js';
import { getLocalPcAppRemoteDeviceId } from '../remote-voice-provider.js';
import {
  applyConfirmedPrimaryRemoteVoiceProvider,
  getRemoteVoiceSelectionSeq,
  getRemoteVoiceState,
  refreshRemoteVoiceProviders,
  resetRemoteVoiceClientState,
  selectPrimaryRemoteVoiceProvider,
  subscribeRemoteVoiceState,
  syncRemoteVoiceClientIdentity,
  type RemoteVoiceClientState,
} from '../remote-voice-client.js';

export const SHARED_VOICE_UPGRADE_MODEL = 'qwen3-1.7b' as const;
export const SHARED_VOICE_UPGRADE_DISMISSED_PREFIX = 'imcodes_shared_voice_upgrade_dismissed_v1';

// In-memory session fallback when localStorage is unavailable or throws QuotaExceededError/SecurityError.
const _sessionDismissedKeys = new Set<string>();

export function resetSharedVoiceUpgradeSessionDismissedForTesting(): void {
  _sessionDismissedKeys.clear();
}

export const NON_PC_VOICE_REFRESH_THROTTLE_MS = 15_000;
export const NON_PC_VOICE_REFRESH_TIMEOUT_MS = 4_000;
export const SHARED_VOICE_POST_SAVE_SYNC_RETRY_DELAYS_MS = [1_500, 4_000] as const;

function readRemoteVoiceSelectionSeq(): number {
  return typeof getRemoteVoiceSelectionSeq === 'function' ? getRemoteVoiceSelectionSeq() : 0;
}

interface VoiceIdentityGeneration {
  epoch: number;
  identityKey: string | null;
  active: boolean;
  activeRefreshController: AbortController | null;
  switchInFlightCount: number;
  deferredRefresh: (() => void) | null;
  refreshFn: ((opts?: { forceBypassThrottle?: boolean }) => void) | null;
  lastRefreshAt: number;
  confirmedPrimaryDeviceId: string | null;
  confirmedSelectionSeq: number | null;
  protectConfirmedPrimaryUntilSync: boolean;
  readbackInFlight: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryAttempt: number;
  scheduleRetryFn: (() => void) | null;
}

function createVoiceIdentityGeneration(
  epoch: number,
  identityKey: string | null,
): VoiceIdentityGeneration {
  return {
    epoch,
    identityKey,
    active: true,
    activeRefreshController: null,
    switchInFlightCount: 0,
    deferredRefresh: null,
    refreshFn: null,
    lastRefreshAt: 0,
    confirmedPrimaryDeviceId: null,
    confirmedSelectionSeq: null,
    protectConfirmedPrimaryUntilSync: false,
    readbackInFlight: false,
    retryTimer: null,
    retryAttempt: 0,
    scheduleRetryFn: null,
  };
}

let _nextAppEpoch = 0;
let _currentGen: VoiceIdentityGeneration = createVoiceIdentityGeneration(0, null);

function clearGenRetryTimer(gen: VoiceIdentityGeneration): void {
  if (gen.retryTimer !== null) {
    clearTimeout(gen.retryTimer);
    gen.retryTimer = null;
  }
}

function clearConfirmedPrimaryProtection(gen: VoiceIdentityGeneration): void {
  gen.protectConfirmedPrimaryUntilSync = false;
  gen.readbackInFlight = false;
  gen.confirmedPrimaryDeviceId = null;
  gen.confirmedSelectionSeq = null;
  gen.retryAttempt = 0;
  gen.scheduleRetryFn = null;
  clearGenRetryTimer(gen);
}

function abortGenRefreshController(gen: VoiceIdentityGeneration): void {
  if (gen.activeRefreshController) {
    gen.activeRefreshController.abort();
    gen.activeRefreshController = null;
  }
}

function deactivateVoiceIdentityGeneration(gen: VoiceIdentityGeneration): void {
  gen.active = false;
  abortGenRefreshController(gen);
  gen.deferredRefresh = null;
  gen.refreshFn = null;
  clearConfirmedPrimaryProtection(gen);
}

export function buildVoiceClientIdentityKey(
  baseUrl?: string | null,
  userId?: string | null,
): string | null {
  const uid = typeof userId === 'string' ? userId.trim() : '';
  if (!uid) return null;
  const base = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  return `${base}\0${uid}`;
}

export function syncAppVoiceClientIdentity(nextIdentityKey: string | null): void {
  if (nextIdentityKey === null) {
    const hadState =
      _currentGen.identityKey !== null
      || _currentGen.activeRefreshController !== null
      || _currentGen.deferredRefresh !== null
      || _currentGen.switchInFlightCount > 0
      || _currentGen.confirmedPrimaryDeviceId !== null
      || _currentGen.retryTimer !== null;
    if (hadState) {
      deactivateVoiceIdentityGeneration(_currentGen);
      _nextAppEpoch += 1;
      _currentGen = createVoiceIdentityGeneration(_nextAppEpoch, null);
    }
    resetRemoteVoiceClientState();
    syncRemoteVoiceClientIdentity(null);
    return;
  }
  if (_currentGen.identityKey !== nextIdentityKey) {
    deactivateVoiceIdentityGeneration(_currentGen);
    _nextAppEpoch += 1;
    _currentGen = createVoiceIdentityGeneration(_nextAppEpoch, nextIdentityKey);
    resetRemoteVoiceClientState();
    syncRemoteVoiceClientIdentity(nextIdentityKey);
  }
}

export function useNonPcSharedVoiceRefresh(input: {
  enabled: boolean;
  identityKey: string | null;
}): void {
  const { enabled, identityKey } = input;
  useEffect(() => {
    if (!enabled || !identityKey || isPcAppDesktop()) {
      return;
    }
    const gen = _currentGen;
    if (!gen.active || gen.identityKey !== identityKey) {
      return;
    }
    const triggerRefresh = (opts?: { forceBypassThrottle?: boolean }) => {
      if (!gen.active || _currentGen !== gen) {
        return;
      }
      const forceBypassThrottle = opts?.forceBypassThrottle === true;
      const now = Date.now();
      if (
        !forceBypassThrottle
        && gen.lastRefreshAt > 0
        && now - gen.lastRefreshAt < NON_PC_VOICE_REFRESH_THROTTLE_MS
      ) {
        return;
      }
      if (gen.switchInFlightCount > 0) {
        gen.deferredRefresh = () => triggerRefresh(opts);
        return;
      }
      abortGenRefreshController(gen);
      gen.lastRefreshAt = now;
      const controller = new AbortController();
      gen.activeRefreshController = controller;
      const preFetchedAt = typeof getRemoteVoiceState === 'function' ? getRemoteVoiceState().fetchedAt : 0;
      void refreshRemoteVoiceProviders({
        timeoutMs: NON_PC_VOICE_REFRESH_TIMEOUT_MS,
        signal: controller.signal,
      }).then((after) => {
        if (!gen.active || _currentGen !== gen || controller.signal.aborted) {
          return;
        }
        if (gen.confirmedSelectionSeq !== null && readRemoteVoiceSelectionSeq() !== gen.confirmedSelectionSeq) {
          clearConfirmedPrimaryProtection(gen);
          return;
        }
        const receivedSnapshot = after.fetchedAt > preFetchedAt || after.providers.length > 0;
        if (receivedSnapshot && gen.protectConfirmedPrimaryUntilSync) {
          if (after.primaryDeviceId === gen.confirmedPrimaryDeviceId) {
            gen.protectConfirmedPrimaryUntilSync = false;
            clearGenRetryTimer(gen);
          } else if (gen.confirmedPrimaryDeviceId !== null) {
            if (gen.retryTimer !== null) {
              applyConfirmedPrimaryRemoteVoiceProvider(gen.confirmedPrimaryDeviceId);
            } else {
              // Bounded readback retries already finished and a fresh foreground/online refresh
              // succeeded from server later; accept the latest authoritative primary.
              clearConfirmedPrimaryProtection(gen);
            }
          }
        }
      }).finally(() => {
        if (gen.activeRefreshController === controller) {
          gen.activeRefreshController = null;
        }
      });
    };
    gen.refreshFn = triggerRefresh;
    const onOnline = () => triggerRefresh();
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        triggerRefresh();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onOnline);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisible);
    }
    triggerRefresh();
    return () => {
      if (gen.refreshFn === triggerRefresh) {
        gen.refreshFn = null;
      }
      abortGenRefreshController(gen);
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onOnline);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisible);
      }
    };
  }, [enabled, identityKey]);
}

function endGenerationSwitch(
  gen: VoiceIdentityGeneration,
  opts: { flushDeferred: boolean },
): void {
  gen.switchInFlightCount = Math.max(0, gen.switchInFlightCount - 1);
  if (gen.switchInFlightCount === 0 && gen.deferredRefresh) {
    const deferred = gen.deferredRefresh;
    gen.deferredRefresh = null;
    if (opts.flushDeferred && gen.active && _currentGen === gen) {
      deferred();
    }
  }
}

export function buildSharedVoiceUpgradeDismissKey(
  userId: string | null | undefined,
  deviceId: string,
): string {
  const scopedUser = typeof userId === 'string' && userId.trim() ? userId.trim() : 'anon';
  return `${SHARED_VOICE_UPGRADE_DISMISSED_PREFIX}:${encodeURIComponent(scopedUser)}:${encodeURIComponent(deviceId)}`;
}

export function isSharedVoiceUpgradeDismissed(
  userId: string | null | undefined,
  deviceId: string,
): boolean {
  if (!deviceId) return false;
  const key = buildSharedVoiceUpgradeDismissKey(userId, deviceId);
  if (_sessionDismissedKeys.has(key)) return true;
  if (typeof localStorage === 'undefined') return false;
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

export function markSharedVoiceUpgradeDismissed(
  userId: string | null | undefined,
  deviceId: string,
): void {
  if (!deviceId) return;
  const key = buildSharedVoiceUpgradeDismissKey(userId, deviceId);
  _sessionDismissedKeys.add(key);
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, '1');
  } catch {
    // Ignore storage quota or private-mode access errors; in-memory session set still suppresses this prompt.
  }
}

function isOwnReadyHighAccuracyProvider(
  provider: RemoteVoiceProviderInfo,
  localPcDeviceId: string | null,
): boolean {
  return (
    provider.ready === true
    && provider.model === SHARED_VOICE_UPGRADE_MODEL
    && provider.isOwnDevice === true
    && (!localPcDeviceId || provider.deviceId !== localPcDeviceId)
  );
}

export function selectUpgradeableOwnHighAccuracyProvider(
  state: RemoteVoiceClientState,
  userId: string | null | undefined,
  localPcDeviceId: string | null,
): RemoteVoiceProviderInfo | null {
  if (state.primaryDeviceId) {
    const activeHighAccuracy = state.providers.find(
      (p) => p.deviceId === state.primaryDeviceId && isOwnReadyHighAccuracyProvider(p, localPcDeviceId),
    );
    if (activeHighAccuracy) {
      return null;
    }
  }
  return (
    state.providers.find(
      (p) => isOwnReadyHighAccuracyProvider(p, localPcDeviceId) && !isSharedVoiceUpgradeDismissed(userId, p.deviceId),
    ) ?? null
  );
}

export interface SharedVoiceUpgradePromptProps {
  userId?: string | null;
  baseUrl?: string | null;
}

export function SharedVoiceUpgradePrompt({ userId = null, baseUrl = null }: SharedVoiceUpgradePromptProps) {
  const { t } = useTranslation();
  const [remoteState, setRemoteState] = useState<RemoteVoiceClientState>(() =>
    typeof getRemoteVoiceState === 'function'
      ? getRemoteVoiceState()
      : {
          primaryDeviceId: null,
          canManageServerSharing: false,
          canShareOwnProviderToServer: false,
          providers: [],
          fetchedAt: 0,
          loading: false,
          fallbackNotice: null,
        },
  );
  const [dismissRevision, setDismissRevision] = useState(0);
  const [switching, setSwitching] = useState(false);
  const [pendingTarget, setPendingTarget] = useState<RemoteVoiceProviderInfo | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const identityKey = buildVoiceClientIdentityKey(baseUrl, userId);
  const activeIdentityRef = useRef<string | null>(identityKey);
  activeIdentityRef.current = identityKey;
  const activeUserRef = useRef<string | null | undefined>(userId);
  activeUserRef.current = userId;
  const identityEpochRef = useRef(0);
  const syncControllersRef = useRef(new Set<AbortController>());
  const mountedRef = useRef(true);
  const confirmedSelectionSeqRef = useRef<number | null>(null);
  const [confirmedPrimaryDeviceId, setConfirmedPrimaryDeviceId] = useState<string | null>(null);

  const abortAllSyncControllers = (deferViaMicrotask: boolean) => {
    if (syncControllersRef.current.size === 0) return;
    const toAbort = [...syncControllersRef.current];
    syncControllersRef.current.clear();
    const runAbort = () => {
      for (const ctrl of toAbort) {
        ctrl.abort();
      }
      if (deferViaMicrotask && mountedRef.current && typeof getRemoteVoiceState === 'function') {
        setRemoteState(getRemoteVoiceState());
      }
    };
    if (deferViaMicrotask) {
      queueMicrotask(runAbort);
    } else {
      runAbort();
    }
  };

  useEffect(() => {
    identityEpochRef.current += 1;
    abortAllSyncControllers(false);
    confirmedSelectionSeqRef.current = null;
    setSwitching(false);
    setPendingTarget(null);
    setConfirmedPrimaryDeviceId(null);
    setErrorText(null);
    setDismissRevision((n) => n + 1);
  }, [identityKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortAllSyncControllers(false);
      confirmedSelectionSeqRef.current = null;
      clearConfirmedPrimaryProtection(_currentGen);
    };
  }, []);

  useEffect(() => {
    if (typeof subscribeRemoteVoiceState !== 'function') return;
    const unsub = subscribeRemoteVoiceState((nextState) => {
      const gen = _currentGen;
      const currentSeq = readRemoteVoiceSelectionSeq();
      if (
        (confirmedSelectionSeqRef.current !== null && currentSeq !== confirmedSelectionSeqRef.current)
        || (gen.confirmedSelectionSeq !== null && currentSeq !== gen.confirmedSelectionSeq)
      ) {
        // Another entry point (SharedVoiceSection / VoiceOverlay / another account) issued a newer selection:
        // detach protection/timers synchronously and defer AbortController abort to microtask so this
        // emitState() broadcast completes in strict chronological order with final loading=false synced afterwards.
        confirmedSelectionSeqRef.current = null;
        clearConfirmedPrimaryProtection(gen);
        setConfirmedPrimaryDeviceId(null);
        setRemoteState(nextState);
        abortAllSyncControllers(true);
        return;
      }
      if (
        gen.active
        && gen.protectConfirmedPrimaryUntilSync
        && gen.confirmedPrimaryDeviceId !== null
        && gen.confirmedSelectionSeq === currentSeq
      ) {
        if (nextState.primaryDeviceId !== gen.confirmedPrimaryDeviceId) {
          const targetId = gen.confirmedPrimaryDeviceId;
          const expectedSeq = gen.confirmedSelectionSeq;
          setRemoteState({ ...nextState, primaryDeviceId: targetId });
          if (!gen.readbackInFlight && gen.retryTimer === null && gen.retryAttempt === 0) {
            gen.scheduleRetryFn?.();
          }
          queueMicrotask(() => {
            if (
              gen.active
              && _currentGen === gen
              && gen.protectConfirmedPrimaryUntilSync
              && gen.confirmedPrimaryDeviceId === targetId
              && gen.confirmedSelectionSeq === expectedSeq
              && readRemoteVoiceSelectionSeq() === expectedSeq
            ) {
              applyConfirmedPrimaryRemoteVoiceProvider(targetId);
            }
          });
          return;
        }
        if (!nextState.loading && !gen.readbackInFlight && gen.retryTimer === null) {
          gen.protectConfirmedPrimaryUntilSync = false;
        }
      }
      setRemoteState(nextState);
    });
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key.startsWith(`${SHARED_VOICE_UPGRADE_DISMISSED_PREFIX}:`)) {
        setDismissRevision((n) => n + 1);
      }
    };
    globalThis.addEventListener?.('storage', onStorage);
    return () => {
      unsub();
      globalThis.removeEventListener?.('storage', onStorage);
    };
  }, []);

  if (isPcAppDesktop()) {
    return null;
  }

  void dismissRevision;
  const localPcDeviceId = typeof getLocalPcAppRemoteDeviceId === 'function'
    ? getLocalPcAppRemoteDeviceId()
    : null;
  const currentSeqForRender = readRemoteVoiceSelectionSeq();
  const hasValidConfirmedPrimary =
    confirmedPrimaryDeviceId !== null
    && confirmedSelectionSeqRef.current === currentSeqForRender
    && (_currentGen.confirmedSelectionSeq === null || _currentGen.confirmedSelectionSeq === currentSeqForRender);
  const effectiveRemoteState: RemoteVoiceClientState =
    hasValidConfirmedPrimary && remoteState.primaryDeviceId !== confirmedPrimaryDeviceId
      ? { ...remoteState, primaryDeviceId: confirmedPrimaryDeviceId }
      : remoteState;
  const candidate = selectUpgradeableOwnHighAccuracyProvider(effectiveRemoteState, userId, localPcDeviceId);
  const displayProvider = switching && pendingTarget ? pendingTarget : candidate;

  if (!displayProvider) {
    return null;
  }

  const deviceLabel = displayProvider.displayName || displayProvider.deviceName || displayProvider.deviceId;
  const modelLabel = displayProvider.modelLabel || REMOTE_VOICE_MODEL_LABELS[SHARED_VOICE_UPGRADE_MODEL];
  const switchDisabled = switching || remoteState.loading;

  const handleSwitch = async () => {
    if (switching || remoteState.loading) return;
    const latestState = typeof getRemoteVoiceState === 'function' ? getRemoteVoiceState() : remoteState;
    if (latestState.loading) return;
    const seqAtClick = readRemoteVoiceSelectionSeq();
    const clickConfirmedActive =
      confirmedPrimaryDeviceId !== null && confirmedSelectionSeqRef.current === seqAtClick;
    const latestCandidate = selectUpgradeableOwnHighAccuracyProvider(
      clickConfirmedActive && latestState.primaryDeviceId !== confirmedPrimaryDeviceId
        ? { ...latestState, primaryDeviceId: confirmedPrimaryDeviceId }
        : latestState,
      userId,
      localPcDeviceId,
    );
    if (!latestCandidate) return;

    const switchIdentity = identityKey;
    const switchUser = userId;
    const localEpoch = identityEpochRef.current;
    const gen = _currentGen;
    const target = latestCandidate;
    let switchSelectionSeq: number | null = null;
    const isSameSwitchContext = () =>
      gen.active
      && _currentGen === gen
      && activeIdentityRef.current === switchIdentity
      && activeUserRef.current === switchUser
      && identityEpochRef.current === localEpoch;
    const isSameSelection = () =>
      isSameSwitchContext()
      && switchSelectionSeq !== null
      && readRemoteVoiceSelectionSeq() === switchSelectionSeq;

    setPendingTarget(target);
    setSwitching(true);
    setErrorText(null);

    abortGenRefreshController(gen);
    abortAllSyncControllers(false);
    clearConfirmedPrimaryProtection(gen);
    confirmedSelectionSeqRef.current = null;
    setConfirmedPrimaryDeviceId(null);
    gen.switchInFlightCount += 1;
    let ranPostSaveSync = false;

    const scheduleBoundedPostSaveRetry = () => {
      if (!isSameSelection()) return;
      if (gen.readbackInFlight || gen.retryTimer !== null) return;
      if (gen.retryAttempt >= SHARED_VOICE_POST_SAVE_SYNC_RETRY_DELAYS_MS.length) {
        return;
      }
      const delayMs = SHARED_VOICE_POST_SAVE_SYNC_RETRY_DELAYS_MS[gen.retryAttempt]!;
      gen.retryAttempt += 1;
      clearGenRetryTimer(gen);
      gen.retryTimer = setTimeout(() => {
        gen.retryTimer = null;
        if (!isSameSelection() || gen.readbackInFlight) return;
        const retryCtrl = new AbortController();
        syncControllersRef.current.add(retryCtrl);
        const retryPreFetchedAt = typeof getRemoteVoiceState === 'function' ? getRemoteVoiceState().fetchedAt : 0;
        gen.readbackInFlight = true;
        let shouldScheduleNextRetry = false;
        void refreshRemoteVoiceProviders({
          timeoutMs: NON_PC_VOICE_REFRESH_TIMEOUT_MS,
          signal: retryCtrl.signal,
        }).then((afterRetry) => {
          if (!isSameSelection() || retryCtrl.signal.aborted) return;
          const retryFetched = afterRetry.fetchedAt > retryPreFetchedAt;
          if (afterRetry.primaryDeviceId === target.deviceId && retryFetched) {
            if (!afterRetry.loading) {
              gen.protectConfirmedPrimaryUntilSync = false;
            }
            return;
          }
          applyConfirmedPrimaryRemoteVoiceProvider(target.deviceId);
          shouldScheduleNextRetry = true;
        }).finally(() => {
          syncControllersRef.current.delete(retryCtrl);
          if (gen.active && _currentGen === gen) {
            gen.readbackInFlight = false;
          }
          if (shouldScheduleNextRetry && isSameSelection()) {
            scheduleBoundedPostSaveRetry();
          }
        });
      }, delayMs);
    };
    gen.scheduleRetryFn = scheduleBoundedPostSaveRetry;

    try {
      const switchPromise = selectPrimaryRemoteVoiceProvider(target.deviceId);
      switchSelectionSeq = readRemoteVoiceSelectionSeq();
      await switchPromise;
      if (!isSameSelection()) {
        return;
      }

      // PUT succeeded and still matches latest selection: persist confirmed primary before reconciling overlapping GET.
      confirmedSelectionSeqRef.current = switchSelectionSeq;
      gen.confirmedSelectionSeq = switchSelectionSeq;
      gen.confirmedPrimaryDeviceId = target.deviceId;
      gen.retryAttempt = 0;
      setConfirmedPrimaryDeviceId(target.deviceId);

      const afterSave = typeof getRemoteVoiceState === 'function' ? getRemoteVoiceState() : null;
      if (afterSave && (afterSave.primaryDeviceId !== target.deviceId || afterSave.loading)) {
        ranPostSaveSync = true;
        const syncPreFetchedAt = afterSave.fetchedAt;
        gen.protectConfirmedPrimaryUntilSync = true;
        gen.readbackInFlight = true;
        // Restore confirmed primary on the shared client store BEFORE awaiting slow readback so any
        // subsequent selection (e.g. Settings failing to switch to pc-B) rolls back to target.deviceId.
        applyConfirmedPrimaryRemoteVoiceProvider(target.deviceId);
        const postSaveSyncCtrl = new AbortController();
        syncControllersRef.current.add(postSaveSyncCtrl);
        let afterSync!: RemoteVoiceClientState;
        try {
          afterSync = await refreshRemoteVoiceProviders({
            timeoutMs: NON_PC_VOICE_REFRESH_TIMEOUT_MS,
            signal: postSaveSyncCtrl.signal,
          });
        } finally {
          syncControllersRef.current.delete(postSaveSyncCtrl);
          if (gen.active && _currentGen === gen) {
            gen.readbackInFlight = false;
          }
        }
        if (!isSameSelection() || postSaveSyncCtrl.signal.aborted) {
          return;
        }
        if (
          afterSync.primaryDeviceId === target.deviceId
          && afterSync.fetchedAt > syncPreFetchedAt
        ) {
          if (!afterSync.loading) {
            gen.protectConfirmedPrimaryUntilSync = false;
          }
        } else {
          // Post-save readback failed/timed out or returned a stale primary; restore confirmed primary
          // locally without resetting active capture, fallbackNotice, or repeating PUT.
          applyConfirmedPrimaryRemoteVoiceProvider(target.deviceId);
          scheduleBoundedPostSaveRetry();
        }
      }
      if (isSameSelection()) {
        setPendingTarget(null);
      }
    } catch {
      // Stale cross-account or superseded PUT rollbacks are already prevented in remote-voice-client.ts
      // via _refreshEpoch & _primarySelectionSeq; only surface inline error when still on this exact selection.
      if (isSameSelection()) {
        setPendingTarget(null);
        setErrorText(t('settings.shared_voice_upgrade_error'));
      }
    } finally {
      endGenerationSwitch(gen, {
        flushDeferred: isSameSwitchContext() && !ranPostSaveSync,
      });
      if (isSameSwitchContext()) {
        setSwitching(false);
      }
    }
  };

  const handleDismiss = () => {
    if (switching) return;
    markSharedVoiceUpgradeDismissed(userId, displayProvider.deviceId);
    setErrorText(null);
    setPendingTarget(null);
    setDismissRevision((n) => n + 1);
  };

  return (
    <aside
      data-testid="shared-voice-upgrade-prompt"
      aria-label={t('settings.shared_voice_upgrade_title')}
      style={{
        position: 'fixed',
        bottom: 'calc(max(16px, var(--sab, 0px)) + 56px)',
        right: 12,
        zIndex: 655,
        width: 'min(340px, calc(var(--imcodes-ui-vw, 100vw) - 24px))',
        background: 'var(--light-bg-elevated, linear-gradient(180deg, rgba(24, 28, 34, 0.98), rgba(14, 17, 22, 0.98)))',
        border: '1px solid var(--light-border, rgba(255, 255, 255, 0.18))',
        borderRadius: 10,
        padding: '12px 14px',
        color: 'var(--light-text, #e2e8f0)',
        boxShadow: 'var(--light-shadow-lg, 0 14px 36px rgba(0, 0, 0, 0.60), inset 0 1px 0 rgba(255, 255, 255, 0.08))',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 'calc(13px + var(--imcodes-global-font-delta, 0px))', fontWeight: 700, color: 'var(--light-text, #f8fafc)' }}>
            {t('settings.shared_voice_upgrade_title')}
          </div>
          <div style={{ fontSize: 'calc(12px + var(--imcodes-global-font-delta, 0px))', color: 'var(--light-text-muted, #94a3b8)', lineHeight: 1.45, marginTop: 3 }}>
            {t('settings.shared_voice_upgrade_desc', { device: deviceLabel, model: modelLabel })}
          </div>
        </div>
        <button
          type="button"
          data-testid="shared-voice-upgrade-close"
          onClick={handleDismiss}
          disabled={switching}
          aria-label={t('settings.shared_voice_upgrade_dismiss')}
          style={{
            border: '1px solid transparent',
            background: 'transparent',
            color: 'var(--light-text-muted, #94a3b8)',
            cursor: switching ? 'not-allowed' : 'pointer',
            opacity: switching ? 0.5 : 1,
            fontSize: 'calc(16px + var(--imcodes-global-font-delta, 0px))',
            lineHeight: 1,
            padding: '2px 6px',
            borderRadius: 6,
            flexShrink: 0,
          }}
        >
          ×
        </button>
      </div>

      {errorText && (
        <div
          role="alert"
          data-testid="shared-voice-upgrade-error"
          style={{
            fontSize: 'calc(11.5px + var(--imcodes-global-font-delta, 0px))',
            color: 'var(--light-danger, #fca5a5)',
            background: 'var(--light-danger-bg, rgba(239, 68, 68, 0.14))',
            border: '1px solid var(--light-border, rgba(255, 255, 255, 0.12))',
            borderRadius: 6,
            padding: '6px 8px',
            lineHeight: 1.35,
          }}
        >
          {errorText}
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
        <button
          type="button"
          data-testid="shared-voice-upgrade-dismiss"
          onClick={handleDismiss}
          disabled={switching}
          style={{
            padding: '6px 10px',
            borderRadius: 6,
            border: '1px solid var(--light-border, rgba(255, 255, 255, 0.14))',
            background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.05))',
            color: 'var(--light-text-secondary, #cbd5e1)',
            opacity: switching ? 0.5 : 1,
            cursor: switching ? 'not-allowed' : 'pointer',
            fontSize: 'calc(12px + var(--imcodes-global-font-delta, 0px))',
            fontWeight: 600,
            lineHeight: 1.2,
          }}
        >
          {t('settings.shared_voice_upgrade_dismiss')}
        </button>
        <button
          type="button"
          data-testid="shared-voice-upgrade-switch"
          onClick={() => void handleSwitch()}
          disabled={switchDisabled}
          aria-busy={switching}
          style={{
            padding: '6px 12px',
            borderRadius: 6,
            border: '1px solid var(--light-info, rgba(56, 189, 248, 0.65))',
            background: 'var(--light-bg-active, rgba(56, 189, 248, 0.18))',
            color: 'var(--light-info, #e0f2fe)',
            opacity: switchDisabled ? 0.7 : 1,
            cursor: switching ? 'wait' : (remoteState.loading ? 'not-allowed' : 'pointer'),
            fontSize: 'calc(12px + var(--imcodes-global-font-delta, 0px))',
            fontWeight: 600,
            lineHeight: 1.2,
          }}
        >
          {switching
            ? t('settings.shared_voice_upgrade_switching')
            : t('settings.shared_voice_upgrade_switch')}
        </button>
      </div>
    </aside>
  );
}
