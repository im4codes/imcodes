import type { JSX } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  REMOTE_DESKTOP_ACCESS_LIMITS,
  REMOTE_DESKTOP_ACTOR_SOURCE,
  isCanonicalRemoteDesktopConnectNodeIdString,
  normalizeRemoteDesktopSavedDeviceCustomName,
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
  type SavedRemoteDesktopDevice,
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
import {
  clearRemoteDesktopConnectHistory,
  loadRemoteDesktopConnectHistory,
  loadRemoteDesktopLocalBookmarks,
  recordRemoteDesktopConnectHistory,
  removeRemoteDesktopConnectHistoryEntry,
  removeRemoteDesktopLocalBookmark,
  renameRemoteDesktopLocalBookmark,
  saveRemoteDesktopLocalBookmark,
  type RemoteDesktopConnectHistoryEntry,
  type RemoteDesktopConnectHistoryMode,
  type RemoteDesktopConnectHistoryOutcome,
  type RemoteDesktopConnectHistoryScope,
  type RemoteDesktopLocalBookmark,
} from '../remote-desktop-connect-history.js';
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

type MergedSavedRemoteDesktopEntry = {
  publicNodeId: string;
  displayName: string;
  customLabel: string;
  serverDevice: SavedRemoteDesktopDevice | null;
  localBookmark: RemoteDesktopLocalBookmark | null;
  sortTime: number;
};

function formatHistoryTimestamp(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleString();
  } catch {
    return '';
  }
}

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
  api: apiProp,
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
  const api = useMemo(() => apiProp ?? createRemoteDesktopAccessApi(), [apiProp]);
  const [state, setState] = useState<GuestUiState>('idle');
  const [publicNodeId, setPublicNodeId] = useState(() => readResumablePublicNodeId(standalone, initialPublicNodeId));
  const [alias, setAlias] = useState('');
  const [password, setPassword] = useState('');
  const [target, setTarget] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bookmarkNotice, setBookmarkNotice] = useState<string | null>(null);
  const [aliasError, setAliasError] = useState<string | null>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [authMode, setAuthMode] = useState<'login' | 'register' | null>(null);
  const [fallbackServerUrl, setFallbackServerUrl] = useState<string | null>(null);
  const [expectedAuthUserId, setExpectedAuthUserId] = useState<string | null>(() => getExpectedUserId());
  const loginUserIdRef = useRef<string | null>(null);
  const sessionKeyScopeRef = useRef<RemoteDesktopSessionBrowserKeyScope | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  // Bearer/proof material is operational state only. Keep it out of the
  // render tree and clear it whenever this guest session stops.
  const saveReady = useRef<GuestSaveContext | null>(null);
  const [saveAvailable, setSaveAvailable] = useState(false);
  const [saveCustomName, setSaveCustomName] = useState('');
  const [saved, setSaved] = useState(false);
  const [serverSavedDevices, setServerSavedDevices] = useState<SavedRemoteDesktopDevice[]>([]);
  const [localBookmarks, setLocalBookmarks] = useState<RemoteDesktopLocalBookmark[]>([]);
  const [connectHistory, setConnectHistory] = useState<RemoteDesktopConnectHistoryEntry[]>([]);
  const [authProbeEpoch, setAuthProbeEpoch] = useState(0);
  const [resolvedRemoteScope, setResolvedRemoteScope] = useState<{
    queryKey: string;
    userId: string | null;
    serverUrl: string | null;
  } | null>(null);
  const resolvedRemoteScopeRef = useRef<{
    queryKey: string;
    userId: string | null;
    serverUrl: string | null;
  } | null>(null);
  const [loadedScopeKey, setLoadedScopeKey] = useState<string | null>(null);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [editingBusy, setEditingBusy] = useState(false);
  const session = useRef<{ stop(origin: RemoteDesktopStopOrigin): void } | null>(null);
  const invite = useRef<PersistedRemoteDesktopInviteBinding | null>(null);
  const video = useRef<HTMLVideoElement | null>(null);
  const alive = useRef(true);
  const attemptSeq = useRef(0);
  const scopeEpochRef = useRef(0);
  const identityEpochRef = useRef(0);
  const remoteScopeSeqRef = useRef(0);
  const inFlightScopeProbeRef = useRef<{
    api: RemoteDesktopAccessApi;
    queryKey: string;
    seq: number;
    promise: Promise<{ userId: string | null; serverUrl: string | null }>;
  } | null>(null);
  const lastSettledScopeProbeRef = useRef<{
    api: RemoteDesktopAccessApi;
    queryKey: string;
    seq: number;
    userId: string | null;
    serverUrl: string | null;
  } | null>(null);
  const activeAttemptTargetScopeKeyRef = useRef<string | null>(null);
  const prevScopeKeyRef = useRef<string | null>(null);
  const prevScopeReadyRef = useRef(false);
  const aliasAutoFilledForRef = useRef<string | null>(null);
  const authFlowActiveRef = useRef(false);
  authFlowActiveRef.current = authMode !== null || state === 'auth_required';
  const pendingEmbeddedAuthTransitionRef = useRef<{ fromScopeKey: string } | null>(null);
  const initialPublicNodeIdRef = useRef(initialPublicNodeId);
  initialPublicNodeIdRef.current = initialPublicNodeId;

  const effectiveServerUrl = serverUrl !== undefined ? serverUrl : fallbackServerUrl;
  const baseServerUrl = effectiveServerUrl ?? getApiBaseUrl();
  const remoteScopeQueryKey = `${baseServerUrl ?? ''}\u0000${authProbeEpoch}`;
  const identityKey = `${accountUserId === undefined ? 'auto' : `prop:${accountUserId?.trim() || 'anon'}`}\u0000${baseServerUrl ?? ''}\u0000${expectedAuthUserId ?? ''}\u0000${authProbeEpoch}`;
  const prevIdentityKeyRef = useRef(identityKey);
  if (prevIdentityKeyRef.current !== identityKey) {
    prevIdentityKeyRef.current = identityKey;
    identityEpochRef.current += 1;
    remoteScopeSeqRef.current += 1;
    inFlightScopeProbeRef.current = null;
    lastSettledScopeProbeRef.current = null;
    resolvedRemoteScopeRef.current = null;
    activeAttemptTargetScopeKeyRef.current = null;
  }
  const remoteScopeQueryKeyRef = useRef(remoteScopeQueryKey);
  remoteScopeQueryKeyRef.current = remoteScopeQueryKey;
  const needsRemoteScopeProbe = accountUserId === undefined
    && expectedAuthUserId === null
    && typeof api.resolveAccountScope === 'function';
  const hasMatchingRemoteScope = resolvedRemoteScope?.queryKey === remoteScopeQueryKey;
  const scopeReady = !needsRemoteScopeProbe || hasMatchingRemoteScope;
  const scopeReadyRef = useRef(scopeReady);
  scopeReadyRef.current = scopeReady;
  const effectiveUserId = accountUserId !== undefined
    ? (accountUserId?.trim() || null)
    : (expectedAuthUserId ?? (hasMatchingRemoteScope ? resolvedRemoteScope.userId : null));
  const scopeServerUrl = effectiveServerUrl
    ?? (hasMatchingRemoteScope && resolvedRemoteScope.serverUrl ? resolvedRemoteScope.serverUrl : getApiBaseUrl());
  const storageScope = useMemo<RemoteDesktopConnectHistoryScope>(
    () => ({ serverUrl: scopeServerUrl, userId: effectiveUserId }),
    [scopeServerUrl, effectiveUserId],
  );
  const scopeKey = `${scopeServerUrl ?? ''}\u0000${effectiveUserId ?? 'anon'}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const storageScopeRef = useRef(storageScope);
  storageScopeRef.current = storageScope;
  const isScopeVisible = scopeReady && loadedScopeKey === scopeKey;

  const resolveLiveRemoteScope = useCallback(async (
    queryKey: string,
    options?: { force?: boolean },
  ): Promise<{ seq: number; userId: string | null; serverUrl: string | null; stale: boolean }> => {
    if (typeof api.resolveAccountScope !== 'function') {
      return { seq: remoteScopeSeqRef.current, userId: null, serverUrl: null, stale: true };
    }
    const existing = inFlightScopeProbeRef.current;
    if (!options?.force && existing && existing.api === api && existing.queryKey === queryKey) {
      const result = await existing.promise;
      return {
        seq: existing.seq,
        ...result,
        stale: existing.seq !== remoteScopeSeqRef.current || remoteScopeQueryKeyRef.current !== queryKey,
      };
    }
    const seq = ++remoteScopeSeqRef.current;
    let rawPromise: Promise<{ userId?: string | null; serverUrl?: string | null } | null>;
    try {
      rawPromise = Promise.resolve(api.resolveAccountScope!());
    } catch {
      rawPromise = Promise.resolve(null);
    }
    const promise = rawPromise
      .then((liveScope) => ({
        userId: liveScope?.userId?.trim() ? liveScope.userId.trim() : null,
        serverUrl: liveScope?.serverUrl?.trim() ? liveScope.serverUrl.trim() : null,
      }))
      .catch(() => ({ userId: null, serverUrl: null }))
      .then((settled) => {
        if (seq === remoteScopeSeqRef.current && remoteScopeQueryKeyRef.current === queryKey) {
          lastSettledScopeProbeRef.current = { api, queryKey, seq, ...settled };
        }
        return settled;
      })
      .finally(() => {
        if (inFlightScopeProbeRef.current?.seq === seq) {
          inFlightScopeProbeRef.current = null;
        }
      });
    inFlightScopeProbeRef.current = { api, queryKey, seq, promise };
    const result = await promise;
    return {
      seq,
      ...result,
      stale: seq !== remoteScopeSeqRef.current || remoteScopeQueryKeyRef.current !== queryKey,
    };
  }, [api]);

  const publishResolvedRemoteScope = useCallback((
    queryKey: string,
    seq: number,
    resolved: { userId: string | null; serverUrl: string | null },
  ): boolean => {
    if (!alive.current || remoteScopeQueryKeyRef.current !== queryKey || seq !== remoteScopeSeqRef.current) {
      return false;
    }
    const next = {
      queryKey,
      userId: resolved.userId,
      serverUrl: resolved.serverUrl,
    };
    resolvedRemoteScopeRef.current = next;
    setResolvedRemoteScope(next);
    return true;
  }, []);

  const isCurrentAttempt = (seq: number) => alive.current && attemptSeq.current === seq;

  const visibleServerSavedDevices = isScopeVisible ? serverSavedDevices : [];
  const visibleLocalBookmarks = isScopeVisible ? localBookmarks : [];
  const visibleConnectHistory = isScopeVisible ? connectHistory : [];

  const mergedSavedEntries = useMemo<MergedSavedRemoteDesktopEntry[]>(() => {
    const byId = new Map<string, MergedSavedRemoteDesktopEntry>();
    for (const serverDevice of visibleServerSavedDevices) {
      const custom = serverDevice.customName?.trim() || '';
      const fallback = serverDevice.displayName?.trim() || '';
      const customLabel = custom || (fallback && fallback !== serverDevice.publicNodeId ? fallback : '');
      byId.set(serverDevice.publicNodeId, {
        publicNodeId: serverDevice.publicNodeId,
        displayName: customLabel || serverDevice.publicNodeId,
        customLabel,
        serverDevice,
        localBookmark: null,
        sortTime: serverDevice.savedAt,
      });
    }
    for (const bookmark of visibleLocalBookmarks) {
      const existing = byId.get(bookmark.publicNodeId);
      if (existing) {
        const customLabel = existing.serverDevice?.customName?.trim()
          || bookmark.name.trim()
          || existing.customLabel;
        byId.set(bookmark.publicNodeId, {
          ...existing,
          localBookmark: bookmark,
          customLabel,
          displayName: customLabel || bookmark.publicNodeId,
          sortTime: Math.max(existing.sortTime, bookmark.updatedAt),
        });
      } else {
        const customLabel = bookmark.name.trim();
        byId.set(bookmark.publicNodeId, {
          publicNodeId: bookmark.publicNodeId,
          displayName: customLabel || bookmark.publicNodeId,
          customLabel,
          serverDevice: null,
          localBookmark: bookmark,
          sortTime: bookmark.updatedAt,
        });
      }
    }
    return [...byId.values()].sort((a, b) => b.sortTime - a.sortTime);
  }, [visibleServerSavedDevices, visibleLocalBookmarks]);

  const savedNameByNodeId = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of mergedSavedEntries) {
      if (entry.customLabel) map.set(entry.publicNodeId, entry.customLabel);
    }
    return map;
  }, [mergedSavedEntries]);
  const savedNameByNodeIdRef = useRef(savedNameByNodeId);
  savedNameByNodeIdRef.current = savedNameByNodeId;

  const savedNodeIdSet = useMemo(
    () => new Set(mergedSavedEntries.map((entry) => entry.publicNodeId)),
    [mergedSavedEntries],
  );

  const recordHistoryOutcome = (
    scope: RemoteDesktopConnectHistoryScope,
    nodeId: string,
    mode: RemoteDesktopConnectHistoryMode,
    lastOutcome: RemoteDesktopConnectHistoryOutcome,
    explicitName?: string | null,
    expectedScopeKey?: string,
  ) => {
    if (!isCanonicalRemoteDesktopConnectNodeIdString(nodeId)) return;
    const targetKey = expectedScopeKey ?? `${scope.serverUrl ?? ''}\u0000${scope.userId?.trim() || 'anon'}`;
    const fallbackName = scopeKeyRef.current === targetKey ? savedNameByNodeIdRef.current.get(nodeId) : undefined;
    const resolvedName = explicitName?.trim() || fallbackName || undefined;
    const updated = recordRemoteDesktopConnectHistory(scope, {
      publicNodeId: nodeId,
      name: resolvedName,
      mode,
      lastOutcome,
    });
    if (
      alive.current
      && scopeKeyRef.current === targetKey
    ) {
      setConnectHistory(updated);
    }
  };

  useEffect(() => {
    if (!video.current) return;
    video.current.srcObject = stream;
    if (stream) void video.current.play().catch(() => {});
  }, [stream]);

  const startReady = async (
    ready: RemoteDesktopGuestReady,
    targetLabel: string,
    seq: number,
    historyContext?: {
      scope: RemoteDesktopConnectHistoryScope;
      mode: RemoteDesktopConnectHistoryMode;
      name?: string | null;
      expectedScopeKey?: string;
    },
  ) => {
    const proof = await createRemoteDesktopBootstrapProof(ready);
    if (!isCurrentAttempt(seq)) return;
    session.current?.stop(REMOTE_DESKTOP_STOP_ORIGIN.GUEST_RETRY);
    session.current = null;
    setTarget(targetLabel);
    const attended = ready.source === REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK;
    let latestSessionState: RemoteDesktopGuestSessionState = attended ? 'waiting_for_consent' : 'approved';
    setState(latestSessionState);
    if (historyContext) {
      recordHistoryOutcome(
        historyContext.scope,
        targetLabel,
        historyContext.mode,
        latestSessionState,
        historyContext.name,
        historyContext.expectedScopeKey,
      );
    }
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
        if (!isCurrentAttempt(seq)) return;
        setState(next);
        if (historyContext) {
          recordHistoryOutcome(
            historyContext.scope,
            targetLabel,
            historyContext.mode,
            next,
            historyContext.name,
            historyContext.expectedScopeKey,
          );
        }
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
        if (historyContext) {
          recordHistoryOutcome(
            historyContext.scope,
            targetLabel,
            historyContext.mode,
            'failed',
            historyContext.name,
            historyContext.expectedScopeKey,
          );
        }
      }
    }
  };

  const saveCurrentDevice = async () => {
    const context = saveReady.current;
    if (!context || typeof api.saveDevice !== 'function') return;
    const opEpoch = scopeEpochRef.current;
    const normalized = normalizeRemoteDesktopSavedDeviceCustomName(saveCustomName);
    if (!normalized.ok) {
      setAliasError(t('remote_desktop.guest.bookmark_invalid_name', {
        max: REMOTE_DESKTOP_ACCESS_LIMITS.SAVED_DEVICE_CUSTOM_NAME_MAX_CHARS,
      }));
      return;
    }
    setAliasError(null);
    try {
      const payload = normalized.value ? { ...context, customName: normalized.value } : context;
      const savedDevice = await api.saveDevice(payload);
      if (!alive.current || scopeEpochRef.current !== opEpoch) return;
      setServerSavedDevices((prev) => [
        savedDevice,
        ...prev.filter((item) => item.id !== savedDevice.id && item.publicNodeId !== savedDevice.publicNodeId),
      ]);
      setSaved(true);
      saveReady.current = null;
      setSaveAvailable(false);
    } catch (reason) {
      if (!alive.current || scopeEpochRef.current !== opEpoch) return;
      setError(mapRemoteDesktopApiError(reason));
    }
  };

  const captureSaveContext = (
    ready: RemoteDesktopGuestReady,
    targetLabel: string,
    explicitName?: string | null,
    expectedScopeKey?: string,
  ) => {
    if (ready.source !== REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD) {
      saveReady.current = null;
      setSaveAvailable(false);
      setSaveCustomName('');
      return;
    }
    saveReady.current = {
      publicNodeId: targetLabel,
      bootstrapTicket: ready.bootstrapTicket,
      browserKeyThumbprint: ready.browserKey.thumbprint,
    };
    const fallbackName = (!expectedScopeKey || scopeKeyRef.current === expectedScopeKey)
      ? (savedNameByNodeIdRef.current.get(targetLabel) || '')
      : '';
    setSaveCustomName((explicitName ?? '').trim() || fallbackName);
    setSaveAvailable(true);
  };

  const handleSaveBookmarkFromForm = async () => {
    if (!isCanonicalRemoteDesktopConnectNodeIdString(publicNodeId)) return;
    const normalized = normalizeRemoteDesktopSavedDeviceCustomName(alias);
    if (!normalized.ok) {
      setAliasError(t('remote_desktop.guest.bookmark_invalid_name', {
        max: REMOTE_DESKTOP_ACCESS_LIMITS.SAVED_DEVICE_CUSTOM_NAME_MAX_CHARS,
      }));
      setBookmarkNotice(null);
      return;
    }
    const targetNodeId = publicNodeId;
    const opIdentityEpoch = identityEpochRef.current;
    const opQueryKey = remoteScopeQueryKey;
    const opScopeEpoch = scopeEpochRef.current;
    const opWasScopeVisible = isScopeVisible;
    let opScope = storageScopeRef.current;
    setAliasError(null);
    setError(null);
    if (!scopeReadyRef.current && needsRemoteScopeProbe && typeof api.resolveAccountScope === 'function') {
      let probe = await resolveLiveRemoteScope(opQueryKey);
      let firstConfirmedUserId: string | null = probe.userId;
      let firstConfirmedServerUrl: string | null = probe.serverUrl;
      while (
        probe.stale
        && alive.current
        && identityEpochRef.current === opIdentityEpoch
        && remoteScopeQueryKeyRef.current === opQueryKey
      ) {
        const latest = inFlightScopeProbeRef.current;
        if (latest && latest.api === api && latest.queryKey === opQueryKey) {
          const latestResult = await latest.promise;
          probe = {
            seq: latest.seq,
            ...latestResult,
            stale: latest.seq !== remoteScopeSeqRef.current || remoteScopeQueryKeyRef.current !== opQueryKey,
          };
        } else if (
          lastSettledScopeProbeRef.current
          && lastSettledScopeProbeRef.current.api === api
          && lastSettledScopeProbeRef.current.queryKey === opQueryKey
          && lastSettledScopeProbeRef.current.seq === remoteScopeSeqRef.current
        ) {
          probe = {
            seq: lastSettledScopeProbeRef.current.seq,
            userId: lastSettledScopeProbeRef.current.userId,
            serverUrl: lastSettledScopeProbeRef.current.serverUrl,
            stale: false,
          };
        } else if (resolvedRemoteScopeRef.current?.queryKey === opQueryKey) {
          probe = {
            seq: remoteScopeSeqRef.current,
            userId: resolvedRemoteScopeRef.current.userId,
            serverUrl: resolvedRemoteScopeRef.current.serverUrl,
            stale: false,
          };
        } else {
          return;
        }
        if (firstConfirmedUserId === null) firstConfirmedUserId = probe.userId;
        if (firstConfirmedServerUrl === null) firstConfirmedServerUrl = probe.serverUrl;
      }
      if (
        !alive.current
        || identityEpochRef.current !== opIdentityEpoch
        || remoteScopeQueryKeyRef.current !== opQueryKey
        || probe.stale
      ) {
        return;
      }
      if (
        (firstConfirmedUserId !== null && firstConfirmedUserId !== probe.userId)
        || (firstConfirmedServerUrl !== null && probe.serverUrl !== null && firstConfirmedServerUrl !== probe.serverUrl)
      ) {
        return;
      }
      const resolvedServerUrl = effectiveServerUrl ?? probe.serverUrl;
      opScope = { serverUrl: resolvedServerUrl ?? baseServerUrl, userId: probe.userId };
      publishResolvedRemoteScope(opQueryKey, probe.seq, {
        userId: probe.userId,
        serverUrl: probe.serverUrl,
      });
    }
    const opScopeKey = `${opScope.serverUrl ?? ''}\u0000${opScope.userId?.trim() || 'anon'}`;
    const updated = saveRemoteDesktopLocalBookmark(opScope, {
      publicNodeId: targetNodeId,
      name: normalized.value ?? '',
    });
    if (scopeKeyRef.current === opScopeKey) {
      setLocalBookmarks(updated);
    }
    const matchingServer = (opWasScopeVisible ? serverSavedDevices : []).find((item) => item.publicNodeId === targetNodeId);
    if (matchingServer && typeof api.renameSavedDevice === 'function') {
      try {
        const renamed = await api.renameSavedDevice(matchingServer.id, normalized.value);
        if (!alive.current || scopeEpochRef.current !== opScopeEpoch) return;
        setServerSavedDevices((prev) => prev.map((item) => (item.id === renamed.id ? renamed : item)));
      } catch {
        if (alive.current && scopeEpochRef.current === opScopeEpoch) {
          setError(t('remote_desktop.guest.rename_error'));
        }
        return;
      }
    }
    if (alive.current && identityEpochRef.current === opIdentityEpoch) {
      setBookmarkNotice(t('remote_desktop.guest.bookmark_saved'));
    }
  };

  const updateTargetPublicNodeId = (nextId: string) => {
    pendingEmbeddedAuthTransitionRef.current = null;
    setPublicNodeId(nextId);
  };

  const handleFillNodeId = (nodeId: string, preferredName?: string) => {
    updateTargetPublicNodeId(nodeId);
    setAlias(preferredName ?? '');
    aliasAutoFilledForRef.current = nodeId;
    setBookmarkNotice(null);
    setAliasError(null);
    setError(null);
    passwordInputRef.current?.focus();
  };

  const handleStartRename = (entry: MergedSavedRemoteDesktopEntry) => {
    setEditingNodeId(entry.publicNodeId);
    setEditingName(entry.customLabel);
    setAliasError(null);
    setError(null);
  };

  const handleSaveRename = async (entry: MergedSavedRemoteDesktopEntry) => {
    const normalized = normalizeRemoteDesktopSavedDeviceCustomName(editingName);
    if (!normalized.ok) {
      setAliasError(t('remote_desktop.guest.bookmark_invalid_name', {
        max: REMOTE_DESKTOP_ACCESS_LIMITS.SAVED_DEVICE_CUSTOM_NAME_MAX_CHARS,
      }));
      return;
    }
    const opEpoch = scopeEpochRef.current;
    const opScope = storageScopeRef.current;
    setAliasError(null);
    setEditingBusy(true);
    try {
      if (entry.serverDevice && typeof api.renameSavedDevice === 'function') {
        const updatedServer = await api.renameSavedDevice(entry.serverDevice.id, normalized.value);
        if (!alive.current || scopeEpochRef.current !== opEpoch) return;
        setServerSavedDevices((prev) => prev.map((item) => (item.id === updatedServer.id ? updatedServer : item)));
      }
      if (entry.localBookmark) {
        if (!alive.current || scopeEpochRef.current !== opEpoch) return;
        const updatedLocal = renameRemoteDesktopLocalBookmark(opScope, entry.publicNodeId, normalized.value);
        if (updatedLocal && alive.current && scopeEpochRef.current === opEpoch) setLocalBookmarks(updatedLocal);
      }
      if (alive.current && scopeEpochRef.current === opEpoch) {
        setEditingNodeId(null);
        setEditingName('');
      }
    } catch {
      if (alive.current && scopeEpochRef.current === opEpoch) setError(t('remote_desktop.guest.rename_error'));
    } finally {
      if (alive.current && scopeEpochRef.current === opEpoch) setEditingBusy(false);
    }
  };

  const handleRemoveSavedEntry = async (entry: MergedSavedRemoteDesktopEntry) => {
    const opEpoch = scopeEpochRef.current;
    const opScope = storageScopeRef.current;
    setError(null);
    if (entry.serverDevice && typeof api.removeSavedDevice === 'function') {
      try {
        await api.removeSavedDevice(entry.serverDevice.id);
        if (!alive.current || scopeEpochRef.current !== opEpoch) return;
        setServerSavedDevices((prev) => prev.filter((item) => item.id !== entry.serverDevice!.id));
      } catch {
        if (alive.current && scopeEpochRef.current === opEpoch) setError(t('remote_desktop.guest.generic_error'));
        return;
      }
    }
    if (entry.localBookmark) {
      if (!alive.current || scopeEpochRef.current !== opEpoch) return;
      setLocalBookmarks(removeRemoteDesktopLocalBookmark(opScope, entry.publicNodeId));
    }
    if (alive.current && scopeEpochRef.current === opEpoch && editingNodeId === entry.publicNodeId) {
      setEditingNodeId(null);
      setEditingName('');
    }
  };

  const handleSaveFromHistory = (entry: RemoteDesktopConnectHistoryEntry) => {
    if (!isScopeVisible) return;
    setBookmarkNotice(null);
    setAliasError(null);
    setLocalBookmarks(saveRemoteDesktopLocalBookmark(storageScopeRef.current, {
      publicNodeId: entry.publicNodeId,
      name: entry.name ?? '',
    }));
  };

  const handleRemoveHistoryItem = (nodeId: string) => {
    if (!isScopeVisible) return;
    setConnectHistory(removeRemoteDesktopConnectHistoryEntry(storageScopeRef.current, nodeId));
  };

  const handleClearHistory = () => {
    if (!isScopeVisible) return;
    clearRemoteDesktopConnectHistory(storageScopeRef.current);
    setConnectHistory([]);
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
      identityEpochRef.current += 1;
      remoteScopeSeqRef.current += 1;
      inFlightScopeProbeRef.current = null;
      lastSettledScopeProbeRef.current = null;
      activeAttemptTargetScopeKeyRef.current = null;
      setExpectedAuthUserId(getExpectedUserId());
      resolvedRemoteScopeRef.current = null;
      setResolvedRemoteScope(null);
      setAuthProbeEpoch((prev) => prev + 1);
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

  useEffect(() => {
    if (!needsRemoteScopeProbe || typeof api.resolveAccountScope !== 'function') return;
    let active = true;
    const queryKey = remoteScopeQueryKey;
    void resolveLiveRemoteScope(queryKey).then((probe) => {
      if (!active || !alive.current || probe.stale) return;
      publishResolvedRemoteScope(queryKey, probe.seq, probe);
    });
    return () => { active = false; };
  }, [api, needsRemoteScopeProbe, remoteScopeQueryKey, resolveLiveRemoteScope, publishResolvedRemoteScope]);

  useEffect(() => {
    const myEpoch = ++scopeEpochRef.current;
    const previousKey = prevScopeKeyRef.current;
    const previousReady = prevScopeReadyRef.current;
    const transitioned = previousReady && previousKey !== null && previousKey !== scopeKey;
    prevScopeKeyRef.current = scopeKey;
    prevScopeReadyRef.current = scopeReady;

    const pendingEmbeddedAuth = pendingEmbeddedAuthTransitionRef.current;
    const isEmbeddedAuthCompletion = transitioned
      && pendingEmbeddedAuth !== null
      && pendingEmbeddedAuth.fromScopeKey === previousKey;
    if (transitioned) {
      pendingEmbeddedAuthTransitionRef.current = null;
    }

    const isPromotingCurrentAttempt = transitioned
      && activeAttemptTargetScopeKeyRef.current !== null
      && activeAttemptTargetScopeKeyRef.current === scopeKey;
    if (isPromotingCurrentAttempt) {
      activeAttemptTargetScopeKeyRef.current = null;
    }

    setServerSavedDevices([]);
    setLocalBookmarks([]);
    setConnectHistory([]);
    setLoadedScopeKey(null);
    if (transitioned || !scopeReady) {
      setEditingNodeId(null);
      setEditingName('');
      setEditingBusy(false);
      setBookmarkNotice(null);
      setAliasError(null);
    }

    if (transitioned && !isPromotingCurrentAttempt) {
      attemptSeq.current += 1;
      activeAttemptTargetScopeKeyRef.current = null;
      session.current?.stop(REMOTE_DESKTOP_STOP_ORIGIN.GUEST_RETRY);
      session.current = null;
      saveReady.current = null;
      setSaveAvailable(false);
      setSaveCustomName('');
      setSaved(false);
      setStream(null);
      setTarget(null);
      setPassword('');
      setError(null);
      setAlias('');
      aliasAutoFilledForRef.current = null;
      if (!authFlowActiveRef.current && !isEmbeddedAuthCompletion) {
        setPublicNodeId(normalizePublicNodeId(initialPublicNodeIdRef.current));
        setState('idle');
      } else if (isEmbeddedAuthCompletion && invite.current) {
        // attemptSeq.current was just bumped above; re-run invite resolution
        // under the new account scope so it is never stranded in 'resolving'.
        void resolveInvite();
      }
    }

    if (!scopeReady) return;

    setLocalBookmarks(loadRemoteDesktopLocalBookmarks(storageScope));
    setConnectHistory(loadRemoteDesktopConnectHistory(storageScope));
    setLoadedScopeKey(scopeKey);

    if (!effectiveUserId || typeof api.listSavedDevices !== 'function') {
      return;
    }
    let active = true;
    void api.listSavedDevices().then((devices) => {
      if (active && alive.current && scopeEpochRef.current === myEpoch) {
        setServerSavedDevices(devices);
      }
    }).catch(() => {
      if (active && alive.current && scopeEpochRef.current === myEpoch) {
        setServerSavedDevices([]);
      }
    });
    return () => { active = false; };
  }, [api, effectiveUserId, scopeKey, scopeReady, storageScope]);

  const provePassword = async (event: Event) => {
    event.preventDefault();
    const formValidation = validateGuestFormInput(publicNodeId, password);
    if (!formValidation.canSubmit) return;
    pendingEmbeddedAuthTransitionRef.current = null;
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
    const opQueryKey = remoteScopeQueryKey;
    const previousScopeKey = scopeKeyRef.current;
    const attemptAlias = alias;
    const isPasswordBlank = password.length === 0;
    try {
      const serverScopeUrl = effectiveServerUrl ?? getApiBaseUrl();
      let scopedUserId: string | null = accountUserId !== undefined
        ? (accountUserId?.trim() || null)
        : (expectedAuthUserId ?? getExpectedUserId() ?? null);
      let resolvedScopeServerUrl: string | null | undefined = serverScopeUrl;
      if (scopedUserId === null) {
        if (api.resolveAccountScope) {
          const probe = await resolveLiveRemoteScope(opQueryKey, { force: true });
          if (!isCurrentAttempt(seq) || probe.stale) return;
          scopedUserId = probe.userId;
          if (!effectiveServerUrl && probe.serverUrl) resolvedScopeServerUrl = probe.serverUrl;
          const resolvedTargetScopeKey = `${resolvedScopeServerUrl ?? ''}\u0000${scopedUserId ?? 'anon'}`;
          const prevSep = previousScopeKey.indexOf('\u0000');
          const prevUser = prevSep === -1 ? 'anon' : previousScopeKey.slice(prevSep + 1);
          const nextUser = scopedUserId ?? 'anon';
          const hadConfirmedScope = scopeReadyRef.current;
          const isAnonRecovery = prevUser === 'anon' && nextUser !== 'anon';
          const isRealScopeSwitch = hadConfirmedScope && previousScopeKey !== resolvedTargetScopeKey && !isAnonRecovery;
          if (accountUserId === undefined && isRealScopeSwitch) {
            // Discovered A -> B, A -> anon, or cross-server switch on submit:
            // cancel this stale attempt and clear old-account form/bookmark state.
            activeAttemptTargetScopeKeyRef.current = null;
            setPassword('');
            setPublicNodeId(normalizePublicNodeId(initialPublicNodeIdRef.current));
            setAlias('');
            aliasAutoFilledForRef.current = null;
            setState('idle');
            publishResolvedRemoteScope(opQueryKey, probe.seq, {
              userId: probe.userId,
              serverUrl: !effectiveServerUrl ? probe.serverUrl : null,
            });
            return;
          }
          if (accountUserId === undefined) {
            if (isAnonRecovery) {
              activeAttemptTargetScopeKeyRef.current = resolvedTargetScopeKey;
            }
            publishResolvedRemoteScope(opQueryKey, probe.seq, {
              userId: probe.userId,
              serverUrl: !effectiveServerUrl ? probe.serverUrl : null,
            });
          }
        } else if (loginUserIdRef.current) {
          scopedUserId = loginUserIdRef.current;
        }
      }
      const keyScope: RemoteDesktopSessionBrowserKeyScope = {
        serverUrl: resolvedScopeServerUrl,
        userId: scopedUserId,
      };
      const expectedHistoryScopeKey = `${resolvedScopeServerUrl ?? ''}\u0000${scopedUserId ?? 'anon'}`;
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
        if (result.status === 'device_offline') {
          recordHistoryOutcome(keyScope, targetLabel, isPasswordBlank ? 'consent' : 'password', 'device_offline', attemptAlias, expectedHistoryScopeKey);
        } else if (result.status === 'unavailable') {
          recordHistoryOutcome(keyScope, targetLabel, isPasswordBlank ? 'consent' : 'password', 'unavailable', attemptAlias, expectedHistoryScopeKey);
        }
        setState(result.status === 'auth_required'
          ? 'auth_required'
          : result.status === 'rate_limited' ? 'cooldown'
            : result.status === 'device_offline' ? 'device_offline'
              : result.status === 'password_invalid' ? 'password_invalid'
                : isPasswordBlank ? 'unavailable' : 'password_unavailable');
        return;
      }
      replacePublicNodeIdHistoryState(null, standalone);
      captureSaveContext(result, targetLabel, attemptAlias, expectedHistoryScopeKey);
      setSaved(false);
      await startReady(result, targetLabel, seq, {
        scope: keyScope,
        mode: isPasswordBlank ? 'consent' : 'password',
        name: attemptAlias,
        expectedScopeKey: expectedHistoryScopeKey,
      });
    } catch (reason) {
      if (!isCurrentAttempt(seq)) return;
      setPassword('');
      recordHistoryOutcome(
        sessionKeyScopeRef.current ?? storageScopeRef.current,
        targetLabel,
        isPasswordBlank ? 'consent' : 'password',
        'unavailable',
        attemptAlias,
      );
      setError(mapRemoteDesktopApiError(reason));
      setState(isPasswordBlank ? 'unavailable' : 'password_unavailable');
    }
  };

  const retryOrReset = (options?: { preservePendingEmbeddedAuth?: boolean }) => {
    if (!options?.preservePendingEmbeddedAuth) {
      pendingEmbeddedAuthTransitionRef.current = null;
    }
    attemptSeq.current += 1;
    activeAttemptTargetScopeKeyRef.current = null;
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

  const handleEmbeddedAuthComplete = (trackScopeTransition = true) => {
    pendingEmbeddedAuthTransitionRef.current = trackScopeTransition
      ? { fromScopeKey: scopeKeyRef.current }
      : null;
    setAuthMode(null);
    retryOrReset({ preservePendingEmbeddedAuth: trackScopeTransition });
  };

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
            const normalizedUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
            const resolvedServer = typeof resolvedUrl === 'string' && resolvedUrl.trim()
              ? resolvedUrl.trim()
              : scopeServerUrl;
            const sameScope = normalizedUserId !== null
              && `${resolvedServer ?? ''}\u0000${normalizedUserId}` === scopeKeyRef.current;
            loginUserIdRef.current = normalizedUserId;
            onLoginSuccess?.(userId, resolvedUrl, r2RelayEnabled);
            handleEmbeddedAuthComplete(!sameScope);
          } : undefined}
        />
      </div>,
    );
  }

  const handleExit = () => {
    pendingEmbeddedAuthTransitionRef.current = null;
    activeAttemptTargetScopeKeyRef.current = null;
    void clearRemoteDesktopSessionBrowserKey(publicNodeId, sessionKeyScopeRef.current ?? undefined);
    onExit();
  };

  return wrapOverlay(
    <main class={standalone ? 'remote-desktop-guest is-standalone' : 'remote-desktop-guest'} aria-labelledby="remote-desktop-guest-title">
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
                <input
                  inputMode="numeric"
                  pattern="[1-9][0-9]{9}"
                  autoComplete="off"
                  required
                  value={publicNodeId}
                  onInput={(event) => {
                    const nextId = event.currentTarget.value;
                    updateTargetPublicNodeId(nextId);
                    if (aliasAutoFilledForRef.current !== null && aliasAutoFilledForRef.current !== nextId) {
                      setAlias('');
                      aliasAutoFilledForRef.current = null;
                    }
                    setBookmarkNotice(null);
                    setAliasError(null);
                  }}
                />
              </label>
              <label>{t('remote_desktop.guest.password')}
                <input
                  ref={passwordInputRef}
                  type="password"
                  maxLength={REMOTE_DESKTOP_ACCESS_LIMITS.LEGACY_PASSWORD_MAX_BYTES}
                  autoComplete="current-password"
                  placeholder={t('remote_desktop.guest.password_optional_placeholder')}
                  value={password}
                  onInput={(event) => setPassword(event.currentTarget.value)}
                />
              </label>
              <div class="remote-desktop-guest-alias-row">
                <label>{t('remote_desktop.guest.alias_label')}
                  <input
                    type="text"
                    autoComplete="off"
                    placeholder={t('remote_desktop.guest.alias_placeholder')}
                    value={alias}
                    onInput={(event) => {
                      setAlias(event.currentTarget.value);
                      if (publicNodeId) aliasAutoFilledForRef.current = publicNodeId;
                      setBookmarkNotice(null);
                      setAliasError(null);
                    }}
                  />
                </label>
                <button
                  type="button"
                  class="remote-desktop-guest-bookmark-btn"
                  disabled={!isCanonicalRemoteDesktopConnectNodeIdString(publicNodeId)}
                  onClick={() => void handleSaveBookmarkFromForm()}
                >
                  {t('remote_desktop.guest.bookmark_save')}
                </button>
              </div>
              {bookmarkNotice && (
                <p class="remote-desktop-guest-notice" role="status">{bookmarkNotice}</p>
              )}
              {aliasError && (
                <p class="remote-desktop-guest-hint" role="alert">{aliasError}</p>
              )}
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

        {state === 'idle' && mergedSavedEntries.length > 0 && (
          <section class="remote-desktop-guest-section" aria-label={t('remote_desktop.guest.saved_devices_title')}>
            <div class="remote-desktop-guest-section-header">
              <h2>{t('remote_desktop.guest.saved_devices_title')}</h2>
            </div>
            <ul class="remote-desktop-guest-list">
              {mergedSavedEntries.map((entry) => {
                const isEditing = editingNodeId === entry.publicNodeId;
                return (
                  <li key={entry.publicNodeId} class="remote-desktop-guest-list-item">
                    {isEditing ? (
                      <div class="remote-desktop-guest-inline-edit">
                        <input
                          type="text"
                          aria-label={t('remote_desktop.guest.rename_placeholder')}
                          placeholder={t('remote_desktop.guest.rename_placeholder')}
                          value={editingName}
                          disabled={editingBusy}
                          onInput={(event) => setEditingName(event.currentTarget.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              void handleSaveRename(entry);
                            } else if (event.key === 'Escape') {
                              event.preventDefault();
                              setEditingNodeId(null);
                              setEditingName('');
                            }
                          }}
                        />
                        <div class="remote-desktop-guest-item-actions">
                          <button type="button" disabled={editingBusy} onClick={() => void handleSaveRename(entry)}>
                            {t('remote_desktop.guest.rename_save')}
                          </button>
                          <button type="button" disabled={editingBusy} onClick={() => { setEditingNodeId(null); setEditingName(''); }}>
                            {t('remote_desktop.guest.rename_cancel')}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          class="remote-desktop-guest-item-main"
                          onClick={() => handleFillNodeId(entry.publicNodeId, entry.customLabel)}
                        >
                          <span class="remote-desktop-guest-item-title">
                            <strong>{entry.displayName}</strong>
                            <span class="remote-desktop-guest-badge">
                              {entry.serverDevice ? t('remote_desktop.guest.saved_source_verified') : t('remote_desktop.guest.saved_source_local')}
                            </span>
                          </span>
                          <span class="remote-desktop-guest-item-meta">
                            <code>{entry.publicNodeId}</code>
                          </span>
                        </button>
                        <div class="remote-desktop-guest-item-actions">
                          <button type="button" onClick={() => handleStartRename(entry)}>
                            {t('remote_desktop.guest.rename')}
                          </button>
                          <button type="button" onClick={() => void handleRemoveSavedEntry(entry)}>
                            {t('common.remove')}
                          </button>
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {state === 'idle' && visibleConnectHistory.length > 0 && (
          <section class="remote-desktop-guest-section" aria-label={t('remote_desktop.guest.history_title')}>
            <div class="remote-desktop-guest-section-header">
              <h2>{t('remote_desktop.guest.history_title')}</h2>
              <button type="button" class="remote-desktop-guest-clear-btn" onClick={handleClearHistory}>
                {t('remote_desktop.guest.history_clear')}
              </button>
            </div>
            <ul class="remote-desktop-guest-list">
              {visibleConnectHistory.map((item) => {
                const resolvedName = savedNameByNodeId.get(item.publicNodeId) || item.name || item.publicNodeId;
                const fillName = savedNameByNodeId.get(item.publicNodeId) ?? item.name ?? '';
                const alreadySaved = savedNodeIdSet.has(item.publicNodeId);
                return (
                  <li key={item.publicNodeId} class="remote-desktop-guest-list-item">
                    <button
                      type="button"
                      class="remote-desktop-guest-item-main"
                      onClick={() => handleFillNodeId(item.publicNodeId, fillName)}
                    >
                      <span class="remote-desktop-guest-item-title">
                        <strong>{resolvedName}</strong>
                        <span class="remote-desktop-guest-badge">{t(`remote_desktop.guest.history_mode_${item.mode}`)}</span>
                        <span class="remote-desktop-guest-badge">{t(`remote_desktop.guest.history_outcome_${item.lastOutcome}`)}</span>
                      </span>
                      <span class="remote-desktop-guest-item-meta">
                        <code>{item.publicNodeId}</code>
                        <span>{formatHistoryTimestamp(item.connectedAt)}</span>
                      </span>
                    </button>
                    <div class="remote-desktop-guest-item-actions">
                      {!alreadySaved && (
                        <button type="button" onClick={() => handleSaveFromHistory(item)}>
                          {t('remote_desktop.guest.bookmark_save')}
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={t('remote_desktop.guest.history_remove')}
                        onClick={() => handleRemoveHistoryItem(item.publicNodeId)}
                      >
                        ×
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {state !== 'idle' && <div class="remote-desktop-guest-state" role="status" aria-live="polite">
          <strong>{t(`remote_desktop.guest.state_${state}`)}</strong>
          {target && <p>{t('remote_desktop.guest.target', { target })}</p>}
          {state === 'waiting_for_consent' && <p>{t('remote_desktop.guest.waiting_help')}</p>}
          {saveAvailable && !saved && (state === 'approved' || state === 'waiting_for_consent') && (
            <div class="remote-desktop-guest-save-row">
              <input
                type="text"
                aria-label={t('remote_desktop.guest.save_name_placeholder')}
                placeholder={t('remote_desktop.guest.save_name_placeholder')}
                value={saveCustomName}
                onInput={(event) => {
                  setSaveCustomName(event.currentTarget.value);
                  setAliasError(null);
                }}
              />
              <button type="button" onClick={() => void saveCurrentDevice()}>
                {t('remote_desktop.guest.save_device')}
              </button>
            </div>
          )}
          {aliasError && <p class="remote-desktop-guest-hint" role="alert">{aliasError}</p>}
          {saved && <p role="status">{t('remote_desktop.guest.saved_device')}</p>}
          {state === 'auth_required' && <>
            <p>{t('remote_desktop.guest.auth_required_help')}</p>
            <div class="remote-desktop-guest-auth-actions">
              <button type="button" onClick={() => { pendingEmbeddedAuthTransitionRef.current = null; setAuthMode('login'); }}>
                {t('remote_desktop.guest.sign_in')}
              </button>
              <button type="button" onClick={() => { pendingEmbeddedAuthTransitionRef.current = null; setAuthMode('register'); }}>
                {t('remote_desktop.guest.register')}
              </button>
            </div>
          </>}
          {(state === 'unavailable' || state === 'invite_unavailable' || state === 'password_unavailable'
            || state === 'invitation_invalid' || state === 'invitation_expired'
            || state === 'password_invalid' || state === 'device_offline' || state === 'failed'
            || state === 'cooldown' || state === 'denied' || state === 'timeout' || state === 'cancelled'
            || (!standalone && state === 'auth_required'))
            && <button type="button" onClick={() => retryOrReset()}>{t('remote_desktop.guest.try_again')}</button>}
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
