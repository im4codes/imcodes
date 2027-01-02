/**
 * QuickCollabAgentsModal — manage a window's pinned `@Agent` quick-collab roster.
 *
 * - Lists current pinned agents (online dot, alias / default name, target subtitle,
 *   missing badge, click-to-jump/open, inline rename [empty = reset to auto default],
 *   and remove).
 * - 3-tab Add section: current sub-sessions, same-server other projects/subs,
 *   and cross-device servers (with expandable sub-sessions, online-first sorting,
 *   live search, and optional custom alias).
 * - Unmounts completely when closed (zero hidden animations / WKWebView cost).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import {
  sanitizeQuickCollabAlias,
  type QuickCollabAgentDto,
  type QuickCollabCandidateSession,
  type QuickCollabCandidatesResponse,
} from '@shared/quick-collab-agents.js';
import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import { SESSION_IDENTITY_SCOPES } from '@shared/session-identity.js';
import {
  listQuickCollabAgentsWithMeta,
  listQuickCollabCandidates,
  syncOrgUnitQuickCollab,
} from '../api/quick-collab.js';
import type { AddQuickCollabAgentInput, UpdateQuickCollabAgentInput } from '../api/quick-collab.js';
import {
  formatAgentDefaultDisplayName,
  formatAgentDisplayAlias,
  formatAgentSubtitle,
  formatCandidateDisplayName,
  getEffectiveCandidateKind,
} from '../util/agent-session-picker.js';
import { QUICK_COLLAB_TARGET_KINDS } from '@shared/quick-collab-agents.js';
import type { WsClient } from '../ws-client.js';
import {
  ADVISORY_COUNCIL_MAX_ADVISORS,
  type AdvisoryCouncilConfig,
} from '@shared/advisory-council.js';
import type { AdvisoryCouncilPickerMember } from '../hooks/useAdvisoryCouncilMentions.js';
import { setAdvisoryCouncilConfig } from '../stores/advisory-council-store.js';
import {
  AgentSessionCandidateBrowser,
  pickMainFirstAgentSessionTab,
  type AgentSessionPickerTab,
} from './AgentSessionPicker.js';
import { QuickCollabCouncilTab, type CouncilIdentityTarget } from './QuickCollabCouncilTab.js';
import { SessionIdentityTabs } from './SessionIdentityTabs.js';

type AddTab = AgentSessionPickerTab;
type ModalTopTab = 'quick_collab' | 'council';

export interface QuickCollabAgentsModalProps {
  open: boolean;
  hostServerId: string;
  hostSessionKey: string;
  accountScope?: string | null;
  accountUserId?: string | null;
  relayOrigin?: string | null;
  relayCacheScope?: string | null;
  ws?: WsClient | null;
  agents: QuickCollabAgentDto[];
  loading?: boolean;
  onClose: () => void;
  onAdd: (input: Omit<AddQuickCollabAgentInput, 'hostServerId' | 'hostSessionKey'>) => Promise<QuickCollabAgentDto | null>;
  onUpdate: (id: string, patch: UpdateQuickCollabAgentInput) => Promise<QuickCollabAgentDto | null>;
  onRemove: (id: string) => Promise<boolean>;
  onJump?: (target: CollabJumpTarget) => void;
  onMention?: (target: Pick<QuickCollabAgentDto, 'targetServerId' | 'targetSessionKey' | 'effectiveAlias'>) => void;
  onMentionCouncil?: () => void;
  onRefreshAgents?: () => Promise<QuickCollabAgentDto[]>;
  /** Canonical `${serverId}\0${sessionKey}` keys owned by Advisory Council (defensively excluded). */
  excludedSessionKeys?: ReadonlySet<string>;
  /** True only for main (Brain) session windows; hides the Council tab on sub-sessions. */
  isMainSession?: boolean;
  councilConfig?: AdvisoryCouncilConfig | null;
  councilMembers?: readonly AdvisoryCouncilPickerMember[];
  onCouncilConfigUpdated?: (config: AdvisoryCouncilConfig) => void;
}

const QUICK_COLLAB_IDENTITY_SCOPES = [SESSION_IDENTITY_SCOPES.SESSION] as const;

export function QuickCollabAgentsModal({
  open,
  hostServerId,
  hostSessionKey,
  accountScope = null,
  accountUserId,
  relayOrigin = null,
  relayCacheScope = null,
  ws = null,
  agents,
  loading = false,
  onClose,
  onAdd,
  onUpdate,
  onRemove,
  onJump,
  onMention,
  onMentionCouncil,
  onRefreshAgents,
  excludedSessionKeys,
  isMainSession = false,
  councilConfig = null,
  councilMembers = [],
  onCouncilConfigUpdated,
}: QuickCollabAgentsModalProps) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const onRefreshAgentsRef = useRef(onRefreshAgents);
  onRefreshAgentsRef.current = onRefreshAgents;
  const showCouncilTab = isMainSession === true && !relayOrigin;
  const [topTab, setTopTab] = useState<ModalTopTab>('quick_collab');
  const [localCouncilConfig, setLocalCouncilConfig] = useState<AdvisoryCouncilConfig | null>(councilConfig);
  const [councilIdentityTarget, setCouncilIdentityTarget] = useState<CouncilIdentityTarget | null>(null);
  const [tab, setTab] = useState<AddTab>('sameServer');
  const [showSubSessions, setShowSubSessions] = useState(false);
  const [candidates, setCandidates] = useState<QuickCollabCandidatesResponse>({
    currentSubs: [],
    sameServer: [],
    remoteServers: [],
  });
  const [candLoading, setCandLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [aliasDraft, setAliasDraft] = useState<Record<string, string>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingAlias, setEditingAlias] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [identityAgent, setIdentityAgent] = useState<QuickCollabAgentDto | null>(null);
  const [syncableSubDeptCount, setSyncableSubDeptCount] = useState(0);

  const scopeKey = `${relayCacheScope ?? relayOrigin ?? ''}\0${accountScope ?? ''}\0${accountUserId ?? ''}\0${hostServerId}\0${hostSessionKey}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const candSeqRef = useRef(0);
  const tabTouchedRef = useRef(false);

  const loadCandidates = useCallback(async (opts?: { silent?: boolean; applyInitialTab?: boolean }) => {
    if (!hostServerId || !hostSessionKey) return;
    const reqScope = scopeKey;
    const seq = ++candSeqRef.current;
    if (!opts?.silent) setCandLoading(true);
    setErrorMsg(null);
    try {
      const data = await listQuickCollabCandidates(hostServerId, hostSessionKey, {
        relayOrigin,
        ...(accountUserId !== undefined ? { accountUserId } : {}),
      });
      if (candSeqRef.current === seq && scopeKeyRef.current === reqScope) {
        setCandidates(data);
        if (opts?.applyInitialTab && !tabTouchedRef.current) {
          setTab(pickMainFirstAgentSessionTab(data));
        }
      }
    } catch (err) {
      if (candSeqRef.current === seq && scopeKeyRef.current === reqScope) {
        setErrorMsg(err instanceof Error ? err.message : tRef.current('quick_collab.error_generic'));
      }
    } finally {
      if (!opts?.silent && candSeqRef.current === seq && scopeKeyRef.current === reqScope) {
        setCandLoading(false);
      }
    }
  }, [hostServerId, hostSessionKey, relayOrigin, accountUserId, scopeKey]);

  // Fetch authoritative server count that excludes dismissed departments.
  const refreshSyncableDeptCount = useCallback(async () => {
    if (!isMainSession || relayOrigin || !hostServerId || !hostSessionKey) {
      setSyncableSubDeptCount(0);
      return;
    }
    const reqScope = scopeKey;
    try {
      const res = await listQuickCollabAgentsWithMeta(hostServerId, hostSessionKey, {
        relayOrigin,
        ...(accountUserId !== undefined ? { accountUserId } : {}),
      });
      if (scopeKeyRef.current === reqScope) {
        setSyncableSubDeptCount(res.syncableSubDeptCount);
      }
    } catch {
      // Non-fatal metadata count; leave existing value untouched.
    }
  }, [accountUserId, hostServerId, hostSessionKey, isMainSession, relayOrigin, scopeKey]);

  useEffect(() => {
    setLocalCouncilConfig(councilConfig);
  }, [councilConfig]);

  useEffect(() => {
    if (!open) return;
    tabTouchedRef.current = false;
    setTopTab('quick_collab');
    setCouncilIdentityTarget(null);
    setShowSubSessions(false);
    setTab('sameServer');
    setSearch('');
    setEditingId(null);
    setIdentityAgent(null);
    setAliasDraft({});
    setCandidates({ currentSubs: [], sameServer: [], remoteServers: [] });
    setErrorMsg(null);
    void loadCandidates({ applyInitialTab: true });
    void refreshSyncableDeptCount();
    void onRefreshAgentsRef.current?.();
  }, [open, loadCandidates, refreshSyncableDeptCount]);

  useEffect(() => {
    if (!open || !identityAgent) return;
    if (!agents.some((a) => a.id === identityAgent.id)) {
      setIdentityAgent(null);
    }
  }, [agents, identityAgent, open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (identityAgent) {
          setIdentityAgent(null);
        } else if (councilIdentityTarget) {
          setCouncilIdentityTarget(null);
        } else {
          onClose();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, identityAgent, councilIdentityTarget, onClose]);

  const effectiveCouncilConfig = localCouncilConfig ?? councilConfig;
  const effectiveExcludedSessionKeys = useMemo<ReadonlySet<string>>(() => {
    const keys = new Set<string>(excludedSessionKeys ?? []);
    if (effectiveCouncilConfig && hostServerId) {
      for (const slot of effectiveCouncilConfig.slots) {
        if (slot.sessionName?.trim()) {
          keys.add(`${hostServerId}\0${slot.sessionName.trim()}`);
        }
      }
    }
    return keys;
  }, [effectiveCouncilConfig, excludedSessionKeys, hostServerId]);

  const visibleAgents = useMemo(
    () => (effectiveExcludedSessionKeys.size > 0
      ? agents.filter((a) => !effectiveExcludedSessionKeys.has(`${a.targetServerId}\0${a.targetSessionKey}`))
      : agents),
    [agents, effectiveExcludedSessionKeys],
  );
  const visibleCandidates = useMemo<QuickCollabCandidatesResponse>(
    () => (effectiveExcludedSessionKeys.size > 0
      ? {
          currentSubs: candidates.currentSubs.filter((c) => !effectiveExcludedSessionKeys.has(`${c.serverId}\0${c.sessionKey}`)),
          sameServer: candidates.sameServer.filter((c) => !effectiveExcludedSessionKeys.has(`${c.serverId}\0${c.sessionKey}`)),
          remoteServers: candidates.remoteServers,
        }
      : candidates),
    [candidates, effectiveExcludedSessionKeys],
  );

  const onCouncilConfigUpdatedRef = useRef(onCouncilConfigUpdated);
  onCouncilConfigUpdatedRef.current = onCouncilConfigUpdated;
  const handleCouncilConfigUpdated = useCallback((nextConfig: AdvisoryCouncilConfig) => {
    setLocalCouncilConfig(nextConfig);
    if (hostServerId && hostSessionKey) {
      setAdvisoryCouncilConfig(hostSessionKey, nextConfig, {
        serverId: hostServerId,
        relayOrigin,
        accountUserId,
      });
    }
    onCouncilConfigUpdatedRef.current?.(nextConfig);
    void loadCandidates({ silent: true });
  }, [accountUserId, hostServerId, hostSessionKey, loadCandidates, relayOrigin]);

  const councilCount = effectiveCouncilConfig?.slots.length ?? councilMembers.length;

  const pinnedByKey = useMemo(
    () => new Map(visibleAgents.map((a) => [`${a.targetServerId}\0${a.targetSessionKey}`, a])),
    [visibleAgents],
  );

  const unlinkedSubDeptCount = syncableSubDeptCount;

  const handleSyncSubDepts = async () => {
    if (!hostServerId || !hostSessionKey) return;
    setBusyKey('sync-depts');
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await syncOrgUnitQuickCollab(hostServerId, hostSessionKey, {
        relayOrigin,
        ...(accountUserId !== undefined ? { accountUserId } : {}),
      });
      await onRefreshAgentsRef.current?.();
      void loadCandidates({ silent: true });
      void refreshSyncableDeptCount();
      setNoticeMsg(
        res.addedCount > 0
          ? t('quick_collab.sync_subordinate_depts_done', { count: res.addedCount })
          : t('quick_collab.sync_subordinate_depts_none'),
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('quick_collab.error_generic'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleAdd = async (c: QuickCollabCandidateSession) => {
    const key = `${c.serverId}\0${c.sessionKey}`;
    setBusyKey(key);
    setErrorMsg(null);
    try {
      const aliasRaw = (aliasDraft[key] ?? '').trim();
      await onAdd({
        targetServerId: c.serverId,
        targetSessionKey: c.sessionKey,
        ...(aliasRaw ? { customAlias: aliasRaw } : {}),
      });
      setAliasDraft((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      void loadCandidates({ silent: true });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('quick_collab.error_generic'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveRename = async (agent: QuickCollabAgentDto) => {
    setBusyKey(agent.id);
    setErrorMsg(null);
    try {
      const trimmed = editingAlias.trim();
      await onUpdate(agent.id, { customAlias: trimmed || null });
      setEditingId(null);
      setEditingAlias('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('quick_collab.error_generic'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemove = async (agent: QuickCollabAgentDto) => {
    setBusyKey(agent.id);
    setErrorMsg(null);
    try {
      await onRemove(agent.id);
      void loadCandidates({ silent: true });
      void refreshSyncableDeptCount();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('quick_collab.error_generic'));
    } finally {
      setBusyKey(null);
    }
  };

  const renderCandidateRow = (c: QuickCollabCandidateSession, nested = false) => {
    const key = `${c.serverId}\0${c.sessionKey}`;
    const pinnedAgent = pinnedByKey.get(key);
    const alreadyAdded = c.alreadyAdded || Boolean(pinnedAgent);
    const isBusy = busyKey === key;
    const displayName = formatCandidateDisplayName(c);
    const mentionAlias = sanitizeQuickCollabAlias(aliasDraft[key])
      ?? (pinnedAgent ? formatAgentDisplayAlias(pinnedAgent, t('quick_collab_approval.kind_sub')) : displayName);
    return (
      <div
        key={key}
        class={`quick-collab-candidate-row${nested ? ' is-nested' : ''}`}
        data-testid={`quick-collab-candidate-${c.serverId}-${c.sessionKey}`}
      >
        <span
          class={`quick-collab-dot${c.online ? ' is-online' : ''}`}
          title={c.online ? t('quick_collab.online') : t('quick_collab.offline')}
        />
        <div class="quick-collab-candidate-info">
          <div class="quick-collab-candidate-name">
            <span>{displayName}</span>
            <span class="quick-collab-kind-badge">
              {getEffectiveCandidateKind(c) === QUICK_COLLAB_TARGET_KINDS.SUB ? t('quick_collab.kind_sub') : t('quick_collab.kind_main')}
            </span>
            {!c.online && <span class="quick-collab-offline-tag">{t('quick_collab.offline')}</span>}
          </div>
          {c.agentType && <div class="quick-collab-candidate-sub">{c.agentType}</div>}
        </div>
        {!alreadyAdded && (
          <input
            type="text"
            class="quick-collab-alias-input"
            placeholder={displayName}
            aria-label={t('quick_collab.alias_placeholder')}
            value={aliasDraft[key] ?? ''}
            onInput={(e) => {
              const val = (e.target as HTMLInputElement).value;
              setAliasDraft((prev) => ({ ...prev, [key]: val }));
            }}
            disabled={isBusy}
          />
        )}
        <div class="quick-collab-candidate-actions">
          {onMention && (
            <button
              type="button"
              class="quick-collab-btn is-mention"
              disabled={isBusy}
              title={t('quick_collab.mention_title', { target: mentionAlias })}
              aria-label={t('quick_collab.mention_title', { target: mentionAlias })}
              data-testid={`quick-collab-mention-${c.serverId}-${c.sessionKey}`}
              onClick={() => {
                onMention({
                  targetServerId: c.serverId,
                  targetSessionKey: c.sessionKey,
                  effectiveAlias: mentionAlias,
                });
                onClose();
              }}
            >
              @
            </button>
          )}
          <button
            type="button"
            class={`quick-collab-btn${alreadyAdded ? ' is-added' : ' is-primary'}`}
            disabled={alreadyAdded || isBusy}
            data-testid={`quick-collab-add-${c.serverId}-${c.sessionKey}`}
            onClick={() => void handleAdd(c)}
          >
            {alreadyAdded ? t('quick_collab.added') : t('quick_collab.add')}
          </button>
        </div>
      </div>
    );
  };

  if (!open) return null;

  const modal = (
    <div
      class="quick-collab-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('quick_collab.modal_title')}
      data-testid="quick-collab-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="quick-collab-modal-card">
        <header class="quick-collab-modal-header">
          <div class="quick-collab-modal-title-wrap">
            <h2 class="quick-collab-modal-title">{t('quick_collab.modal_title')}</h2>
            {!showCouncilTab && <span class="quick-collab-modal-count">{visibleAgents.length}</span>}
          </div>
          <button
            type="button"
            class="quick-collab-close-btn"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            ✕
          </button>
        </header>

        {showCouncilTab && (
          <div
            class="quick-collab-top-tabs"
            role="tablist"
            aria-label={t('quick_collab.modal_title')}
            data-testid="quick-collab-top-tabs"
          >
            <button
              type="button"
              role="tab"
              aria-selected={topTab === 'quick_collab'}
              class={`quick-collab-top-tab${topTab === 'quick_collab' ? ' is-active' : ''}`}
              data-testid="quick-collab-top-tab-collab"
              onClick={() => setTopTab('quick_collab')}
            >
              <span>{t('quick_collab.tab_quick_collab')}</span>
              <span class="quick-collab-top-tab-count">{visibleAgents.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={topTab === 'council'}
              class={`quick-collab-top-tab${topTab === 'council' ? ' is-active' : ''}`}
              data-testid="quick-collab-top-tab-council"
              onClick={() => setTopTab('council')}
            >
              <span>{t('advisoryCouncil.modal.tabLabel')}</span>
              <span class="quick-collab-top-tab-count is-council">{councilCount}/{ADVISORY_COUNCIL_MAX_ADVISORS}</span>
            </button>
          </div>
        )}

        {(!showCouncilTab || topTab === 'quick_collab') && errorMsg && (
          <div class="quick-collab-error" role="alert">{errorMsg}</div>
        )}

        <div class="quick-collab-modal-body">
          {showCouncilTab && topTab === 'council' ? (
            <QuickCollabCouncilTab
              hostServerId={hostServerId}
              hostSessionKey={hostSessionKey}
              relayOrigin={relayOrigin}
              ws={ws}
              config={effectiveCouncilConfig}
              councilMembers={councilMembers}
              onConfigUpdated={handleCouncilConfigUpdated}
              onRefreshQuickCollab={onRefreshAgents}
              onMentionCouncil={onMentionCouncil}
              onMentionAdvisor={onMention}
              onJump={onJump}
              onEditIdentity={setCouncilIdentityTarget}
              onCloseModal={onClose}
            />
          ) : (
          <>
          {/* Pinned Members */}
          <section class="quick-collab-section">
            <div class="council-modal-section-header">
              <h3 class="quick-collab-section-title">{t('quick_collab.pinned_section')}</h3>
              {unlinkedSubDeptCount > 0 && (
                <button
                  type="button"
                  class="quick-collab-btn is-primary"
                  disabled={busyKey !== null}
                  data-testid="quick-collab-sync-depts-btn"
                  onClick={() => void handleSyncSubDepts()}
                >
                  {busyKey === 'sync-depts'
                    ? t('common.loading')
                    : t('quick_collab.sync_subordinate_depts', { count: unlinkedSubDeptCount })}
                </button>
              )}
            </div>
            {noticeMsg && !errorMsg && (
              <div class="advisory-council-feedback-ok" role="status" data-testid="quick-collab-sync-notice">{noticeMsg}</div>
            )}
            {loading && visibleAgents.length === 0 ? (
              <div class="quick-collab-empty">{t('common.loading')}</div>
            ) : visibleAgents.length === 0 ? (
              <div class="quick-collab-empty">{t('quick_collab.pinned_empty')}</div>
            ) : (
              <div class="quick-collab-pinned-list" data-testid="quick-collab-pinned-list">
                {visibleAgents.map((a) => {
                  const isEditing = editingId === a.id;
                  const isBusy = busyKey === a.id;
                  const displayAlias = formatAgentDisplayAlias(a, t('quick_collab_approval.kind_sub'));
                  const displayDefaultName = formatAgentDefaultDisplayName(a);
                  return (
                    <div key={a.id} class="quick-collab-pinned-row" data-testid={`quick-collab-pinned-${a.id}`}>
                      <span
                        class={`quick-collab-dot${a.online && !a.missing ? ' is-online' : ''}`}
                        title={a.missing ? t('quick_collab.target_missing') : (a.online ? t('quick_collab.online') : t('quick_collab.offline'))}
                      />
                      <div class="quick-collab-pinned-info">
                        {isEditing ? (
                          <div class="quick-collab-rename-row">
                            <input
                              type="text"
                              class="quick-collab-alias-input"
                              placeholder={displayDefaultName}
                              value={editingAlias}
                              data-testid={`quick-collab-rename-input-${a.id}`}
                              onInput={(e) => setEditingAlias((e.target as HTMLInputElement).value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleSaveRename(a);
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setEditingId(null);
                                }
                              }}
                              autoFocus
                            />
                            <button
                              type="button"
                              class="quick-collab-btn is-primary"
                              disabled={isBusy}
                              data-testid={`quick-collab-rename-save-${a.id}`}
                              onClick={() => void handleSaveRename(a)}
                            >
                              {t('common.save')}
                            </button>
                            <button
                              type="button"
                              class="quick-collab-btn"
                              disabled={isBusy}
                              onClick={() => setEditingId(null)}
                            >
                              {t('common.cancel')}
                            </button>
                          </div>
                        ) : (
                          <>
                            <button
                              type="button"
                              class="quick-collab-pinned-jump"
                              title={t('quick_collab.jump_title', { target: displayAlias })}
                              onClick={() => {
                                onJump?.({ serverId: a.targetServerId, sessionName: a.targetSessionKey, serverName: a.serverName, requireOnline: true });
                                onClose();
                              }}
                            >
                              <span class="quick-collab-pinned-alias">@{displayAlias}</span>
                              {a.isSubordinateOrgUnit && (
                                <span
                                  class="quick-collab-dept-badge"
                                  title={a.orgUnitName ?? undefined}
                                  data-testid={`quick-collab-dept-badge-${a.id}`}
                                >
                                  {t('quick_collab.subordinate_dept_badge')}
                                </span>
                              )}
                              {a.missing && <span class="quick-collab-missing-tag">{t('quick_collab.target_missing')}</span>}
                            </button>
                            <div class="quick-collab-pinned-sub">{formatAgentSubtitle(a, t('quick_collab_approval.kind_sub'))}</div>
                          </>
                        )}
                      </div>
                      {!isEditing && (
                        <div class="quick-collab-pinned-actions">
                          {onMention && (
                            <button
                              type="button"
                              class="quick-collab-btn is-mention"
                              disabled={a.missing || isBusy}
                              title={t('quick_collab.mention_title', { target: displayAlias })}
                              aria-label={t('quick_collab.mention_title', { target: displayAlias })}
                              data-testid={`quick-collab-mention-pinned-${a.id}`}
                              onClick={() => {
                                onMention({
                                  targetServerId: a.targetServerId,
                                  targetSessionKey: a.targetSessionKey,
                                  effectiveAlias: displayAlias,
                                });
                                onClose();
                              }}
                            >
                              @
                            </button>
                          )}
                          <button
                            type="button"
                            class="quick-collab-btn"
                            disabled={a.missing || isBusy}
                            title={t('quick_collab.identity_title', { target: displayAlias })}
                            data-testid={`quick-collab-identity-btn-${a.id}`}
                            onClick={() => setIdentityAgent(a)}
                          >
                            {t('quick_collab.identity')}
                          </button>
                          <button
                            type="button"
                            class="quick-collab-btn"
                            disabled={isBusy}
                            data-testid={`quick-collab-rename-btn-${a.id}`}
                            onClick={() => {
                              setEditingId(a.id);
                              setEditingAlias(a.customAlias ?? '');
                            }}
                          >
                            {t('quick_collab.rename')}
                          </button>
                          <button
                            type="button"
                            class="quick-collab-btn is-danger"
                            disabled={isBusy}
                            data-testid={`quick-collab-remove-btn-${a.id}`}
                            onClick={() => void handleRemove(a)}
                          >
                            {t('quick_collab.remove')}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Add Agents */}
          <AgentSessionCandidateBrowser
            candidates={visibleCandidates}
            loading={candLoading}
            tab={tab}
            onTabChange={(nextTab) => {
              tabTouchedRef.current = true;
              setTab(nextTab);
            }}
            showSubSessions={showSubSessions}
            onShowSubSessionsChange={setShowSubSessions}
            search={search}
            onSearchChange={setSearch}
            testIdPrefix="quick-collab"
            sectionTitle={t('quick_collab.add_section')}
            showCurrentSubsTab
            resetKey={scopeKey}
            renderRow={renderCandidateRow}
          />
          </>
          )}
        </div>
      </div>
      {councilIdentityTarget && (
        <div
          class="quick-collab-modal-backdrop quick-collab-identity-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('quick_collab.identity_modal_title', { target: councilIdentityTarget.displayAlias })}
          data-testid="council-identity-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setCouncilIdentityTarget(null);
          }}
        >
          <div class="quick-collab-modal-card quick-collab-identity-card">
            <header class="quick-collab-modal-header">
              <div class="quick-collab-modal-title-wrap quick-collab-identity-title-wrap">
                <h2 class="quick-collab-modal-title">
                  {t('quick_collab.identity_modal_title', { target: councilIdentityTarget.displayAlias })}
                </h2>
                <div class="quick-collab-identity-sub">{councilIdentityTarget.subtitle}</div>
              </div>
              <button
                type="button"
                class="quick-collab-close-btn"
                aria-label={t('common.close')}
                data-testid="council-identity-close-btn"
                onClick={() => setCouncilIdentityTarget(null)}
              >
                ✕
              </button>
            </header>
            <div class="quick-collab-modal-body">
              <SessionIdentityTabs
                serverId={hostServerId}
                sessionName={councilIdentityTarget.sessionName}
                ws={ws ?? null}
                accountUserId={accountUserId}
                scopes={QUICK_COLLAB_IDENTITY_SCOPES}
              />
            </div>
          </div>
        </div>
      )}
      {identityAgent && (() => {
        const identityDisplayAlias = formatAgentDisplayAlias(identityAgent, t('quick_collab_approval.kind_sub'));
        return (
        <div
          class="quick-collab-modal-backdrop quick-collab-identity-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('quick_collab.identity_modal_title', { target: identityDisplayAlias })}
          data-testid="quick-collab-identity-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIdentityAgent(null);
          }}
        >
          <div class="quick-collab-modal-card quick-collab-identity-card">
            <header class="quick-collab-modal-header">
              <div class="quick-collab-modal-title-wrap quick-collab-identity-title-wrap">
                <h2 class="quick-collab-modal-title">
                  {t('quick_collab.identity_modal_title', { target: identityDisplayAlias })}
                </h2>
                <div class="quick-collab-identity-sub">{formatAgentSubtitle(identityAgent, t('quick_collab_approval.kind_sub'))}</div>
              </div>
              <button
                type="button"
                class="quick-collab-close-btn"
                aria-label={t('common.close')}
                data-testid="quick-collab-identity-close-btn"
                onClick={() => setIdentityAgent(null)}
              >
                ✕
              </button>
            </header>
            <div class="quick-collab-modal-body">
              <SessionIdentityTabs
                serverId={identityAgent.targetServerId}
                sessionName={identityAgent.targetSessionKey}
                projectKey={identityAgent.projectName ?? undefined}
                ws={identityAgent.targetServerId === hostServerId ? (ws ?? null) : null}
                accountUserId={accountUserId}
                scopes={QUICK_COLLAB_IDENTITY_SCOPES}
              />
            </div>
          </div>
        </div>
        );
      })()}
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
