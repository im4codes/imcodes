import { useState, useEffect, useMemo, useRef } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { ApiKeyManager, type ApiKeyInfo } from '../components/ApiKeyManager.js';
import { ServerList, type ServerCliControlViewState } from '../components/ServerList.js';
import { GettingStarted } from '../components/GettingStarted.js';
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

type DashboardTab = 'devices' | 'keys' | 'account';

interface Props {
  servers?: ServerInfo[];
  onSelectServer: (serverId: string, serverName: string) => void;
  onDeleteServer?: (server: ServerInfo) => void;
  onUpdateServerRemark?: (server: ServerInfo, remark: string | null) => Promise<void> | void;
  onLogout: () => void;
  onOpenUsageSummary: () => void;
  onServersLoaded?: (servers: ServerInfo[]) => void;
  sharedEntries: SharedEntrySummary[];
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

export function DashboardPage({
  servers: externalServers,
  onSelectServer,
  onDeleteServer,
  onUpdateServerRemark,
  onLogout,
  onOpenUsageSummary,
  onServersLoaded,
  sharedEntries,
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
}: Props) {
  const { t } = useTranslation();
  const resolvedProUnlocked = useNativeProUnlocked(proUnlockedProp);
  const resolvedNativeProSupported = nativeProSupportedProp ?? hasNativeProPlugin();
  const showDashboardProBtn = resolvedNativeProSupported || resolvedProUnlocked;
  const [servers, setServers] = useState<ServerInfo[]>(externalServers ?? []);
  const [cliControlStateByServer, setCliControlStateByServer] = useState<Record<string, ServerCliControlViewState>>({});
  const [keys, setKeys] = useState<ApiKeyInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<DashboardTab>('devices');
  const [visitedTabs, setVisitedTabs] = useState<Set<DashboardTab>>(() => new Set(['devices']));
  const tabRefs = useRef<Partial<Record<DashboardTab, HTMLButtonElement | null>>>({});
  const cliControlConfirmTimersRef = useRef<Record<string, number>>({});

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
  };

  useEffect(() => {
    return () => {
      for (const timer of Object.values(cliControlConfirmTimersRef.current)) {
        window.clearTimeout(timer);
      }
      cliControlConfirmTimersRef.current = {};
    };
  }, []);

  useEffect(() => {
    if (externalServers) {
      setServers(externalServers);
      syncCliControlStateFromServers(externalServers);
    }
  }, [externalServers]);

  const loadData = async () => {
    try {
      const [serverRes, keyRes] = await Promise.all([
        apiFetch<{ servers: ServerInfo[] }>('/api/server'),
        apiFetch<{ keys: ApiKeyInfo[] }>('/api/auth/user/me/keys'),
      ]);
      const preservedCompanions = (externalServers ?? []).filter(
        (s) => Boolean(s.accountUserId) && !serverRes.servers.some((p) => p.id === s.id),
      );
      const combinedServers = preservedCompanions.length > 0
        ? [...serverRes.servers, ...preservedCompanions]
        : serverRes.servers;
      setServers(combinedServers);
      syncCliControlStateFromServers(combinedServers);
      onServersLoaded?.(serverRes.servers);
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
      setCliControlStateByServer((prev) => ({
        ...prev,
        [s.id]: { ...prev[s.id], loading: true, loadAttempted: true, error: null },
      }));
      void getServerCliControl(s.id)
        .then((res) => {
          setCliControlStateByServer((prev) => ({
            ...prev,
            [s.id]: {
              ...prev[s.id],
              availableTeams: res.availableTeams,
              hostHasBoundGroups: res.hostHasBoundGroups === true,
              runtimeStatus: res.runtimeStatus,
              loading: false,
              loadAttempted: true,
              error: null,
            },
          }));
          setServers((prev) => prev.map((srv) => (
            srv.id === s.id
              ? {
                  ...srv,
                  cliControlEnabled: res.enabled,
                  cliControlAutoUnlockEnabled: res.enabled && res.autoUnlockEnabled === true,
                  cliControlTeamIds: res.teamIds,
                  defaultCliControlTeamIds: res.defaultTeamIds,
                  cliControlRuntimeStatus: res.runtimeStatus,
                }
              : srv
          )));
        })
        .catch(() => {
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
    setCliControlStateByServer((prev) => ({
      ...prev,
      [serverId]: { ...prev[serverId], saving: true, error: null },
    }));
    try {
      const res = await updateServerCliControl(serverId, {
        enabled,
        ...(teamIds !== undefined ? { teamIds } : {}),
        ...(autoUnlockEnabled !== undefined ? { autoUnlockEnabled } : {}),
      });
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
          ? {
              ...srv,
              cliControlEnabled: res.enabled,
              cliControlAutoUnlockEnabled: res.enabled && res.autoUnlockEnabled === true,
              cliControlTeamIds: res.teamIds,
              defaultCliControlTeamIds: res.defaultTeamIds,
              cliControlRuntimeStatus: res.runtimeStatus,
            }
          : srv
      )));
      const prevTimer = cliControlConfirmTimersRef.current[serverId];
      if (prevTimer !== undefined) {
        window.clearTimeout(prevTimer);
        delete cliControlConfirmTimersRef.current[serverId];
      }
      if (res.enabled && res.runtimeStatus !== 'active') {
        cliControlConfirmTimersRef.current[serverId] = window.setTimeout(() => {
          delete cliControlConfirmTimersRef.current[serverId];
          void getServerCliControl(serverId)
            .then((fresh) => {
              setCliControlStateByServer((prev) => ({
                ...prev,
                [serverId]: {
                  ...prev[serverId],
                  availableTeams: fresh.availableTeams,
                  hostHasBoundGroups: fresh.hostHasBoundGroups === true,
                  runtimeStatus: fresh.runtimeStatus,
                },
              }));
              setServers((prev) => prev.map((srv) => (
                srv.id === serverId
                  ? {
                      ...srv,
                      cliControlEnabled: fresh.enabled,
                      cliControlAutoUnlockEnabled: fresh.enabled && fresh.autoUnlockEnabled === true,
                      cliControlTeamIds: fresh.teamIds,
                      defaultCliControlTeamIds: fresh.defaultTeamIds,
                      cliControlRuntimeStatus: fresh.runtimeStatus,
                    }
                  : srv
              )));
            })
            .catch(() => {});
        }, 450);
      }
    } catch {
      setCliControlStateByServer((prev) => ({
        ...prev,
        [serverId]: {
          ...prev[serverId],
          saving: false,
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
  const showGettingStarted = servers.length === 0
    && sharedEntriesLoaded
    && !sharedEntriesLoading
    && sharedEntriesError === null
    && sharedEntries.length === 0;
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
