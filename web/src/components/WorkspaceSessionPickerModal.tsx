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
import {
  addExternalRelay,
  authorizeExternalRelayFromSession,
  disconnectExternalRelay,
  fetchExternalRelayServerSessions,
  fetchExternalRelayServers,
  getPcAppRelaysBridge,
  isMultiRelayClientSupported,
  listExternalRelays,
  loginExternalRelayWithPassword,
  normalizeRelayOrigin,
  saveExternalRelayApiKey,
  type ExternalRelayProfile,
} from '../multi-relay.js';
import type { SessionInfo } from '../types.js';
import {
  deriveAggregateDisplayLabel,
  hasWorkspaceAggregateItem,
  isAuthorizedWorkspaceBrain,
  isWorkspaceAggregateEligibleSessionName,
  normalizeWorkspaceAggregateRelayUrl,
  workspaceAggregateExternalServerKey,
  workspaceAggregateItemKey,
  type WorkspaceAggregateItem,
  type WorkspaceAggregateItemInput,
} from '../workspace-aggregate.js';
import { WorkspaceIcon } from './SessionActionMenuIcon.js';

const SELECTED_TAB_ID = '__selected__';

function relayDisplayLabel(relay: { origin: string; label?: string }): string {
  const trimmed = relay.label?.trim();
  if (trimmed) return trimmed;
  try {
    return new URL(relay.origin).host;
  } catch {
    return relay.origin;
  }
}

export interface WorkspacePickerSessionEntry {
  serverId: string;
  sessionName: string;
  relayUrl?: string;
  relayLabel?: string;
  displayLabel: string;
  rawLabel?: string;
  project: string;
  agentType: string;
  state: string;
  missing?: boolean;
}

export interface WorkspacePickerServerGroup {
  groupKey: string;
  serverId: string;
  serverName: string;
  relayUrl?: string;
  relayLabel?: string;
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
  primaryRelayUrl?: string | null;
  externalRelays?: readonly ExternalRelayProfile[];
  externalRelayServers?: ReadonlyMap<string, readonly UnifiedServerItem[]>;
  onExternalRelaysChanged?: (relays: ExternalRelayProfile[]) => void;
  onExternalRelayServersLoaded?: (origin: string, servers: UnifiedServerItem[]) => void;
  onExternalRelaySessionsLoaded?: (origin: string, serverId: string, sessions: SessionInfo[]) => void;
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
  primaryRelayUrl = null,
  externalRelays: externalRelaysProp,
  externalRelayServers: externalRelayServersProp,
  onExternalRelaysChanged,
  onExternalRelayServersLoaded,
  onExternalRelaySessionsLoaded,
}: WorkspaceSessionPickerModalProps) {
  const { t } = useTranslation();
  const multiRelaySupported = isMultiRelayClientSupported();
  const isPcApp = Boolean(getPcAppRelaysBridge());
  const [query, setQuery] = useState('');
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [activeRelayOrigin, setActiveRelayOrigin] = useState<string | null>(null);
  const [localRelays, setLocalRelays] = useState<ExternalRelayProfile[]>([]);
  const [localExtServers, setLocalExtServers] = useState<Map<string, UnifiedServerItem[]>>(() => new Map());
  const [loadingExtServers, setLoadingExtServers] = useState<Record<string, boolean>>({});
  const [extServerError, setExtServerError] = useState<string | null>(null);
  const [addingRelay, setAddingRelay] = useState(false);
  const [newRelayUrl, setNewRelayUrl] = useState('');
  const [newRelayLabel, setNewRelayLabel] = useState('');
  const [relayFormError, setRelayFormError] = useState<string | null>(null);
  const [cspReloadNotice, setCspReloadNotice] = useState(false);
  const [relayBusy, setRelayBusy] = useState(false);
  const [authMode, setAuthMode] = useState<'password' | 'apikey'>('password');
  const [authUsername, setAuthUsername] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authApiKey, setAuthApiKey] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [loadingByServer, setLoadingByServer] = useState<Record<string, boolean>>({});
  const [fetchedSessionsByServer, setFetchedSessionsByServer] = useState<Record<string, SessionInfo[]>>({});
  const [fetchedExtSessions, setFetchedExtSessions] = useState<Record<string, SessionInfo[]>>({});
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const wasOpenRef = useRef(false);

  const externalRelays = externalRelaysProp ?? localRelays;
  const activeExternalRelay = useMemo(
    () => (activeRelayOrigin ? externalRelays.find((r) => r.origin === activeRelayOrigin) ?? null : null),
    [activeRelayOrigin, externalRelays],
  );
  const effectiveExtServers = useMemo(() => {
    if (!activeRelayOrigin) return [] as readonly UnifiedServerItem[];
    return externalRelayServersProp?.get(activeRelayOrigin) ?? localExtServers.get(activeRelayOrigin) ?? [];
  }, [activeRelayOrigin, externalRelayServersProp, localExtServers]);

  const refreshExternalRelayList = async (): Promise<ExternalRelayProfile[]> => {
    if (!multiRelaySupported) return [];
    const list = await listExternalRelays(primaryRelayUrl);
    setLocalRelays(list);
    onExternalRelaysChanged?.(list);
    return list;
  };

  const loadExternalRelayCatalog = async (origin: string, signal?: AbortSignal) => {
    setLoadingExtServers((prev) => ({ ...prev, [origin]: true }));
    setExtServerError(null);
    try {
      const list = await fetchExternalRelayServers(origin, signal);
      if (signal?.aborted) return;
      setLocalExtServers((prev) => {
        const next = new Map(prev);
        next.set(origin, list);
        return next;
      });
      onExternalRelayServersLoaded?.(origin, list);
    } catch {
      if (!signal?.aborted) {
        setExtServerError(t('workspace.multiRelay.errorLoadServers'));
      }
    } finally {
      if (!signal?.aborted) {
        setLoadingExtServers((prev) => ({ ...prev, [origin]: false }));
      }
    }
  };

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
      setActiveRelayOrigin(null);
      setAddingRelay(false);
      setNewRelayUrl('');
      setNewRelayLabel('');
      setRelayFormError(null);
      setCspReloadNotice(false);
      setAuthError(null);
      setAuthPassword('');
      setAuthApiKey('');
      setExtServerError(null);
      setLoadingByServer({});
      return;
    }
    if (multiRelaySupported) {
      void refreshExternalRelayList();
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
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, multiRelaySupported, primaryRelayUrl]);

  // Lazily fetch external relay server catalog when switching to a connected external relay chip.
  useEffect(() => {
    if (!open || !multiRelaySupported || !activeRelayOrigin || !activeExternalRelay?.connected) return;
    const ctrl = new AbortController();
    void loadExternalRelayCatalog(activeRelayOrigin, ctrl.signal);
    return () => ctrl.abort();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, multiRelaySupported, activeRelayOrigin, activeExternalRelay?.connected]);

  // Fetch sessions for the selected external relay servers.
  const extServerIdsKey = useMemo(
    () => (activeRelayOrigin && activeExternalRelay?.connected
      ? effectiveExtServers.map((s) => s.id).join('\0')
      : ''),
    [activeRelayOrigin, activeExternalRelay?.connected, effectiveExtServers],
  );
  useEffect(() => {
    if (!open || !multiRelaySupported || !activeRelayOrigin || !activeExternalRelay?.connected) return;
    if (effectiveExtServers.length === 0) return;
    const ctrl = new AbortController();
    let cancelled = false;
    const initLoading: Record<string, boolean> = {};
    for (const srv of effectiveExtServers) {
      initLoading[workspaceAggregateExternalServerKey(activeRelayOrigin, srv.id)] = true;
    }
    setLoadingByServer((prev) => ({ ...prev, ...initLoading }));
    void Promise.allSettled(effectiveExtServers.map(async (srv) => {
      const cacheKey = workspaceAggregateExternalServerKey(activeRelayOrigin, srv.id);
      try {
        const rows = await fetchExternalRelayServerSessions(activeRelayOrigin, srv.id, ctrl.signal);
        if (cancelled) return;
        const mapped = mapRestRowsToSessionInfo(rows).filter(
          (s) => isNavigableMainSession(s) && isWorkspaceAggregateEligibleSessionName(s.name),
        );
        setFetchedExtSessions((prev) => ({ ...prev, [cacheKey]: mapped }));
        onExternalRelaySessionsLoaded?.(activeRelayOrigin, srv.id, mapped);
      } catch {
        // Ignore offline/inaccessible server
      } finally {
        if (!cancelled) {
          setLoadingByServer((prev) => ({ ...prev, [cacheKey]: false }));
        }
      }
    }));
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, multiRelaySupported, activeRelayOrigin, activeExternalRelay?.connected, extServerIdsKey]);

  const activeCatalogServers = activeRelayOrigin ? effectiveExtServers : servers;

  // Initialize activeTab on open without resetting it when parent re-renders or heartbeats arrive.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    const hasSelected = activeRelayOrigin ? false : eligibleSelectedItems.length > 0;

    setActiveTab((prev) => {
      if (justOpened) {
        return resolveDefaultTab(activeCatalogServers, activeRelayOrigin ? null : activeServerId, hasSelected);
      }
      if (prev === SELECTED_TAB_ID) {
        if (activeRelayOrigin) {
          return resolveDefaultTab(activeCatalogServers, null, false);
        }
        return eligibleSelectedItems.length > 0 ? prev : resolveDefaultTab(activeCatalogServers, activeServerId, false);
      }
      if (prev !== null && activeCatalogServers.some((s) => s.id === prev)) {
        return prev;
      }
      return resolveDefaultTab(activeCatalogServers, activeRelayOrigin ? null : activeServerId, hasSelected);
    });
  }, [open, activeCatalogServers, activeRelayOrigin, activeServerId, eligibleSelectedItems.length]);

  const restTargetIdsKey = useMemo(
    () => (activeRelayOrigin
      ? ''
      : servers
          .filter((s) => s.id !== activeServerId && !s.isSharedIn)
          .map((s) => s.id)
          .join('\0')),
    [activeRelayOrigin, servers, activeServerId],
  );

  useEffect(() => {
    if (!open || activeRelayOrigin) return;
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
  }, [open, activeRelayOrigin, restTargetIdsKey, activeServerId]);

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
      const itemRelay = normalizeWorkspaceAggregateRelayUrl(item.relayUrl, primaryRelayUrl);
      if (itemRelay === (activeRelayOrigin ?? undefined)) {
        selectedCountMap.set(item.serverId, (selectedCountMap.get(item.serverId) ?? 0) + 1);
      }
    }

    const authorizedSessionMap = new Map<string, WorkspacePickerSessionEntry>();
    const entries: Array<{ server: UnifiedServerItem; group: WorkspacePickerServerGroup; selectedCount: number }> = [];

    if (activeRelayOrigin) {
      const relayLabel = activeExternalRelay ? relayDisplayLabel(activeExternalRelay) : activeRelayOrigin;
      for (const server of effectiveExtServers) {
        const serverId = server.id;
        const online = getServerPresence(server) === 'online';
        const cacheKey = workspaceAggregateExternalServerKey(activeRelayOrigin, serverId);
        const extSessions = fetchedExtSessions[cacheKey] ?? [];
        const sessionList: WorkspacePickerSessionEntry[] = [];
        for (const s of extSessions) {
          if (!isNavigableMainSession(s) || !isWorkspaceAggregateEligibleSessionName(s.name)) continue;
          const entry: WorkspacePickerSessionEntry = {
            serverId,
            sessionName: s.name,
            relayUrl: activeRelayOrigin,
            relayLabel,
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
          };
          sessionList.push(entry);
          authorizedSessionMap.set(
            workspaceAggregateItemKey(entry.serverId, entry.sessionName, entry.relayUrl, primaryRelayUrl),
            entry,
          );
        }
        const group: WorkspacePickerServerGroup = {
          groupKey: `relay:${activeRelayOrigin}\0${serverId}`,
          serverId,
          serverName: server.name || serverId,
          relayUrl: activeRelayOrigin,
          relayLabel,
          online,
          missing: false,
          isSharedIn: Boolean(server.isSharedIn),
          sessions: sessionList,
        };
        entries.push({
          server,
          group,
          selectedCount: selectedCountMap.get(serverId) ?? 0,
        });
      }
    } else {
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
            && isAuthorizedWorkspaceBrain(b, server, {
              serversLoaded: true,
              hasWholeServerGrant: server.isSharedIn ? hasWholeGrant : false,
              allowedMainSessionNames: allowedSharedMainNames,
            }),
        );

        const sessionMap = new Map<string, WorkspacePickerSessionEntry>();
        const upsert = (entry: WorkspacePickerSessionEntry, overwrite: boolean) => {
          if (!isWorkspaceAggregateEligibleSessionName(entry.sessionName)) return;
          if (server.isSharedIn && !hasWholeGrant && !allowedSharedMainNames.has(entry.sessionName)) return;
          const key = workspaceAggregateItemKey(entry.serverId, entry.sessionName, undefined, primaryRelayUrl);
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
          groupKey: serverId,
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
    }

    // Build "Selected" view groups keyed by (relayUrl, serverId) so identical serverIds across relays never collide.
    const selectedByGroupKey = new Map<string, {
      serverId: string;
      relayUrl?: string;
      relayLabel?: string;
      sessions: WorkspacePickerSessionEntry[];
    }>();
    const orderedGroupKeys: string[] = [];
    for (const item of eligibleSelectedItems) {
      const relayUrl = normalizeWorkspaceAggregateRelayUrl(item.relayUrl, primaryRelayUrl);
      const groupKey = relayUrl ? `relay:${relayUrl}\0${item.serverId}` : item.serverId;
      if (!orderedGroupKeys.includes(groupKey)) orderedGroupKeys.push(groupKey);
      const key = workspaceAggregateItemKey(item.serverId, item.sessionName, relayUrl, primaryRelayUrl);
      const authEntry = authorizedSessionMap.get(key);
      const server = relayUrl
        ? (externalRelayServersProp?.get(relayUrl) ?? localExtServers.get(relayUrl))?.find((s) => s.id === item.serverId)
        : serverById.get(item.serverId);
      const online = server ? getServerPresence(server) === 'online' : false;
      const relayProfile = relayUrl ? externalRelays.find((r) => r.origin === relayUrl) : undefined;
      const relayLabel = relayUrl
        ? (item.relayLabel || (relayProfile ? relayDisplayLabel(relayProfile) : relayDisplayLabel({ origin: relayUrl })))
        : undefined;
      const entry: WorkspacePickerSessionEntry = authEntry ?? {
        serverId: item.serverId,
        sessionName: item.sessionName,
        ...(relayUrl ? { relayUrl } : {}),
        ...(relayLabel ? { relayLabel } : {}),
        displayLabel: deriveAggregateDisplayLabel({
          label: item.label,
          project: item.project,
          sessionName: item.sessionName,
        }),
        ...(item.label ? { rawLabel: item.label } : {}),
        project: item.project || item.sessionName,
        agentType: item.agentType || 'worker',
        state: online ? 'unknown' : 'stopped',
        missing: relayUrl ? !multiRelaySupported || !server : !server,
      };
      const existingGroup = selectedByGroupKey.get(groupKey);
      if (existingGroup) {
        existingGroup.sessions.push(entry);
      } else {
        selectedByGroupKey.set(groupKey, {
          serverId: item.serverId,
          ...(relayUrl ? { relayUrl } : {}),
          ...(relayLabel ? { relayLabel } : {}),
          sessions: [entry],
        });
      }
    }

    const builtSelectedGroups: WorkspacePickerServerGroup[] = [];
    for (const groupKey of orderedGroupKeys) {
      const bucket = selectedByGroupKey.get(groupKey);
      if (!bucket || bucket.sessions.length === 0) continue;
      const server = bucket.relayUrl
        ? (externalRelayServersProp?.get(bucket.relayUrl) ?? localExtServers.get(bucket.relayUrl))?.find((s) => s.id === bucket.serverId)
        : serverById.get(bucket.serverId);
      const fallbackItem = eligibleSelectedItems.find(
        (it) => it.serverId === bucket.serverId
          && normalizeWorkspaceAggregateRelayUrl(it.relayUrl, primaryRelayUrl) === bucket.relayUrl,
      );
      builtSelectedGroups.push({
        groupKey,
        serverId: bucket.serverId,
        serverName: server?.name || fallbackItem?.serverName || bucket.serverId,
        ...(bucket.relayUrl ? { relayUrl: bucket.relayUrl } : {}),
        ...(bucket.relayLabel ? { relayLabel: bucket.relayLabel } : {}),
        online: server ? getServerPresence(server) === 'online' : false,
        missing: bucket.relayUrl ? !multiRelaySupported || !server : !server,
        isSharedIn: Boolean(server?.isSharedIn),
        sessions: bucket.sessions,
      });
    }

    // Cross-server search groups (strictly within the active relay catalog)
    const needle = query.trim().toLowerCase();
    const builtSearchGroups: WorkspacePickerServerGroup[] = [];
    if (needle) {
      for (const { group } of entries) {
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
    }

    return {
      serverEntries: entries,
      selectedGroups: builtSelectedGroups,
      searchGroups: builtSearchGroups,
      selectedCountByServer: selectedCountMap,
      anyServerLoading: Object.values(loadingByServer).some(Boolean),
    };
  }, [
    activeExternalRelay,
    activeRelayOrigin,
    activeServerId,
    activeServerSessions,
    brains,
    deniedSharedEntryIds,
    effectiveExtServers,
    eligibleSelectedItems,
    externalRelayServersProp,
    externalRelays,
    fetchedExtSessions,
    fetchedSessionsByServer,
    loadingByServer,
    localExtServers,
    multiRelaySupported,
    primaryRelayUrl,
    query,
    servers,
    sharedEntries,
  ]);

  if (!open) return null;

  const handleAddRelaySubmit = async (e: Event) => {
    e.preventDefault();
    const normalized = normalizeRelayOrigin(newRelayUrl);
    if (!normalized) {
      setRelayFormError(t('workspace.multiRelay.errorInvalidUrl'));
      return;
    }
    setRelayBusy(true);
    setRelayFormError(null);
    setCspReloadNotice(false);
    try {
      const res = await addExternalRelay(normalized, newRelayLabel.trim() || undefined);
      if (!res.ok) {
        setRelayFormError(t('workspace.multiRelay.errorAuthFailed', { error: res.error }));
        return;
      }
      if (res.cspReloadRequired) {
        setCspReloadNotice(true);
      }
      await refreshExternalRelayList();
      setAddingRelay(false);
      setNewRelayUrl('');
      setNewRelayLabel('');
      setAuthError(null);
      setActiveTab(null);
      setActiveRelayOrigin(res.origin);
    } finally {
      setRelayBusy(false);
    }
  };

  const handleDesktopSessionAuth = async (origin: string) => {
    setRelayBusy(true);
    setAuthError(null);
    try {
      const res = await authorizeExternalRelayFromSession(origin);
      if (!res.ok) {
        setAuthError(t('workspace.multiRelay.errorAuthFailed', { error: res.error }));
        return;
      }
      await refreshExternalRelayList();
      void loadExternalRelayCatalog(origin);
    } finally {
      setRelayBusy(false);
    }
  };

  const handlePasswordAuthSubmit = async (e: Event, origin: string) => {
    e.preventDefault();
    setRelayBusy(true);
    setAuthError(null);
    try {
      const res = await loginExternalRelayWithPassword(origin, authUsername, authPassword);
      if (!res.ok) {
        setAuthError(t('workspace.multiRelay.errorAuthFailed', { error: res.error }));
        return;
      }
      setAuthPassword('');
      await refreshExternalRelayList();
      void loadExternalRelayCatalog(origin);
    } finally {
      setRelayBusy(false);
    }
  };

  const handleApiKeyAuthSubmit = async (e: Event, origin: string) => {
    e.preventDefault();
    setRelayBusy(true);
    setAuthError(null);
    try {
      const res = await saveExternalRelayApiKey(origin, authApiKey);
      if (!res.ok) {
        setAuthError(t('workspace.multiRelay.errorAuthFailed', { error: res.error }));
        return;
      }
      setAuthApiKey('');
      await refreshExternalRelayList();
      void loadExternalRelayCatalog(origin);
    } finally {
      setRelayBusy(false);
    }
  };

  const handleDisconnectRelay = async (origin: string) => {
    setRelayBusy(true);
    setAuthError(null);
    setExtServerError(null);
    try {
      const res = await disconnectExternalRelay(origin);
      if (!res.ok) {
        setExtServerError(t('workspace.multiRelay.errorDisconnectFailed'));
        return;
      }
      setLocalExtServers((prev) => {
        const next = new Map(prev);
        next.delete(origin);
        return next;
      });
      await refreshExternalRelayList();
    } finally {
      setRelayBusy(false);
    }
  };

  const needle = query.trim();
  const isSearching = needle.length > 0;
  const showingExternalAuth = Boolean(activeRelayOrigin && (!activeExternalRelay || !activeExternalRelay.connected));
  const effectiveTab = activeTab ?? resolveDefaultTab(
    activeCatalogServers,
    activeRelayOrigin ? null : activeServerId,
    activeRelayOrigin ? false : eligibleSelectedItems.length > 0,
  );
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

  const loadingKeyForActiveTab = activeRelayOrigin && effectiveTab && effectiveTab !== SELECTED_TAB_ID
    ? workspaceAggregateExternalServerKey(activeRelayOrigin, effectiveTab)
    : effectiveTab;
  const isSelectedServerLoading = Boolean(
    !isSearching
    && (
      (activeRelayOrigin && loadingExtServers[activeRelayOrigin])
      || (loadingKeyForActiveTab && loadingKeyForActiveTab !== SELECTED_TAB_ID && loadingByServer[loadingKeyForActiveTab])
    ),
  );
  const emptyMessage = extServerError
    ? extServerError
    : isSearching
      ? (anyServerLoading ? t('workspace.loading_sessions') : t('workspace.picker_empty'))
      : isSelectedServerLoading
        ? t('workspace.loading_sessions')
        : activeRelayOrigin && activeExternalRelay?.connected && effectiveExtServers.length === 0
          ? t('workspace.multiRelay.noServers')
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

        {multiRelaySupported && (
          <div
            class="workspace-picker-relays"
            role="tablist"
            aria-label={t('workspace.multiRelay.relaysLabel')}
            data-testid="workspace-picker-relays"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeRelayOrigin === null && !addingRelay}
              data-testid="workspace-picker-relay-primary"
              class={`workspace-picker-relay-chip${activeRelayOrigin === null && !addingRelay ? ' is-active' : ''}`}
              onClick={() => {
                setAddingRelay(false);
                setActiveRelayOrigin(null);
                setActiveTab(null);
                setQuery('');
                setExtServerError(null);
                setAuthError(null);
              }}
            >
              <span class="workspace-picker-server-dot is-online" aria-hidden="true" />
              <span class="workspace-picker-tab-name">{t('workspace.multiRelay.primaryRelay')}</span>
            </button>
            {externalRelays.map((relay) => {
              const isSelected = activeRelayOrigin === relay.origin && !addingRelay;
              const chipLabel = relayDisplayLabel(relay);
              return (
                <button
                  key={relay.origin}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  data-testid={`workspace-picker-relay-${encodeURIComponent(relay.origin)}`}
                  class={`workspace-picker-relay-chip${isSelected ? ' is-active' : ''}`}
                  title={relay.origin}
                  onClick={() => {
                    setAddingRelay(false);
                    setActiveRelayOrigin(relay.origin);
                    setActiveTab(null);
                    setQuery('');
                    setExtServerError(null);
                    setAuthError(null);
                  }}
                >
                  <span
                    class={`workspace-picker-server-dot ${relay.connected ? 'is-online' : 'is-offline'}`}
                    aria-hidden="true"
                  />
                  <span class="workspace-picker-tab-name">{chipLabel}</span>
                </button>
              );
            })}
            <button
              type="button"
              data-testid="workspace-picker-add-relay"
              class={`workspace-picker-relay-chip is-add${addingRelay ? ' is-active' : ''}`}
              onClick={() => {
                setAddingRelay((prev) => !prev);
                setRelayFormError(null);
                setCspReloadNotice(false);
              }}
            >
              ＋ {t('workspace.multiRelay.addRelay')}
            </button>
          </div>
        )}

        {multiRelaySupported && cspReloadNotice && (
          <div class="workspace-picker-relay-hint" data-testid="workspace-picker-csp-hint">
            {t('workspace.multiRelay.cspReloadHint')}
          </div>
        )}

        {multiRelaySupported && addingRelay && (
          <form
            class="workspace-picker-relay-form"
            data-testid="workspace-picker-add-relay-form"
            onSubmit={handleAddRelaySubmit}
          >
            <input
              type="url"
              class="workspace-picker-search"
              data-testid="workspace-picker-relay-url-input"
              placeholder={t('workspace.multiRelay.relayUrlPlaceholder')}
              aria-label={t('workspace.multiRelay.relayUrlLabel')}
              value={newRelayUrl}
              onInput={(e) => setNewRelayUrl((e.currentTarget as HTMLInputElement).value)}
              disabled={relayBusy}
            />
            <input
              type="text"
              class="workspace-picker-search"
              data-testid="workspace-picker-relay-label-input"
              placeholder={t('workspace.multiRelay.relayLabelPlaceholder')}
              aria-label={t('workspace.multiRelay.relayLabelLabel')}
              value={newRelayLabel}
              onInput={(e) => setNewRelayLabel((e.currentTarget as HTMLInputElement).value)}
              disabled={relayBusy}
            />
            {relayFormError && (
              <div class="workspace-picker-relay-error" role="alert">{relayFormError}</div>
            )}
            <div class="workspace-picker-relay-actions">
              <button
                type="button"
                class="workspace-picker-relay-link-btn"
                onClick={() => {
                  setAddingRelay(false);
                  setRelayFormError(null);
                }}
                disabled={relayBusy}
              >
                {t('workspace.multiRelay.cancel')}
              </button>
              <button
                type="submit"
                class="ask-btn-submit"
                data-testid="workspace-picker-relay-submit"
                disabled={relayBusy}
              >
                {t('workspace.multiRelay.addAndConnect')}
              </button>
            </div>
          </form>
        )}

        {multiRelaySupported && !addingRelay && activeRelayOrigin && activeExternalRelay && (
          <div class="workspace-picker-relay-bar" data-testid="workspace-picker-relay-bar">
            <span class="workspace-picker-relay-bar-origin" title={activeRelayOrigin}>
              {activeExternalRelay.connected
                ? t('workspace.multiRelay.connected')
                : t('workspace.multiRelay.needsSignIn')}
              {' · '}
              {activeRelayOrigin}
            </span>
            <span class="workspace-picker-relay-bar-actions">
              {activeExternalRelay.connected && (
                <button
                  type="button"
                  class="workspace-picker-relay-link-btn"
                  data-testid="workspace-picker-relay-refresh"
                  onClick={() => void loadExternalRelayCatalog(activeRelayOrigin)}
                  disabled={relayBusy || Boolean(loadingExtServers[activeRelayOrigin])}
                >
                  {t('workspace.multiRelay.refresh')}
                </button>
              )}
              <button
                type="button"
                class="workspace-picker-relay-link-btn is-danger"
                data-testid="workspace-picker-relay-disconnect"
                onClick={() => void handleDisconnectRelay(activeRelayOrigin)}
                disabled={relayBusy}
              >
                {t('workspace.multiRelay.disconnect')}
              </button>
            </span>
          </div>
        )}

        {multiRelaySupported && !addingRelay && showingExternalAuth && activeRelayOrigin && (
          <div class="workspace-picker-relay-auth" data-testid="workspace-picker-relay-auth">
            <h4 class="workspace-picker-relay-auth-title">
              {t('workspace.multiRelay.connectTitle', {
                relay: activeExternalRelay ? relayDisplayLabel(activeExternalRelay) : activeRelayOrigin,
              })}
            </h4>
            {isPcApp && (
              <button
                type="button"
                class="ask-btn-submit"
                data-testid="workspace-picker-relay-desktop-auth"
                onClick={() => void handleDesktopSessionAuth(activeRelayOrigin)}
                disabled={relayBusy}
              >
                {t('workspace.multiRelay.useDesktopSession')}
              </button>
            )}
            <div class="workspace-picker-relay-auth-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={authMode === 'password'}
                class={`workspace-picker-relay-chip${authMode === 'password' ? ' is-active' : ''}`}
                onClick={() => {
                  setAuthMode('password');
                  setAuthError(null);
                }}
              >
                {t('workspace.multiRelay.tabPassword')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={authMode === 'apikey'}
                class={`workspace-picker-relay-chip${authMode === 'apikey' ? ' is-active' : ''}`}
                onClick={() => {
                  setAuthMode('apikey');
                  setAuthError(null);
                }}
              >
                {t('workspace.multiRelay.tabApiKey')}
              </button>
            </div>
            {authMode === 'password' ? (
              <form
                onSubmit={(e) => void handlePasswordAuthSubmit(e, activeRelayOrigin)}
                style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}
              >
                <input
                  type="text"
                  class="workspace-picker-search"
                  data-testid="workspace-picker-relay-username"
                  placeholder={t('workspace.multiRelay.usernamePlaceholder')}
                  value={authUsername}
                  onInput={(e) => setAuthUsername((e.currentTarget as HTMLInputElement).value)}
                  disabled={relayBusy}
                />
                <input
                  type="password"
                  class="workspace-picker-search"
                  data-testid="workspace-picker-relay-password"
                  placeholder={t('workspace.multiRelay.passwordPlaceholder')}
                  value={authPassword}
                  onInput={(e) => setAuthPassword((e.currentTarget as HTMLInputElement).value)}
                  disabled={relayBusy}
                />
                <div class="workspace-picker-relay-actions">
                  <button
                    type="submit"
                    class="ask-btn-submit"
                    data-testid="workspace-picker-relay-login-submit"
                    disabled={relayBusy}
                  >
                    {t('workspace.multiRelay.signIn')}
                  </button>
                </div>
              </form>
            ) : (
              <form
                onSubmit={(e) => void handleApiKeyAuthSubmit(e, activeRelayOrigin)}
                style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}
              >
                <input
                  type="password"
                  class="workspace-picker-search"
                  data-testid="workspace-picker-relay-apikey-input"
                  placeholder={t('workspace.multiRelay.apiKeyPlaceholder')}
                  value={authApiKey}
                  onInput={(e) => setAuthApiKey((e.currentTarget as HTMLInputElement).value)}
                  disabled={relayBusy}
                />
                <div class="workspace-picker-relay-actions">
                  <button
                    type="submit"
                    class="ask-btn-submit"
                    data-testid="workspace-picker-relay-apikey-submit"
                    disabled={relayBusy}
                  >
                    {t('workspace.multiRelay.saveKey')}
                  </button>
                </div>
              </form>
            )}
            {authError && (
              <div class="workspace-picker-relay-error" role="alert" data-testid="workspace-picker-relay-auth-error">
                {authError}
              </div>
            )}
          </div>
        )}

        {!showingExternalAuth && (serverEntries.length > 0 || eligibleSelectedItems.length > 0) && (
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
                  key={group.groupKey}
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

        {!showingExternalAuth && (
          <>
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
                  <div key={group.groupKey} class="workspace-picker-group" data-testid={`workspace-picker-group-${group.serverId}`}>
                    <div class="workspace-picker-group-header">
                      <span
                        class={`workspace-picker-server-dot ${group.online ? 'is-online' : 'is-offline'}`}
                        aria-hidden="true"
                      />
                      <span class="workspace-picker-group-name">{group.serverName}</span>
                      {group.relayUrl && (
                        <span class="workspace-picker-relay-badge" title={group.relayUrl}>
                          {group.relayLabel || relayDisplayLabel({ origin: group.relayUrl })}
                        </span>
                      )}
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
                        const checked = hasWorkspaceAggregateItem(
                          eligibleSelectedItems,
                          entry.serverId,
                          entry.sessionName,
                          entry.relayUrl,
                          primaryRelayUrl,
                        );
                        const badge = getAgentBadgeConfig(entry.agentType);
                        const working = isWorkingSessionState(entry.state);
                        const itemKey = workspaceAggregateItemKey(entry.serverId, entry.sessionName, entry.relayUrl, primaryRelayUrl);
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
                              ...(entry.relayUrl ? { relayUrl: entry.relayUrl } : {}),
                              ...(entry.relayLabel ? { relayLabel: entry.relayLabel } : {}),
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
          </>
        )}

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
