import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  SESSION_SETTING_IDENTITY_SCOPES,
  SESSION_IDENTITY_SCOPES,
  isCanonicalProjectIdentityKey,
  isLocalProjectIdentityOverrideKey,
  normalizeSessionIdentityContent,
  parseLocalProjectIdentityOverrideKey,
  sessionIdentityContentError,
  sessionIdentityContentLength,
  sessionIdentityLocalProjectOverrideKey,
  sessionIdentityMaxChars,
  sessionIdentitySessionKey,
  type SessionIdentityProfile,
  type SessionSettingIdentityScope,
} from '@shared/session-identity.js';
import { SESSION_IDENTITY_WS } from '@shared/session-identity-ws.js';
import {
  clearSessionIdentityProfileDirectFirst,
  fetchSessionIdentityProfileDirectFirst,
  saveSessionIdentityProfileDirectFirst,
} from '../session-identity-direct.js';
import type { WsClient } from '../ws-client.js';
import {
  requestSessionIdentityRefresh,
  SessionIdentityRefreshError,
} from '../session-identity-refresh.js';
import { FileBrowser, type FileBrowserPreviewState } from './file-browser-lazy.js';
import { OrgIdentitySection } from './OrgIdentitySection.js';
import { SessionIdentityHistoryModal } from './SessionIdentityHistoryModal.js';
import { openOrgUnitsManager } from '../stores/org-units-modal-store.js';

type Draft = { content: string; initial: string; contentHash: string; revision: number; sourceFile: string; loaded: boolean };
type IdentitySlot = SessionSettingIdentityScope | 'project_local';
export const LOCAL_PROJECT_RECHECK_INTERVAL_MS = 5_000;
const emptyDraft = (): Draft => ({ content: '', initial: '', contentHash: '', revision: 0, sourceFile: '', loaded: false });
const emptyRemoteUpdated = (): Record<IdentitySlot, boolean> => ({
  user: false, project: false, project_local: false, pair: false, session: false,
});
const emptySlotFlags = (): Record<IdentitySlot, boolean> => ({
  user: false, project: false, project_local: false, pair: false, session: false,
});
const emptySlotEditGen = (): Record<IdentitySlot, number> => ({
  user: 0, project: 0, project_local: 0, pair: 0, session: 0,
});
const emptySlotNullableState = <T,>(): Record<IdentitySlot, T | null> => ({
  user: null, project: null, project_local: null, pair: null, session: null,
});

export function SessionIdentityTabs({
  serverId,
  sessionName,
  parentSession,
  projectKey,
  orgProjectKey,
  orgCanonicalProjectKey,
  pairTaskId,
  ws,
  accountUserId,
  scopes,
  pendingSessionIdentity,
  onPendingSessionIdentityChange,
  onGuidedSetup,
  onOpenOrgManager,
  disabled = false,
}: {
  serverId: string;
  sessionName?: string;
  parentSession?: string | null;
  projectKey?: string;
  orgProjectKey?: string;
  orgCanonicalProjectKey?: string;
  pairTaskId?: string;
  ws?: WsClient | null;
  accountUserId?: string | null;
  scopes?: readonly SessionSettingIdentityScope[];
  pendingSessionIdentity?: string;
  onPendingSessionIdentityChange?: (content: string, sourceFile: string) => void;
  onGuidedSetup?: () => void;
  onOpenOrgManager?: (initialUnitId?: string | null) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const enabledScopesKey = scopes && scopes.length > 0
    ? scopes.join(',')
    : '';
  const enabledScopes: readonly SessionSettingIdentityScope[] = useMemo(
    () => (enabledScopesKey
      ? (enabledScopesKey.split(',') as SessionSettingIdentityScope[])
      : SESSION_SETTING_IDENTITY_SCOPES),
    [enabledScopesKey],
  );
  const [activeScope, setActiveScope] = useState<SessionSettingIdentityScope>(
    () => (scopes && scopes.length > 0 ? scopes[0]! : SESSION_IDENTITY_SCOPES.SESSION),
  );
  useEffect(() => {
    if (!enabledScopes.includes(activeScope)) {
      setActiveScope(enabledScopes[0]!);
    }
  }, [activeScope, enabledScopes, enabledScopesKey]);
  const [projectMode, setProjectMode] = useState<'cloud' | 'local'>('cloud');
  const [serverCanonicalProject, setServerCanonicalProject] = useState<boolean | null>(null);
  const [drafts, setDrafts] = useState<Record<SessionSettingIdentityScope, Draft>>({
    user: emptyDraft(), project: emptyDraft(), pair: emptyDraft(), session: emptyDraft(),
  });
  const [localProjectDraft, setLocalProjectDraft] = useState<Draft>(emptyDraft);
  const [resolvedScopeKeys, setResolvedScopeKeys] = useState<Record<SessionSettingIdentityScope, string>>({
    user: '', project: '', pair: '', session: '',
  });
  const [defaultPairTaskId, setDefaultPairTaskId] = useState('');
  const [manualPairTaskId, setManualPairTaskId] = useState('');
  const [showBrowser, setShowBrowser] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refreshPending, setRefreshPending] = useState(false);
  const [error, setError] = useState('');
  const [remoteUpdatedSlots, setRemoteUpdatedSlots] = useState<Record<IdentitySlot, boolean>>(emptyRemoteUpdated);
  const mountedRef = useRef(true);
  const fetchSeqRef = useRef<Record<IdentitySlot, number>>(emptySlotEditGen());
  const editGenRef = useRef<Record<IdentitySlot, number>>(emptySlotEditGen());
  const activeForceRefreshRef = useRef<Record<IdentitySlot, { seq: number; editGen: number } | null>>(emptySlotNullableState());
  const activeRequestRef = useRef<Record<IdentitySlot, { seq: number; isBackgroundPoll: boolean } | null>>(emptySlotNullableState());
  const pendingRemoteChangeRef = useRef<Record<IdentitySlot, boolean>>(emptySlotFlags());
  const savingSlotRef = useRef<IdentitySlot | null>(null);
  const loadingPairTaskKeyRef = useRef<string | null>(null);
  const manualPairTaskDetachedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const effectivePairTaskId = pairTaskId?.trim() || '';

  const scopeKey = useMemo(() => ({
    user: '',
    project: projectKey?.trim() ?? '',
    pair: effectivePairTaskId,
    session: sessionName ? sessionIdentitySessionKey(serverId, sessionName) : '',
  }), [effectivePairTaskId, projectKey, serverId, sessionName]);
  const accessContext = useMemo(() => ({
    serverId,
    ...(sessionName ? { sessionName } : {}),
    ...(accountUserId !== undefined ? { accountUserId } : {}),
  }), [accountUserId, serverId, sessionName]);

  const effectiveScopeKey = (scope: SessionSettingIdentityScope) => resolvedScopeKeys[scope] || scopeKey[scope];

  useEffect(() => {
    let live = true;
    const initSeq: Record<SessionSettingIdentityScope, number> = {
      user: ++fetchSeqRef.current.user,
      project: ++fetchSeqRef.current.project,
      pair: ++fetchSeqRef.current.pair,
      session: ++fetchSeqRef.current.session,
    };
    fetchSeqRef.current.project_local += 1;
    for (const slot of ['user', 'project', 'project_local', 'pair', 'session'] as const) {
      editGenRef.current[slot] += 1;
      activeForceRefreshRef.current[slot] = null;
      activeRequestRef.current[slot] = null;
      pendingRemoteChangeRef.current[slot] = false;
    }
    savingSlotRef.current = null;
    loadingPairTaskKeyRef.current = null;
    manualPairTaskDetachedRef.current = false;
    setProjectMode('cloud');
    setServerCanonicalProject(null);
    setLocalProjectDraft(emptyDraft());
    setRemoteUpdatedSlots(emptyRemoteUpdated());
    void Promise.all(enabledScopes.map(async (scope) => {
      const key = scopeKey[scope];
      const shouldSkipFetch = (scope === SESSION_IDENTITY_SCOPES.SESSION && !sessionName)
        || (scope === SESSION_IDENTITY_SCOPES.PROJECT && !key && !sessionName)
        || (scope === SESSION_IDENTITY_SCOPES.PAIR && !key && !sessionName);
      if (shouldSkipFetch) {
        return [scope, {
          content: scope === SESSION_IDENTITY_SCOPES.SESSION ? pendingSessionIdentity ?? '' : '',
          initial: '', contentHash: '', revision: 0, sourceFile: '', loaded: true,
        }, '', undefined] as const;
      }
      const profile = await fetchSessionIdentityProfileDirectFirst(scope, key, accessContext, ws);
      return [scope, {
        content: profile?.content ?? '', initial: profile?.content ?? '', contentHash: profile?.contentHash ?? '', revision: profile?.revision ?? 0,
        sourceFile: profile?.sourceFile ?? '', loaded: true,
      }, profile?.scopeKey ?? '', profile?.canonicalProject] as const;
    })).then((entries) => {
      if (!live) return;
      const pendingSlotsToRefresh: IdentitySlot[] = [];
      setDrafts((prev) => {
        const nextDrafts: Record<SessionSettingIdentityScope, Draft> = { ...prev };
        for (const [scope, draft] of entries) {
          if (fetchSeqRef.current[scope] !== initSeq[scope]) continue;
          if (pendingRemoteChangeRef.current[scope]) {
            pendingRemoteChangeRef.current[scope] = false;
            pendingSlotsToRefresh.push(scope);
            continue;
          }
          nextDrafts[scope] = draft;
        }
        return nextDrafts;
      });
      const nextKeys: Partial<Record<SessionSettingIdentityScope, string>> = {};
      let nextCanonicalProject: boolean | null = null;
      for (const [scope, , resolvedKey, canonicalFlag] of entries) {
        if (fetchSeqRef.current[scope] !== initSeq[scope]) continue;
        if (scope === SESSION_IDENTITY_SCOPES.PROJECT && typeof canonicalFlag === 'boolean') {
          nextCanonicalProject = canonicalFlag;
        }
        if (resolvedKey) {
          nextKeys[scope] = resolvedKey;
          if (scope === SESSION_IDENTITY_SCOPES.PAIR) {
            setDefaultPairTaskId(resolvedKey);
          }
        }
      }
      setServerCanonicalProject(nextCanonicalProject);
      if (Object.keys(nextKeys).length > 0) {
        resolvedScopeKeysRef.current = { ...resolvedScopeKeysRef.current, ...nextKeys };
        setResolvedScopeKeys((prev) => ({ ...prev, ...nextKeys }));
      }
      setError('');
      for (const slot of pendingSlotsToRefresh) {
        void refreshSlot(slot, false);
      }
    }).catch((reason) => {
      if (live) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { live = false; };
  }, [accessContext, enabledScopes, enabledScopesKey, scopeKey, sessionName, ws]);

  const currentProjectKey = resolvedScopeKeys.project || scopeKey.project;
  const isCanonicalProject: boolean | null = serverCanonicalProject !== null
    ? serverCanonicalProject
    : (currentProjectKey ? isCanonicalProjectIdentityKey(currentProjectKey) : null);
  const canUseLocalProjectOverride = isCanonicalProject === true;

  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const localProjectDraftRef = useRef(localProjectDraft);
  localProjectDraftRef.current = localProjectDraft;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const resolvedScopeKeysRef = useRef(resolvedScopeKeys);
  resolvedScopeKeysRef.current = resolvedScopeKeys;
  const canUseLocalProjectOverrideRef = useRef(canUseLocalProjectOverride);
  canUseLocalProjectOverrideRef.current = canUseLocalProjectOverride;
  const activeScopeRef = useRef(activeScope);
  activeScopeRef.current = activeScope;

  const refreshSlot = useCallback(async (
    slot: IdentitySlot,
    force = false,
    options?: { isBackgroundPoll?: boolean; explicitKey?: string },
  ) => {
    const isBackgroundPoll = options?.isBackgroundPoll === true;
    if (isBackgroundPoll) {
      if (
        activeRequestRef.current[slot] !== null
        || savingSlotRef.current === slot
        || activeForceRefreshRef.current[slot] !== null
      ) {
        return;
      }
    }
    const startEditGen = editGenRef.current[slot];
    const seq = ++fetchSeqRef.current[slot];
    activeRequestRef.current[slot] = { seq, isBackgroundPoll };
    if (force) {
      activeForceRefreshRef.current[slot] = { seq, editGen: startEditGen };
    }
    const scope: SessionSettingIdentityScope = slot === 'project_local' ? SESSION_IDENTITY_SCOPES.PROJECT : slot;
    const isLocalOverrideSlot = slot === 'project_local';
    const lockedPairKey = scope === SESSION_IDENTITY_SCOPES.PAIR
      ? (options?.explicitKey ?? loadingPairTaskKeyRef.current)
      : undefined;
    const key = options?.explicitKey
      ?? (isLocalOverrideSlot
        ? (resolvedScopeKeysRef.current.project || scopeKeyRef.current.project)
        : (lockedPairKey || resolvedScopeKeysRef.current[scope] || scopeKeyRef.current[scope]));
    if (
      (scope === SESSION_IDENTITY_SCOPES.SESSION && !sessionName)
      || (scope === SESSION_IDENTITY_SCOPES.PROJECT && !key && !sessionName)
      || (scope === SESSION_IDENTITY_SCOPES.PAIR && !key && !sessionName)
    ) {
      if (activeRequestRef.current[slot]?.seq === seq) activeRequestRef.current[slot] = null;
      if (activeForceRefreshRef.current[slot]?.seq === seq) activeForceRefreshRef.current[slot] = null;
      return;
    }
    try {
      const profile = await fetchSessionIdentityProfileDirectFirst(
        scope,
        key,
        accessContext,
        ws,
        isLocalOverrideSlot ? true : undefined,
      );
      if (activeRequestRef.current[slot]?.seq === seq) activeRequestRef.current[slot] = null;
      if (activeForceRefreshRef.current[slot]?.seq === seq) activeForceRefreshRef.current[slot] = null;
      if (!mountedRef.current || fetchSeqRef.current[slot] !== seq) return;
      pendingRemoteChangeRef.current[slot] = false;
      if (scope === SESSION_IDENTITY_SCOPES.PAIR && lockedPairKey && loadingPairTaskKeyRef.current === lockedPairKey) {
        loadingPairTaskKeyRef.current = null;
      }
      const fetchedDraft: Draft = {
        content: profile?.content ?? '',
        initial: profile?.content ?? '',
        contentHash: profile?.contentHash ?? '',
        revision: profile?.revision ?? 0,
        sourceFile: profile?.sourceFile ?? '',
        loaded: true,
      };
      const editedSinceStart = editGenRef.current[slot] !== startEditGen;
      const hasRemoteDriftFrom = (current: Draft) => (
        fetchedDraft.content !== current.initial
        || fetchedDraft.revision !== current.revision
      );
      if (isLocalOverrideSlot) {
        let keptDirty = false;
        setLocalProjectDraft((prev) => {
          const isDirty = prev.loaded && prev.content !== prev.initial;
          if (editedSinceStart || (!force && isDirty)) {
            keptDirty = !isBackgroundPoll || hasRemoteDriftFrom(prev);
            return prev;
          }
          if (
            prev.loaded
            && prev.content === fetchedDraft.content
            && prev.initial === fetchedDraft.initial
            && prev.contentHash === fetchedDraft.contentHash
            && prev.revision === fetchedDraft.revision
            && prev.sourceFile === fetchedDraft.sourceFile
          ) {
            return prev;
          }
          return fetchedDraft;
        });
        setRemoteUpdatedSlots((prev) => (prev.project_local === keptDirty ? prev : { ...prev, project_local: keptDirty }));
        return;
      }
      let keptDirty = false;
      setDrafts((prev) => {
        const current = prev[scope];
        const isDirty = current.loaded && current.content !== current.initial;
        if (editedSinceStart || (!force && isDirty)) {
          keptDirty = !isBackgroundPoll || hasRemoteDriftFrom(current);
          return prev;
        }
        if (
          current.loaded
          && current.content === fetchedDraft.content
          && current.initial === fetchedDraft.initial
          && current.contentHash === fetchedDraft.contentHash
          && current.revision === fetchedDraft.revision
          && current.sourceFile === fetchedDraft.sourceFile
        ) {
          return prev;
        }
        return { ...prev, [scope]: fetchedDraft };
      });
      setRemoteUpdatedSlots((prev) => (prev[slot] === keptDirty ? prev : { ...prev, [slot]: keptDirty }));
      if (!keptDirty) {
        if (scope === SESSION_IDENTITY_SCOPES.PROJECT && typeof profile?.canonicalProject === 'boolean') {
          setServerCanonicalProject(profile.canonicalProject);
        }
        const nextResolvedKey = profile?.scopeKey || lockedPairKey || '';
        if (nextResolvedKey) {
          resolvedScopeKeysRef.current = { ...resolvedScopeKeysRef.current, [scope]: nextResolvedKey };
          setResolvedScopeKeys((prev) => (prev[scope] === nextResolvedKey ? prev : { ...prev, [scope]: nextResolvedKey }));
          if (scope === SESSION_IDENTITY_SCOPES.PAIR && !lockedPairKey) {
            setDefaultPairTaskId((prev) => prev || nextResolvedKey);
          }
        }
      }
    } catch (reason) {
      if (activeRequestRef.current[slot]?.seq === seq) activeRequestRef.current[slot] = null;
      if (activeForceRefreshRef.current[slot]?.seq === seq) activeForceRefreshRef.current[slot] = null;
      if (!mountedRef.current || fetchSeqRef.current[slot] !== seq) return;
      if (scope === SESSION_IDENTITY_SCOPES.PAIR && lockedPairKey && loadingPairTaskKeyRef.current === lockedPairKey) {
        loadingPairTaskKeyRef.current = null;
      }
      if (force) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (activeRequestRef.current[slot]?.seq === seq) activeRequestRef.current[slot] = null;
      if (activeForceRefreshRef.current[slot]?.seq === seq) activeForceRefreshRef.current[slot] = null;
    }
  }, [accessContext, sessionName, ws]);

  useEffect(() => {
    if (activeScope !== SESSION_IDENTITY_SCOPES.PROJECT || !canUseLocalProjectOverride || localProjectDraft.loaded) {
      return;
    }
    let live = true;
    const seq = ++fetchSeqRef.current.project_local;
    activeRequestRef.current.project_local = { seq, isBackgroundPoll: false };
    void fetchSessionIdentityProfileDirectFirst(
      SESSION_IDENTITY_SCOPES.PROJECT,
      currentProjectKey,
      accessContext,
      ws,
      true,
    ).then((profile) => {
      if (activeRequestRef.current.project_local?.seq === seq) activeRequestRef.current.project_local = null;
      if (!live || fetchSeqRef.current.project_local !== seq) return;
      if (pendingRemoteChangeRef.current.project_local) {
        pendingRemoteChangeRef.current.project_local = false;
        void refreshSlot('project_local', false);
        return;
      }
      setLocalProjectDraft({
        content: profile?.content ?? '',
        initial: profile?.content ?? '',
        contentHash: profile?.contentHash ?? '',
        revision: profile?.revision ?? 0,
        sourceFile: profile?.sourceFile ?? '',
        loaded: true,
      });
      setRemoteUpdatedSlots((prev) => (prev.project_local ? { ...prev, project_local: false } : prev));
    }).catch(() => {
      if (activeRequestRef.current.project_local?.seq === seq) activeRequestRef.current.project_local = null;
      if (!live || fetchSeqRef.current.project_local !== seq) return;
      setLocalProjectDraft((prev) => ({ ...prev, loaded: true }));
    });
    return () => {
      live = false;
      if (activeRequestRef.current.project_local?.seq === seq) activeRequestRef.current.project_local = null;
    };
  }, [accessContext, activeScope, canUseLocalProjectOverride, currentProjectKey, localProjectDraft.loaded, refreshSlot, ws]);

  useEffect(() => {
    if (!ws || typeof ws.onMessage !== 'function') return;
    return ws.onMessage((msg) => {
      if (msg.type !== SESSION_IDENTITY_WS.CHANGED) return;
      let targetSlot: IdentitySlot | null = null;
      if (msg.scope === SESSION_IDENTITY_SCOPES.USER) {
        targetSlot = SESSION_IDENTITY_SCOPES.USER;
      } else if (msg.scope === SESSION_IDENTITY_SCOPES.PROJECT) {
        const currentProjKey = resolvedScopeKeysRef.current.project || scopeKeyRef.current.project;
        const msgIsLocal = msg.localOverride === true || isLocalProjectIdentityOverrideKey(msg.scopeKey);
        if (msgIsLocal) {
          const parsedLocal = parseLocalProjectIdentityOverrideKey(msg.scopeKey);
          const expectedLocalKey = currentProjKey ? sessionIdentityLocalProjectOverrideKey(serverId, currentProjKey) : null;
          const matchesLocal = msg.scopeKey === expectedLocalKey
            || (parsedLocal && parsedLocal.serverId === serverId && (
              parsedLocal.projectKey === currentProjKey
              || (!currentProjKey && Boolean(sessionName))
            ))
            || (currentProjKey && msg.scopeKey === currentProjKey);
          if (!matchesLocal) return;
          targetSlot = 'project_local';
        } else {
          const matchesProject = (currentProjKey && msg.scopeKey === currentProjKey)
            || (!currentProjKey && Boolean(sessionName));
          if (!matchesProject) return;
          targetSlot = SESSION_IDENTITY_SCOPES.PROJECT;
        }
      } else if (msg.scope === SESSION_IDENTITY_SCOPES.PAIR) {
        const lockedPairKey = loadingPairTaskKeyRef.current;
        if (lockedPairKey) {
          if (msg.scopeKey !== lockedPairKey) return;
        } else {
          const currentPairKey = resolvedScopeKeysRef.current.pair || scopeKeyRef.current.pair;
          if (manualPairTaskDetachedRef.current && !currentPairKey) return;
          const matchesPair = (currentPairKey && msg.scopeKey === currentPairKey)
            || (!currentPairKey && Boolean(sessionName));
          if (!matchesPair) return;
        }
        targetSlot = SESSION_IDENTITY_SCOPES.PAIR;
      } else if (msg.scope === SESSION_IDENTITY_SCOPES.SESSION) {
        const currentSessionKey = resolvedScopeKeysRef.current.session || scopeKeyRef.current.session;
        if (!currentSessionKey || msg.scopeKey !== currentSessionKey) return;
        targetSlot = SESSION_IDENTITY_SCOPES.SESSION;
      }
      if (!targetSlot) return;
      const targetScope: SessionSettingIdentityScope = targetSlot === 'project_local'
        ? SESSION_IDENTITY_SCOPES.PROJECT
        : targetSlot;
      if (!enabledScopes.includes(targetScope)) return;
      const activeForce = activeForceRefreshRef.current[targetSlot];
      ++fetchSeqRef.current[targetSlot];
      if (savingSlotRef.current === targetSlot) {
        pendingRemoteChangeRef.current[targetSlot] = true;
        return;
      }
      const explicitTargetKey = targetSlot === SESSION_IDENTITY_SCOPES.PAIR
        ? (loadingPairTaskKeyRef.current ?? undefined)
        : undefined;
      const currentDraft = targetSlot === 'project_local'
        ? localProjectDraftRef.current
        : draftsRef.current[targetSlot];
      if (!currentDraft.loaded) {
        pendingRemoteChangeRef.current[targetSlot] = true;
        if (
          targetSlot !== 'project_local'
          || (activeScopeRef.current === SESSION_IDENTITY_SCOPES.PROJECT && canUseLocalProjectOverrideRef.current)
        ) {
          void refreshSlot(targetSlot, false, explicitTargetKey ? { explicitKey: explicitTargetKey } : undefined);
        }
        return;
      }
      if (activeForce !== null && activeForce.editGen === editGenRef.current[targetSlot]) {
        void refreshSlot(targetSlot, true, explicitTargetKey ? { explicitKey: explicitTargetKey } : undefined);
        return;
      }
      if (currentDraft.content !== currentDraft.initial) {
        setRemoteUpdatedSlots((prev) => (prev[targetSlot!] ? prev : { ...prev, [targetSlot!]: true }));
        return;
      }
      void refreshSlot(targetSlot, false, explicitTargetKey ? { explicitKey: explicitTargetKey } : undefined);
    });
  }, [enabledScopes, enabledScopesKey, refreshSlot, serverId, sessionName, ws]);

  const isLocalProjectMode = activeScope === SESSION_IDENTITY_SCOPES.PROJECT
    && canUseLocalProjectOverride
    && projectMode === 'local';
  const activeSlot: IdentitySlot = isLocalProjectMode ? 'project_local' : activeScope;
  const draft = isLocalProjectMode ? localProjectDraft : drafts[activeScope];
  const isVisibleLocalProjectSlot = activeScope === SESSION_IDENTITY_SCOPES.PROJECT
    && (isLocalProjectMode || isCanonicalProject === false)
    && (Boolean(currentProjectKey) || Boolean(sessionName));

  useEffect(() => {
    if (!isVisibleLocalProjectSlot || !draft.loaded || saving) return;
    const triggerRecheck = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshSlot(activeSlot, false, { isBackgroundPoll: true });
    };
    const timer = setInterval(triggerRecheck, LOCAL_PROJECT_RECHECK_INTERVAL_MS);
    const onFocus = () => { triggerRecheck(); };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') triggerRecheck();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onFocus);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      clearInterval(timer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocus);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [activeSlot, draft.loaded, isVisibleLocalProjectSlot, refreshSlot, saving]);
  const validationError = draft.content.trim() ? sessionIdentityContentError(draft.content, activeScope) : null;
  const currentKey = effectiveScopeKey(activeScope);
  const canPersist = activeScope === SESSION_IDENTITY_SCOPES.USER
    || Boolean(currentKey)
    || (activeScope === SESSION_IDENTITY_SCOPES.PROJECT && Boolean(sessionName))
    || (activeScope === SESSION_IDENTITY_SCOPES.PAIR && Boolean(sessionName || currentKey));

  const updateDraft = (next: Partial<Draft>) => {
    editGenRef.current[activeSlot] += 1;
    activeForceRefreshRef.current[activeSlot] = null;
    if (isLocalProjectMode) {
      setLocalProjectDraft((current) => ({ ...current, ...next }));
      return;
    }
    setDrafts((current) => ({ ...current, [activeScope]: { ...current[activeScope], ...next } }));
    if (activeScope === SESSION_IDENTITY_SCOPES.SESSION && !sessionName && next.content !== undefined) {
      onPendingSessionIdentityChange?.(next.content, next.sourceFile ?? draft.sourceFile);
    }
  };

  const loadPairTask = (tid: string, clearManual = false) => {
    const cleanTid = tid.trim();
    if (!cleanTid) return;
    if (clearManual) setManualPairTaskId('');
    manualPairTaskDetachedRef.current = false;
    loadingPairTaskKeyRef.current = cleanTid;
    const seq = ++fetchSeqRef.current.pair;
    activeRequestRef.current.pair = { seq, isBackgroundPoll: false };
    editGenRef.current.pair += 1;
    activeForceRefreshRef.current.pair = null;
    pendingRemoteChangeRef.current.pair = false;
    setRemoteUpdatedSlots((prev) => (prev.pair ? { ...prev, pair: false } : prev));
    setDrafts((prev) => ({ ...prev, pair: { ...prev.pair, loaded: false } }));
    void fetchSessionIdentityProfileDirectFirst(SESSION_IDENTITY_SCOPES.PAIR, cleanTid, accessContext, ws)
      .then((profile) => {
        if (activeRequestRef.current.pair?.seq === seq) activeRequestRef.current.pair = null;
        if (!mountedRef.current || fetchSeqRef.current.pair !== seq) return;
        if (pendingRemoteChangeRef.current.pair) {
          pendingRemoteChangeRef.current.pair = false;
          resolvedScopeKeysRef.current = { ...resolvedScopeKeysRef.current, pair: cleanTid };
          setResolvedScopeKeys((prev) => ({ ...prev, pair: cleanTid }));
          void refreshSlot(SESSION_IDENTITY_SCOPES.PAIR, false, { explicitKey: cleanTid });
          return;
        }
        if (loadingPairTaskKeyRef.current === cleanTid) {
          loadingPairTaskKeyRef.current = null;
        }
        resolvedScopeKeysRef.current = { ...resolvedScopeKeysRef.current, pair: cleanTid };
        setDrafts((prev) => ({
          ...prev,
          pair: {
            content: profile?.content ?? '', initial: profile?.content ?? '',
            contentHash: profile?.contentHash ?? '',
            revision: profile?.revision ?? 0, sourceFile: profile?.sourceFile ?? '', loaded: true,
          },
        }));
        setResolvedScopeKeys((prev) => ({ ...prev, pair: cleanTid }));
      })
      .catch((err) => {
        if (activeRequestRef.current.pair?.seq === seq) activeRequestRef.current.pair = null;
        if (!mountedRef.current || fetchSeqRef.current.pair !== seq) return;
        if (loadingPairTaskKeyRef.current === cleanTid) {
          loadingPairTaskKeyRef.current = null;
        }
        setError(err instanceof Error ? err.message : String(err));
        setDrafts((prev) => ({ ...prev, pair: { ...prev.pair, loaded: true } }));
      });
  };

  const save = async () => {
    if (!canPersist || validationError) return;
    const slotToSave = activeSlot;
    const scopeToSave = activeScope;
    const isLocalToSave = isLocalProjectMode;
    const draftAtSave = draft;
    const saveStartEditGen = editGenRef.current[slotToSave];
    fetchSeqRef.current[slotToSave] += 1;
    activeRequestRef.current[slotToSave] = null;
    activeForceRefreshRef.current[slotToSave] = null;
    pendingRemoteChangeRef.current[slotToSave] = false;
    savingSlotRef.current = slotToSave;
    setSaving(true);
    setError('');
    try {
      const content = draftAtSave.content.trim() ? normalizeSessionIdentityContent(draftAtSave.content) : '';
      let profile: SessionIdentityProfile | null = null;
      const contentChanged = content !== draftAtSave.initial;
      const keyToSave = effectiveScopeKey(scopeToSave);
      if (content && contentChanged) {
        profile = await saveSessionIdentityProfileDirectFirst({
          scope: scopeToSave,
          scopeKey: keyToSave,
          content,
          ...(draftAtSave.sourceFile ? { sourceFile: draftAtSave.sourceFile } : {}),
          ...(isLocalToSave ? { localOnly: true } : {}),
        }, accessContext, ws);
      } else if (!content && contentChanged && draftAtSave.revision > 0) {
        await clearSessionIdentityProfileDirectFirst(
          scopeToSave,
          keyToSave,
          accessContext,
          isLocalToSave ? true : undefined,
        );
      }
      fetchSeqRef.current[slotToSave] += 1;
      if (!isLocalToSave && profile?.scopeKey) {
        resolvedScopeKeysRef.current = { ...resolvedScopeKeysRef.current, [scopeToSave]: profile.scopeKey };
        setResolvedScopeKeys((prev) => ({ ...prev, [scopeToSave]: profile.scopeKey }));
      }
      if (contentChanged) {
        const editedDuringSave = editGenRef.current[slotToSave] !== saveStartEditGen;
        const nextInitial = content;
        const nextRevision = profile?.revision ?? 0;
        const nextSourceFile = profile?.sourceFile ?? (content ? draftAtSave.sourceFile : '');
        if (!editedDuringSave) {
          editGenRef.current[slotToSave] += 1;
        }
        const applySavedDraft = (current: Draft): Draft => ({
          ...current,
          content: editedDuringSave ? current.content : content,
          initial: nextInitial,
          contentHash: content ? (profile?.contentHash ?? '') : '',
          revision: nextRevision,
          sourceFile: editedDuringSave ? current.sourceFile : nextSourceFile,
          loaded: true,
        });
        if (isLocalToSave) {
          setLocalProjectDraft(applySavedDraft);
        } else {
          setDrafts((current) => ({ ...current, [scopeToSave]: applySavedDraft(current[scopeToSave]) }));
        }
        setRemoteUpdatedSlots((prev) => (prev[slotToSave] ? { ...prev, [slotToSave]: false } : prev));
      }
      if (savingSlotRef.current === slotToSave) {
        savingSlotRef.current = null;
      }
      if (pendingRemoteChangeRef.current[slotToSave]) {
        pendingRemoteChangeRef.current[slotToSave] = false;
        void refreshSlot(slotToSave, false);
      }
      if (sessionName && ws) {
        setRefreshPending(true);
        await requestSessionIdentityRefresh(ws, sessionName);
      }
      setRefreshPending(false);
    } catch (reason) {
      if (reason instanceof SessionIdentityRefreshError) {
        setError(reason.code === 'timeout'
          ? t('session.identityApplyTimeout')
          : t('session.identityApplyFailed', { error: reason.message }));
      } else {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (savingSlotRef.current === slotToSave) {
        savingSlotRef.current = null;
      }
      setSaving(false);
    }
  };

  const canViewHistory = (
    activeScope === SESSION_IDENTITY_SCOPES.USER
    || activeScope === SESSION_IDENTITY_SCOPES.PROJECT
    || activeScope === SESSION_IDENTITY_SCOPES.SESSION
  ) && (activeScope === SESSION_IDENTITY_SCOPES.USER || Boolean(currentKey));
  const historyLocalOnly = isLocalProjectMode
    || (activeScope === SESSION_IDENTITY_SCOPES.PROJECT && isCanonicalProject === false);

  useEffect(() => {
    setShowHistory(false);
  }, [activeScope, historyLocalOnly, serverId, sessionName]);

  const hasOrgBindingTarget = Boolean(
    sessionName?.trim()
    || projectKey?.trim()
    || orgProjectKey?.trim()
    || orgCanonicalProjectKey?.trim(),
  );

  return (
    <div class="session-settings-field session-identity-tabs">
      <div class="session-settings-label">{t('session.identityTitle')}</div>
      {hasOrgBindingTarget && (
        <OrgIdentitySection
          serverId={serverId}
          sessionName={sessionName}
          parentSession={parentSession}
          projectKey={orgProjectKey ?? projectKey}
          canonicalProjectKey={orgProjectKey !== undefined || orgCanonicalProjectKey !== undefined
            ? orgCanonicalProjectKey
            : (isCanonicalProjectIdentityKey(resolvedScopeKeys.project) ? resolvedScopeKeys.project : undefined)}
          accountUserId={accountUserId}
          disabled={disabled || saving}
          onOpenOrgManager={onOpenOrgManager ?? openOrgUnitsManager}
        />
      )}
      {enabledScopes.length > 1 && (
        <div class="session-identity-tab-list" role="tablist">
          {enabledScopes.map((scope) => (
            <button type="button" role="tab" aria-selected={activeScope === scope} class={activeScope === scope ? 'active' : ''}
              onClick={() => { setActiveScope(scope); setError(''); }}>
              {t(`session.identityScope_${scope}`)}
            </button>
          ))}
        </div>
      )}
      <div class="session-settings-help">
        {isLocalProjectMode
          ? t('session.identityHelp_project_local')
          : activeScope === SESSION_IDENTITY_SCOPES.PROJECT && isCanonicalProject === false
            ? t('session.identityHelp_project_noncanonical')
            : t(`session.identityHelp_${activeScope}`)}
      </div>
      {activeScope === SESSION_IDENTITY_SCOPES.PROJECT && canUseLocalProjectOverride && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, margin: '8px 0', flexWrap: 'wrap' }}>
          <button
            type="button"
            class={`btn btn-sm ${projectMode === 'cloud' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => { setProjectMode('cloud'); setError(''); }}
            disabled={saving}
          >
            {t('session.identityProjectModeCloud')}
          </button>
          <button
            type="button"
            class={`btn btn-sm ${projectMode === 'local' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => { setProjectMode('local'); setError(''); }}
            disabled={saving}
          >
            {t('session.identityProjectModeLocal')}
          </button>
          {localProjectDraft.initial.trim() && (
            <span class="session-settings-muted" style={{ fontSize: 11 }}>
              {t('session.identityProjectLocalActiveBadge')}
            </span>
          )}
        </div>
      )}
      {activeScope === SESSION_IDENTITY_SCOPES.PAIR && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '8px 0', flexWrap: 'wrap', fontSize: 12 }}>
          {currentKey ? (
            <>
              <span class="session-settings-muted">{t('session.identityPairTask')}:</span>
              <span style={{ fontFamily: 'monospace', fontWeight: 600, color: 'var(--chrome-accent, #38bdf8)' }}>{currentKey}</span>
              {!pairTaskId && (
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  style={{ fontSize: 10, padding: '1px 6px' }}
                  onClick={() => {
                    fetchSeqRef.current.pair += 1;
                    activeRequestRef.current.pair = null;
                    activeForceRefreshRef.current.pair = null;
                    pendingRemoteChangeRef.current.pair = false;
                    loadingPairTaskKeyRef.current = null;
                    manualPairTaskDetachedRef.current = true;
                    resolvedScopeKeysRef.current = { ...resolvedScopeKeysRef.current, pair: '' };
                    setManualPairTaskId('');
                    setResolvedScopeKeys((prev) => ({ ...prev, pair: '' }));
                    setRemoteUpdatedSlots((prev) => (prev.pair ? { ...prev, pair: false } : prev));
                    updateDraft({ content: '', initial: '', revision: 0, loaded: true });
                  }}
                >
                  {t('session.identityPairSwitchTask')}
                </button>
              )}
            </>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%' }}>
              <input
                class="input"
                aria-label="session-identity-pair-task-id"
                value={manualPairTaskId}
                onInput={(e) => setManualPairTaskId((e.target as HTMLInputElement).value)}
                placeholder={t('session.identityPairTaskPlaceholder')}
                style={{ flex: 1, maxWidth: 280, fontSize: 12 }}
                disabled={disabled || saving}
              />
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                disabled={disabled || saving || !manualPairTaskId.trim()}
                onClick={() => loadPairTask(manualPairTaskId)}
              >
                {t('session.identityPairLoadTask')}
              </button>
              {defaultPairTaskId && (
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  style={{ fontSize: 10, padding: '1px 6px' }}
                  disabled={disabled || saving}
                  onClick={() => loadPairTask(defaultPairTaskId, true)}
                >
                  {t('session.identityPairResetTask')}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {remoteUpdatedSlots[activeSlot] && (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            marginBottom: 8,
            padding: '6px 10px',
            borderRadius: 6,
            background: 'rgba(56, 189, 248, 0.12)',
            border: '1px solid rgba(56, 189, 248, 0.35)',
            fontSize: 12,
          }}
        >
          <span>{t('session.identityRemoteUpdatedNotice')}</span>
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            disabled={disabled || saving}
            onClick={() => { void refreshSlot(activeSlot, true); }}
          >
            {t('session.identityRemoteRefreshAction')}
          </button>
        </div>
      )}
      <textarea
        class="input"
        aria-label="session-identity-content"
        value={draft.content}
        onInput={(event) => updateDraft({ content: (event.target as HTMLTextAreaElement).value, sourceFile: '' })}
        rows={6}
        style={{ width: '100%', resize: 'vertical' }}
        disabled={disabled || saving || !draft.loaded}
        placeholder={t('session.identityPlaceholder')}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
        {ws && <button type="button" class="btn btn-secondary" disabled={disabled || saving} onClick={() => setShowBrowser(true)}>
          {t('session.identityChooseFile')}
        </button>}
        {canViewHistory && (
          <button
            type="button"
            class="btn btn-secondary"
            data-testid="identity-history-btn"
            disabled={disabled || saving}
            onClick={() => setShowHistory(true)}
          >
            {t('session.identityHistoryButton')}
          </button>
        )}
        <button type="button" class="btn btn-secondary" disabled={disabled || saving || !draft.content}
          onClick={() => updateDraft({ content: '', sourceFile: '' })}>{t('session.identityClear')}</button>
        <button type="button" class="btn btn-primary"
          disabled={disabled || saving || !draft.loaded || Boolean(validationError) || (!refreshPending && draft.content === draft.initial) || !canPersist}
          onClick={() => { void save(); }}>
          {canPersist ? t('session.identityApply') : t('session.identitySaveAfterCreate')}
        </button>
        {onGuidedSetup && activeScope !== SESSION_IDENTITY_SCOPES.PAIR && (
          <button
            type="button"
            class="btn btn-secondary"
            data-testid="identity-guided-setup-btn"
            disabled={disabled || saving}
            onClick={onGuidedSetup}
          >
            {t('chat_starter.identity_guided_button')}
          </button>
        )}
        <span class="session-settings-muted">{t('session.identityCharacterCount', {
          count: sessionIdentityContentLength(draft.content), limit: sessionIdentityMaxChars(activeScope),
        })}</span>
      </div>
      {draft.sourceFile && <div class="session-settings-muted">{t('session.identitySelectedFile', { path: draft.sourceFile })}</div>}
      {validationError && <div class="session-settings-error">{t('session.identityTooLargeScoped', { limit: sessionIdentityMaxChars(activeScope) })}</div>}
      {error && <div class="session-settings-error">{error}</div>}
      {showHistory && canViewHistory && (
        <SessionIdentityHistoryModal
          scope={activeScope}
          scopeKey={activeScope === SESSION_IDENTITY_SCOPES.USER ? '' : currentKey}
          serverId={serverId}
          localOnly={historyLocalOnly}
          accountUserId={accountUserId}
          currentContent={draft.content}
          savedContent={draft.initial}
          savedContentHash={draft.contentHash || null}
          hasUnsavedChanges={draft.loaded && draft.content !== draft.initial}
          onClose={() => setShowHistory(false)}
          onRestored={async (result) => {
            const restoredSlot = activeSlot;
            const restoredScope = activeScope;
            const restoredLocal = isLocalProjectMode;
            fetchSeqRef.current[restoredSlot] += 1;
            editGenRef.current[restoredSlot] += 1;
            activeRequestRef.current[restoredSlot] = null;
            activeForceRefreshRef.current[restoredSlot] = null;
            pendingRemoteChangeRef.current[restoredSlot] = false;
            const nextContent = result.deleted ? '' : (result.profile?.content ?? '');
            const nextDraft: Draft = {
              content: nextContent,
              initial: nextContent,
              contentHash: result.deleted ? '' : (result.profile?.contentHash ?? ''),
              revision: result.deleted ? 0 : (result.profile?.revision ?? result.revision ?? 0),
              sourceFile: '',
              loaded: true,
            };
            if (restoredLocal) {
              setLocalProjectDraft(nextDraft);
            } else {
              setDrafts((current) => ({ ...current, [restoredScope]: nextDraft }));
            }
            setRemoteUpdatedSlots((prev) => (prev[restoredSlot] ? { ...prev, [restoredSlot]: false } : prev));
            setError('');
            if (sessionName && ws) {
              try {
                await requestSessionIdentityRefresh(ws, sessionName);
              } catch {
                // Restored content is already persisted; ignore live refresh timeouts.
              }
            }
          }}
          onConflictRefresh={async () => {
            const slotToRefresh = activeSlot;
            const scopeToRefresh = activeScope;
            const isLocalToRefresh = isLocalProjectMode;
            const dirty = draft.loaded && draft.content !== draft.initial;
            const keyToRefresh = isLocalToRefresh
              ? (resolvedScopeKeysRef.current.project || scopeKeyRef.current.project)
              : (resolvedScopeKeysRef.current[scopeToRefresh] || scopeKeyRef.current[scopeToRefresh]);
            const profile = await fetchSessionIdentityProfileDirectFirst(
              scopeToRefresh,
              keyToRefresh,
              accessContext,
              ws,
              isLocalToRefresh ? true : undefined,
            );
            if (!mountedRef.current) return null;
            const nextContent = profile?.content ?? '';
            const nextHash = profile?.contentHash ? profile.contentHash : null;
            const nextRevision = profile?.revision ?? 0;
            const deleted = !profile || (!nextContent && !nextHash);
            if (dirty) {
              // Keep the user's unsaved editor draft untouched while flagging the external update.
              setRemoteUpdatedSlots((prev) => (prev[slotToRefresh] ? prev : { ...prev, [slotToRefresh]: true }));
            } else {
              fetchSeqRef.current[slotToRefresh] += 1;
              editGenRef.current[slotToRefresh] += 1;
              const nextDraft: Draft = {
                content: deleted ? '' : nextContent,
                initial: deleted ? '' : nextContent,
                contentHash: deleted ? '' : (nextHash ?? ''),
                revision: deleted ? 0 : nextRevision,
                sourceFile: deleted ? '' : (profile?.sourceFile ?? ''),
                loaded: true,
              };
              if (isLocalToRefresh) {
                setLocalProjectDraft(nextDraft);
              } else {
                setDrafts((current) => ({ ...current, [scopeToRefresh]: nextDraft }));
              }
              setRemoteUpdatedSlots((prev) => (prev[slotToRefresh] ? { ...prev, [slotToRefresh]: false } : prev));
            }
            return {
              content: deleted ? '' : nextContent,
              contentHash: deleted ? null : nextHash,
              revision: nextRevision,
              deleted,
            };
          }}
        />
      )}
      {showBrowser && ws && <FileBrowser
        ws={ws} mode="file-single" layout="modal" initialPath="~" serverId={serverId} sessionName={sessionName}
        scopeToSessionRoot={Boolean(sessionName) && activeScope !== SESSION_IDENTITY_SCOPES.SESSION} readOnly
        onConfirm={(paths, preview?: FileBrowserPreviewState) => {
          const selectedPath = paths[0];
          if (!selectedPath || preview?.status !== 'ok' || preview.path !== selectedPath) {
            setError(t('session.identityPreviewRequired')); return;
          }
          if (sessionIdentityContentError(preview.content, activeScope)) {
            setError(t('session.identityTooLargeScoped', { limit: sessionIdentityMaxChars(activeScope) })); return;
          }
          updateDraft({ content: preview.content, sourceFile: selectedPath });
          setError(''); setShowBrowser(false);
        }}
        onClose={() => setShowBrowser(false)}
      />}
    </div>
  );
}
