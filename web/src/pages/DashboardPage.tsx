import { useState, useEffect, useMemo, useRef } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { ApiKeyManager, type ApiKeyInfo } from '../components/ApiKeyManager.js';
import { ServerList, type ServerCliControlViewState } from '../components/ServerList.js';
import { GettingStarted } from '../components/GettingStarted.js';
import {
  DashboardControlledNodesCard,
  DashboardMobileDesktopPromptCard,
} from '../components/DashboardMobileGuides.js';
import { LanguageSwitcher } from '../components/LanguageSwitcher.js';
import { VoiceLanguageSwitcher } from '../components/VoiceLanguageSwitcher.js';
import { PasskeyManager } from '../components/PasskeyManager.js';
import { DeleteAccount } from '../components/DeleteAccount.js';
import { SharedEntriesPanel } from '../components/SharedEntriesPanel.js';
import { ProPrestigeButton } from '../components/ProBadge.js';
import { useNativeProUnlocked } from '../hooks/useNativeProUnlocked.js';
import { hasNativeProPlugin, openNativeProPaywall, openNativeProSettings } from '../pro-extension.js';
import {
  apiFetch,
  getServerCliControl,
  resolveExplicitTargetAccountScope,
  updateMyServerPrivateDevicePolicy,
  updateServerCliControl,
  updateServerRemark,
  type SharedEntrySummary,
} from '../api.js';

export type DashboardTab = 'devices' | 'keys' | 'account';

interface Props {
  servers?: ServerInfo[];
  onSelectServer: (serverId: string, serverName: string) => void;
  onDeleteServer?: (server: ServerInfo) => void;
  onUpdateServerRemark?: (server: ServerInfo, remark: string | null) => Promise<void> | void;
  onLogout: () => void;
  onOpenUsageSummary: () => void;
  onOpenControlledNodes?: () => void;
  onOpenDownloads?: () => void;
  isMobile?: boolean;
  onServersLoaded?: (servers: ServerInfo[], options?: { requestStartedAt?: number }) => void;
  serverInventoryVersion?: number;
  serverInventoryRequestStartedAt?: number;
  sharedEntries: SharedEntrySummary[];
  deniedSharedEntryIds?: ReadonlySet<string>;
  noAvailableServers?: boolean;
  sharedEntriesLoading: boolean;
  sharedEntriesLoaded: boolean;
  sharedEntriesError: string | null;
  openingSharedEntryId: string | null;
  onOpenSharedEntry: (entry: SharedEntrySummary) => void;
  onRefreshSharedEntries: () => void;
  onTogglePrivateDeviceBlock?: (serverId: string, blockPrivateDevices: boolean) => Promise<void> | void;
  proUnlocked?: boolean;
  nativeProSupported?: boolean;
  onOpenPro?: () => void;
  requestedTab?: { tab: DashboardTab; nonce: number; focusServerId?: string | null } | null;
}

interface ServerInfo {
  id: string;
  name: string;
  remark?: string | null;
  status: string;
  lastHeartbeatAt: number | null;
  daemonVersion?: string | null;
  latestDaemonVersion?: string | null;
  createdAt: number;
  isOwner?: boolean;
  blockMyPrivateDevices?: boolean;
  cliControlEnabled?: boolean;
  cliControlAutoUnlockEnabled?: boolean;
  cliControlTeamIds?: string[] | null;
  defaultCliControlTeamIds?: string[];
  cliControlRuntimeStatus?: import('../api.js').CliControlRuntimeStatus;
  accountUserId?: string;
  accountBadge?: string;
}

const TAB_ORDER: DashboardTab[] = ['devices', 'keys', 'account'];

interface CliControlServerPolicy {
  cliControlEnabled?: boolean;
  cliControlAutoUnlockEnabled?: boolean;
  cliControlTeamIds?: string[] | null;
  defaultCliControlTeamIds?: string[];
  cliControlRuntimeStatus?: import('../api.js').CliControlRuntimeStatus;
}

function serializeExternalCliPolicy(s: CliControlServerPolicy): string {
  return JSON.stringify([
    s.cliControlEnabled === true,
    s.cliControlAutoUnlockEnabled === true,
    s.cliControlTeamIds ?? null,
    s.defaultCliControlTeamIds ?? null,
    s.cliControlRuntimeStatus ?? null,
  ]);
}

function extractCliPolicy(s: CliControlServerPolicy): CliControlServerPolicy {
  const enabled = s.cliControlEnabled === true;
  return {
    cliControlEnabled: enabled,
    cliControlAutoUnlockEnabled: enabled && s.cliControlAutoUnlockEnabled === true,
    cliControlTeamIds: s.cliControlTeamIds,
    defaultCliControlTeamIds: s.defaultCliControlTeamIds,
    cliControlRuntimeStatus: s.cliControlRuntimeStatus,
  };
}

export function DashboardPage({
  servers: externalServers,
  onSelectServer,
  onDeleteServer,
  onUpdateServerRemark,
  onLogout,
  onOpenUsageSummary,
  onOpenControlledNodes,
  onOpenDownloads,
  isMobile = false,
  onServersLoaded,
  serverInventoryVersion,
  serverInventoryRequestStartedAt,
  sharedEntries,
  deniedSharedEntryIds,
  noAvailableServers = false,
  sharedEntriesLoading,
  sharedEntriesLoaded,
  sharedEntriesError,
  openingSharedEntryId,
  onOpenSharedEntry,
  onRefreshSharedEntries,
  onTogglePrivateDeviceBlock,
  proUnlocked: proUnlockedProp,
  nativeProSupported: nativeProSupportedProp,
  onOpenPro,
  requestedTab = null,
}: Props) {
  const { t } = useTranslation();
  const resolvedProUnlocked = useNativeProUnlocked(proUnlockedProp);
  const resolvedNativeProSupported = nativeProSupportedProp ?? hasNativeProPlugin();
  const showDashboardProBtn = resolvedNativeProSupported || resolvedProUnlocked;
  const [servers, setServers] = useState<ServerInfo[]>(externalServers ?? []);
  const [cliControlStateByServer, setCliControlStateByServer] = useState<Record<string, ServerCliControlViewState>>({});
  const [keys, setKeys] = useState<ApiKeyInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<DashboardTab>(() => requestedTab?.tab ?? 'devices');
  const [visitedTabs, setVisitedTabs] = useState<Set<DashboardTab>>(() => new Set([requestedTab?.tab ?? 'devices']));
  const [pendingFocus, setPendingFocus] = useState<{ serverId: string; nonce: number } | null>(() =>
    requestedTab?.tab === 'devices' && requestedTab.focusServerId
      ? { serverId: requestedTab.focusServerId, nonce: requestedTab.nonce }
      : null,
  );
  const lastRequestedTabNonceRef = useRef<number | null>(requestedTab?.nonce ?? null);
  const tabRefs = useRef<Partial<Record<DashboardTab, HTMLButtonElement | null>>>({});
  const cliControlConfirmTimersRef = useRef<Record<string, number>>({});
  const serversRef = useRef<ServerInfo[]>(servers);
  serversRef.current = servers;
  const cliControlStateRef = useRef<Record<string, ServerCliControlViewState>>(cliControlStateByServer);
  cliControlStateRef.current = cliControlStateByServer;
  const cliControlEpochRef = useRef<Record<string, number>>({});
  const pendingCliControlRef = useRef<Record<string, { epoch: number }>>({});
  const confirmedCliControlRef = useRef<Record<string, CliControlServerPolicy>>({});
  const lastExternalCliSigRef = useRef<Record<string, string>>({});
  const lastCliWriteAtRef = useRef<Record<string, number>>({});
  const authRefreshSeqRef = useRef<Record<string, number>>({});
  const prevInventoryVersionRef = useRef<number | undefined>(serverInventoryVersion);

  const currentCliControlEpoch = (serverId: string): number => cliControlEpochRef.current[serverId] ?? 0;
  const bumpCliControlEpoch = (serverId: string): number => {
    const next = currentCliControlEpoch(serverId) + 1;
    cliControlEpochRef.current[serverId] = next;
    return next;
  };

  const syncCliControlStateFromServers = (nextServers: ServerInfo[]) => {
    setCliControlStateByServer((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const srv of nextServers) {
        if (srv.cliControlRuntimeStatus !== undefined && prev[srv.id] && prev[srv.id].runtimeStatus !== srv.cliControlRuntimeStatus) {
          next[srv.id] = { ...prev[srv.id], runtimeStatus: srv.cliControlRuntimeStatus };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  };

  const selectTab = (nextTab: DashboardTab) => {
    setActiveTab(nextTab);
    setVisitedTabs((prev) => {
      if (prev.has(nextTab)) return prev;
      const next = new Set(prev);
      next.add(nextTab);
      return next;
    });
    if (nextTab !== 'devices') {
      setPendingFocus(null);
    }
  };

  useEffect(() => {
    if (!requestedTab) return;
    if (lastRequestedTabNonceRef.current === requestedTab.nonce) return;
    lastRequestedTabNonceRef.current = requestedTab.nonce;
    selectTab(requestedTab.tab);
    if (requestedTab.tab === 'devices' && requestedTab.focusServerId) {
      setPendingFocus({ serverId: requestedTab.focusServerId, nonce: requestedTab.nonce });
    } else {
      setPendingFocus(null);
    }
  }, [requestedTab]);

  useEffect(() => {
    return () => {
      for (const timer of Object.values(cliControlConfirmTimersRef.current)) {
        window.clearTimeout(timer);
      }
      cliControlConfirmTimersRef.current = {};
    };
  }, []);

  useEffect(() => {
    if (!externalServers) return;
    const prevVersion = prevInventoryVersionRef.current;
    const isVersioned = serverInventoryVersion !== undefined;
    const versionChanged = isVersioned && serverInventoryVersion !== prevVersion;
    prevInventoryVersionRef.current = serverInventoryVersion;

    const currentById = new Map(serversRef.current.map((s) => [s.id, s]));
    const mergedServers = externalServers.map((ext) => {
      const extSig = serializeExternalCliPolicy(ext);
      const prevSig = lastExternalCliSigRef.current[ext.id];
      const existing = currentById.get(ext.id);
      if (pendingCliControlRef.current[ext.id] && existing) {
        return { ...ext, ...extractCliPolicy(existing) };
      }
      if (isVersioned) {
        if (versionChanged) {
          const lastWriteAt = lastCliWriteAtRef.current[ext.id];
          const isPreWriteSnapshot =
            serverInventoryRequestStartedAt !== undefined
            && lastWriteAt !== undefined
            && serverInventoryRequestStartedAt < lastWriteAt;
          if (!isPreWriteSnapshot) {
            const freshPolicy = extractCliPolicy(ext);
            lastExternalCliSigRef.current[ext.id] = extSig;
            confirmedCliControlRef.current[ext.id] = freshPolicy;
            authRefreshSeqRef.current[ext.id] = (authRefreshSeqRef.current[ext.id] ?? 0) + 1;
            return { ...ext, ...freshPolicy };
          }
        }
        // Keep authoritative confirmed/existing policy across rejected pre-write versions
        // and same-version heartbeat replays while still updating non-policy host fields.
        const keepSource = confirmedCliControlRef.current[ext.id] ?? existing;
        return keepSource ? { ...ext, ...extractCliPolicy(keepSource) } : { ...ext, ...extractCliPolicy(ext) };
      }
      const confirmed = confirmedCliControlRef.current[ext.id];
      if (confirmed && prevSig !== undefined && extSig === prevSig) {
        return { ...ext, ...extractCliPolicy(confirmed) };
      }
      lastExternalCliSigRef.current[ext.id] = extSig;
      if (confirmed && prevSig !== undefined && extSig !== prevSig) {
        delete confirmedCliControlRef.current[ext.id];
      }
      return { ...ext, ...extractCliPolicy(ext) };
    });
    setServers(mergedServers);
    syncCliControlStateFromServers(mergedServers);
  }, [externalServers, serverInventoryVersion, serverInventoryRequestStartedAt]);

  const loadData = async () => {
    const startEpochs = { ...cliControlEpochRef.current };
    const startPending = new Set(Object.keys(pendingCliControlRef.current));
    const loadStartedAt = Date.now();
    try {
      const [serverRes, keyRes] = await Promise.all([
        apiFetch<{ servers: ServerInfo[] }>('/api/server'),
        apiFetch<{ keys: ApiKeyInfo[] }>('/api/auth/user/me/keys'),
      ]);
      const preservedCompanions = (externalServers ?? []).filter(
        (s) => Boolean(s.accountUserId) && !serverRes.servers.some((p) => p.id === s.id),
      );
      const currentById = new Map(serversRef.current.map((s) => [s.id, s]));
      const mergedPrimaryServers = serverRes.servers.map((srv) => {
        const epochChanged = currentCliControlEpoch(srv.id) !== (startEpochs[srv.id] ?? 0);
        const isPending = Boolean(pendingCliControlRef.current[srv.id]);
        const lastWriteAt = lastCliWriteAtRef.current[srv.id];
        const racedWithWrite = epochChanged
          || isPending
          || startPending.has(srv.id)
          || (lastWriteAt !== undefined && loadStartedAt < lastWriteAt);
        if (racedWithWrite) {
          const keepSource = confirmedCliControlRef.current[srv.id] ?? currentById.get(srv.id);
          return keepSource ? { ...srv, ...extractCliPolicy(keepSource) } : { ...srv, ...extractCliPolicy(srv) };
        }
        const freshPolicy = extractCliPolicy(srv);
        confirmedCliControlRef.current[srv.id] = freshPolicy;
        lastExternalCliSigRef.current[srv.id] = serializeExternalCliPolicy(freshPolicy);
        authRefreshSeqRef.current[srv.id] = (authRefreshSeqRef.current[srv.id] ?? 0) + 1;
        return { ...srv, ...freshPolicy };
      });
      const combinedServers = preservedCompanions.length > 0
        ? [...mergedPrimaryServers, ...preservedCompanions]
        : mergedPrimaryServers;
      setServers(combinedServers);
      syncCliControlStateFromServers(combinedServers);
      onServersLoaded?.(mergedPrimaryServers, { requestStartedAt: loadStartedAt });
      setKeys(keyRes.keys);
    } catch (err) {
      console.error('Failed to load dashboard data:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  useEffect(() => {
    const enabledOwned = servers.filter((s) => s.isOwner !== false && s.cliControlEnabled === true);
    for (const s of enabledOwned) {
      const existing = cliControlStateByServer[s.id];
      if (existing?.availableTeams !== undefined || existing?.loading || existing?.loadAttempted) continue;
      if (pendingCliControlRef.current[s.id]) continue;
      const fetchEpoch = currentCliControlEpoch(s.id);
      const startAuthSeq = authRefreshSeqRef.current[s.id] ?? 0;
      setCliControlStateByServer((prev) => ({
        ...prev,
        [s.id]: { ...prev[s.id], loading: true, loadAttempted: true, error: null },
      }));
      void getServerCliControl(s.id)
        .then((res) => {
          if (currentCliControlEpoch(s.id) !== fetchEpoch || pendingCliControlRef.current[s.id]) return;
          const policyStillFresh = (authRefreshSeqRef.current[s.id] ?? 0) === startAuthSeq;
          const nextPolicy: CliControlServerPolicy = {
            cliControlEnabled: res.enabled,
            cliControlAutoUnlockEnabled: res.enabled && res.autoUnlockEnabled === true,
            cliControlTeamIds: res.teamIds,
            defaultCliControlTeamIds: res.defaultTeamIds,
            cliControlRuntimeStatus: res.runtimeStatus,
          };
          if (policyStillFresh) {
            confirmedCliControlRef.current[s.id] = nextPolicy;
          }
          setCliControlStateByServer((prev) => ({
            ...prev,
            [s.id]: {
              ...prev[s.id],
              availableTeams: res.availableTeams,
              hostHasBoundGroups: res.hostHasBoundGroups === true,
              ...(policyStillFresh ? { runtimeStatus: res.runtimeStatus } : {}),
              loading: false,
              loadAttempted: true,
              error: null,
            },
          }));
          if (policyStillFresh) {
            setServers((prev) => prev.map((srv) => (
              srv.id === s.id
                ? { ...srv, ...nextPolicy }
                : srv
            )));
          }
        })
        .catch(() => {
          if (currentCliControlEpoch(s.id) !== fetchEpoch || pendingCliControlRef.current[s.id]) return;
          setCliControlStateByServer((prev) => ({
            ...prev,
            [s.id]: { ...prev[s.id], loading: false, loadAttempted: true, error: t('server.cli_control_save_failed') },
          }));
        });
    }
  }, [servers]);

  const handleUpdateRemark = async (server: ServerInfo, remark: string | null) => {
    if (onUpdateServerRemark) {
      await onUpdateServerRemark(server, remark);
      return;
    }
    const scope = resolveExplicitTargetAccountScope(
      server.accountUserId,
      Boolean(server.accountBadge),
    );
    const saved = await updateServerRemark(server.id, remark, scope ?? undefined);
    setServers((prev) => prev.map((srv) => (
      srv.id === server.id ? { ...srv, remark: saved } : srv
    )));
  };

  const handleUpdateCliControl = async (
    serverId: string,
    enabled: boolean,
    teamIds?: string[],
    autoUnlockEnabled?: boolean,
  ) => {
    const mutationEpoch = bumpCliControlEpoch(serverId);
    const prevTimer = cliControlConfirmTimersRef.current[serverId];
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
      delete cliControlConfirmTimersRef.current[serverId];
    }
    const prevSrv = serversRef.current.find((srv) => srv.id === serverId);
    const rollbackPolicy = prevSrv ? extractCliPolicy(prevSrv) : undefined;
    const rollbackView = cliControlStateRef.current[serverId];
    const optimisticAutoUnlock = enabled
      ? (autoUnlockEnabled ?? (prevSrv?.cliControlEnabled === true ? prevSrv?.cliControlAutoUnlockEnabled === true : false))
      : false;
    const optimisticTeamIds = teamIds !== undefined ? teamIds : prevSrv?.cliControlTeamIds;

    const prevWriteAt = lastCliWriteAtRef.current[serverId];
    const writeStartAt = Date.now();
    lastCliWriteAtRef.current[serverId] = writeStartAt;
    pendingCliControlRef.current[serverId] = { epoch: mutationEpoch };
    setCliControlStateByServer((prev) => ({
      ...prev,
      [serverId]: { ...prev[serverId], saving: true, error: null },
    }));
    setServers((prev) => prev.map((srv) => (
      srv.id === serverId
        ? {
            ...srv,
            cliControlEnabled: enabled,
            cliControlAutoUnlockEnabled: optimisticAutoUnlock,
            ...(optimisticTeamIds !== undefined ? { cliControlTeamIds: optimisticTeamIds } : {}),
          }
        : srv
    )));

    try {
      const res = await updateServerCliControl(serverId, {
        enabled,
        ...(teamIds !== undefined ? { teamIds } : {}),
        ...(autoUnlockEnabled !== undefined ? { autoUnlockEnabled } : {}),
      });
      if (currentCliControlEpoch(serverId) !== mutationEpoch) return;
      delete pendingCliControlRef.current[serverId];
      lastCliWriteAtRef.current[serverId] = Math.max(writeStartAt, Date.now());
      const committedPolicy: CliControlServerPolicy = {
        cliControlEnabled: res.enabled,
        cliControlAutoUnlockEnabled: res.enabled && res.autoUnlockEnabled === true,
        cliControlTeamIds: res.teamIds,
        defaultCliControlTeamIds: res.defaultTeamIds,
        cliControlRuntimeStatus: res.runtimeStatus,
      };
      confirmedCliControlRef.current[serverId] = committedPolicy;
      setCliControlStateByServer((prev) => ({
        ...prev,
        [serverId]: {
          ...prev[serverId],
          availableTeams: res.availableTeams,
          hostHasBoundGroups: res.hostHasBoundGroups === true,
          runtimeStatus: res.runtimeStatus,
          saving: false,
          loading: false,
          loadAttempted: true,
          error: null,
        },
      }));
      setServers((prev) => prev.map((srv) => (
        srv.id === serverId
          ? { ...srv, ...committedPolicy }
          : srv
      )));
      if (res.enabled && res.runtimeStatus !== 'active') {
        const refreshEpoch = mutationEpoch;
        cliControlConfirmTimersRef.current[serverId] = window.setTimeout(() => {
          delete cliControlConfirmTimersRef.current[serverId];
          const confirmAuthSeq = authRefreshSeqRef.current[serverId] ?? 0;
          void getServerCliControl(serverId)
            .then((fresh) => {
              if (currentCliControlEpoch(serverId) !== refreshEpoch || pendingCliControlRef.current[serverId]) return;
              const policyStillFresh = (authRefreshSeqRef.current[serverId] ?? 0) === confirmAuthSeq;
              const freshPolicy: CliControlServerPolicy = {
                cliControlEnabled: fresh.enabled,
                cliControlAutoUnlockEnabled: fresh.enabled && fresh.autoUnlockEnabled === true,
                cliControlTeamIds: fresh.teamIds,
                defaultCliControlTeamIds: fresh.defaultTeamIds,
                cliControlRuntimeStatus: fresh.runtimeStatus,
              };
              if (policyStillFresh) {
                confirmedCliControlRef.current[serverId] = freshPolicy;
              }
              setCliControlStateByServer((prev) => ({
                ...prev,
                [serverId]: {
                  ...prev[serverId],
                  availableTeams: fresh.availableTeams,
                  hostHasBoundGroups: fresh.hostHasBoundGroups === true,
                  ...(policyStillFresh ? { runtimeStatus: fresh.runtimeStatus } : {}),
                },
              }));
              if (policyStillFresh) {
                setServers((prev) => prev.map((srv) => (
                  srv.id === serverId
                    ? { ...srv, ...freshPolicy }
                    : srv
                )));
              }
            })
            .catch(() => {});
        }, 450);
      }
    } catch {
      if (currentCliControlEpoch(serverId) !== mutationEpoch) return;
      delete pendingCliControlRef.current[serverId];
      if (prevWriteAt === undefined) {
        delete lastCliWriteAtRef.current[serverId];
      } else {
        lastCliWriteAtRef.current[serverId] = prevWriteAt;
      }
      if (rollbackPolicy) {
        confirmedCliControlRef.current[serverId] = rollbackPolicy;
        setServers((prev) => prev.map((srv) => (
          srv.id === serverId ? { ...srv, ...rollbackPolicy } : srv
        )));
      }
      setCliControlStateByServer((prev) => ({
        ...prev,
        [serverId]: {
          ...rollbackView,
          saving: false,
          loading: false,
          loadAttempted: rollbackView?.availableTeams !== undefined,
          error: t('server.cli_control_save_failed'),
        },
      }));
    }
  };

  const groupServers = useMemo(() => servers.filter((s) => s.isOwner === false), [servers]);
  const handleTogglePrivateDeviceBlock = async (serverId: string, blockPrivateDevices: boolean) => {
    if (onTogglePrivateDeviceBlock) {
      await onTogglePrivateDeviceBlock(serverId, blockPrivateDevices);
    } else {
      const res = await updateMyServerPrivateDevicePolicy(serverId, blockPrivateDevices);
      setServers((prev) => prev.map((srv) => (
        srv.id === serverId ? { ...srv, blockMyPrivateDevices: res.blockPrivateDevices } : srv
      )));
    }
  };
  const showSharedInventory = sharedEntriesLoading
    || sharedEntriesError !== null
    || sharedEntries.length > 0
    || groupServers.length > 0;
  const hasSelectableSharedInventory = sharedEntries.some(
    (entry) => entry.status === 'active' && !deniedSharedEntryIds?.has(entry.id),
  );
  const showGettingStarted = servers.length === 0
    && sharedEntriesLoaded
    && !sharedEntriesLoading
    && sharedEntriesError === null
    && (Boolean(noAvailableServers) || !hasSelectableSharedInventory);
  const devicesBadgeCount = servers.length + sharedEntries.length;
  const activeKeysCount = keys.filter((k) => !k.revokedAt).length;

  const tabs: { id: DashboardTab; label: string; badge?: number }[] = [
    { id: 'devices', label: t('dashboard.tabs.devices'), badge: devicesBadgeCount },
    { id: 'keys', label: t('dashboard.tabs.api_keys'), badge: activeKeysCount },
    { id: 'account', label: t('dashboard.tabs.account') },
  ];

  const handleTabKeyDown = (current: DashboardTab, e: KeyboardEvent) => {
    const currentIndex = TAB_ORDER.indexOf(current);
    if (currentIndex === -1) return;
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight') nextIndex = (currentIndex + 1) % TAB_ORDER.length;
    else if (e.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = TAB_ORDER.length - 1;
    if (nextIndex === null) return;
    e.preventDefault();
    const nextTab = TAB_ORDER[nextIndex];
    selectTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  };

  return (
    <div class="dashboard-page">
      <header class="dashboard-header">
        <div class="dashboard-brand">
          <h1 class="dashboard-title">IM.codes</h1>
          <p class="dashboard-subtitle">{t('dashboard.subtitle')}</p>
        </div>
        <div class="dashboard-header-actions">
          {showDashboardProBtn && (
            <ProPrestigeButton
              proUnlocked={resolvedProUnlocked}
              className="dashboard-pro-btn"
              testId="dashboard-pro-btn"
              title={resolvedProUnlocked ? t('settings.pro_extension_manage') : t('pro.workspace_guide_hint', 'Unlock IM.codes Pro for AI workspace summaries & golden voice robot')}
              onClick={() => {
                if (onOpenPro) {
                  onOpenPro();
                  return;
                }
                if (resolvedProUnlocked) void openNativeProSettings();
                else void openNativeProPaywall('dashboard');
              }}
            />
          )}
          {onOpenControlledNodes && (
            <button
              type="button"
              class="btn btn-secondary dashboard-header-btn"
              data-testid="dashboard-controlled-nodes-btn"
              onClick={onOpenControlledNodes}
            >
              {t('controlled_nodes.title')}
            </button>
          )}
          <button type="button" class="btn btn-secondary dashboard-header-btn" onClick={onOpenUsageSummary}>
            {t('usageSummary.title')}
          </button>
          <LanguageSwitcher />
          <VoiceLanguageSwitcher />
          <button type="button" class="btn btn-secondary dashboard-header-btn" onClick={onLogout}>
            {t('dashboard.logout')}
          </button>
        </div>
      </header>

      {loading ? (
        <div class="dashboard-loading">{t('common.loading')}</div>
      ) : (
        <>
          <div class="dashboard-tabs" role="tablist" aria-label={t('dashboard.tabs.label')}>
            {tabs.map((tab) => {
              const selected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  ref={(el) => { tabRefs.current[tab.id] = el; }}
                  type="button"
                  role="tab"
                  id={`dashboard-tab-${tab.id}`}
                  aria-selected={selected}
                  aria-controls={`dashboard-tabpanel-${tab.id}`}
                  tabIndex={selected ? 0 : -1}
                  class={`dashboard-tab${selected ? ' is-active' : ''}`}
                  onClick={() => selectTab(tab.id)}
                  onKeyDown={(e) => handleTabKeyDown(tab.id, e)}
                >
                  <span class="dashboard-tab-label">{tab.label}</span>
                  {tab.badge !== undefined && (
                    <span class="dashboard-tab-badge">{tab.badge}</span>
                  )}
                </button>
              );
            })}
          </div>

          {visitedTabs.has('devices') && (
            <div
              role="tabpanel"
              id="dashboard-tabpanel-devices"
              aria-labelledby="dashboard-tab-devices"
              hidden={activeTab !== 'devices'}
              aria-hidden={activeTab !== 'devices'}
              class="dashboard-tabpanel"
            >
              <div class="dashboard-section-stack">
                {servers.length > 0 && (
                  <ServerList
                    servers={servers}
                    onSelectServer={onSelectServer}
                    onDeleteServer={onDeleteServer}
                    onUpdateRemark={handleUpdateRemark}
                    cliControlStateByServer={cliControlStateByServer}
                    onUpdateCliControl={handleUpdateCliControl}
                    focusedServerId={activeTab === 'devices' && !loading ? (pendingFocus?.serverId ?? null) : null}
                    focusNonce={activeTab === 'devices' && !loading ? (pendingFocus?.nonce ?? null) : null}
                  />
                )}
                {showSharedInventory && (
                  <SharedEntriesPanel
                    entries={sharedEntries}
                    groupServers={groupServers}
                    loading={sharedEntriesLoading}
                    error={sharedEntriesError}
                    openingEntryId={openingSharedEntryId}
                    onOpen={onOpenSharedEntry}
                    onRefresh={onRefreshSharedEntries}
                    onTogglePrivateDeviceBlock={handleTogglePrivateDeviceBlock}
                  />
                )}
                {showGettingStarted && onOpenControlledNodes && (
                  <DashboardControlledNodesCard onOpenControlledNodes={onOpenControlledNodes} />
                )}
                {isMobile && (
                  <DashboardMobileDesktopPromptCard onOpenDownloads={onOpenDownloads} />
                )}
                {showGettingStarted && (
                  <GettingStarted keys={keys} onKeyCreated={loadData} onDeviceAppeared={loadData} />
                )}
              </div>
            </div>
          )}

          {visitedTabs.has('keys') && (
            <div
              role="tabpanel"
              id="dashboard-tabpanel-keys"
              aria-labelledby="dashboard-tab-keys"
              hidden={activeTab !== 'keys'}
              aria-hidden={activeTab !== 'keys'}
              class="dashboard-tabpanel"
            >
              <ApiKeyManager keys={keys} onKeysChanged={loadData} />
            </div>
          )}

          {visitedTabs.has('account') && (
            <div
              role="tabpanel"
              id="dashboard-tabpanel-account"
              aria-labelledby="dashboard-tab-account"
              hidden={activeTab !== 'account'}
              aria-hidden={activeTab !== 'account'}
              class="dashboard-tabpanel"
            >
              <div class="dashboard-section-stack">
                <PasskeyManager />
                <DeleteAccount onDeleted={onLogout} />
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
