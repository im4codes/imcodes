/**
 * Reusable agent/session candidate browser & single-select modal.
 * Shares the exact Quick-Collab "选择智能体" visual design, dark/light themes,
 * legacy-worker filtering, opt-in sub-sessions toggle, tabs, search, and
 * expandable parent -> sub grouping across Quick-Collab and Work Plans.
 */
import type { ComponentChildren } from 'preact';
import { createPortal } from 'preact/compat';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  QUICK_COLLAB_TARGET_KINDS,
  isQuickCollabSubSessionKey,
  type QuickCollabCandidateSession,
  type QuickCollabCandidatesResponse,
} from '@shared/quick-collab-agents.js';
import { listQuickCollabCandidates } from '../api/quick-collab.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';
import {
  buildCandidateOnlineMap,
  candidateMatches,
  formatCandidateDisplayName,
  formatMainDisplayLabel,
  formatWorkPlanTargetReadable,
  getEffectiveCandidateKind,
  groupCandidateSessions,
  mergeApiAndFallbackCandidates,
  normalizeCandidatesResponse,
} from '../util/agent-session-picker.js';

export type AgentSessionPickerTab = 'currentSubs' | 'sameServer' | 'remoteServers';

export interface AgentSessionCandidateBrowserProps {
  candidates: QuickCollabCandidatesResponse;
  loading?: boolean;
  tab: AgentSessionPickerTab;
  onTabChange: (tab: AgentSessionPickerTab) => void;
  showSubSessions: boolean;
  onShowSubSessionsChange: (show: boolean) => void;
  search: string;
  onSearchChange: (value: string) => void;
  testIdPrefix?: string;
  sectionTitle?: string;
  showCurrentSubsTab?: boolean;
  gateCurrentSubsByToggle?: boolean;
  resetKey?: string | number;
  renderRow: (candidate: QuickCollabCandidateSession, nested: boolean) => ComponentChildren;
}

export function AgentSessionCandidateBrowser({
  candidates,
  loading = false,
  tab,
  onTabChange,
  showSubSessions,
  onShowSubSessionsChange,
  search,
  onSearchChange,
  testIdPrefix = 'quick-collab',
  sectionTitle,
  showCurrentSubsTab = true,
  gateCurrentSubsByToggle = false,
  resetKey,
  renderRow,
}: AgentSessionCandidateBrowserProps) {
  const { t } = useTranslation();
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({});
  const [currentSubsExpanded, setCurrentSubsExpanded] = useState(false);

  useEffect(() => {
    setExpandedParents({});
    setCurrentSubsExpanded(false);
  }, [resetKey]);
  const needle = search.trim().toLowerCase();
  const subFallbackLabel = t('quick_collab.kind_sub');

  const normalizedCandidates = useMemo(
    () => normalizeCandidatesResponse(candidates),
    [candidates],
  );

  const filteredCurrentSubs = useMemo(
    () => normalizedCandidates.currentSubs
      .filter((c) => candidateMatches(c, needle))
      .sort((a, b) => Number(b.online) - Number(a.online) || formatCandidateDisplayName(a, subFallbackLabel).localeCompare(formatCandidateDisplayName(b, subFallbackLabel))),
    [normalizedCandidates.currentSubs, needle, subFallbackLabel],
  );

  const sameServerMainCount = useMemo(
    () => normalizedCandidates.sameServer.filter((c) => getEffectiveCandidateKind(c) === QUICK_COLLAB_TARGET_KINDS.MAIN).length,
    [normalizedCandidates.sameServer],
  );

  const sameServerGrouped = useMemo(
    () => groupCandidateSessions(normalizedCandidates.sameServer, { needle, includeSubs: showSubSessions }),
    [normalizedCandidates.sameServer, needle, showSubSessions],
  );

  const normalizedRemoteServerCount = useMemo(
    () => (showSubSessions
      ? normalizedCandidates.remoteServers.length
      : normalizedCandidates.remoteServers.filter((srv) =>
          srv.sessions.some((s) => getEffectiveCandidateKind(s) === QUICK_COLLAB_TARGET_KINDS.MAIN),
        ).length),
    [normalizedCandidates.remoteServers, showSubSessions],
  );

  const filteredRemoteServers = useMemo(() => (
    normalizedCandidates.remoteServers
      .map((srv) => {
        const serverMatches = Boolean(needle && (
          srv.serverName.toLowerCase().includes(needle)
          || srv.serverId.toLowerCase().includes(needle)
        ));
        return {
          srv,
          serverMatches,
          grouped: groupCandidateSessions(srv.sessions, {
            needle,
            keepAllOnServerMatch: serverMatches,
            includeSubs: showSubSessions,
          }),
        };
      })
      .filter(({ grouped }) => grouped.mains.length > 0 || grouped.orphanSubs.length > 0)
      .sort((a, b) => Number(b.srv.online) - Number(a.srv.online) || a.srv.serverName.localeCompare(b.srv.serverName))
  ), [normalizedCandidates.remoteServers, needle, showSubSessions]);

  const effectiveShowCurrentSubsTab = showCurrentSubsTab && (!gateCurrentSubsByToggle || showSubSessions);
  const fallbackNonCurrentTab: AgentSessionPickerTab = (
    sameServerMainCount > 0 || normalizedRemoteServerCount === 0
      ? 'sameServer'
      : 'remoteServers'
  );
  const effectiveTab: AgentSessionPickerTab = (
    gateCurrentSubsByToggle && !showSubSessions && tab === 'currentSubs'
      ? fallbackNonCurrentTab
      : tab
  );

  const handleToggleSubSessions = (checked: boolean) => {
    onShowSubSessionsChange(checked);
    if (gateCurrentSubsByToggle && !checked && tab === 'currentSubs') {
      onTabChange(fallbackNonCurrentTab);
    }
  };

  const toggleExpanded = (key: string) => {
    setExpandedParents((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <section class="quick-collab-section">
      <div class="quick-collab-section-head">
        <h3 class="quick-collab-section-title">{sectionTitle ?? t('quick_collab.add_section')}</h3>
        <label class="quick-collab-sub-toggle">
          <input
            type="checkbox"
            data-testid={`${testIdPrefix}-show-subs-toggle`}
            checked={showSubSessions}
            onChange={(e) => handleToggleSubSessions((e.target as HTMLInputElement).checked)}
          />
          <span>{t('quick_collab.show_sub_sessions')}</span>
        </label>
      </div>
      <div class="quick-collab-tabs" role="tablist">
        {effectiveShowCurrentSubsTab && (
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === 'currentSubs'}
            data-testid={`${testIdPrefix}-tab-currentSubs`}
            class={`quick-collab-tab${effectiveTab === 'currentSubs' ? ' is-active' : ''}`}
            onClick={() => onTabChange('currentSubs')}
          >
            {t('quick_collab.tab_current_subs')} ({normalizedCandidates.currentSubs.length})
          </button>
        )}
        <button
          type="button"
          role="tab"
          aria-selected={effectiveTab === 'sameServer'}
          data-testid={`${testIdPrefix}-tab-sameServer`}
          class={`quick-collab-tab${effectiveTab === 'sameServer' ? ' is-active' : ''}`}
          onClick={() => onTabChange('sameServer')}
        >
          {t('quick_collab.tab_same_server')} ({sameServerMainCount})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={effectiveTab === 'remoteServers'}
          data-testid={`${testIdPrefix}-tab-remoteServers`}
          class={`quick-collab-tab${effectiveTab === 'remoteServers' ? ' is-active' : ''}`}
          onClick={() => onTabChange('remoteServers')}
        >
          {t('quick_collab.tab_remote_servers')} ({normalizedRemoteServerCount})
        </button>
      </div>
      <input
        type="search"
        class="quick-collab-search-input"
        placeholder={t('quick_collab.search_placeholder')}
        data-testid={`${testIdPrefix}-search-input`}
        value={search}
        onInput={(e) => onSearchChange((e.target as HTMLInputElement).value)}
      />
      <div class="quick-collab-candidate-list">
        {loading ? (
          <div class="quick-collab-empty">{t('common.loading')}</div>
        ) : effectiveTab === 'currentSubs' ? (
          filteredCurrentSubs.length === 0 ? (
            <div class="quick-collab-empty">{t('quick_collab.candidates_empty')}</div>
          ) : (() => {
            const expanded = currentSubsExpanded || needle.length > 0;
            return (
              <div class="quick-collab-parent-group" data-testid={`${testIdPrefix}-current-subs-group`}>
                <button
                  type="button"
                  class="quick-collab-expand-btn is-current-subs"
                  aria-expanded={expanded}
                  data-testid={`${testIdPrefix}-current-subs-toggle`}
                  onClick={() => setCurrentSubsExpanded((prev) => !prev)}
                >
                  {expanded ? '▾' : '▸'} {t('quick_collab.sub_sessions_count', { count: filteredCurrentSubs.length })}
                </button>
                {expanded && filteredCurrentSubs.map((c) => renderRow(c, false))}
              </div>
            );
          })()
        ) : effectiveTab === 'sameServer' ? (
          sameServerGrouped.mains.length === 0 && sameServerGrouped.orphanSubs.length === 0 ? (
            <div class="quick-collab-empty">{t('quick_collab.candidates_empty')}</div>
          ) : (
            <>
              {sameServerGrouped.mains.map((m) => {
                const pKey = `${m.serverId}\0${m.sessionKey}`;
                const subs = sameServerGrouped.subsByParent.get(pKey) ?? [];
                const expanded = Boolean(expandedParents[pKey] || sameServerGrouped.autoExpandedParents.has(pKey));
                return (
                  <div key={pKey} class="quick-collab-parent-group">
                    {renderRow(m, false)}
                    {subs.length > 0 && (
                      <button
                        type="button"
                        class="quick-collab-expand-btn"
                        data-testid={`${testIdPrefix}-expand-${m.serverId}-${m.sessionKey}`}
                        onClick={() => toggleExpanded(pKey)}
                      >
                        {expanded ? '▾' : '▸'} {t('quick_collab.sub_sessions_count', { count: subs.length })}
                      </button>
                    )}
                    {expanded && subs.map((s) => renderRow(s, true))}
                  </div>
                );
              })}
              {sameServerGrouped.orphanSubs.length > 0 && (() => {
                const orphanKey = '__orphans_same__';
                const expanded = Boolean(expandedParents[orphanKey] || sameServerGrouped.autoExpandOrphans);
                return (
                  <div key={orphanKey} class="quick-collab-parent-group" data-testid={`${testIdPrefix}-orphan-group-same`}>
                    <button
                      type="button"
                      class="quick-collab-expand-btn is-orphan"
                      data-testid={`${testIdPrefix}-orphan-toggle-same`}
                      onClick={() => toggleExpanded(orphanKey)}
                    >
                      {expanded ? '▾' : '▸'} {t('quick_collab.other_sub_sessions_count', { count: sameServerGrouped.orphanSubs.length })}
                    </button>
                    {expanded && sameServerGrouped.orphanSubs.map((s) => renderRow(s, true))}
                  </div>
                );
              })()}
            </>
          )
        ) : (
          filteredRemoteServers.length === 0 ? (
            <div class="quick-collab-empty">{t('quick_collab.candidates_empty')}</div>
          ) : (
            filteredRemoteServers.map(({ srv, grouped }) => (
              <div key={srv.serverId} class="quick-collab-server-group">
                <div class="quick-collab-server-header">
                  <span class={`quick-collab-dot${srv.online ? ' is-online' : ''}`} />
                  <span>{srv.serverName}</span>
                  {!srv.online && <span class="quick-collab-offline-tag">{t('quick_collab.offline')}</span>}
                </div>
                {grouped.mains.map((m) => {
                  const pKey = `${m.serverId}\0${m.sessionKey}`;
                  const subs = grouped.subsByParent.get(pKey) ?? [];
                  const expanded = Boolean(expandedParents[pKey] || grouped.autoExpandedParents.has(pKey));
                  return (
                    <div key={pKey} class="quick-collab-parent-group">
                      {renderRow(m, false)}
                      {subs.length > 0 && (
                        <button
                          type="button"
                          class="quick-collab-expand-btn"
                          data-testid={`${testIdPrefix}-expand-${m.serverId}-${m.sessionKey}`}
                          onClick={() => toggleExpanded(pKey)}
                        >
                          {expanded ? '▾' : '▸'} {t('quick_collab.sub_sessions_count', { count: subs.length })}
                        </button>
                      )}
                      {expanded && subs.map((s) => renderRow(s, true))}
                    </div>
                  );
                })}
                {grouped.orphanSubs.length > 0 && (() => {
                  const orphanKey = `__orphans_remote_${srv.serverId}`;
                  const expanded = Boolean(expandedParents[orphanKey] || grouped.autoExpandOrphans);
                  return (
                    <div key={orphanKey} class="quick-collab-parent-group" data-testid={`${testIdPrefix}-orphan-group-${srv.serverId}`}>
                      <button
                        type="button"
                        class="quick-collab-expand-btn is-orphan"
                        data-testid={`${testIdPrefix}-orphan-toggle-${srv.serverId}`}
                        onClick={() => toggleExpanded(orphanKey)}
                      >
                        {expanded ? '▾' : '▸'} {t('quick_collab.other_sub_sessions_count', { count: grouped.orphanSubs.length })}
                      </button>
                      {expanded && grouped.orphanSubs.map((s) => renderRow(s, true))}
                    </div>
                  );
                })()}
              </div>
            ))
          )
        )}
      </div>
    </section>
  );
}

export interface AgentSessionPickerModalProps {
  open: boolean;
  title?: string;
  hostServerId?: string | null;
  hostSessionKey?: string | null;
  availableSessions?: WorkPlanSessionOption[];
  selectedTarget?: { serverId: string; sessionName: string } | null;
  accountUserId?: string | null;
  relayOrigin?: string | null;
  allowClear?: boolean;
  testIdPrefix?: string;
  onSelect: (session: WorkPlanSessionOption | null) => void;
  onClose: () => void;
}

export function pickMainFirstAgentSessionTab(data: QuickCollabCandidatesResponse): AgentSessionPickerTab {
  const normalized = normalizeCandidatesResponse(data);
  if (normalized.sameServer.some((c) => getEffectiveCandidateKind(c) === QUICK_COLLAB_TARGET_KINDS.MAIN)) {
    return 'sameServer';
  }
  if (normalized.remoteServers.some((srv) =>
    srv.sessions.some((s) => getEffectiveCandidateKind(s) === QUICK_COLLAB_TARGET_KINDS.MAIN),
  )) {
    return 'remoteServers';
  }
  if (normalized.currentSubs.length > 0) return 'currentSubs';
  if (normalized.sameServer.length > 0) return 'sameServer';
  if (normalized.remoteServers.length > 0) return 'remoteServers';
  return 'sameServer';
}

function pickInitialTab(data: QuickCollabCandidatesResponse, showCurrentSubs: boolean): AgentSessionPickerTab {
  if (showCurrentSubs && data.currentSubs.length > 0) return 'currentSubs';
  if (data.sameServer.some((c) => getEffectiveCandidateKind(c) === QUICK_COLLAB_TARGET_KINDS.MAIN)) return 'sameServer';
  if (data.remoteServers.length > 0) return 'remoteServers';
  return data.sameServer.length > 0 ? 'sameServer' : 'remoteServers';
}

export const AGENT_SESSION_PICKER_MODAL_ATTR = 'data-agent-session-picker-modal';

export function hasOpenAgentSessionPicker(): boolean {
  return typeof document !== 'undefined'
    && Boolean(document.querySelector(`[${AGENT_SESSION_PICKER_MODAL_ATTR}="true"]`));
}

export function AgentSessionPickerModal({
  open,
  title,
  hostServerId = null,
  hostSessionKey = null,
  availableSessions = [],
  selectedTarget = null,
  accountUserId,
  relayOrigin = null,
  allowClear = true,
  testIdPrefix = 'agent-picker',
  onSelect,
  onClose,
}: AgentSessionPickerModalProps) {
  const { t } = useTranslation();
  const cleanHostServer = hostServerId?.trim() || '';
  const cleanHostSession = hostSessionKey?.trim() || '';
  const hasHostContext = Boolean(cleanHostServer && cleanHostSession);
  const scopeKey = hasHostContext
    ? `${cleanHostServer}\0${cleanHostSession}\0${relayOrigin ?? ''}\0${accountUserId ?? ''}`
    : '';
  const subFallbackLabel = t('quick_collab.kind_sub');

  const fallbackByKey = useMemo(() => {
    const map = new Map<string, WorkPlanSessionOption>();
    for (const opt of availableSessions) {
      if (opt?.serverId && opt?.sessionName) {
        map.set(`${opt.serverId}\0${opt.sessionName}`, opt);
      }
    }
    return map;
  }, [availableSessions]);

  const [apiCandidatesState, setApiCandidatesState] = useState<{
    scopeKey: string;
    data: QuickCollabCandidatesResponse | null;
  }>({ scopeKey: '', data: null });
  const activeApiData = apiCandidatesState.scopeKey === scopeKey ? apiCandidatesState.data : null;

  const candidates = useMemo(
    () => mergeApiAndFallbackCandidates(activeApiData, availableSessions, cleanHostServer, cleanHostSession),
    [activeApiData, availableSessions, cleanHostServer, cleanHostSession],
  );

  const onlineStateByKey = useMemo(
    () => buildCandidateOnlineMap(activeApiData, availableSessions),
    [activeApiData, availableSessions],
  );

  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<AgentSessionPickerTab>(() => pickInitialTab(candidates, false));
  const [showSubSessions, setShowSubSessions] = useState(false);
  const [search, setSearch] = useState('');
  const seqRef = useRef(0);
  const tabTouchedRef = useRef(false);
  const fallbackOptionsRef = useRef(availableSessions);
  fallbackOptionsRef.current = availableSessions;

  const loadCandidates = useCallback(async () => {
    if (!hasHostContext) {
      setLoading(false);
      return;
    }
    const seq = ++seqRef.current;
    const hasFallback = fallbackOptionsRef.current.length > 0;
    if (!hasFallback) setLoading(true);
    try {
      const apiData = await listQuickCollabCandidates(cleanHostServer, cleanHostSession, {
        relayOrigin,
        ...(accountUserId !== undefined ? { accountUserId } : {}),
      });
      if (seqRef.current !== seq) return;
      const normalized = normalizeCandidatesResponse(apiData);
      setApiCandidatesState({ scopeKey, data: normalized });
      if (!tabTouchedRef.current) {
        const merged = mergeApiAndFallbackCandidates(normalized, fallbackOptionsRef.current, cleanHostServer, cleanHostSession);
        setTab(pickInitialTab(merged, false));
      }
    } catch {
      if (seqRef.current !== seq) return;
      setApiCandidatesState({ scopeKey, data: null });
    } finally {
      if (seqRef.current === seq) setLoading(false);
    }
  }, [hasHostContext, scopeKey, cleanHostServer, cleanHostSession, relayOrigin, accountUserId]);

  useEffect(() => {
    if (!open) return;
    tabTouchedRef.current = false;
    setShowSubSessions(false);
    setSearch('');
    const initialMerged = mergeApiAndFallbackCandidates(null, fallbackOptionsRef.current, cleanHostServer, cleanHostSession);
    setTab(pickInitialTab(initialMerged, false));
    void loadCandidates();
  }, [open, cleanHostServer, cleanHostSession, loadCandidates]);

  useEffect(() => {
    if (!open || tabTouchedRef.current) return;
    const hasSameMain = candidates.sameServer.some(
      (c) => getEffectiveCandidateKind(c) === QUICK_COLLAB_TARGET_KINDS.MAIN,
    );
    const hasRemoteMain = candidates.remoteServers.some((srv) =>
      srv.sessions.some((s) => getEffectiveCandidateKind(s) === QUICK_COLLAB_TARGET_KINDS.MAIN),
    );
    if (tab === 'remoteServers' && !hasRemoteMain && hasSameMain) {
      setTab('sameServer');
    } else if (tab === 'sameServer' && !hasSameMain && hasRemoteMain) {
      setTab('remoteServers');
    }
  }, [open, tab, candidates]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open) return null;

  const resolveOnlineState = (c: QuickCollabCandidateSession): boolean | null => {
    const key = `${c.serverId}\0${c.sessionKey}`;
    return onlineStateByKey.has(key) ? (onlineStateByKey.get(key) ?? null) : (activeApiData ? Boolean(c.online) : null);
  };

  const handleChoose = (c: QuickCollabCandidateSession) => {
    const key = `${c.serverId}\0${c.sessionKey}`;
    const fb = fallbackByKey.get(key);
    const isSub = isQuickCollabSubSessionKey(c.sessionKey);
    const sessionLabel = isSub
      ? (c.subLabel && !isQuickCollabSubSessionKey(c.subLabel)
          ? c.subLabel.trim()
          : (c.sessionLabel && !isQuickCollabSubSessionKey(c.sessionLabel) && !c.sessionLabel.includes('deck_sub_')
              ? c.sessionLabel.trim()
              : (fb?.sessionLabel && !isQuickCollabSubSessionKey(fb.sessionLabel) && !fb.sessionLabel.includes('deck_sub_')
                  ? fb.sessionLabel.trim()
                  : null)))
      : formatMainDisplayLabel(c.sessionKey, c.sessionLabel ?? fb?.sessionLabel, c.projectName ?? fb?.projectName);
    onSelect({
      serverId: c.serverId,
      serverName: c.serverName || fb?.serverName || c.serverId,
      sessionName: c.sessionKey,
      sessionLabel: sessionLabel || null,
      projectName: c.projectName ?? fb?.projectName ?? null,
      projectDir: fb?.projectDir ?? null,
      online: resolveOnlineState(c),
    });
    onClose();
  };

  const renderSelectRow = (c: QuickCollabCandidateSession, nested: boolean) => {
    const key = `${c.serverId}\0${c.sessionKey}`;
    const isSelected = Boolean(
      selectedTarget
      && selectedTarget.serverId === c.serverId
      && selectedTarget.sessionName === c.sessionKey,
    );
    const displayName = formatCandidateDisplayName(c, subFallbackLabel);
    const isSub = getEffectiveCandidateKind(c) === QUICK_COLLAB_TARGET_KINDS.SUB;
    const onlineState = resolveOnlineState(c);
    const dotClass = onlineState === true
      ? 'quick-collab-dot is-online'
      : onlineState === false
        ? 'quick-collab-dot'
        : 'quick-collab-dot is-unknown';
    const dotTitle = onlineState === true
      ? t('quick_collab.online')
      : onlineState === false
        ? t('quick_collab.offline')
        : t('workPlans.targetStatusUnknown');
    return (
      <button
        key={key}
        type="button"
        class={`quick-collab-candidate-row agent-session-picker-row${nested ? ' is-nested' : ''}${isSelected ? ' is-selected' : ''}`}
        data-testid={`${testIdPrefix}-option-${c.serverId}-${c.sessionKey}`}
        onClick={() => handleChoose(c)}
      >
        <span class={dotClass} title={dotTitle} />
        <div class="quick-collab-candidate-info">
          <div class="quick-collab-candidate-name">
            <span>{displayName}</span>
            <span class="quick-collab-kind-badge">
              {isSub ? subFallbackLabel : t('quick_collab.kind_main')}
            </span>
            {onlineState === false && <span class="quick-collab-offline-tag">{t('quick_collab.offline')}</span>}
          </div>
          {c.agentType && <div class="quick-collab-candidate-sub">{c.agentType}</div>}
        </div>
        {isSelected && (
          <span class="quick-collab-kind-badge is-selected-check">{t('workPlans.selectedBadge')}</span>
        )}
      </button>
    );
  };

  const modal = (
    <div
      class="quick-collab-modal-backdrop agent-session-picker-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title ?? t('workPlans.pickAgentTitle')}
      data-agent-session-picker-modal="true"
      data-testid={`${testIdPrefix}-modal`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="quick-collab-modal-card">
        <header class="quick-collab-modal-header">
          <div class="quick-collab-modal-title-wrap">
            <h2 class="quick-collab-modal-title">{title ?? t('workPlans.pickAgentTitle')}</h2>
          </div>
          {allowClear && selectedTarget && (
            <button
              type="button"
              class="quick-collab-btn"
              data-testid={`${testIdPrefix}-clear`}
              onClick={() => {
                onSelect(null);
                onClose();
              }}
            >
              {t('workPlans.pickAgentClear')}
            </button>
          )}
          <button
            type="button"
            class="quick-collab-close-btn"
            aria-label={t('common.close')}
            data-testid={`${testIdPrefix}-close`}
            onClick={onClose}
          >
            ✕
          </button>
        </header>
        <div class="quick-collab-modal-body">
          <AgentSessionCandidateBrowser
            candidates={candidates}
            loading={loading}
            tab={tab}
            onTabChange={(nextTab) => {
              tabTouchedRef.current = true;
              setTab(nextTab);
            }}
            showSubSessions={showSubSessions}
            onShowSubSessionsChange={setShowSubSessions}
            search={search}
            onSearchChange={setSearch}
            testIdPrefix={testIdPrefix}
            sectionTitle={t('workPlans.pickAgentSection')}
            showCurrentSubsTab={hasHostContext}
            gateCurrentSubsByToggle
            resetKey={scopeKey}
            renderRow={renderSelectRow}
          />
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}

export interface AgentSessionPickerTriggerProps {
  selected: WorkPlanSessionOption | null;
  placeholder: string;
  displayLabelOverride?: string | null;
  disabled?: boolean;
  allowClear?: boolean;
  testId?: string;
  clearTestId?: string;
  onOpen: () => void;
  onClear?: () => void;
}

export function AgentSessionPickerTrigger({
  selected,
  placeholder,
  displayLabelOverride,
  disabled = false,
  allowClear = true,
  testId,
  clearTestId,
  onOpen,
  onClear,
}: AgentSessionPickerTriggerProps) {
  const { t } = useTranslation();
  const label = selected
    ? (displayLabelOverride?.trim() || formatWorkPlanTargetReadable(selected, t('quick_collab.kind_sub')))
    : placeholder;
  const dotClass = selected
    ? (selected.online === true
        ? 'quick-collab-dot is-online'
        : selected.online === false
          ? 'quick-collab-dot'
          : 'quick-collab-dot is-unknown')
    : '';
  const dotTitle = selected
    ? (selected.online === true
        ? t('quick_collab.online')
        : selected.online === false
          ? t('quick_collab.offline')
          : t('workPlans.targetStatusUnknown'))
    : undefined;
  return (
    <div class="agent-session-picker-trigger-wrap">
      <button
        type="button"
        class={`agent-session-picker-trigger${selected ? ' has-value' : ''}`}
        data-testid={testId}
        disabled={disabled}
        onClick={onOpen}
      >
        {selected && <span class={dotClass} title={dotTitle} />}
        <span class="agent-session-picker-trigger-text">{label}</span>
        <span class="agent-session-picker-trigger-caret" aria-hidden="true">▾</span>
      </button>
      {allowClear && selected && onClear && (
        <button
          type="button"
          class="agent-session-picker-clear"
          data-testid={clearTestId}
          disabled={disabled}
          aria-label={t('workPlans.pickAgentClear')}
          title={t('workPlans.pickAgentClear')}
          onClick={onClear}
        >
          ✕
        </button>
      )}
    </div>
  );
}
