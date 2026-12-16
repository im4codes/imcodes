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
  getRemoteVoiceState,
  refreshRemoteVoiceProviders,
  resetRemoteVoiceClientForTesting,
  selectPrimaryRemoteVoiceProvider,
  subscribeRemoteVoiceState,
  type RemoteVoiceClientState,
} from '../remote-voice-client.js';

export const SHARED_VOICE_UPGRADE_MODEL = 'qwen3-1.7b' as const;
export const SHARED_VOICE_UPGRADE_DISMISSED_PREFIX = 'imcodes_shared_voice_upgrade_dismissed_v1';

// In-memory session fallback when localStorage is unavailable or throws QuotaExceededError/SecurityError.
const _sessionDismissedKeys = new Set<string>();

export function resetSharedVoiceUpgradeSessionDismissedForTesting(): void {
  _sessionDismissedKeys.clear();
}

// Shared coordination between app.tsx non-PC background refreshes and SharedVoiceUpgradePrompt primary switch.
let _activeAppIdentityKey: string | null = null;
let _appIdentityEpoch = 0;
let _activeRefreshController: AbortController | null = null;
let _switchInFlightCount = 0;
let _deferredRefresh: { identityKey: string; fn: () => void } | null = null;
let _activeAppRefreshFn: ((forceBypassThrottle?: boolean) => void) | null = null;
let _nonPcLastRefreshAt = 0;
let _nonPcLastRefreshEpoch = -1;

export const NON_PC_VOICE_REFRESH_THROTTLE_MS = 15_000;
export const NON_PC_VOICE_REFRESH_TIMEOUT_MS = 4_000;

export function buildVoiceClientIdentityKey(
  baseUrl?: string | null,
  userId?: string | null,
): string | null {
  const uid = typeof userId === 'string' ? userId.trim() : '';
  if (!uid) return null;
  const base = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  return `${base}\0${uid}`;
}

export function abortNonPcRemoteVoiceRefresh(): void {
  if (_activeRefreshController) {
    _activeRefreshController.abort();
    _activeRefreshController = null;
  }
}

export function registerNonPcRemoteVoiceRefreshController(controller: AbortController | null): void {
  if (_activeRefreshController && _activeRefreshController !== controller) {
    _activeRefreshController.abort();
  }
  _activeRefreshController = controller;
}

export function clearNonPcRemoteVoiceRefreshController(controller: AbortController): void {
  if (_activeRefreshController === controller) {
    _activeRefreshController = null;
  }
}

export function registerAppVoiceRefreshHandler(
  identityKey: string | null,
  fn: ((forceBypassThrottle?: boolean) => void) | null,
): void {
  if (identityKey === null || _activeAppIdentityKey === identityKey) {
    _activeAppRefreshFn = fn;
  }
}

export function isSharedVoicePrimarySwitchInFlight(): boolean {
  return _switchInFlightCount > 0;
}

export function deferNonPcRemoteVoiceRefresh(identityKey: string, fn: () => void): void {
  _deferredRefresh = { identityKey, fn };
}

export function syncAppVoiceClientIdentity(nextIdentityKey: string | null): void {
  if (nextIdentityKey === null) {
    if (_activeAppIdentityKey !== null || _activeRefreshController !== null || _deferredRefresh !== null) {
      _appIdentityEpoch += 1;
    }
    abortNonPcRemoteVoiceRefresh();
    _deferredRefresh = null;
    _activeAppRefreshFn = null;
    _activeAppIdentityKey = null;
    _nonPcLastRefreshAt = 0;
    _nonPcLastRefreshEpoch = _appIdentityEpoch;
    resetRemoteVoiceClientForTesting();
    return;
  }
  if (_activeAppIdentityKey !== nextIdentityKey) {
    _appIdentityEpoch += 1;
    abortNonPcRemoteVoiceRefresh();
    _deferredRefresh = null;
    _activeAppRefreshFn = null;
    _activeAppIdentityKey = nextIdentityKey;
    _nonPcLastRefreshAt = 0;
    _nonPcLastRefreshEpoch = _appIdentityEpoch;
    resetRemoteVoiceClientForTesting();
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
    const identityAtSetup = identityKey;
    const setupEpoch = _appIdentityEpoch;
    const triggerRefresh = (forceBypassThrottle = false) => {
      if (_activeAppIdentityKey !== identityAtSetup || _appIdentityEpoch !== setupEpoch) {
        return;
      }
      const now = Date.now();
      if (
        !forceBypassThrottle
        && _nonPcLastRefreshEpoch === setupEpoch
        && now - _nonPcLastRefreshAt < NON_PC_VOICE_REFRESH_THROTTLE_MS
      ) {
        return;
      }
      if (isSharedVoicePrimarySwitchInFlight()) {
        deferNonPcRemoteVoiceRefresh(identityAtSetup, () => triggerRefresh(forceBypassThrottle));
        return;
      }
      _nonPcLastRefreshEpoch = setupEpoch;
      _nonPcLastRefreshAt = now;
      const controller = new AbortController();
      registerNonPcRemoteVoiceRefreshController(controller);
      void refreshRemoteVoiceProviders({
        timeoutMs: NON_PC_VOICE_REFRESH_TIMEOUT_MS,
        signal: controller.signal,
      }).finally(() => {
        clearNonPcRemoteVoiceRefreshController(controller);
      });
    };
    registerAppVoiceRefreshHandler(identityAtSetup, triggerRefresh);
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
      registerAppVoiceRefreshHandler(identityAtSetup, null);
      abortNonPcRemoteVoiceRefresh();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onOnline);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisible);
      }
    };
  }, [enabled, identityKey]);
}

function beginSharedVoicePrimarySwitch(): void {
  _switchInFlightCount += 1;
}

function endSharedVoicePrimarySwitch(opts: {
  flushDeferred: boolean;
  expectedIdentityKey: string | null;
}): void {
  _switchInFlightCount = Math.max(0, _switchInFlightCount - 1);
  if (_switchInFlightCount === 0 && _deferredRefresh) {
    const deferred = _deferredRefresh;
    _deferredRefresh = null;
    if (
      opts.flushDeferred
      && opts.expectedIdentityKey !== null
      && _activeAppIdentityKey === opts.expectedIdentityKey
      && deferred.identityKey === opts.expectedIdentityKey
    ) {
      deferred.fn();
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
  const syncAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    identityEpochRef.current += 1;
    syncAbortRef.current?.abort();
    syncAbortRef.current = null;
    setSwitching(false);
    setPendingTarget(null);
    setErrorText(null);
    setDismissRevision((n) => n + 1);
  }, [identityKey]);

  useEffect(() => () => {
    syncAbortRef.current?.abort();
    syncAbortRef.current = null;
  }, []);

  useEffect(() => {
    if (typeof subscribeRemoteVoiceState !== 'function') return;
    const unsub = subscribeRemoteVoiceState(setRemoteState);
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
  const candidate = selectUpgradeableOwnHighAccuracyProvider(remoteState, userId, localPcDeviceId);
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
    const latestCandidate = selectUpgradeableOwnHighAccuracyProvider(latestState, userId, localPcDeviceId);
    if (!latestCandidate) return;

    const switchIdentity = identityKey;
    const switchUser = userId;
    const localEpoch = identityEpochRef.current;
    const appEpoch = _appIdentityEpoch;
    const target = latestCandidate;
    const isSameSwitchContext = () =>
      activeIdentityRef.current === switchIdentity
      && activeUserRef.current === switchUser
      && identityEpochRef.current === localEpoch
      && _appIdentityEpoch === appEpoch;

    setPendingTarget(target);
    setSwitching(true);
    setErrorText(null);

    abortNonPcRemoteVoiceRefresh();
    beginSharedVoicePrimarySwitch();
    let ranPostSaveSync = false;
    let postSaveSyncCtrl: AbortController | null = null;
    try {
      await selectPrimaryRemoteVoiceProvider(target.deviceId);
      if (!isSameSwitchContext()) {
        return;
      }
      const afterSave = typeof getRemoteVoiceState === 'function' ? getRemoteVoiceState() : null;
      if (afterSave && (afterSave.primaryDeviceId !== target.deviceId || afterSave.loading)) {
        ranPostSaveSync = true;
        postSaveSyncCtrl = new AbortController();
        syncAbortRef.current = postSaveSyncCtrl;
        await refreshRemoteVoiceProviders({
          timeoutMs: 4_000,
          signal: postSaveSyncCtrl.signal,
        });
      }
      if (isSameSwitchContext()) {
        setPendingTarget(null);
      }
    } catch {
      if (isSameSwitchContext()) {
        setPendingTarget(null);
        setErrorText(t('settings.shared_voice_upgrade_error'));
      } else if (_appIdentityEpoch !== appEpoch) {
        // Account/server changed while A's PUT rejected and remote-voice-client rolled back primaryDeviceId.
        if (_activeAppIdentityKey === null) {
          resetRemoteVoiceClientForTesting();
        } else if (typeof getRemoteVoiceState === 'function' && getRemoteVoiceState().providers.length === 0) {
          resetRemoteVoiceClientForTesting();
          _activeAppRefreshFn?.(true);
        } else {
          _activeAppRefreshFn?.(true);
        }
      }
    } finally {
      if (syncAbortRef.current === postSaveSyncCtrl) {
        syncAbortRef.current = null;
      }
      endSharedVoicePrimarySwitch({
        flushDeferred: isSameSwitchContext() && !ranPostSaveSync,
        expectedIdentityKey: switchIdentity,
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
