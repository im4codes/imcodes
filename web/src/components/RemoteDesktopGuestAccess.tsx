import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  REMOTE_DESKTOP_ACCESS_LIMITS,
  REMOTE_DESKTOP_ACTOR_SOURCE,
  isCanonicalRemoteDesktopConnectNodeIdString,
} from '@shared/remote-desktop-access.js';
import {
  REMOTE_DESKTOP_STOP_ORIGIN,
  type RemoteDesktopStopOrigin,
} from '@shared/remote-desktop.js';
import {
  createRemoteDesktopAccessApi,
  createRemoteDesktopBootstrapProof,
  mapRemoteDesktopApiError,
  remoteDesktopGuestSessionStarter,
  type RemoteDesktopAccessApi,
  type RemoteDesktopGuestReady,
  type RemoteDesktopGuestSessionStarter,
  type RemoteDesktopGuestSessionState,
} from '../api/remote-desktop-access.js';
import type { RemoteDesktopInviteBootstrapResult } from '../remote-desktop-invite-bootstrap.js';
import { getApiBaseUrl, getExpectedUserId, subscribeAuthIdentityChange } from '../api.js';
import { LoginPage, type LoginAuthAttempt } from '../pages/LoginPage.js';
import { getServerUrl, isNative } from '../native.js';
import {
  REMOTE_DESKTOP_INVITE_HISTORY_STATE_KEY,
  REMOTE_DESKTOP_PUBLIC_ID_HISTORY_STATE_KEY,
  clearRemoteDesktopSessionBrowserKey,
  getOrCreateRemoteDesktopInviteBinding,
  getOrCreateRemoteDesktopSessionBrowserKey,
  loadRemoteDesktopInviteBinding,
  type PersistedRemoteDesktopInviteBinding,
  type RemoteDesktopSessionBrowserKeyScope,
} from '../remote-desktop-access-crypto.js';
import './remote-desktop-access.css';

export interface RemoteDesktopGuestAccessProps {
  bootstrap?: Promise<RemoteDesktopInviteBootstrapResult>;
  api?: RemoteDesktopAccessApi;
  sessionStarter?: RemoteDesktopGuestSessionStarter;
  initialPublicNodeId?: string;
  standalone?: boolean;
  zIndex?: number;
  serverUrl?: string | null;
  accountUserId?: string | null;
  beginAuthAttempt?: () => LoginAuthAttempt;
  onLoginSuccess?: (userId: string, serverUrl: string, r2RelayEnabled?: boolean) => void;
  onWebLogin?: () => void;
  onExit?: () => void;
}

type GuestUiState =
  | 'idle'
  | 'resolving'
  | RemoteDesktopGuestSessionState
  | 'cooldown'
  | 'auth_required'
  | 'invitation_invalid'
  | 'invitation_expired'
  | 'password_invalid'
  | 'device_offline'
  | 'invite_unavailable'
  | 'password_unavailable'
  | 'unavailable';

type GuestSaveContext = {
  publicNodeId: string;
  bootstrapTicket: string;
  browserKeyThumbprint: string;
};

function normalizePublicNodeId(value: string | undefined): string {
  return isCanonicalRemoteDesktopConnectNodeIdString(value) ? value : '';
}

function readResumablePublicNodeId(standalone: boolean, initialPublicNodeId?: string): string {
  const initial = normalizePublicNodeId(initialPublicNodeId);
  if (initial) return initial;
  if (!standalone) return '';
  const queryValue = new URLSearchParams(window.location.search).get('publicId');
  if (isCanonicalRemoteDesktopConnectNodeIdString(queryValue)) return queryValue;
  const state = window.history.state;
  if (!state || typeof state !== 'object') return '';
  const candidate = (state as Record<string, unknown>)[REMOTE_DESKTOP_PUBLIC_ID_HISTORY_STATE_KEY];
  return isCanonicalRemoteDesktopConnectNodeIdString(candidate) ? candidate : '';
}

function replacePublicNodeIdHistoryState(publicNodeId: string | null, standalone: boolean): void {
  if (!standalone) return;
  const state = window.history.state && typeof window.history.state === 'object'
    ? window.history.state as Record<string, unknown>
    : {};
  const next = { ...state };
  if (publicNodeId) next[REMOTE_DESKTOP_PUBLIC_ID_HISTORY_STATE_KEY] = publicNodeId;
  else delete next[REMOTE_DESKTOP_PUBLIC_ID_HISTORY_STATE_KEY];
  window.history.replaceState(next, '', '/remote-desktop/access');
}

function validateGuestFormInput(publicNodeId: string, password: string) {
  const validPublicId = isCanonicalRemoteDesktopConnectNodeIdString(publicNodeId);
  const passwordBytes = new TextEncoder().encode(password).length;
  const isPasswordBlank = password.length === 0;
  const invalidPublicIdHint = publicNodeId.length > 0 && !validPublicId;
  const invalidShortPasswordHint = !isPasswordBlank
    && passwordBytes < REMOTE_DESKTOP_ACCESS_LIMITS.PASSWORD_MIN_BYTES;
  const invalidLongPasswordHint = !isPasswordBlank
    && passwordBytes > REMOTE_DESKTOP_ACCESS_LIMITS.LEGACY_PASSWORD_MAX_BYTES;
  const canSubmit = validPublicId
    && (isPasswordBlank || (
      passwordBytes >= REMOTE_DESKTOP_ACCESS_LIMITS.PASSWORD_MIN_BYTES
      && passwordBytes <= REMOTE_DESKTOP_ACCESS_LIMITS.LEGACY_PASSWORD_MAX_BYTES
    ));
  return {
    isPasswordBlank,
    invalidPublicIdHint,
    invalidShortPasswordHint,
    invalidLongPasswordHint,
    canSubmit,
  };
}

export function RemoteDesktopGuestAccess({
  bootstrap = Promise.resolve({ status: 'unavailable' }),
  api = createRemoteDesktopAccessApi(),
  sessionStarter = remoteDesktopGuestSessionStarter,
  initialPublicNodeId,
  standalone = true,
  zIndex,
  serverUrl,
  accountUserId,
  beginAuthAttempt,
  onLoginSuccess,
  onWebLogin,
  onExit = () => window.location.replace('/'),
}: RemoteDesktopGuestAccessProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<GuestUiState>('idle');
  const [publicNodeId, setPublicNodeId] = useState(() => readResumablePublicNodeId(standalone, initialPublicNodeId));
  const [password, setPassword] = useState('');
  const [target, setTarget] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [authMode, setAuthMode] = useState<'login' | 'register' | null>(null);
  const [fallbackServerUrl, setFallbackServerUrl] = useState<string | null>(null);
  const [expectedAuthUserId, setExpectedAuthUserId] = useState<string | null>(() => getExpectedUserId());
  const loginUserIdRef = useRef<string | null>(null);
  const sessionKeyScopeRef = useRef<RemoteDesktopSessionBrowserKeyScope | null>(null);
  // Bearer/proof material is operational state only. Keep it out of the
  // render tree and clear it whenever this guest session stops.
  const saveReady = useRef<GuestSaveContext | null>(null);
  const [saveAvailable, setSaveAvailable] = useState(false);
  const [saved, setSaved] = useState(false);
  const session = useRef<{ stop(origin: RemoteDesktopStopOrigin): void } | null>(null);
  const invite = useRef<PersistedRemoteDesktopInviteBinding | null>(null);
  const video = useRef<HTMLVideoElement | null>(null);
  const alive = useRef(true);
  const attemptSeq = useRef(0);

  const isCurrentAttempt = (seq: number) => alive.current && attemptSeq.current === seq;

  useEffect(() => {
    if (!video.current) return;
    video.current.srcObject = stream;
    if (stream) void video.current.play().catch(() => {});
  }, [stream]);

  const startReady = async (ready: RemoteDesktopGuestReady, targetLabel: string, seq: number) => {
    const proof = await createRemoteDesktopBootstrapProof(ready);
    if (!isCurrentAttempt(seq)) return;
    session.current?.stop(REMOTE_DESKTOP_STOP_ORIGIN.GUEST_RETRY);
    session.current = null;
    setTarget(targetLabel);
    const attended = ready.source === REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK;
    let latestSessionState: RemoteDesktopGuestSessionState = attended ? 'waiting_for_consent' : 'approved';
    setState(latestSessionState);
    try {
      const started = await sessionStarter.start({
        serverId: ready.serverId,
        hostId: ready.hostId,
        mode: ready.mode,
        source: ready.source,
        bootstrapProof: proof,
        expiresAt: ready.expiresAt,
        onSnapshot: (snapshot) => {
          if (isCurrentAttempt(seq)) setStream(snapshot.stream);
        },
      }, (next) => {
        latestSessionState = next;
        if (isCurrentAttempt(seq)) setState(next);
      });
      if (!isCurrentAttempt(seq)) {
        started.stop(alive.current ? REMOTE_DESKTOP_STOP_ORIGIN.GUEST_RETRY : REMOTE_DESKTOP_STOP_ORIGIN.GUEST_UNMOUNT);
        return;
      }
      session.current = started;
    } catch (reason) {
      if (!isCurrentAttempt(seq)) return;
      setError(mapRemoteDesktopApiError(reason));
      if (latestSessionState === 'waiting_for_consent' || latestSessionState === 'approved') {
        setState('failed');
      }
    }
  };

  const saveCurrentDevice = async () => {
    const context = saveReady.current;
    if (!context) return;
    try {
      await api.saveDevice(context);
      if (!alive.current) return;
      setSaved(true);
      saveReady.current = null;
      setSaveAvailable(false);
    } catch (reason) {
      if (!alive.current) return;
      setError(mapRemoteDesktopApiError(reason));
    }
  };

  const captureSaveContext = (ready: RemoteDesktopGuestReady, targetLabel: string) => {
    if (ready.source !== REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD) {
      saveReady.current = null;
      setSaveAvailable(false);
      return;
    }
    saveReady.current = {
      publicNodeId: targetLabel,
      bootstrapTicket: ready.bootstrapTicket,
      browserKeyThumbprint: ready.browserKey.thumbprint,
    };
    setSaveAvailable(true);
  };

  const resolveInvite = async () => {
    const currentInvite = invite.current;
    if (!currentInvite) return;
    const seq = ++attemptSeq.current;
    setState('resolving');
    setError(null);
    try {
      const result = await api.resolveInvite({
        token: currentInvite.token,
        browserKey: currentInvite.browserKey,
      });
      if (!isCurrentAttempt(seq)) return;
      if (result.status !== 'ready') {
        setState(result.status === 'auth_required'
          ? 'auth_required'
          : result.status === 'rate_limited' ? 'cooldown'
            : result.status === 'invitation_expired' ? 'invitation_expired'
              : result.status === 'device_offline' ? 'device_offline'
                : result.status === 'invitation_invalid' ? 'invitation_invalid' : 'invite_unavailable');
        return;
      }
      await startReady(result, t('remote_desktop.guest.invited_target'), seq);
    } catch (reason) {
      if (!isCurrentAttempt(seq)) return;
      setError(mapRemoteDesktopApiError(reason));
      setState('invite_unavailable');
    }
  };

  useEffect(() => {
    alive.current = true;
    document.getElementById('splash')?.classList.add('splash-exit');
    void bootstrap.then(async (result) => {
      const binding = result.status === 'invite'
        ? await getOrCreateRemoteDesktopInviteBinding(result.token)
        : result.status === 'resume'
          ? await loadRemoteDesktopInviteBinding(result.tokenHash)
          : null;
      if (!alive.current || !binding) return;
      invite.current = binding;
      if (standalone) {
        const state = window.history.state && typeof window.history.state === 'object'
          ? window.history.state as Record<string, unknown>
          : {};
        window.history.replaceState({
          ...state,
          [REMOTE_DESKTOP_INVITE_HISTORY_STATE_KEY]: binding.tokenHash,
        }, '', '/remote-desktop/access');
      }
      void resolveInvite();
    }).catch((reason) => {
      if (!alive.current) return;
      setError(mapRemoteDesktopApiError(reason));
      setState('unavailable');
    });
    return () => {
      alive.current = false;
      attemptSeq.current += 1;
      session.current?.stop(REMOTE_DESKTOP_STOP_ORIGIN.GUEST_UNMOUNT);
      session.current = null;
      invite.current = null;
      saveReady.current = null;
      setStream(null);
      setPassword('');
    };
  }, []);

  useEffect(() => {
    const normalized = normalizePublicNodeId(initialPublicNodeId);
    if (normalized) setPublicNodeId(normalized);
  }, [initialPublicNodeId]);

  useEffect(() => {
    setExpectedAuthUserId(getExpectedUserId());
    return subscribeAuthIdentityChange(() => {
      loginUserIdRef.current = null;
      setExpectedAuthUserId(getExpectedUserId());
    });
  }, []);

  useEffect(() => {
    loginUserIdRef.current = null;
  }, [accountUserId]);

  useEffect(() => {
    if (serverUrl !== undefined || !isNative()) return;
    let active = true;
    void getServerUrl().then((url) => {
      if (active) setFallbackServerUrl(url);
    }).catch(() => {});
    return () => { active = false; };
  }, [serverUrl]);

  const provePassword = async (event: Event) => {
    event.preventDefault();
    const formValidation = validateGuestFormInput(publicNodeId, password);
    if (!formValidation.canSubmit) return;
    const seq = ++attemptSeq.current;
    session.current?.stop(REMOTE_DESKTOP_STOP_ORIGIN.GUEST_RETRY);
    session.current = null;
    setStream(null);
    setTarget(null);
    saveReady.current = null;
    setSaveAvailable(false);
    setSaved(false);
    setState('resolving');
    setError(null);
    const targetLabel = publicNodeId;
    const isPasswordBlank = password.length === 0;
    try {
      const serverScopeUrl = effectiveServerUrl ?? getApiBaseUrl();
      let scopedUserId: string | null = accountUserId !== undefined
        ? (accountUserId?.trim() || null)
        : (expectedAuthUserId ?? getExpectedUserId() ?? null);
      let resolvedScopeServerUrl: string | null | undefined = serverScopeUrl;
      if (scopedUserId === null) {
        if (api.resolveAccountScope) {
          const liveScope = await api.resolveAccountScope().catch(() => null);
          if (!isCurrentAttempt(seq)) return;
          scopedUserId = liveScope?.userId?.trim() ? liveScope.userId.trim() : null;
          if (!effectiveServerUrl && liveScope?.serverUrl) resolvedScopeServerUrl = liveScope.serverUrl;
        } else if (loginUserIdRef.current) {
          scopedUserId = loginUserIdRef.current;
        }
      }
      const keyScope: RemoteDesktopSessionBrowserKeyScope = {
        serverUrl: resolvedScopeServerUrl,
        userId: scopedUserId,
      };
      sessionKeyScopeRef.current = scopedUserId ? keyScope : null;
      const browserKey = await getOrCreateRemoteDesktopSessionBrowserKey(targetLabel, keyScope);
      if (!isCurrentAttempt(seq)) return;
      const result = isPasswordBlank
        ? await api.requestAttendedAccess({
          publicNodeId: Number(publicNodeId), browserKey,
        })
        : await api.provePassword({
          publicNodeId: Number(publicNodeId), password, browserKey,
        });
      if (!isCurrentAttempt(seq)) return;
      setPassword('');
      if (result.status !== 'ready') {
        if (result.status === 'auth_required') replacePublicNodeIdHistoryState(targetLabel, standalone);
        setState(result.status === 'auth_required'
          ? 'auth_required'
          : result.status === 'rate_limited' ? 'cooldown'
            : result.status === 'device_offline' ? 'device_offline'
              : result.status === 'password_invalid' ? 'password_invalid'
                : isPasswordBlank ? 'unavailable' : 'password_unavailable');
        return;
      }
      replacePublicNodeIdHistoryState(null, standalone);
      captureSaveContext(result, targetLabel);
      setSaved(false);
      await startReady(result, targetLabel, seq);
    } catch (reason) {
      if (!isCurrentAttempt(seq)) return;
      setPassword('');
      setError(mapRemoteDesktopApiError(reason));
      setState(isPasswordBlank ? 'unavailable' : 'password_unavailable');
    }
  };

  const retryOrReset = () => {
    attemptSeq.current += 1;
    session.current?.stop(REMOTE_DESKTOP_STOP_ORIGIN.GUEST_RETRY);
    session.current = null;
    setStream(null);
    setTarget(null);
    saveReady.current = null;
    setSaveAvailable(false);
    setSaved(false);
    setError(null);
    if (invite.current) {
      void resolveInvite();
      return;
    }
    setState('idle');
  };

  const handleEmbeddedAuthComplete = () => {
    setAuthMode(null);
    retryOrReset();
  };

  const effectiveServerUrl = serverUrl !== undefined ? serverUrl : fallbackServerUrl;

  // Authentication stays in this same-origin tab. Successful LoginPage flows
  // reload this exact scrubbed path; history.state then recovers the token hash
  // and IndexedDB decrypts the bearer. No caller-controlled redirect is used.
  const wrapOverlay = (node: JSX.Element) => (
    standalone
      ? node
      : (
        <div
          class="remote-desktop-guest-overlay"
          style={zIndex !== undefined ? { zIndex } : undefined}
        >
          {node}
        </div>
      )
  );

  if (authMode) {
    return wrapOverlay(
      <div class="remote-desktop-guest-auth">
        <button type="button" class="remote-desktop-guest-auth-back" onClick={() => setAuthMode(null)}>
          <span aria-hidden="true">←</span>
          <span>{t('remote_desktop.guest.back_to_invitation')}</span>
        </button>
        <LoginPage
          initialMode={authMode === 'register' ? 'register' : 'buttons'}
          showGithub={false}
          serverUrl={effectiveServerUrl}
          beginAuthAttempt={beginAuthAttempt}
          completionMode={standalone ? 'reload' : 'callback'}
          onLogin={!standalone ? () => {
            loginUserIdRef.current = null;
            onWebLogin?.();
            handleEmbeddedAuthComplete();
          } : undefined}
          onLoginSuccess={!standalone ? (userId, resolvedUrl, r2RelayEnabled) => {
            loginUserIdRef.current = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
            onLoginSuccess?.(userId, resolvedUrl, r2RelayEnabled);
            handleEmbeddedAuthComplete();
          } : undefined}
        />
      </div>,
    );
  }

  const handleExit = () => {
    void clearRemoteDesktopSessionBrowserKey(publicNodeId, sessionKeyScopeRef.current ?? undefined);
    onExit();
  };

  return wrapOverlay(
    <main class="remote-desktop-guest" aria-labelledby="remote-desktop-guest-title">
      <section class="remote-desktop-guest-card">
        <button type="button" class="remote-desktop-guest-exit" onClick={handleExit}>
          <span aria-hidden="true">←</span>
          <span>{t('remote_desktop.guest.back_to_imcodes')}</span>
        </button>
        <img src="/imcodes-brand-logo.png" alt="" aria-hidden="true" />
        <h1 id="remote-desktop-guest-title">{t('remote_desktop.guest.title')}</h1>
        <p>{t('remote_desktop.guest.subtitle')}</p>

        {state === 'idle' && (() => {
          const {
            isPasswordBlank,
            invalidPublicIdHint,
            invalidShortPasswordHint,
            invalidLongPasswordHint,
            canSubmit,
          } = validateGuestFormInput(publicNodeId, password);
          return (
            <form onSubmit={(event) => void provePassword(event)}>
              <label>{t('remote_desktop.guest.public_id')}
                <input inputMode="numeric" pattern="[1-9][0-9]{9}" autoComplete="off" required value={publicNodeId} onInput={(event) => setPublicNodeId(event.currentTarget.value)} />
              </label>
              <label>{t('remote_desktop.guest.password')}
                <input
                  type="password"
                  maxLength={REMOTE_DESKTOP_ACCESS_LIMITS.LEGACY_PASSWORD_MAX_BYTES}
                  autoComplete="current-password"
                  placeholder={t('remote_desktop.guest.password_optional_placeholder')}
                  value={password}
                  onInput={(event) => setPassword(event.currentTarget.value)}
                />
              </label>
              <button type="submit" disabled={!canSubmit}>
                {isPasswordBlank ? t('remote_desktop.guest.connect_with_consent') : t('remote_desktop.guest.connect')}
              </button>
              {invalidPublicIdHint && (
                <p class="remote-desktop-guest-hint" role="status">{t('remote_desktop.guest.public_id_invalid_hint')}</p>
              )}
              {invalidShortPasswordHint && (
                <p class="remote-desktop-guest-hint" role="status">{t('remote_desktop.guest.password_too_short_hint')}</p>
              )}
              {invalidLongPasswordHint && (
                <p class="remote-desktop-guest-hint" role="status">{t('remote_desktop.guest.password_too_long_hint')}</p>
              )}
            </form>
          );
        })()}

        {state !== 'idle' && <div class="remote-desktop-guest-state" role="status" aria-live="polite">
          <strong>{t(`remote_desktop.guest.state_${state}`)}</strong>
          {target && <p>{t('remote_desktop.guest.target', { target })}</p>}
          {state === 'waiting_for_consent' && <p>{t('remote_desktop.guest.waiting_help')}</p>}
          {saveAvailable && !saved && (state === 'approved' || state === 'waiting_for_consent') && <button type="button" onClick={() => void saveCurrentDevice()}>
            {t('remote_desktop.guest.save_device')}
          </button>}
          {saved && <p role="status">{t('remote_desktop.guest.saved_device')}</p>}
          {state === 'auth_required' && <>
            <p>{t('remote_desktop.guest.auth_required_help')}</p>
            <div class="remote-desktop-guest-auth-actions">
              <button type="button" onClick={() => setAuthMode('login')}>
                {t('remote_desktop.guest.sign_in')}
              </button>
              <button type="button" onClick={() => setAuthMode('register')}>
                {t('remote_desktop.guest.register')}
              </button>
            </div>
          </>}
          {(state === 'unavailable' || state === 'invite_unavailable' || state === 'password_unavailable'
            || state === 'invitation_invalid' || state === 'invitation_expired'
            || state === 'password_invalid' || state === 'device_offline' || state === 'failed'
            || state === 'cooldown' || state === 'denied' || state === 'timeout' || state === 'cancelled'
            || (!standalone && state === 'auth_required'))
            && <button type="button" onClick={retryOrReset}>{t('remote_desktop.guest.try_again')}</button>}
        </div>}
        {stream && <video
          ref={video}
          class="remote-desktop-guest-video"
          autoplay
          playsInline
          aria-label={t('remote_desktop.guest.remote_screen')}
        />}
        {error && <p class="remote-desktop-access-alert" role="alert">{t('remote_desktop.guest.generic_error')}</p>}
      </section>
    </main>,
  );
}
