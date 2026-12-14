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

type Draft = { content: string; initial: string; revision: number; sourceFile: string; loaded: boolean };
type IdentitySlot = SessionSettingIdentityScope | 'project_local';
const emptyDraft = (): Draft => ({ content: '', initial: '', revision: 0, sourceFile: '', loaded: false });
const emptyRemoteUpdated = (): Record<IdentitySlot, boolean> => ({
  user: false, project: false, project_local: false, pair: false, session: false,
});

export function SessionIdentityTabs({
  serverId,
  sessionName,
  projectKey,
  pairTaskId,
  ws,
  pendingSessionIdentity,
  onPendingSessionIdentityChange,
  disabled = false,
}: {
  serverId: string;
  sessionName?: string;
  projectKey?: string;
  pairTaskId?: string;
  ws?: WsClient | null;
  pendingSessionIdentity?: string;
  onPendingSessionIdentityChange?: (content: string, sourceFile: string) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const [activeScope, setActiveScope] = useState<SessionSettingIdentityScope>(SESSION_IDENTITY_SCOPES.SESSION);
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
  const [saving, setSaving] = useState(false);
  const [refreshPending, setRefreshPending] = useState(false);
  const [error, setError] = useState('');
  const [remoteUpdatedSlots, setRemoteUpdatedSlots] = useState<Record<IdentitySlot, boolean>>(emptyRemoteUpdated);
  const mountedRef = useRef(true);
  const fetchSeqRef = useRef<Record<IdentitySlot, number>>({
    user: 0, project: 0, project_local: 0, pair: 0, session: 0,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const effectivePairTaskId = (pairTaskId?.trim() || manualPairTaskId.trim());

  const scopeKey = useMemo(() => ({
    user: '',
    project: projectKey?.trim() ?? '',
    pair: effectivePairTaskId,
    session: sessionName ? sessionIdentitySessionKey(serverId, sessionName) : '',
  }), [effectivePairTaskId, projectKey, serverId, sessionName]);
  const accessContext = useMemo(() => (sessionName ? { serverId, sessionName } : { serverId }), [serverId, sessionName]);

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
    setProjectMode('cloud');
    setServerCanonicalProject(null);
    setLocalProjectDraft(emptyDraft());
    setRemoteUpdatedSlots(emptyRemoteUpdated());
    void Promise.all(SESSION_SETTING_IDENTITY_SCOPES.map(async (scope) => {
      const key = scopeKey[scope];
      const shouldSkipFetch = (scope === SESSION_IDENTITY_SCOPES.SESSION && !sessionName)
        || (scope === SESSION_IDENTITY_SCOPES.PROJECT && !key && !sessionName)
        || (scope === SESSION_IDENTITY_SCOPES.PAIR && !key && !sessionName);
      if (shouldSkipFetch) {
        return [scope, {
          content: scope === SESSION_IDENTITY_SCOPES.SESSION ? pendingSessionIdentity ?? '' : '',
          initial: '', revision: 0, sourceFile: '', loaded: true,
        }, '', undefined] as const;
      }
      const profile = await fetchSessionIdentityProfileDirectFirst(scope, key, accessContext, ws);
      return [scope, {
        content: profile?.content ?? '', initial: profile?.content ?? '', revision: profile?.revision ?? 0,
        sourceFile: profile?.sourceFile ?? '', loaded: true,
      }, profile?.scopeKey ?? '', profile?.canonicalProject] as const;
    })).then((entries) => {
      if (!live) return;
      setDrafts((prev) => {
        const nextDrafts: Record<SessionSettingIdentityScope, Draft> = { ...prev };
        for (const [scope, draft] of entries) {
          if (fetchSeqRef.current[scope] !== initSeq[scope]) continue;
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
        setResolvedScopeKeys((prev) => ({ ...prev, ...nextKeys }));
      }
      setError('');
    }).catch((reason) => {
      if (live) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { live = false; };
  }, [accessContext, scopeKey, sessionName, ws]);

  const currentProjectKey = resolvedScopeKeys.project || scopeKey.project;
  const isCanonicalProject: boolean | null = serverCanonicalProject !== null
    ? serverCanonicalProject
    : (currentProjectKey ? isCanonicalProjectIdentityKey(currentProjectKey) : null);
  const canUseLocalProjectOverride = isCanonicalProject === true;

  useEffect(() => {
    if (activeScope !== SESSION_IDENTITY_SCOPES.PROJECT || !canUseLocalProjectOverride || localProjectDraft.loaded) {
      return;
    }
    let live = true;
    const seq = ++fetchSeqRef.current.project_local;
    void fetchSessionIdentityProfileDirectFirst(
      SESSION_IDENTITY_SCOPES.PROJECT,
      currentProjectKey,
      accessContext,
      ws,
      true,
    ).then((profile) => {
      if (!live || fetchSeqRef.current.project_local !== seq) return;
      setLocalProjectDraft({
        content: profile?.content ?? '',
        initial: profile?.content ?? '',
        revision: profile?.revision ?? 0,
        sourceFile: profile?.sourceFile ?? '',
        loaded: true,
      });
      setRemoteUpdatedSlots((prev) => (prev.project_local ? { ...prev, project_local: false } : prev));
    }).catch(() => {
      if (!live || fetchSeqRef.current.project_local !== seq) return;
      setLocalProjectDraft((prev) => ({ ...prev, loaded: true }));
    });
    return () => { live = false; };
  }, [accessContext, activeScope, canUseLocalProjectOverride, currentProjectKey, localProjectDraft.loaded, ws]);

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

  const refreshSlot = useCallback(async (slot: IdentitySlot, force = false) => {
    const seq = ++fetchSeqRef.current[slot];
    const scope: SessionSettingIdentityScope = slot === 'project_local' ? SESSION_IDENTITY_SCOPES.PROJECT : slot;
    const isLocalOverrideSlot = slot === 'project_local';
    const key = isLocalOverrideSlot
      ? (resolvedScopeKeysRef.current.project || scopeKeyRef.current.project)
      : (resolvedScopeKeysRef.current[scope] || scopeKeyRef.current[scope]);
    if (
      (scope === SESSION_IDENTITY_SCOPES.SESSION && !sessionName)
      || (scope === SESSION_IDENTITY_SCOPES.PROJECT && !key && !sessionName)
      || (scope === SESSION_IDENTITY_SCOPES.PAIR && !key && !sessionName)
    ) {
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
      if (!mountedRef.current || fetchSeqRef.current[slot] !== seq) return;
      const fetchedDraft: Draft = {
        content: profile?.content ?? '',
        initial: profile?.content ?? '',
        revision: profile?.revision ?? 0,
        sourceFile: profile?.sourceFile ?? '',
        loaded: true,
      };
      if (isLocalOverrideSlot) {
        let keptDirty = false;
        setLocalProjectDraft((prev) => {
          if (!force && prev.loaded && prev.content !== prev.initial) {
            keptDirty = true;
            return prev;
          }
          return fetchedDraft;
        });
        setRemoteUpdatedSlots((prev) => ({ ...prev, project_local: keptDirty }));
        return;
      }
      let keptDirty = false;
      setDrafts((prev) => {
        const current = prev[scope];
        if (!force && current.loaded && current.content !== current.initial) {
          keptDirty = true;
          return prev;
        }
        return { ...prev, [scope]: fetchedDraft };
      });
      setRemoteUpdatedSlots((prev) => ({ ...prev, [slot]: keptDirty }));
      if (!keptDirty) {
        if (scope === SESSION_IDENTITY_SCOPES.PROJECT && typeof profile?.canonicalProject === 'boolean') {
          setServerCanonicalProject(profile.canonicalProject);
        }
        if (profile?.scopeKey) {
          setResolvedScopeKeys((prev) => ({ ...prev, [scope]: profile.scopeKey }));
          if (scope === SESSION_IDENTITY_SCOPES.PAIR) {
            setDefaultPairTaskId((prev) => prev || profile.scopeKey);
          }
        }
      }
    } catch (reason) {
      if (!mountedRef.current || fetchSeqRef.current[slot] !== seq) return;
      if (force) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    }
  }, [accessContext, sessionName, ws]);

  useEffect(() => {
    if (!ws) return;
    return ws.onMessage((msg) => {
      if (msg.type !== SESSION_IDENTITY_WS.CHANGED) return;
      let targetSlot: IdentitySlot | null = null;
      if (msg.scope === SESSION_IDENTITY_SCOPES.USER) {
        targetSlot = SESSION_IDENTITY_SCOPES.USER;
      } else if (msg.scope === SESSION_IDENTITY_SCOPES.PROJECT) {
        const currentProjKey = resolvedScopeKeysRef.current.project || scopeKeyRef.current.project;
        const msgIsLocal = msg.localOverride === true || isLocalProjectIdentityOverrideKey(msg.scopeKey);
        if (msgIsLocal) {
          if (!canUseLocalProjectOverrideRef.current || !localProjectDraftRef.current.loaded) return;
          const parsedLocal = parseLocalProjectIdentityOverrideKey(msg.scopeKey);
          const expectedLocalKey = currentProjKey ? sessionIdentityLocalProjectOverrideKey(serverId, currentProjKey) : null;
          const matchesLocal = msg.scopeKey === expectedLocalKey
            || (parsedLocal && parsedLocal.serverId === serverId && parsedLocal.projectKey === currentProjKey)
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
        const currentPairKey = resolvedScopeKeysRef.current.pair || scopeKeyRef.current.pair;
        const matchesPair = (currentPairKey && msg.scopeKey === currentPairKey)
          || (!currentPairKey && Boolean(sessionName));
        if (!matchesPair) return;
        targetSlot = SESSION_IDENTITY_SCOPES.PAIR;
      } else if (msg.scope === SESSION_IDENTITY_SCOPES.SESSION) {
        const currentSessionKey = resolvedScopeKeysRef.current.session || scopeKeyRef.current.session;
        if (!currentSessionKey || msg.scopeKey !== currentSessionKey) return;
        targetSlot = SESSION_IDENTITY_SCOPES.SESSION;
      }
      if (!targetSlot) return;
      const currentDraft = targetSlot === 'project_local'
        ? localProjectDraftRef.current
        : draftsRef.current[targetSlot];
      if (currentDraft.loaded && currentDraft.content !== currentDraft.initial) {
        setRemoteUpdatedSlots((prev) => (prev[targetSlot!] ? prev : { ...prev, [targetSlot!]: true }));
        return;
      }
      void refreshSlot(targetSlot, false);
    });
  }, [refreshSlot, serverId, sessionName, ws]);

  const isLocalProjectMode = activeScope === SESSION_IDENTITY_SCOPES.PROJECT
    && canUseLocalProjectOverride
    && projectMode === 'local';
  const activeSlot: IdentitySlot = isLocalProjectMode ? 'project_local' : activeScope;
  const draft = isLocalProjectMode ? localProjectDraft : drafts[activeScope];
  const validationError = draft.content.trim() ? sessionIdentityContentError(draft.content, activeScope) : null;
  const currentKey = effectiveScopeKey(activeScope);
  const canPersist = activeScope === SESSION_IDENTITY_SCOPES.USER
    || Boolean(currentKey)
    || (activeScope === SESSION_IDENTITY_SCOPES.PROJECT && Boolean(sessionName))
    || (activeScope === SESSION_IDENTITY_SCOPES.PAIR && Boolean(sessionName || currentKey));

  const updateDraft = (next: Partial<Draft>) => {
    if (isLocalProjectMode) {
      setLocalProjectDraft((current) => ({ ...current, ...next }));
      return;
    }
    setDrafts((current) => ({ ...current, [activeScope]: { ...current[activeScope], ...next } }));
    if (activeScope === SESSION_IDENTITY_SCOPES.SESSION && !sessionName && next.content !== undefined) {
      onPendingSessionIdentityChange?.(next.content, next.sourceFile ?? draft.sourceFile);
    }
  };

  const save = async () => {
    if (!canPersist || validationError) return;
    setSaving(true);
    setError('');
    try {
      const content = draft.content.trim() ? normalizeSessionIdentityContent(draft.content) : '';
      let profile: SessionIdentityProfile | null = null;
      const contentChanged = content !== draft.initial;
      const keyToSave = effectiveScopeKey(activeScope);
      if (content && contentChanged) {
        profile = await saveSessionIdentityProfileDirectFirst({
          scope: activeScope,
          scopeKey: keyToSave,
          content,
          ...(draft.sourceFile ? { sourceFile: draft.sourceFile } : {}),
          ...(isLocalProjectMode ? { localOnly: true } : {}),
        }, accessContext, ws);
      } else if (!content && contentChanged && draft.revision > 0) {
        await clearSessionIdentityProfileDirectFirst(
          activeScope,
          keyToSave,
          accessContext,
          isLocalProjectMode ? true : undefined,
        );
      }
      if (!isLocalProjectMode && profile?.scopeKey) {
        setResolvedScopeKeys((prev) => ({ ...prev, [activeScope]: profile.scopeKey }));
      }
      if (contentChanged) {
        const nextDraft: Draft = {
          ...draft,
          content,
          initial: content,
          revision: profile?.revision ?? 0,
          sourceFile: profile?.sourceFile ?? (content ? draft.sourceFile : ''),
          loaded: true,
        };
        if (isLocalProjectMode) {
          setLocalProjectDraft(nextDraft);
        } else {
          setDrafts((current) => ({ ...current, [activeScope]: nextDraft }));
        }
        setRemoteUpdatedSlots((prev) => (prev[activeSlot] ? { ...prev, [activeSlot]: false } : prev));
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
      setSaving(false);
    }
  };

  return (
    <div class="session-settings-field session-identity-tabs">
      <div class="session-settings-label">{t('session.identityTitle')}</div>
      <div class="session-identity-tab-list" role="tablist">
        {SESSION_SETTING_IDENTITY_SCOPES.map((scope) => (
          <button type="button" role="tab" aria-selected={activeScope === scope} class={activeScope === scope ? 'active' : ''}
            onClick={() => { setActiveScope(scope); setError(''); }}>
            {t(`session.identityScope_${scope}`)}
          </button>
        ))}
      </div>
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
                    setManualPairTaskId('');
                    setResolvedScopeKeys((prev) => ({ ...prev, pair: '' }));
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
                onClick={() => {
                  const tid = manualPairTaskId.trim();
                  if (!tid) return;
                  setDrafts((prev) => ({ ...prev, pair: { ...prev.pair, loaded: false } }));
                  fetchSessionIdentityProfileDirectFirst(SESSION_IDENTITY_SCOPES.PAIR, tid, accessContext, ws)
                    .then((profile) => {
                      setDrafts((prev) => ({
                        ...prev,
                        pair: {
                          content: profile?.content ?? '', initial: profile?.content ?? '',
                          revision: profile?.revision ?? 0, sourceFile: profile?.sourceFile ?? '', loaded: true,
                        },
                      }));
                      setResolvedScopeKeys((prev) => ({ ...prev, pair: tid }));
                    })
                    .catch((err) => {
                      setError(err instanceof Error ? err.message : String(err));
                      setDrafts((prev) => ({ ...prev, pair: { ...prev.pair, loaded: true } }));
                    });
                }}
              >
                {t('session.identityPairLoadTask')}
              </button>
              {defaultPairTaskId && (
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  style={{ fontSize: 10, padding: '1px 6px' }}
                  disabled={disabled || saving}
                  onClick={() => {
                    setManualPairTaskId('');
                    setDrafts((prev) => ({ ...prev, pair: { ...prev.pair, loaded: false } }));
                    fetchSessionIdentityProfileDirectFirst(SESSION_IDENTITY_SCOPES.PAIR, defaultPairTaskId, accessContext, ws)
                      .then((profile) => {
                        setDrafts((prev) => ({
                          ...prev,
                          pair: {
                            content: profile?.content ?? '', initial: profile?.content ?? '',
                            revision: profile?.revision ?? 0, sourceFile: profile?.sourceFile ?? '', loaded: true,
                          },
                        }));
                        setResolvedScopeKeys((prev) => ({ ...prev, pair: defaultPairTaskId }));
                      })
                      .catch((err) => {
                        setError(err instanceof Error ? err.message : String(err));
                        setDrafts((prev) => ({ ...prev, pair: { ...prev.pair, loaded: true } }));
                      });
                  }}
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
        <button type="button" class="btn btn-secondary" disabled={disabled || saving || !draft.content}
          onClick={() => updateDraft({ content: '', sourceFile: '' })}>{t('session.identityClear')}</button>
        <button type="button" class="btn btn-primary"
          disabled={disabled || saving || !draft.loaded || Boolean(validationError) || (!refreshPending && draft.content === draft.initial) || !canPersist}
          onClick={() => { void save(); }}>
          {canPersist ? t('session.identityApply') : t('session.identitySaveAfterCreate')}
        </button>
        <span class="session-settings-muted">{t('session.identityCharacterCount', {
          count: sessionIdentityContentLength(draft.content), limit: sessionIdentityMaxChars(activeScope),
        })}</span>
      </div>
      {draft.sourceFile && <div class="session-settings-muted">{t('session.identitySelectedFile', { path: draft.sourceFile })}</div>}
      {validationError && <div class="session-settings-error">{t('session.identityTooLargeScoped', { limit: sessionIdentityMaxChars(activeScope) })}</div>}
      {error && <div class="session-settings-error">{error}</div>}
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
