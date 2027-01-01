/**
 * SessionTree — flat list rendering of main sessions and sub-sessions.
 *
 * Main sessions render at indent 0. Sub-sessions render at indent 1
 * (paddingLeft). Each node shows: agent type badge, label/name, and a state
 * indicator dot (running = green, idle = dim, stopped = red).
 *
 * Transport sessions (runtimeType === 'transport') show a cloud icon instead
 * of the default terminal icon.
 *
 * Task 2.4: Unread badge shown next to session name when count > 0.
 * Task 2.5: Idle flash applied for new realtime session.idle events.
 * Task 2.6: Main click → onSelectSession; sub-session click → onSelectSubSession.
 */

import { useEffect, useMemo, useState } from 'preact/hooks';
import { memo } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import type { SessionInfo } from '../types.js';
import { isTransportRuntime } from '../runtime-type.js';
import type { SubSession } from '../hooks/useSubSessions.js';
import { isExecutionCloneSubSession } from '../hooks/useSubSessions.js';
import { formatLabel } from '../format-label.js';
import { getAgentBadgeConfig } from '../agent-display.js';
import { IdleFlashLayer } from './IdleFlashLayer.js';
import { useIdleFlashPlayback } from '../hooks/useIdleFlashPlayback.js';
import type { SharedStateSummary } from '../tab-sharing-ui.js';
import { SharedStateIndicator } from './SharedStateIndicator.js';
import { useVerticalResize } from '../hooks/useVerticalResize.js';
import { isWorkingSessionState } from '@shared/session-activity-types.js';
import { onExecutionCloneGroupReveal } from '../execution-clone-ui.js';
import { resizeHandleHoverEvents } from './window-resize.js';
import { ProAiSummaryBadge, ProPrestigeButton } from './ProBadge.js';
import { openNativeProPaywall, openNativeProSettings } from '../pro-extension.js';
import { useOrgUnitsSnapshot } from '../stores/org-units-store.js';
import { openOpcHub, openOrgUnitsManager } from '../stores/org-units-modal-store.js';
import { useOpcHubTransientState } from '../stores/opc-hub-store.js';
import { OrgSidebarTreeView } from './OrgSidebarTreeView.js';

interface Props {
  serverId?: string | null;
  sessions: SessionInfo[];
  subSessions: SubSession[];
  /** Direct/orphan/nested shared sub-sessions with no navigable main parent in `sessions`. */
  directSharedSubSessions?: SubSession[];
  activeSession: string | null;
  /** Map<sessionName, unreadCount> — supplied by useUnreadCounts */
  unreadCounts: Map<string, number>;
  /** Per-session idle flash replay token. */
  idleFlashTokens?: Map<string, number>;
  sharedSubSessionStates?: ReadonlyMap<string, SharedStateSummary>;
  /** Set of sub-session labels participating in active P2P discussions. */
  p2pSessionLabels?: Set<string>;
  /** Compact 1-line summary previews keyed by sessionName. */
  sessionSummaries?: ReadonlyMap<string, { text: string; isAi?: boolean }>;
  /** Whether Pro features are unlocked for workspace badge state. */
  proUnlocked?: boolean;
  /** Whether native Pro plugin is supported in this runtime. */
  nativeProSupported?: boolean;
  /** Handler when user clicks workspace Pro / Try Pro badge. */
  onOpenPro?: () => void;
  onSelectSession: (sessionName: string) => void;
  onSelectSubSession: (sub: SubSession) => void;
  /** Open new session dialog. */
  onNewSession?: () => void;
  /** Open new sub-session dialog. */
  onNewSubSession?: () => void;
  /** Optional override to open the org-units manager modal. */
  onOpenOrgManager?: () => void;
  /** Optional override to open the OPC 2.0 hub (e.g. closing mobile drawer after opening). */
  onOpenOpcHub?: () => void;
  /** Active account user ID for scoping org-units store. */
  accountUserId?: string | null;
  /** When set (together with onResizeHeight), the tree renders as a fixed-height,
   *  bottom-resizable popup — the same drag-to-resize as the sidebar pinned panels. */
  height?: number;
  /** Persist a new height after a resize drag completes. */
  onResizeHeight?: (height: number) => void;
}

// ── Helper: compute label for a main session ─────────────────────────────────
function getSessionLabel(s: SessionInfo): string {
  if (s.label) return formatLabel(s.label);
  return s.role === 'brain' ? s.project : `W${s.name.split('_w')[1] ?? '?'}`;
}

/** Collapse-state key for an execution-clone group under a given parent run. */
function cloneGroupKey(parentSession: string, parentRunId: string): string {
  return `clonegroup:${parentSession}:${parentRunId}`;
}

/**
 * Split a main session's children into ordinary sub-sessions (rendered flat)
 * and execution-clone groups keyed by `parentRunId` (rendered collapsed under a
 * per-run group section). Execution clones must NEVER appear as flat top-level
 * peers — they are always nested inside their run group.
 */
function splitChildren(children: SubSession[]): {
  normalSubs: SubSession[];
  cloneGroups: Array<{ parentRunId: string; clones: SubSession[] }>;
} {
  const normalSubs: SubSession[] = [];
  const groupsByRun = new Map<string, SubSession[]>();
  const order: string[] = [];
  for (const sub of children) {
    if (isExecutionCloneSubSession(sub)) {
      // `parentRunId` may be absent on a clone identified only by kind; bucket
      // those under a stable sentinel so they still group rather than going flat.
      const runId = sub.parentRunId || 'unknown';
      const existing = groupsByRun.get(runId);
      if (existing) existing.push(sub);
      else { groupsByRun.set(runId, [sub]); order.push(runId); }
    } else {
      normalSubs.push(sub);
    }
  }
  return {
    normalSubs,
    cloneGroups: order.map((parentRunId) => ({ parentRunId, clones: groupsByRun.get(parentRunId)! })),
  };
}

// ── State dot ────────────────────────────────────────────────────────────────
function StateDot({ state }: { state: string }) {
  let color: string;
  if (isWorkingSessionState(state)) color = 'var(--light-success, #4ade80)';
  else if (state === 'idle') color = 'var(--light-text-muted, #64748b)';
  else if (state === 'stopping') color = 'var(--light-warn, #f59e0b)';
  else if (state === 'stopped' || state === 'error') color = 'var(--light-danger, #ef4444)';
  else color = 'var(--light-text-muted, #64748b)';
  return (
    <span
      class="session-tree-state-dot"
      style={{ background: color }}
      title={state}
    />
  );
}

// ── Unread badge ──────────────────────────────────────────────────────────────
function UnreadBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span class="sidebar-unread-badge" aria-label={String(count)}>
      {count > 99 ? '99+' : count}
    </span>
  );
}

// ── Single session node (main or sub-session) ─────────────────────────────────
interface NodeProps {
  sessionKey: string;
  label: string;
  agentType: string;
  state: string;
  isActive: boolean;
  isTransport?: boolean;
  isSub?: boolean;
  unread: number;
  idleFlashToken: number;
  sharedState?: SharedStateSummary | null;
  inP2p?: boolean;
  summary?: { text: string; isAi?: boolean };
  onClick: () => void;
}

function SessionNode({
  sessionKey, label, agentType, state, isActive, isTransport, isSub, unread, idleFlashToken, sharedState, inP2p, summary, onClick,
}: NodeProps) {
  const { t } = useTranslation();
  const activeIdleFlashToken = useIdleFlashPlayback(idleFlashToken);
  const badge = getAgentBadgeConfig(agentType);
  const summaryText = summary?.text?.trim() ?? '';

  const classes = [
    'session-tree-node',
    isSub ? 'session-tree-node--sub' : 'session-tree-node--main',
    isActive ? 'session-tree-node--active' : '',
    summaryText ? 'session-tree-node--has-summary' : '',
  ].filter(Boolean).join(' ');

  return (
    <button type="button" class={classes} onClick={onClick} title={`${agentType} — ${state}`}>
      {activeIdleFlashToken ? <IdleFlashLayer key={`tree-idle-${activeIdleFlashToken}`} variant="fill" /> : null}
      {/* Icon: only for sub-sessions (main sessions use the tree toggle arrow) */}
      {isSub && (
        <span class="session-tree-icon" aria-hidden="true">
          {isTransport ? '☁' : '·'}
        </span>
      )}
      {!isSub && isTransport && (
        <span class="session-tree-icon" aria-hidden="true">☁</span>
      )}

      {/* Agent type badge */}
      {badge && (
        <span class="agent-badge" style={{ background: badge.color }}>
          {badge.label}
        </span>
      )}

      {/* Label */}
      <span class="session-tree-label">{label}</span>

      {/* P2P badge */}
      {inP2p && <span class="p2p-tag">{t('session.p2p_tag')}</span>}
      <SharedStateIndicator state={sharedState} iconOnly />

      {/* Spacer */}
      <span class="session-tree-spacer" />

      {/* Unread count badge */}
      <UnreadBadge count={unread} />

      {/* State dot */}
      <StateDot state={state} />

      {/* Optional compact 1-line summary */}
      {summaryText && (
        <span class="session-tree-summary" data-testid={`session-tree-summary-${sessionKey}`} title={summaryText}>
          {summary?.isAi && (
            <ProAiSummaryBadge
              size={10}
              iconClassName="session-tree-summary-ai-icon"
              testId={`session-tree-summary-ai-${sessionKey}`}
            />
          )}
          <span class="session-tree-summary-text">{summaryText}</span>
        </span>
      )}
    </button>
  );
}

// ── Collapse state persistence ────────────────────────────────────────────────
const LS_EXPANDED_KEY = 'rcc_tree_expanded';
const LS_GROUP_BY_ORG_KEY = 'imcodes_sidebar_group_by_org';
function loadGroupByOrg(serverId?: string | null): boolean {
  try {
    const key = serverId ? `${LS_GROUP_BY_ORG_KEY}:${serverId}` : LS_GROUP_BY_ORG_KEY;
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}
function saveGroupByOrg(serverId: string | null | undefined, enabled: boolean): void {
  try {
    const key = serverId ? `${LS_GROUP_BY_ORG_KEY}:${serverId}` : LS_GROUP_BY_ORG_KEY;
    localStorage.setItem(key, enabled ? '1' : '0');
  } catch { /* ignore */ }
}
function expandedStorageKey(serverId?: string | null): string {
  return serverId ? `${LS_EXPANDED_KEY}:${serverId}` : LS_EXPANDED_KEY;
}
function loadExpanded(serverId?: string | null): Set<string> {
  try {
    const raw = localStorage.getItem(expandedStorageKey(serverId));
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : new Set();
  } catch {
    return new Set();
  }
}
function saveExpanded(serverId: string | null | undefined, set: Set<string>) {
  try {
    localStorage.setItem(expandedStorageKey(serverId), JSON.stringify([...set]));
  } catch { /* ignore */ }
}

// ── Main component ────────────────────────────────────────────────────────────
function SessionTreeInner({
  serverId,
  sessions,
  subSessions,
  directSharedSubSessions,
  activeSession,
  unreadCounts,
  idleFlashTokens,
  sharedSubSessionStates,
  p2pSessionLabels,
  sessionSummaries,
  proUnlocked = false,
  nativeProSupported = false,
  onOpenPro,
  onSelectSession,
  onSelectSubSession,
  onNewSession,
  onNewSubSession,
  onOpenOrgManager,
  onOpenOpcHub,
  accountUserId,
  height,
  onResizeHeight,
}: Props) {
  const { t } = useTranslation();
  const orgUnitsState = useOrgUnitsSnapshot({ accountUserId });
  const hasOrgUnits = orgUnitsState.units.length > 0;
  const opcTransient = useOpcHubTransientState();
  const [groupByOrg, setGroupByOrg] = useState<boolean>(() => loadGroupByOrg(serverId));
  useEffect(() => {
    setGroupByOrg(loadGroupByOrg(serverId));
  }, [serverId]);
  useEffect(() => {
    if (opcTransient.sidebarGroupByOrgNonce > 0) {
      setGroupByOrg(loadGroupByOrg(serverId));
    }
  }, [opcTransient.sidebarGroupByOrgNonce, serverId]);
  const [expanded, setExpanded] = useState<Set<string>>(() => loadExpanded(serverId));
  // Execution-clone groups default to COLLAPSED; this set tracks the ones the
  // user has explicitly EXPANDED (ephemeral — not persisted across reloads,
  // since clones are short-lived).
  const [openCloneGroups, setOpenCloneGroups] = useState<Set<string>>(() => new Set());
  const resizable = typeof height === 'number' && !!onResizeHeight;
  const { height: liveHeight, onMouseDown: onResizeMouseDown, onTouchStart: onResizeTouchStart } = useVerticalResize({
    height: height ?? 0,
    minHeight: 140,
    onResize: onResizeHeight,
  });

  useEffect(() => {
    setExpanded(loadExpanded(serverId));
  }, [serverId]);

  useEffect(() => onExecutionCloneGroupReveal(({ ownerSessionName, parentRunId }) => {
    const groupKey = cloneGroupKey(ownerSessionName, parentRunId);
    setOpenCloneGroups((prev) => {
      if (prev.has(groupKey)) return prev;
      const next = new Set(prev);
      next.add(groupKey);
      return next;
    });
    setExpanded((prev) => {
      if (prev.has(ownerSessionName)) return prev;
      const next = new Set(prev);
      next.add(ownerSessionName);
      saveExpanded(serverId, next);
      return next;
    });
  }), [serverId]);

  const toggleCloneGroup = (key: string) => {
    setOpenCloneGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const toggleCollapse = (name: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name); else next.add(name);
      saveExpanded(serverId, next);
      return next;
    });
  };

  const collapseAll = () => {
    const empty = new Set<string>();
    setExpanded(empty);
    saveExpanded(serverId, empty);
  };

  const expandAll = () => {
    const all = new Set(sessions.map(s => s.name));
    setExpanded(all);
    saveExpanded(serverId, all);
  };

  const allCollapsed = sessions.length > 0 && sessions.every(s => !expanded.has(s.name));
  const directSubs = directSharedSubSessions ?? [];
  const directSubIdSet = useMemo(() => new Set(directSubs.map((sub) => sub.id)), [directSubs]);
  const subSessionsByParent = useMemo(() => {
    const byParent = new Map<string, SubSession[]>();
    const unparented: SubSession[] = [];
    for (const sub of subSessions) {
      if (directSubIdSet.has(sub.id)) continue;
      if (!sub.parentSession) {
        unparented.push(sub);
        continue;
      }
      const existing = byParent.get(sub.parentSession);
      if (existing) existing.push(sub);
      else byParent.set(sub.parentSession, [sub]);
    }
    return { byParent, unparented };
  }, [directSubIdSet, subSessions]);
  // Check if any session has subs
  const hasSubs = subSessions.length > 0 || directSubs.length > 0;
  const showProHeaderBtn = nativeProSupported || proUnlocked;

  const handleOpenOpcHub = () => {
    if (onOpenOpcHub) onOpenOpcHub();
    else openOpcHub();
  };

  if (sessions.length === 0 && directSubs.length === 0) {
    return (
      <div class="session-tree-empty">
        <div class="session-tree-header-actions">
          <button
            type="button"
            class="session-tree-org-btn is-opc-hub"
            data-testid="session-tree-opc-hub-btn"
            onClick={handleOpenOpcHub}
            title={t('opcHub.title')}
          >
            {t('opcHub.sidebarEntry')}
          </button>
        </div>
        <span>{t('sidebar.noSessions', 'No sessions')}</span>
      </div>
    );
  }

  return (
    <div
      class={resizable ? 'session-tree is-resizable' : 'session-tree'}
      role="tree"
      aria-label={t('sidebar.sessionTree', 'Session tree')}
      style={resizable ? { height: liveHeight } : undefined}
    >
      {/* Header: collapse toggle + Pro prestige badge + new session button */}
      <div class="session-tree-header">
        {hasSubs && (
          <button
            type="button"
            class="session-tree-collapse-all"
            onClick={allCollapsed ? expandAll : collapseAll}
            title={allCollapsed ? t('sidebar.expand_all', 'Expand all') : t('sidebar.collapse_all', 'Collapse all')}
          >
            {allCollapsed ? '▸' : '▾'} {allCollapsed ? t('sidebar.expand_all', 'Expand all') : t('sidebar.collapse_all', 'Collapse all')}
          </button>
        )}
        <div class="session-tree-header-actions">
            {hasOrgUnits && (
              <button
                type="button"
                class={`session-tree-org-btn${groupByOrg ? ' is-active' : ''}`}
                data-testid="session-tree-group-by-org-btn"
                aria-pressed={groupByOrg}
                onClick={() => {
                  setGroupByOrg((prev) => {
                    const next = !prev;
                    saveGroupByOrg(serverId, next);
                    return next;
                  });
                }}
                title={t('orgUnits.sidebar.groupByOrg')}
              >
                {t('orgUnits.sidebar.groupShort')}
              </button>
            )}
            <button
              type="button"
              class="session-tree-org-btn is-opc-hub"
              data-testid="session-tree-opc-hub-btn"
              onClick={handleOpenOpcHub}
              title={t('opcHub.title')}
            >
              {t('opcHub.sidebarEntry')}
            </button>
            {onOpenOrgManager && hasOrgUnits && (
              <button
                type="button"
                class="session-tree-org-btn"
                data-testid="session-tree-org-manager-btn"
                onClick={() => {
                  if (onOpenOrgManager) onOpenOrgManager();
                  else openOrgUnitsManager();
                }}
                title={t('orgUnits.manager.title')}
              >
                {t('orgUnits.sidebar.manageShort')}
              </button>
            )}
            {showProHeaderBtn && (
              <ProPrestigeButton
                proUnlocked={proUnlocked}
                label={proUnlocked ? t('pro.badge_label', 'Pro') : t('pro.try_pro', 'Try Pro')}
                size={10}
                className="session-tree-pro-btn"
                testId={proUnlocked ? 'session-tree-pro-badge' : 'session-tree-pro-guide'}
                title={proUnlocked ? t('settings.pro_extension_manage') : t('pro.workspace_guide_hint', 'Unlock IM.codes Pro for AI workspace summaries & golden voice robot')}
                onClick={() => {
                  if (onOpenPro) {
                    onOpenPro();
                    return;
                  }
                  if (proUnlocked) void openNativeProSettings();
                  else void openNativeProPaywall('session_tree');
                }}
              />
            )}
            {onNewSession && (
              <button type="button" class="session-tree-add-btn" data-onboarding="new-main-session" onClick={onNewSession} title={t('session.new_session', 'New session')}>+</button>
            )}
        </div>
      </div>

      <div class="session-tree-scroll">
      {(() => {
        const renderSubNode = (sub: SubSession) => {
          const subLabel = sub.label ? formatLabel(sub.label) : sub.type;
          const subUnread = unreadCounts.get(sub.sessionName) ?? 0;
          const subIdleFlashToken = idleFlashTokens?.get(sub.sessionName) ?? 0;
          return (
            <SessionNode
              key={sub.id}
              sessionKey={sub.sessionName}
              label={subLabel}
              agentType={sub.type}
              state={sub.state}
              isActive={false}
              isTransport={false}
              isSub={true}
              unread={subUnread}
              idleFlashToken={subIdleFlashToken}
              sharedState={sharedSubSessionStates?.get(sub.id) ?? sharedSubSessionStates?.get(sub.sessionName)}
              inP2p={!!p2pSessionLabels?.has(sub.sessionName)}
              summary={sessionSummaries?.get(sub.sessionName)}
              onClick={() => onSelectSubSession(sub)}
            />
          );
        };
        const renderMainSessionItem = (session: SessionInfo) => {
              const sessionLabel = getSessionLabel(session);
              const isActive = session.name === activeSession;
              const isTransport = isTransportRuntime(session);
              const unread = unreadCounts.get(session.name) ?? 0;
              const idleFlashToken = idleFlashTokens?.get(session.name) ?? 0;

              // Sub-sessions belonging to this main session. Unparented legacy
              // entries remain visible under every main session, matching the old
              // `filter(!parentSession || parentSession === session.name)` behavior
              // without doing an O(main sessions * sub-sessions) scan each render.
              const parentedChildren = subSessionsByParent.byParent.get(session.name) ?? [];
              const children = subSessionsByParent.unparented.length > 0
                ? [...parentedChildren, ...subSessionsByParent.unparented]
                : parentedChildren;
              // Execution clones never render as flat peers — split them into per-run
              // groups; ordinary sub-sessions still render flat as before.
              const { normalSubs, cloneGroups } = splitChildren(children);
              const isCollapsed = !expanded.has(session.name);

              return (
                <div key={session.name} role="treeitem" aria-expanded={!isCollapsed && children.length > 0}>
                  {/* Main session node with collapse toggle */}
                  <div class="session-tree-main-row">
                    {children.length > 0 && (
                      <button
                        type="button"
                        class="session-tree-toggle"
                        onClick={(e) => { e.stopPropagation(); toggleCollapse(session.name); }}
                        title={isCollapsed ? 'Expand' : 'Collapse'}
                      >
                        {isCollapsed ? '▸' : '▾'}
                      </button>
                    )}
                    <SessionNode
                      sessionKey={session.name}
                      label={sessionLabel}
                      agentType={session.agentType}
                      state={session.state}
                      isActive={isActive}
                      isTransport={isTransport}
                      isSub={false}
                      unread={unread}
                      idleFlashToken={idleFlashToken}
                      sharedState={session.sharedState}
                      inP2p={!!p2pSessionLabels?.has(session.name)}
                      summary={sessionSummaries?.get(session.name)}
                      onClick={() => onSelectSession(session.name)}
                    />
                    {onNewSubSession && (
                      <button
                        type="button"
                        class="session-tree-add-sub-btn"
                        onClick={(e) => { e.stopPropagation(); onSelectSession(session.name); onNewSubSession(); }}
                        title={t('session.new_sub', 'New sub-session')}
                      >+</button>
                    )}
                  </div>

                  {/* Ordinary sub-session nodes (indented) — hidden when collapsed */}
                  {!isCollapsed && normalSubs.map((sub) => renderSubNode(sub))}

                  {/* Execution-clone groups: collapsed per-parent-run sections. Never
                      flat peers. Each group toggles independently of the main row. */}
                  {!isCollapsed && cloneGroups.map((group) => {
                    const groupKey = cloneGroupKey(session.name, group.parentRunId);
                    // Default state for clone groups is COLLAPSED. We track EXPANDED
                    // groups in a separate set so the default (no entry) reads as
                    // collapsed without seeding the shared `collapsed` set.
                    const isGroupCollapsed = !openCloneGroups.has(groupKey);
                    return (
                      <div key={groupKey} class="session-tree-clone-group" role="group">
                        <button
                          type="button"
                          class="session-tree-toggle session-tree-clone-group-toggle"
                          onClick={(e) => { e.stopPropagation(); toggleCloneGroup(groupKey); }}
                          title={isGroupCollapsed ? t('sidebar.expand_all', 'Expand all') : t('sidebar.collapse_all', 'Collapse all')}
                          aria-expanded={!isGroupCollapsed}
                        >
                          <span aria-hidden="true">{isGroupCollapsed ? '▸' : '▾'}</span>
                          <span class="session-tree-clone-group-label">
                            {t('session.executionGroup.title', 'Execution workers (run {{run}})', {
                              run: group.parentRunId === 'unknown'
                                ? t('session.executionGroup.unknownRun', 'pending')
                                : group.parentRunId.slice(0, 8),
                            })}
                          </span>
                          <span class="session-tree-clone-group-count">{group.clones.length}</span>
                        </button>
                        {!isGroupCollapsed && group.clones.map((sub) => renderSubNode(sub))}
                      </div>
                    );
                  })}
                </div>
              );
        };
        const renderDirectSharedSection = () => (directSubs.length > 0 ? (
          <div class="session-tree-direct-shared" role="group" data-testid="session-tree-direct-shared">
            <div class="session-tree-direct-shared-header">
              {t('share.sharedWithMe.title', 'Collaborative sub-sessions')}
            </div>
            {directSubs.map((sub) => renderSubNode(sub))}
          </div>
        ) : null);

        if (hasOrgUnits && groupByOrg) {
          return (
            <OrgSidebarTreeView
              serverId={serverId}
              units={orgUnitsState.units}
              bindings={orgUnitsState.bindings}
              sessions={sessions}
              renderSessionItem={renderMainSessionItem}
              renderDirectShared={renderDirectSharedSection}
            />
          );
        }

        return (
          <>
            {sessions.map(renderMainSessionItem)}
            {renderDirectSharedSection()}
          </>
        );
      })()}
      </div>
      {resizable && (
        <div
          class="sidebar-pinned-resize-handle resize-hover-surface"
          {...resizeHandleHoverEvents}
          onMouseDown={onResizeMouseDown}
          onTouchStart={onResizeTouchStart}
          aria-hidden="true"
        />
      )}
    </div>
  );
}

/** Memoized export — stable keys + memoized item list avoid O(n) re-renders on WS events. */
export const SessionTree = memo(SessionTreeInner);
