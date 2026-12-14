import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { GlobalTaskBrainSummary } from '@shared/global-task-mode.js';
import { isWorkingSessionState } from '@shared/session-activity-types.js';
import { fetchServerSessions, type ServerSessionRow, type SharedEntrySummary } from '../api.js';
import { formatLabel } from '../format-label.js';
import { isNavigableMainSession } from '../session-list-merge.js';
import { filterActiveSharedEntriesForServer, hasWholeServerShareGrant } from '../shared-server-tabs.js';
import { getServerPresence, type UnifiedServerItem } from '../unified-server-projection.js';
import { getAgentBadgeConfig } from '../agent-display.js';
import type { SessionInfo } from '../types.js';
import {
  deriveAggregateDisplayLabel,
  hasWorkspaceAggregateItem,
  isWorkspaceAggregateEligibleSessionName,
  workspaceAggregateItemKey,
  type WorkspaceAggregateItem,
  type WorkspaceAggregateItemInput,
} from '../workspace-aggregate.js';
import { WorkspaceIcon } from './SessionActionMenuIcon.js';

const SELECTED_TAB_ID = '__selected__';

export interface WorkspacePickerSessionEntry {
  serverId: string;
  sessionName: string;
  displayLabel: string;
  rawLabel?: string;
  project: string;
  agentType: string;
  state: string;
  missing?: boolean;
}

export interface WorkspacePickerServerGroup {
  serverId: string;
  serverName: string;
  online: boolean;
  missing: boolean;
  isSharedIn: boolean;
  sessions: WorkspacePickerSessionEntry[];
}

export interface WorkspaceSessionPickerModalProps {
  open: boolean;
  onClose: () => void;
  servers: readonly UnifiedServerItem[];
  activeServerId: string | null;
  activeServerSessions: readonly SessionInfo[];
  brains: readonly GlobalTaskBrainSummary[];
  sharedEntries?: readonly SharedEntrySummary[];
  deniedSharedEntryIds?: ReadonlySet<string>;
  selectedItems: readonly WorkspaceAggregateItem[];
  onToggleItem: (input: WorkspaceAggregateItemInput) => void;
  fetchSessionsForServer?: (serverId: string, signal?: AbortSignal) => Promise<SessionInfo[]>;
  onFetchedServerSessions?: (serverId: string, sessions: SessionInfo[]) => void;
}

function mapRestRowsToSessionInfo(rows: readonly ServerSessionRow[]): SessionInfo[] {
  return rows.map((row) => ({
    name: row.name,
    project: row.project_name,
    role: row.role as SessionInfo['role'],
    agentType: row.agent_type,
    agentVersion: row.agent_version,
    state: (row.state || 'unknown') as SessionInfo['state'],
    error: row.state === 'error' ? (row.error ?? null) : null,
    projectDir: row.project_dir,
    runtimeType: row.runtime_type,
    label: row.label ?? null,
    description: row.description ?? null,
  }));
}

function resolveDefaultTab(
  servers: readonly UnifiedServerItem[],
  activeServerId: string | null,
  hasSelectedItems: boolean,
): string | null {
  if (activeServerId && servers.some((s) => s.id === activeServerId)) {
    return activeServerId;
  }
  if (servers.length > 0) {
    return servers[0]!.id;
  }
  return hasSelectedItems ? SELECTED_TAB_ID : null;
}

export function WorkspaceSessionPickerModal({
  open,
  onClose,
  servers,
  activeServerId,
  activeServerSessions,
  brains,
  sharedEntries,
  deniedSharedEntryIds,
  selectedItems,
  onToggleItem,
  fetchSessionsForServer,
  onFetchedServerSessions,
}: WorkspaceSessionPickerModalProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [loadingByServer, setLoadingByServer] = useState<Record<string, boolean>>({});
  const [fetchedSessionsByServer, setFetchedSessionsByServer] = useState<Record<string, SessionInfo[]>>({});
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const wasOpenRef = useRef(false);

  const eligibleSelectedItems = useMemo(
    () => selectedItems.filter((item) => isWorkspaceAggregateEligibleSessionName(item.sessionName)),
    [selectedItems],
  );

  // Bind Escape listener and reset transient modal state only on open/close transitions.
  // Never auto-focus the search input so mobile/iOS IME does not pop up automatically.
  useEffect(() => {
    if (!open) {
      setQuery('');
      setActiveTab(null);
      setLoadingByServer({});
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  // Initialize activeTab on open without resetting it when parent re-renders or heartbeats arrive.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    const hasSelected = eligibleSelectedItems.length > 0;

    setActiveTab((prev) => {
      if (justOpened) {
        return resolveDefaultTab(servers, activeServerId, hasSelected);
      }
      if (prev === SELECTED_TAB_ID) {
        return hasSelected ? prev : resolveDefaultTab(servers, activeServerId, false);
      }
      if (prev !== null && servers.some((s) => s.id === prev)) {
        return prev;
      }
      return resolveDefaultTab(servers, activeServerId, hasSelected);
    });
  }, [open, servers, activeServerId, eligibleSelectedItems.length]);

  const restTargetIdsKey = useMemo(
    () => servers
      .filter((s) => s.id !== activeServerId && !s.isSharedIn)
      .map((s) => s.id)
      .join('\0'),
    [servers, activeServerId],
  );

  useEffect(() => {
    if (!open) return;
    const targets = servers.filter((s) => s.id !== activeServerId && !s.isSharedIn);
    if (targets.length === 0) {
      setLoadingByServer({});
      return;
    }
    const ctrl = new AbortController();
    let cancelled = false;
    const initialLoading: Record<string, boolean> = {};
    for (const target of targets) {
      initialLoading[target.id] = true;
    }
    setLoadingByServer(initialLoading);

    const loadServer = async (server: UnifiedServerItem) => {
      try {
        const loaded = fetchSessionsForServer
          ? await fetchSessionsForServer(server.id, ctrl.signal)
          : mapRestRowsToSessionInfo(
              await fetchServerSessions(server.id, {
                signal: ctrl.signal,
                accountUserId: server.accountUserId ?? null,
              }),
            );
        if (cancelled) return;
        const mainOnly = loaded.filter(
          (s) => isNavigableMainSession(s) && isWorkspaceAggregateEligibleSessionName(s.name),
        );
        setFetchedSessionsByServer((prev) => ({ ...prev, [server.id]: mainOnly }));
        onFetchedServerSessions?.(server.id, mainOnly);
      } catch {
        // Offline/inaccessible server — keep brains/sharedEntries/selected fallback silently.
      } finally {
        if (!cancelled) {
          setLoadingByServer((prev) => ({ ...prev, [server.id]: false }));
        }
      }
    };

    void Promise.allSettled(targets.map(loadServer));

    return () => {
      cancelled = true;
      ctrl.abort();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, restTargetIdsKey, activeServerId]);

  const {
    serverEntries,
    selectedGroups,
    searchGroups,
    selectedCountByServer,
    anyServerLoading,
  } = useMemo(() => {
    const serverById = new Map<string, UnifiedServerItem>();
    for (const s of servers) serverById.set(s.id, s);

    const selectedCountMap = new Map<string, number>();
    for (const item of eligibleSelectedItems) {
      selectedCountMap.set(item.serverId, (selectedCountMap.get(item.serverId) ?? 0) + 1);
    }

    const authorizedSessionMap = new Map<string, WorkspacePickerSessionEntry>();
    const entries: Array<{ server: UnifiedServerItem; group: WorkspacePickerServerGroup; selectedCount: number }> = [];

    for (const server of servers) {
      const serverId = server.id;
      const online = getServerPresence(server) === 'online';
      const sharedForServer = filterActiveSharedEntriesForServer(
        sharedEntries ?? [],
        serverId,
        deniedSharedEntryIds,
      );
      const hasWholeGrant = !server.isSharedIn
        || hasWholeServerShareGrant(sharedEntries ?? [], serverId, deniedSharedEntryIds);
      const allowedSharedMainNames = new Set<string>();
      for (const entry of sharedForServer) {
        if (entry.target.kind === 'main' && isWorkspaceAggregateEligibleSessionName(entry.target.sessionName)) {
          allowedSharedMainNames.add(entry.target.sessionName);
        }
      }
      const brainsForServer = brains.filter(
        (b) => b.serverId === serverId
          && b.accessScope !== 'org_oversight'
          && isWorkspaceAggregateEligibleSessionName(b.sessionName),
      );

      const sessionMap = new Map<string, WorkspacePickerSessionEntry>();
      const upsert = (entry: WorkspacePickerSessionEntry, overwrite: boolean) => {
        if (!isWorkspaceAggregateEligibleSessionName(entry.sessionName)) return;
        if (server.isSharedIn && !hasWholeGrant && !allowedSharedMainNames.has(entry.sessionName)) return;
        const key = workspaceAggregateItemKey(entry.serverId, entry.sessionName);
        const existing = sessionMap.get(key);
        if (!existing || overwrite) {
          const merged = existing ? { ...existing, ...entry } : entry;
          sessionMap.set(key, merged);
          authorizedSessionMap.set(key, merged);
        }
      };

      // Priority 1: explicit main share grants on shared-in servers
      for (const entry of sharedForServer) {
        if (entry.target.kind !== 'main') continue;
        const sessionName = entry.target.sessionName;
        upsert({
          serverId,
          sessionName,
          displayLabel: deriveAggregateDisplayLabel({
            label: entry.targetLabel,
            project: sessionName,
            sessionName,
          }),
          ...(entry.targetLabel ? { rawLabel: entry.targetLabel } : {}),
          project: entry.targetLabel || sessionName,
          agentType: 'unknown',
          state: online ? 'unknown' : 'stopped',
          missing: false,
        }, true);
      }

      // Priority 2: fetched REST sessions for non-active owned servers
      const restSessions = !server.isSharedIn && serverId !== activeServerId
        ? (fetchedSessionsByServer[serverId] ?? [])
        : [];
      for (const s of restSessions) {
        if (!isNavigableMainSession(s)) continue;
        upsert({
          serverId,
          sessionName: s.name,
          displayLabel: deriveAggregateDisplayLabel({
            label: s.label,
            project: s.project,
            sessionName: s.name,
          }),
          ...(s.label ? { rawLabel: formatLabel(s.label) } : {}),
          project: s.project || s.name,
          agentType: s.agentType || 'worker',
          state: s.state,
          missing: false,
        }, true);
      }

      // Priority 3: live globalTaskModeStore main brains (excluding org_oversight; never widens single-session shares)
      for (const b of brainsForServer) {
        upsert({
          serverId,
          sessionName: b.sessionName,
          displayLabel: deriveAggregateDisplayLabel({
            label: b.label,
            project: b.projectName,
            sessionName: b.sessionName,
          }),
          ...(b.label ? { rawLabel: b.label } : {}),
          project: b.projectName || b.sessionName,
          agentType: b.agentType || 'worker',
          state: b.state || (online ? 'unknown' : 'stopped'),
          missing: false,
        }, true);
      }

      // Priority 4 (highest): live activeServerSessions
      if (serverId === activeServerId) {
        for (const s of activeServerSessions) {
          if (!isNavigableMainSession(s)) continue;
          upsert({
            serverId,
            sessionName: s.name,
            displayLabel: deriveAggregateDisplayLabel({
              label: s.label,
              project: s.project,
              sessionName: s.name,
            }),
            ...(s.label ? { rawLabel: formatLabel(s.label) } : {}),
            project: s.project || s.name,
            agentType: s.agentType || 'worker',
            state: s.state,
            missing: false,
          }, true);
        }
      }

      const group: WorkspacePickerServerGroup = {
        serverId,
        serverName: server.name || serverId,
        online,
        missing: false,
        isSharedIn: Boolean(server.isSharedIn),
        sessions: [...sessionMap.values()],
      };
      entries.push({
        server,
        group,
        selectedCount: selectedCountMap.get(serverId) ?? 0,
      });
    }

    // Build "Selected" view groups (preserving authorized servers first, then any missing/removed servers)
    const selectedByServerId = new Map<string, WorkspacePickerSessionEntry[]>();
    const orderedSelectedServerIds: string[] = [];
    for (const s of servers) {
      if ((selectedCountMap.get(s.id) ?? 0) > 0) orderedSelectedServerIds.push(s.id);
    }
    for (const item of eligibleSelectedItems) {
      if (!serverById.has(item.serverId) && !orderedSelectedServerIds.includes(item.serverId)) {
        orderedSelectedServerIds.push(item.serverId);
      }
      const key = workspaceAggregateItemKey(item.serverId, item.sessionName);
      const authEntry = authorizedSessionMap.get(key);
      const server = serverById.get(item.serverId);
      const online = server ? getServerPresence(server) === 'online' : false;
      const entry: WorkspacePickerSessionEntry = authEntry ?? {
        serverId: item.serverId,
        sessionName: item.sessionName,
        displayLabel: deriveAggregateDisplayLabel({
          label: item.label,
          project: item.project,
          sessionName: item.sessionName,
        }),
        ...(item.label ? { rawLabel: item.label } : {}),
        project: item.project || item.sessionName,
        agentType: item.agentType || 'worker',
        state: online ? 'unknown' : 'stopped',
        missing: true,
      };
      const list = selectedByServerId.get(item.serverId);
      if (list) list.push(entry);
      else selectedByServerId.set(item.serverId, [entry]);
    }

    const builtSelectedGroups: WorkspacePickerServerGroup[] = [];
    for (const serverId of orderedSelectedServerIds) {
      const server = serverById.get(serverId);
      const sessions = selectedByServerId.get(serverId) ?? [];
      if (sessions.length === 0) continue;
      const fallbackItem = eligibleSelectedItems.find((it) => it.serverId === serverId);
      builtSelectedGroups.push({
        serverId,
        serverName: server?.name || fallbackItem?.serverName || serverId,
        online: server ? getServerPresence(server) === 'online' : false,
        missing: !server,
        isSharedIn: Boolean(server?.isSharedIn),
        sessions,
      });
    }

    // Cross-server search groups (all authorized servers + missing selected items so stale selections remain searchable)
    const needle = query.trim().toLowerCase();
    const builtSearchGroups: WorkspacePickerServerGroup[] = [];
    if (needle) {
      const seenGroupServerIds = new Set<string>();
      for (const { group } of entries) {
        seenGroupServerIds.add(group.serverId);
        const matched = group.sessions.filter((entry) => (
          group.serverName.toLowerCase().includes(needle)
          || entry.displayLabel.toLowerCase().includes(needle)
          || entry.project.toLowerCase().includes(needle)
          || entry.sessionName.toLowerCase().includes(needle)
        ));
        if (matched.length > 0) {
          builtSearchGroups.push({ ...group, sessions: matched });
        }
      }
      for (const selGroup of builtSelectedGroups) {
        if (seenGroupServerIds.has(selGroup.serverId)) continue;
        const matched = selGroup.sessions.filter((entry) => (
          selGroup.serverName.toLowerCase().includes(needle)
          || entry.displayLabel.toLowerCase().includes(needle)
          || entry.project.toLowerCase().includes(needle)
          || entry.sessionName.toLowerCase().includes(needle)
        ));
        if (matched.length > 0) {
          builtSearchGroups.push({ ...selGroup, sessions: matched });
        }
      }
    }

    return {
      serverEntries: entries,
      selectedGroups: builtSelectedGroups,
      searchGroups: builtSearchGroups,
      selectedCountByServer: selectedCountMap,
      anyServerLoading: Object.values(loadingByServer).some(Boolean),
    };
  }, [
    activeServerId,
    activeServerSessions,
    brains,
    deniedSharedEntryIds,
    eligibleSelectedItems,
    fetchedSessionsByServer,
    loadingByServer,
    query,
    servers,
    sharedEntries,
  ]);

  if (!open) return null;

  const needle = query.trim();
  const isSearching = needle.length > 0;
  const effectiveTab = activeTab ?? resolveDefaultTab(servers, activeServerId, eligibleSelectedItems.length > 0);
  const activeServerEntry = effectiveTab && effectiveTab !== SELECTED_TAB_ID
    ? serverEntries.find((entry) => entry.server.id === effectiveTab) ?? null
    : null;

  const displayedGroups: WorkspacePickerServerGroup[] = isSearching
    ? searchGroups
    : effectiveTab === SELECTED_TAB_ID
      ? selectedGroups
      : activeServerEntry && activeServerEntry.group.sessions.length > 0
        ? [activeServerEntry.group]
        : [];

  const isSelectedServerLoading = Boolean(
    !isSearching
    && effectiveTab
    && effectiveTab !== SELECTED_TAB_ID
    && loadingByServer[effectiveTab],
  );
  const emptyMessage = isSearching
    ? (anyServerLoading ? t('workspace.loading_sessions') : t('workspace.picker_empty'))
    : isSelectedServerLoading
      ? t('workspace.loading_sessions')
      : effectiveTab && effectiveTab !== SELECTED_TAB_ID
        ? t('workspace.picker_server_empty')
        : t('workspace.picker_empty');

  return (
    <div
      class="ask-dialog-overlay workspace-picker-overlay"
      data-testid="workspace-picker-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        class="ask-dialog workspace-picker-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('workspace.picker_title')}
        onClick={(e) => e.stopPropagation()}
      >
        <div class="workspace-picker-header">
          <div class="workspace-picker-title-wrap">
            <WorkspaceIcon size={18} className="workspace-picker-title-icon" />
            <h3 class="workspace-picker-title">{t('workspace.picker_title')}</h3>
          </div>
          <button
            type="button"
            class="workspace-picker-close"
            onClick={onClose}
            aria-label={t('common.close')}
          >
            ✕
          </button>
        </div>

        {(serverEntries.length > 0 || eligibleSelectedItems.length > 0) && (
          <div
            class="workspace-picker-tabs"
            role="tablist"
            aria-label={t('workspace.picker_servers_label')}
            data-testid="workspace-picker-tabs"
          >
            {eligibleSelectedItems.length > 0 && (
              <button
                type="button"
                role="tab"
                aria-selected={!isSearching && effectiveTab === SELECTED_TAB_ID}
                data-testid="workspace-picker-tab-selected"
                class={`workspace-picker-tab is-selected-view${!isSearching && effectiveTab === SELECTED_TAB_ID ? ' is-active' : ''}`}
                onClick={() => {
                  setQuery('');
                  setActiveTab(SELECTED_TAB_ID);
                }}
              >
                <span class="workspace-picker-tab-name">{t('workspace.picker_selected_tab')}</span>
                <span class="workspace-picker-tab-badge" data-testid="workspace-picker-selected-tab-count">
                  {eligibleSelectedItems.length}
                </span>
              </button>
            )}
            {serverEntries.map(({ group }) => {
              const isTabActive = !isSearching && effectiveTab === group.serverId;
              const selectedCount = selectedCountByServer.get(group.serverId) ?? 0;
              return (
                <button
                  key={group.serverId}
                  type="button"
                  role="tab"
                  aria-selected={isTabActive}
                  data-testid={`workspace-picker-server-tab-${group.serverId}`}
                  class={`workspace-picker-tab${isTabActive ? ' is-active' : ''}`}
                  onClick={() => {
                    setQuery('');
                    setActiveTab(group.serverId);
                  }}
                >
                  <span
                    class={`workspace-picker-server-dot ${group.online ? 'is-online' : 'is-offline'}`}
                    aria-hidden="true"
                  />
                  <span class="workspace-picker-tab-name">{group.serverName}</span>
                  {group.isSharedIn && (
                    <span class="workspace-picker-tab-shared">{t('workspace.picker_shared_badge')}</span>
                  )}
                  {selectedCount > 0 && (
                    <span
                      class="workspace-picker-tab-badge"
                      data-testid={`workspace-picker-server-count-${group.serverId}`}
                    >
                      {selectedCount}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        <div class="workspace-picker-search-wrap">
          <input
            type="search"
            class="workspace-picker-search"
            data-testid="workspace-picker-search"
            value={query}
            placeholder={t('workspace.picker_search')}
            aria-label={t('workspace.picker_search')}
            onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
          />
        </div>

        <div class="workspace-picker-list" data-testid="workspace-picker-list">
          {displayedGroups.length === 0 ? (
            <div class="workspace-picker-empty" data-testid="workspace-picker-empty">
              {emptyMessage}
            </div>
          ) : (
            displayedGroups.map((group) => (
              <div key={group.serverId} class="workspace-picker-group" data-testid={`workspace-picker-group-${group.serverId}`}>
                <div class="workspace-picker-group-header">
                  <span
                    class={`workspace-picker-server-dot ${group.online ? 'is-online' : 'is-offline'}`}
                    aria-hidden="true"
                  />
                  <span class="workspace-picker-group-name">{group.serverName}</span>
                  {group.isSharedIn && (
                    <span class="workspace-picker-group-status">{t('workspace.picker_shared_badge')}</span>
                  )}
                  {group.missing ? (
                    <span class="workspace-picker-group-status">{t('workspace.server_missing')}</span>
                  ) : !group.online ? (
                    <span class="workspace-picker-group-status">{t('workspace.server_offline')}</span>
                  ) : null}
                  <span class="workspace-picker-group-count">{group.sessions.length}</span>
                </div>
                <div class="workspace-picker-group-items">
                  {group.sessions.map((entry) => {
                    const checked = hasWorkspaceAggregateItem(eligibleSelectedItems, entry.serverId, entry.sessionName);
                    const badge = getAgentBadgeConfig(entry.agentType);
                    const working = isWorkingSessionState(entry.state);
                    const itemKey = `${entry.serverId}:${entry.sessionName}`;
                    return (
                      <button
                        key={itemKey}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        data-testid={`workspace-picker-item-${entry.serverId}-${entry.sessionName}`}
                        class={`workspace-picker-item${checked ? ' is-selected' : ''}${entry.missing ? ' is-missing' : ''}`}
                        onClick={() => onToggleItem({
                          serverId: entry.serverId,
                          serverName: group.serverName,
                          sessionName: entry.sessionName,
                          label: entry.rawLabel ?? entry.displayLabel,
                          project: entry.project,
                          agentType: entry.agentType,
                        })}
                      >
                        <span class={`workspace-picker-checkbox${checked ? ' is-checked' : ''}`} aria-hidden="true">
                          {checked ? '✓' : ''}
                        </span>
                        {badge && (
                          <span
                            class="workspace-picker-agent"
                            style={{ color: badge.color }}
                          >
                            {badge.label}
                          </span>
                        )}
                        <span class="workspace-picker-item-main">
                          <span class="workspace-picker-item-title">{entry.displayLabel}</span>
                          <span class="workspace-picker-item-sub">
                            {entry.project !== entry.displayLabel ? `${entry.project} · ` : ''}
                            {entry.sessionName}
                          </span>
                        </span>
                        <span
                          class={`workspace-picker-state-dot ${working ? 'is-busy' : entry.state === 'idle' ? 'is-idle' : 'is-stopped'}`}
                          aria-hidden="true"
                        />
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        <div class="workspace-picker-footer">
          <span class="workspace-picker-selected-count">
            {t('workspace.picker_count', { count: eligibleSelectedItems.length })}
          </span>
          <button
            type="button"
            class="ask-btn-submit workspace-picker-done-btn"
            data-testid="workspace-picker-done"
            onClick={onClose}
          >
            {t('workspace.done')}
          </button>
        </div>
      </div>
    </div>
  );
}
