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
  workspaceAggregateItemKey,
  type WorkspaceAggregateItem,
  type WorkspaceAggregateItemInput,
} from '../workspace-aggregate.js';
import { WorkspaceIcon } from './SessionActionMenuIcon.js';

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
  const [loadingServers, setLoadingServers] = useState(false);
  const [fetchedSessionsByServer, setFetchedSessionsByServer] = useState<Record<string, SessionInfo[]>>({});
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const focusTimer = window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 0);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  const restTargetIdsKey = useMemo(
    () => servers
      .filter((s) => (
        s.id !== activeServerId
        && (!s.isSharedIn || hasWholeServerShareGrant(sharedEntries ?? [], s.id, deniedSharedEntryIds))
      ))
      .map((s) => s.id)
      .join('\0'),
    [servers, activeServerId, sharedEntries, deniedSharedEntryIds],
  );

  useEffect(() => {
    if (!open) return;
    const targets = servers.filter((s) => (
      s.id !== activeServerId
      && (!s.isSharedIn || hasWholeServerShareGrant(sharedEntries ?? [], s.id, deniedSharedEntryIds))
    ));
    if (targets.length === 0) {
      setLoadingServers(false);
      return;
    }
    const ctrl = new AbortController();
    let cancelled = false;
    setLoadingServers(true);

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
        const mainOnly = loaded.filter(isNavigableMainSession);
        setFetchedSessionsByServer((prev) => ({ ...prev, [server.id]: mainOnly }));
        onFetchedServerSessions?.(server.id, mainOnly);
      } catch {
        // Offline/inaccessible server — keep brains/sharedEntries/selected fallback silently.
      }
    };

    void Promise.allSettled(targets.map(loadServer)).finally(() => {
      if (!cancelled) setLoadingServers(false);
    });

    return () => {
      cancelled = true;
      ctrl.abort();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, restTargetIdsKey, activeServerId]);

  const groups = useMemo((): WorkspacePickerServerGroup[] => {
    const serverById = new Map<string, UnifiedServerItem>();
    for (const s of servers) serverById.set(s.id, s);

    const orderedServerIds: string[] = [];
    const seenServerIds = new Set<string>();
    const pushServerId = (sid: string) => {
      if (!sid || seenServerIds.has(sid)) return;
      seenServerIds.add(sid);
      orderedServerIds.push(sid);
    };

    for (const s of servers) pushServerId(s.id);
    for (const b of brains) pushServerId(b.serverId);
    for (const entry of sharedEntries ?? []) {
      if (entry.status === 'active' && !deniedSharedEntryIds?.has(entry.id)) {
        pushServerId(entry.serverId);
      }
    }
    for (const item of selectedItems) pushServerId(item.serverId);

    const needle = query.trim().toLowerCase();
    const result: WorkspacePickerServerGroup[] = [];

    for (const serverId of orderedServerIds) {
      const server = serverById.get(serverId);
      const brainsForServer = brains.filter((b) => b.serverId === serverId);
      const sharedForServer = filterActiveSharedEntriesForServer(sharedEntries ?? [], serverId, deniedSharedEntryIds);
      const selectedForServer = selectedItems.filter((it) => it.serverId === serverId);
      const online = server
        ? getServerPresence(server) === 'online'
        : Boolean(brainsForServer.some((b) => b.serverOnline));
      const missing = !server && brainsForServer.length === 0 && sharedForServer.length === 0;
      const serverName = server?.name
        || brainsForServer[0]?.serverName
        || sharedForServer[0]?.serverName
        || selectedForServer[0]?.serverName
        || serverId;

      const sessionMap = new Map<string, WorkspacePickerSessionEntry>();
      const upsert = (entry: WorkspacePickerSessionEntry, overwrite: boolean) => {
        const key = workspaceAggregateItemKey(entry.serverId, entry.sessionName);
        const existing = sessionMap.get(key);
        if (!existing || overwrite) {
          sessionMap.set(key, existing ? { ...existing, ...entry } : entry);
        }
      };

      // Priority 1 (base): currently selected items (so removed/missing items remain toggleable)
      for (const item of selectedForServer) {
        upsert({
          serverId,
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
          missing: missing || (serverId === activeServerId && online && !activeServerSessions.some((s) => s.name === item.sessionName)),
        }, false);
      }

      // Priority 2: explicit main share grants on shared-in servers (works even without globalTaskModeStore snapshot)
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

      // Priority 3: fetched REST sessions for non-active servers
      const restSessions = serverId !== activeServerId ? (fetchedSessionsByServer[serverId] ?? []) : [];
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

      // Priority 4: live globalTaskModeStore brains across all servers (beats REST snapshot)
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

      // Priority 5 (highest): live activeServerSessions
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

      const sessions = [...sessionMap.values()].filter((entry) => {
        if (!needle) return true;
        return (
          serverName.toLowerCase().includes(needle)
          || entry.displayLabel.toLowerCase().includes(needle)
          || entry.project.toLowerCase().includes(needle)
          || entry.sessionName.toLowerCase().includes(needle)
        );
      });

      if (sessions.length === 0) continue;
      result.push({
        serverId,
        serverName,
        online,
        missing,
        isSharedIn: Boolean(server?.isSharedIn),
        sessions,
      });
    }

    return result;
  }, [activeServerId, activeServerSessions, brains, deniedSharedEntryIds, fetchedSessionsByServer, query, selectedItems, servers, sharedEntries]);

  if (!open) return null;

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

        <div class="workspace-picker-search-wrap">
          <input
            ref={searchInputRef}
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
          {groups.length === 0 ? (
            <div class="workspace-picker-empty">
              {loadingServers ? t('workspace.loading_sessions') : t('workspace.picker_empty')}
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.serverId} class="workspace-picker-group" data-testid={`workspace-picker-group-${group.serverId}`}>
                <div class="workspace-picker-group-header">
                  <span
                    class={`workspace-picker-server-dot ${group.online ? 'is-online' : 'is-offline'}`}
                    aria-hidden="true"
                  />
                  <span class="workspace-picker-group-name">{group.serverName}</span>
                  {group.missing ? (
                    <span class="workspace-picker-group-status">{t('workspace.server_missing')}</span>
                  ) : !group.online ? (
                    <span class="workspace-picker-group-status">{t('workspace.server_offline')}</span>
                  ) : null}
                  <span class="workspace-picker-group-count">{group.sessions.length}</span>
                </div>
                <div class="workspace-picker-group-items">
                  {group.sessions.map((entry) => {
                    const checked = hasWorkspaceAggregateItem(selectedItems, entry.serverId, entry.sessionName);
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
            {t('workspace.picker_count', { count: selectedItems.length })}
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
