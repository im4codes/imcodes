import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  LOCAL_AUTOMATION_DEFAULTS,
  createDefaultLocalAutomationConfig,
  createDefaultPhoneKeywordRule,
  parseAppFilterList,
  type LocalAutomationAction,
  type LocalAutomationBtLockMode,
  type LocalAutomationConfig,
  type LocalAutomationDetectionMode,
  type LocalAutomationMatchMode,
  type LocalAutomationPairIosWifiOptions,
  type LocalAutomationPhoneKeywordRule,
  type LocalAutomationPhonePlatform,
  type LocalAutomationRuleStatus,
  type LocalAutomationScanRegion,
  type LocalAutomationState,
} from '@shared/local-automation.js';
import { fetchChannelSessionOptions } from '../api/channels.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';
import { getPcAppBridge, type PcAppLocalAutomationBridge } from '../native-platform.js';
import { buildQrMatrixPath } from '../util/qr-svg.js';
import { LocalAutomationProximityInspector } from './LocalAutomationProximityInspector.js';
import { LocalAutomationRuleInspector } from './LocalAutomationRuleInspector.js';
import { ActionListEditor } from './local-automation/ActionListEditor.js';
import {
  PhoneDeviceList,
  RuleTargetPhoneHint,
  phoneLacksUiText,
} from './local-automation/PhoneDeviceList.js';
import { ScanRegionEditor } from './local-automation/ScanRegionEditor.js';
import { RuleAppFilterFields, RuleAppFilterPills } from './local-automation/RuleAppFilterFields.js';
import { useAddCurrentForegroundApp } from './local-automation/use-add-current-app.js';
import { KeepAwakeToggleRow } from './local-automation/KeepAwakeToggleRow.js';
import {
  enqueueBridgeConfigMutation,
  getSharedConfigMutationState,
  mergeConfirmedBluetoothFields,
  reconcileAfterSharedQueueDrain,
  recordConfirmedConfigMutation,
  recordConfirmedProximityToggle,
  resolveIncomingStateWithShared,
  type SharedConfigMutationState,
} from './local-automation/config-mutation-queue.js';
import {
  BluetoothIcon,
  CheckIcon,
  ChevronIcon,
  CopyIcon,
  EditIcon,
  PlusIcon,
  QrCodeIcon,
  RefreshIcon,
  ShieldCheckIcon,
  SignalBars,
  SmartphoneIcon,
  TerminalIcon,
  TrashIcon,
  WarningIcon,
} from './local-automation/LocalAutomationIcons.js';

let pendingLocalAutomationTab = false;

export function markPendingLocalAutomationTab(): void {
  pendingLocalAutomationTab = true;
}

export function consumePendingLocalAutomationTab(): boolean {
  if (!pendingLocalAutomationTab) return false;
  pendingLocalAutomationTab = false;
  return true;
}

function formatKeywordList(list: string[]): string {
  return list.join('\n');
}

function parseKeywordList(raw: string): string[] {
  return raw
    .split(/[\n,]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface LocalAutomationPanelProps {
  bridgeOverride?: PcAppLocalAutomationBridge | null;
  activeServerId?: string | null;
  activeSessionName?: string | null;
  serverNamesById?: Record<string, string> | null;
  availableSessions?: WorkPlanSessionOption[];
}

export function LocalAutomationPanel({
  bridgeOverride,
  activeServerId = null,
  activeSessionName = null,
  serverNamesById = null,
  availableSessions: propSessions,
}: LocalAutomationPanelProps = {}) {
  const { t } = useTranslation();
  const bridge = bridgeOverride !== undefined ? bridgeOverride : getPcAppBridge()?.localAutomation ?? null;

  const [state, setState] = useState<LocalAutomationState | null>(null);
  const [loadedSessions, setLoadedSessions] = useState<WorkPlanSessionOption[]>([]);
  const [loadedServerNames, setLoadedServerNames] = useState<Record<string, string>>({});
  const serverNamesRef = useRef(serverNamesById);
  serverNamesRef.current = serverNamesById;
  const [draftConfig, setDraftConfig] = useState<LocalAutomationConfig>(createDefaultLocalAutomationConfig);
  const [pendingToggleOverrides, setPendingToggleOverrides] = useState<Partial<Record<'enabled' | 'requireDeviceUnlocked' | 'keepAwakeWhileNear', boolean>>>({});
  const [editingRule, setEditingRule] = useState<LocalAutomationPhoneKeywordRule | null>(null);
  const [keywordsText, setKeywordsText] = useState('');
  const [excludeText, setExcludeText] = useState('');
  const [allowedAppsText, setAllowedAppsText] = useState('');
  const [blockedAppsText, setBlockedAppsText] = useState('');
  const {
    addingCurrentAppTarget,
    addCurrentAppFeedback,
    resetAddCurrentApp,
    handleAddCurrentApp,
  } = useAddCurrentForegroundApp({
    bridge,
    editingRule,
    allowedAppsText,
    blockedAppsText,
    setAllowedAppsText,
    setBlockedAppsText,
    t,
  });
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [togglingUnlock, setTogglingUnlock] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testingUnlock, setTestingUnlock] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [copiedCli, setCopiedCli] = useState(false);
  const [pairQr, setPairQr] = useState<{ uri: string; pcId: string; pcName: string } | null>(null);
  const [pairBusy, setPairBusy] = useState(false);
  const [wifiPairStarting, setWifiPairStarting] = useState(false);
  const [configReady, setConfigReady] = useState<boolean>(() => Boolean(bridge && getSharedConfigMutationState(bridge).confirmedConfig));
  const mountedRef = useRef(true);
  const draftDirtyRef = useRef(false);
  const initialConfigLoadedRef = useRef(false);
  const savedConfigRef = useRef<LocalAutomationConfig | null>(null);
  const proximityUnlockEnabledRef = useRef(false);
  const latestWifiPairRef = useRef<LocalAutomationState['iosWifiPairing']>(null);

  const enqueueConfigMutation = useCallback((task: (shared: SharedConfigMutationState) => Promise<void>): Promise<void> => {
    if (!bridge) return Promise.resolve();
    return enqueueBridgeConfigMutation(bridge, task);
  }, [bridge]);

  const clearPendingToggle = useCallback((field: 'enabled' | 'requireDeviceUnlocked' | 'keepAwakeWhileNear', value: boolean) => {
    if (!mountedRef.current) return;
    setPendingToggleOverrides((prev) => {
      if (prev[field] !== value) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }, []);

  const updateDraftConfig = useCallback((next: LocalAutomationConfig) => {
    draftDirtyRef.current = true;
    setDraftConfig(next);
  }, []);

  const applyIncomingState = useCallback((
    next: LocalAutomationState,
    opts?: { forceConfig?: boolean; preserveSharedIfNewer?: boolean },
  ) => {
    const shared = bridge ? getSharedConfigMutationState(bridge) : null;
    const { effectiveConfig, effectiveProxEnabled } = resolveIncomingStateWithShared(
      shared,
      next,
      opts?.preserveSharedIfNewer,
    );
    savedConfigRef.current = effectiveConfig;
    proximityUnlockEnabledRef.current = effectiveProxEnabled;
    const prevPair = latestWifiPairRef.current;
    const nextPair = next.iosWifiPairing ?? null;
    const effectivePair = prevPair && (!nextPair || nextPair.updatedAtMs < prevPair.updatedAtMs) ? prevPair : nextPair;
    latestWifiPairRef.current = effectivePair;
    if (!mountedRef.current) return;
    setState({ ...next, config: effectiveConfig, proximityUnlockEnabled: effectiveProxEnabled, iosWifiPairing: effectivePair });
    setConfigReady(true);
    if (opts?.forceConfig || !initialConfigLoadedRef.current || !draftDirtyRef.current) {
      setDraftConfig(effectiveConfig);
      draftDirtyRef.current = false;
    }
    initialConfigLoadedRef.current = true;
  }, [bridge]);

  useEffect(() => {
    mountedRef.current = true;
    if (!bridge?.getState) return () => { mountedRef.current = false; };
    let cancelled = false;
    const shared = getSharedConfigMutationState(bridge);
    const startSeq = shared.mutationSeq;
    const hadInFlight = shared.inFlightCount > 0;
    void bridge.getState().then((next) => {
      if (cancelled || !next) return;
      applyIncomingState(next, {
        preserveSharedIfNewer: shared.mutationSeq !== startSeq || shared.inFlightCount > 0,
      });
    }).catch(() => {});
    if (hadInFlight) {
      void shared.queue.then(() => {
        if (cancelled || !mountedRef.current) return;
        reconcileAfterSharedQueueDrain(shared, {
          applyState: (st) => applyIncomingState(st, { forceConfig: !draftDirtyRef.current }),
          applyConfirmedConfig: (confirmed, proxEnabled) => {
            savedConfigRef.current = confirmed;
            if (proxEnabled !== null) proximityUnlockEnabledRef.current = proxEnabled;
            setDraftConfig((prev) => ({
              ...prev,
              bluetooth: {
                ...prev.bluetooth,
                enabled: confirmed.bluetooth.enabled,
                requireDeviceUnlocked: confirmed.bluetooth.requireDeviceUnlocked,
                keepAwakeWhileNear: Boolean(confirmed.bluetooth.keepAwakeWhileNear),
                autoUnlockEnabled: confirmed.bluetooth.autoUnlockEnabled,
              },
            }));
          },
        });
      });
    }
    const unsub = bridge.onChanged?.((next) => {
      if (next) applyIncomingState(next, { preserveSharedIfNewer: shared.inFlightCount > 0 });
    });
    return () => {
      cancelled = true;
      mountedRef.current = false;
      unsub?.();
    };
  }, [bridge, applyIncomingState]);

  useEffect(() => {
    if (!bridge || (propSessions && propSessions.length > 0)) return;
    let cancelled = false;
    const loadSessions = async () => {
      try {
        const res = await fetchChannelSessionOptions(undefined, serverNamesRef.current);
        if (cancelled) return;
        setLoadedSessions(res.sessions);
        const names: Record<string, string> = {};
        for (const s of res.servers) {
          if (s.id && s.name) names[s.id] = s.name;
        }
        setLoadedServerNames(names);
      } catch {
        // Non-fatal: picker gracefully falls back to host candidates or saved session label.
      }
    };
    void loadSessions();
    return () => {
      cancelled = true;
    };
  }, [bridge, propSessions]);

  const effectiveSessions = propSessions && propSessions.length > 0 ? propSessions : loadedSessions;
  const mergedServerNames = useMemo(
    () => ({ ...loadedServerNames, ...(serverNamesById ?? {}) }),
    [loadedServerNames, serverNamesById],
  );

  if (!bridge) return null;

  const bt = draftConfig.bluetooth;
  const thresholdInvalid = bt.unlockThresholdDbm <= bt.lockThresholdDbm;
  const connectedPhones = state?.phoneDevices.filter((d) => d.connected) ?? [];
  const defaultPhone = connectedPhones[0] ?? state?.phoneDevices[0] ?? null;
  const defaultPhonePlatform: LocalAutomationPhonePlatform = defaultPhone?.platform ?? 'android';
  const defaultPhoneId = defaultPhone?.id ?? '';
  const pairedBtDevices = (state?.bluetoothDevices ?? []).filter((d) => d.paired);
  const ruleStatusMap = new Map<string, LocalAutomationRuleStatus>(
    (state?.ruleStatuses ?? []).map((s) => [s.ruleId, s]),
  );

  const resolveRuleTargetPhone = (rule: LocalAutomationPhoneKeywordRule) => {
    const phones = state?.phoneDevices ?? [];
    if (rule.deviceId) {
      return phones.find((p) => (
        p.id === rule.deviceId
        && (!rule.devicePlatform || p.platform === rule.devicePlatform)
      )) ?? null;
    }
    if (rule.devicePlatform) {
      return phones.find((p) => p.connected && p.platform === rule.devicePlatform)
        ?? phones.find((p) => p.platform === rule.devicePlatform)
        ?? null;
    }
    return defaultPhone;
  };

  const handleRefresh = async () => {
    if (!bridge.refreshDevices) return;
    setRefreshing(true);
    setStatusMsg(null);
    try {
      const res = await bridge.refreshDevices();
      if (res.ok && res.state) applyIncomingState(res.state);
      else if (!res.ok) setStatusMsg({ type: 'err', text: res.error });
    } finally {
      setRefreshing(false);
    }
  };

  const toggleBtDevice = (field: 'lockDeviceIds' | 'unlockDeviceIds', deviceId: string) => {
    const current = bt[field];
    const nextIds = current.includes(deviceId)
      ? current.filter((id) => id !== deviceId)
      : [...current, deviceId];
    updateDraftConfig({
      ...draftConfig,
      bluetooth: { ...bt, [field]: nextIds },
    });
  };

  const hasConfirmedConfig = () => Boolean(configReady || savedConfigRef.current || (bridge && getSharedConfigMutationState(bridge).confirmedConfig));

  const handleSaveConfig = async () => {
    if (!bridge.updateConfig || !hasConfirmedConfig()) return;
    if (thresholdInvalid) {
      setStatusMsg({ type: 'err', text: t('local_automation.error_threshold_hysteresis') });
      return;
    }
    const snapshotDraft = draftConfig;
    return enqueueConfigMutation(async (shared) => {
      if (mountedRef.current) { setSaving(true); setStatusMsg(null); }
      try {
        const configToSave = mergeConfirmedBluetoothFields(snapshotDraft, shared, savedConfigRef.current, proximityUnlockEnabledRef.current);
        const res = await bridge.updateConfig!(configToSave);
        if (res.ok) {
          recordConfirmedConfigMutation(shared, res.state?.config ?? configToSave, res.state);
          if (res.state) applyIncomingState(res.state, { forceConfig: true });
          else { savedConfigRef.current = configToSave; draftDirtyRef.current = false; }
          if (mountedRef.current) setStatusMsg({ type: 'ok', text: t('local_automation.saved') });
        } else if (mountedRef.current) setStatusMsg({ type: 'err', text: res.error });
      } catch (error) {
        if (mountedRef.current) setStatusMsg({ type: 'err', text: error instanceof Error ? error.message : 'update_failed' });
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    });
  };

  // Persist a single Bluetooth toggle immediately through the bridge-scoped serial config
  // mutation queue (shared across unmount/remount and with handleSaveConfig and
  // handleToggleProximityUnlock). Optimistic visual feedback lives in pendingToggleOverrides
  // so queued full Saves never re-write an unconfirmed toggle that fails and rolls back.
  const handlePersistBluetoothToggle = (
    field: 'enabled' | 'requireDeviceUnlocked' | 'keepAwakeWhileNear',
    nextValue: boolean,
  ) => {
    if (!bridge.updateConfig) {
      setDraftConfig((prev) => ({
        ...prev,
        bluetooth: { ...prev.bluetooth, [field]: nextValue },
      }));
      draftDirtyRef.current = true;
      return Promise.resolve();
    }
    if (!hasConfirmedConfig()) return Promise.resolve();
    setPendingToggleOverrides((prev) => ({ ...prev, [field]: nextValue }));
    return enqueueConfigMutation(async (shared) => {
      const baseConfig = shared.confirmedConfig ?? savedConfigRef.current ?? state?.config ?? draftConfig;
      const confirmedAutoUnlock = shared.proximityUnlockEnabled ?? proximityUnlockEnabledRef.current;
      const nextConfig: LocalAutomationConfig = {
        ...baseConfig,
        bluetooth: {
          ...baseConfig.bluetooth,
          [field]: nextValue,
          autoUnlockEnabled: confirmedAutoUnlock,
        },
      };
      if (mountedRef.current) {
        setSaving(true);
        setStatusMsg(null);
      }
      try {
        const res = await bridge.updateConfig!(nextConfig);
        if (res.ok) {
          const confirmed = res.state?.config ?? nextConfig;
          recordConfirmedConfigMutation(shared, confirmed, res.state);
          savedConfigRef.current = confirmed;
          if (res.state) {
            proximityUnlockEnabledRef.current = res.state.proximityUnlockEnabled;
            if (mountedRef.current) {
              if (draftDirtyRef.current) {
                setState(res.state);
                setDraftConfig((prev) => ({
                  ...prev,
                  bluetooth: { ...prev.bluetooth, [field]: confirmed.bluetooth[field] },
                }));
              } else {
                applyIncomingState(res.state, { forceConfig: true });
              }
            }
          } else if (mountedRef.current) {
            setDraftConfig((prev) => ({
              ...prev,
              bluetooth: { ...prev.bluetooth, [field]: confirmed.bluetooth[field] },
            }));
          }
          clearPendingToggle(field, nextValue);
          if (mountedRef.current) {
            setStatusMsg({ type: 'ok', text: t('local_automation.saved') });
          }
        } else {
          clearPendingToggle(field, nextValue);
          if (mountedRef.current) {
            setStatusMsg({ type: 'err', text: res.error });
          }
        }
      } catch (error) {
        clearPendingToggle(field, nextValue);
        if (mountedRef.current) {
          setStatusMsg({ type: 'err', text: error instanceof Error ? error.message : 'update_failed' });
        }
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    });
  };

  const handleTestUnlockLink = async () => {
    if (!bridge.testAction) return;
    setTestingUnlock(true);
    setStatusMsg(null);
    try {
      const res = await bridge.testAction([{ type: 'unlock_pc' }]);
      if (res.ok) {
        if (res.state) setState(res.state);
        const failed = (res.results ?? []).filter((r) => !r.ok);
        setStatusMsg(
          failed.length === 0
            ? { type: 'ok', text: t('local_automation.proximity_diag.test_unlock_ok') }
            : { type: 'err', text: failed.map((f) => `${f.actionType}: ${f.detail}`).join('; ') },
        );
      } else {
        setStatusMsg({ type: 'err', text: res.error });
      }
    } finally {
      setTestingUnlock(false);
    }
  };

  const handleOpenBtSettings = async () => {
    if (!bridge.openBluetoothSettings) return;
    const res = await bridge.openBluetoothSettings();
    if (!res.ok && res.error) {
      setStatusMsg({ type: 'err', text: res.error });
    }
  };

  const handleToggleProximityUnlock = async (nextEnabled: boolean) => {
    if (!bridge.setProximityUnlockEnabled || !hasConfirmedConfig()) return;
    return enqueueConfigMutation(async (shared) => {
      if (mountedRef.current) { setTogglingUnlock(true); setStatusMsg(null); }
      try {
        const res = await bridge.setProximityUnlockEnabled!(nextEnabled);
        if (res.ok) {
          const recorded = recordConfirmedProximityToggle(shared, nextEnabled, res.state, savedConfigRef.current);
          const nextProx = recorded.proximityUnlockEnabled;
          proximityUnlockEnabledRef.current = nextProx;
          if (recorded.confirmedConfig) savedConfigRef.current = recorded.confirmedConfig;
          if (res.state && mountedRef.current) {
            if (draftDirtyRef.current) {
              setState(res.state);
              setDraftConfig((prev) => ({ ...prev, bluetooth: { ...prev.bluetooth, autoUnlockEnabled: nextProx } }));
            } else applyIncomingState(res.state, { forceConfig: true });
          } else if (mountedRef.current) {
            setDraftConfig((prev) => ({ ...prev, bluetooth: { ...prev.bluetooth, autoUnlockEnabled: nextProx } }));
          }
          if (mountedRef.current) {
            setStatusMsg({ type: 'ok', text: t(nextEnabled ? 'local_automation.proximity_unlock_enabled' : 'local_automation.proximity_unlock_disabled') });
          }
        } else if (mountedRef.current) {
          const key = `local_automation.proximity_error.${res.error}`;
          const translated = t(key);
          setStatusMsg({ type: 'err', text: translated === key ? res.error : translated });
        }
      } catch (error) {
        if (mountedRef.current) setStatusMsg({ type: 'err', text: error instanceof Error ? error.message : 'request_failed' });
      } finally {
        if (mountedRef.current) setTogglingUnlock(false);
      }
    });
  };

  const handleGeneratePairQr = async () => {
    if (!bridge.getProximityPairQr) return;
    setPairBusy(true);
    setStatusMsg(null);
    try {
      const res = await bridge.getProximityPairQr();
      if (res.ok) {
        setPairQr({ uri: res.uri, pcId: res.pcId, pcName: res.pcName });
        if (bridge.getState) {
          const next = await bridge.getState().catch(() => null);
          if (next) setState(next);
        }
      } else {
        setStatusMsg({ type: 'err', text: res.error });
      }
    } finally {
      setPairBusy(false);
    }
  };

  const handleClearPairSecret = async () => {
    if (!bridge.clearProximityPairSecret) return;
    setPairBusy(true);
    setStatusMsg(null);
    try {
      const res = await bridge.clearProximityPairSecret();
      if (res.ok) {
        setPairQr(null);
        if (res.state) setState(res.state);
        setStatusMsg({ type: 'ok', text: t('local_automation.pair_secret_cleared') });
      } else {
        setStatusMsg({ type: 'err', text: res.error });
      }
    } finally {
      setPairBusy(false);
    }
  };

  const handlePairIosWifi = async (options: LocalAutomationPairIosWifiOptions) => {
    if (!bridge.pairIosWifi || state?.iosWifiPairing?.active || wifiPairStarting) return;
    setWifiPairStarting(true);
    setStatusMsg(null);
    try {
      const res = await bridge.pairIosWifi(options);
      if (res.ok && res.state) {
        applyIncomingState(res.state);
      } else if (!res.ok && !mountedRef.current) {
        return;
      } else if (!res.ok && res.error === 'ios_wifi_pairing_in_progress') {
        setStatusMsg({ type: 'err', text: t('local_automation.ios_wifi_pair_error_ios_wifi_pairing_in_progress') });
      } else if (!res.ok && latestWifiPairRef.current?.status !== 'failed') {
        setStatusMsg({ type: 'err', text: res.error });
      }
    } catch (error) {
      if (mountedRef.current) {
        setStatusMsg({ type: 'err', text: error instanceof Error ? error.message : 'ios_wifi_pairing_failed' });
      }
    } finally {
      if (mountedRef.current) setWifiPairStarting(false);
    }
  };

  const beginNewRule = () => {
    const id = `rule-${Date.now().toString(36)}`;
    const created = createDefaultPhoneKeywordRule(id, '');
    if (defaultPhone) {
      created.devicePlatform = defaultPhone.platform;
      created.deviceId = defaultPhone.id;
      if (phoneLacksUiText(defaultPhone)) {
        created.detectionMode = 'ocr';
      }
    }
    setEditingRule(created);
    setKeywordsText('');
    setExcludeText('');
    setAllowedAppsText('');
    setBlockedAppsText('');
    resetAddCurrentApp();
  };

  const beginEditRule = (rule: LocalAutomationPhoneKeywordRule) => {
    setEditingRule({ ...rule, actions: [...rule.actions] });
    setKeywordsText(formatKeywordList(rule.keywords));
    setExcludeText(formatKeywordList(rule.excludeKeywords));
    setAllowedAppsText(formatKeywordList(rule.allowedApps ?? []));
    resetAddCurrentApp();
    setBlockedAppsText(formatKeywordList(rule.blockedApps ?? []));
  };

  const handleSaveRule = async () => {
    if (!editingRule || !bridge.upsertRule) return;
    const keywords = parseKeywordList(keywordsText);
    if (keywords.length === 0) {
      setStatusMsg({ type: 'err', text: t('local_automation.error_keywords_required') });
      return;
    }
    const nextRule: LocalAutomationPhoneKeywordRule = {
      ...editingRule,
      name: editingRule.name.trim(),
      keywords,
      excludeKeywords: parseKeywordList(excludeText),
      allowedApps: parseAppFilterList(allowedAppsText),
      blockedApps: parseAppFilterList(blockedAppsText),
      checkIntervalSec: Math.max(
        LOCAL_AUTOMATION_DEFAULTS.minPhoneCheckIntervalSec,
        Math.min(
          LOCAL_AUTOMATION_DEFAULTS.maxPhoneCheckIntervalSec,
          Number(editingRule.checkIntervalSec) || LOCAL_AUTOMATION_DEFAULTS.phoneCheckIntervalSec,
        ),
      ),
    };
    return enqueueConfigMutation(async (shared) => {
      if (mountedRef.current) { setSaving(true); setStatusMsg(null); }
      try {
        const res = await bridge.upsertRule!(nextRule);
        if (res.ok) {
          const baseCfg = shared.confirmedConfig ?? savedConfigRef.current ?? state?.config ?? draftConfig;
          const idx = baseCfg.phoneKeywordRules.findIndex((r) => r.id === nextRule.id);
          const nextRules = [...baseCfg.phoneKeywordRules];
          if (idx >= 0) nextRules[idx] = nextRule;
          else nextRules.push(nextRule);
          const confirmed = res.state?.config ?? { ...baseCfg, phoneKeywordRules: nextRules };
          recordConfirmedConfigMutation(shared, confirmed, res.state);
          savedConfigRef.current = confirmed;
          if (mountedRef.current) {
            if (res.state) applyIncomingState(res.state);
            else setDraftConfig((prev) => ({ ...prev, phoneKeywordRules: confirmed.phoneKeywordRules }));
            setEditingRule(null);
            setStatusMsg({ type: 'ok', text: t('local_automation.rule_saved') });
          }
        } else if (mountedRef.current) setStatusMsg({ type: 'err', text: res.error });
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    });
  };

  const handleDeleteRule = async (ruleId: string) => {
    if (!bridge.deleteRule) return;
    return enqueueConfigMutation(async (shared) => {
      if (mountedRef.current) { setSaving(true); setStatusMsg(null); }
      try {
        const res = await bridge.deleteRule!(ruleId);
        if (res.ok) {
          const baseCfg = shared.confirmedConfig ?? savedConfigRef.current ?? state?.config ?? draftConfig;
          const confirmed = res.state?.config ?? {
            ...baseCfg,
            phoneKeywordRules: baseCfg.phoneKeywordRules.filter((r) => r.id !== ruleId),
          };
          recordConfirmedConfigMutation(shared, confirmed, res.state);
          savedConfigRef.current = confirmed;
          if (mountedRef.current) {
            if (res.state) applyIncomingState(res.state);
            else setDraftConfig((prev) => ({ ...prev, phoneKeywordRules: confirmed.phoneKeywordRules }));
            if (editingRule?.id === ruleId) setEditingRule(null);
          }
        } else if (mountedRef.current) setStatusMsg({ type: 'err', text: res.error });
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    });
  };

  const handleToggleRuleEnabled = async (rule: LocalAutomationPhoneKeywordRule) => {
    if (!bridge.upsertRule) return;
    const toggledRule: LocalAutomationPhoneKeywordRule = { ...rule, enabled: !rule.enabled };
    return enqueueConfigMutation(async (shared) => {
      const res = await bridge.upsertRule!(toggledRule);
      if (res.ok) {
        const baseCfg = shared.confirmedConfig ?? savedConfigRef.current ?? state?.config ?? draftConfig;
        const confirmed = res.state?.config ?? {
          ...baseCfg,
          phoneKeywordRules: baseCfg.phoneKeywordRules.map((r) => (r.id === toggledRule.id ? toggledRule : r)),
        };
        recordConfirmedConfigMutation(shared, confirmed, res.state);
        savedConfigRef.current = confirmed;
        if (mountedRef.current) {
          if (res.state) applyIncomingState(res.state);
          else setDraftConfig((prev) => ({ ...prev, phoneKeywordRules: confirmed.phoneKeywordRules }));
        }
      } else if (mountedRef.current) setStatusMsg({ type: 'err', text: res.error });
    });
  };

  const handleTestActions = async (actions: LocalAutomationAction[]) => {
    if (!bridge.testAction || actions.length === 0) return;
    setTesting(true);
    setStatusMsg(null);
    try {
      const res = await bridge.testAction(actions);
      if (res.ok) {
        const failed = (res.results ?? []).filter((r) => !r.ok);
        setStatusMsg(
          failed.length === 0
            ? { type: 'ok', text: t('local_automation.test_ok') }
            : { type: 'err', text: failed.map((f) => `${f.actionType}: ${f.detail}`).join('; ') },
        );
      } else {
        setStatusMsg({ type: 'err', text: res.error });
      }
    } finally {
      setTesting(false);
    }
  };

  const cliExample = `imcodes-local-automation config get --config "${state?.configPath ?? 'local-automation.json'}"`;
  const handleCopyCli = async () => {
    try {
      await navigator.clipboard.writeText(cliExample);
      setCopiedCli(true);
      setTimeout(() => setCopiedCli(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const readiness = state?.proximityUnlock;

  return (
    <div class="la-panel" data-testid="local-automation-panel">
      {state && !state.available && (
        <div class="settings-card la-notice la-notice-warn" data-testid="la-unavailable-banner">
          <div class="la-notice-row">
            <span class="la-section-icon is-warn">
              <WarningIcon size={16} />
            </span>
            <div class="la-notice-copy">
              <strong>{t('local_automation.helper_unavailable_title')}</strong>
              <p>{t('local_automation.helper_unavailable_desc', { reason: state.reason ?? 'binary_missing' })}</p>
            </div>
          </div>
        </div>
      )}

      {statusMsg && (
        <div class={`la-status-banner ${statusMsg.type === 'ok' ? 'is-ok' : 'is-err'}`} role="status">
          <span class="la-status-icon">
            {statusMsg.type === 'ok' ? <CheckIcon size={14} /> : <WarningIcon size={14} />}
          </span>
          <span>{statusMsg.text}</span>
        </div>
      )}

      {/* Section 1: Paired Bluetooth Proximity Lock/Unlock & PC Lock Linkage */}
      <section class="settings-card la-card la-section-bt">
        <div class="la-card-head">
          <div class="la-section-title-group">
            <span class="la-section-icon is-cyan">
              <BluetoothIcon size={17} />
            </span>
            <div class="la-section-copy">
              <h2 class="settings-card-heading la-heading">{t('local_automation.bt_title')}</h2>
              <p class="la-desc">{t('local_automation.bt_desc')}</p>
            </div>
          </div>
          <div class="la-card-head-actions">
            <label class="la-switch-label">
              <input
                type="checkbox"
                class="la-switch-input"
                data-testid="la-bt-enabled-toggle"
                disabled={!configReady}
                checked={pendingToggleOverrides.enabled ?? bt.enabled}
                onChange={(e) => void handlePersistBluetoothToggle(
                  'enabled',
                  (e.currentTarget as HTMLInputElement).checked,
                )}
              />
              <span>{t('local_automation.enabled')}</span>
            </label>
            <button
              type="button"
              class="settings-btn-secondary la-btn-icon"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              <RefreshIcon size={13} />
              <span>{t('local_automation.refresh_devices')}</span>
            </button>
          </div>
        </div>

        <p class="la-paired-note">{t('local_automation.paired_only_note')}</p>

        {pairedBtDevices.length === 0 ? (
          <div class="la-empty-state">
            <BluetoothIcon size={18} />
            <p class="la-muted">{t('local_automation.no_paired_bt_devices')}</p>
          </div>
        ) : (
          <div class="la-device-table" role="table" aria-label={t('local_automation.bt_title')}>
            <div class="la-device-row la-device-head" role="row">
              <span>{t('local_automation.col_device')}</span>
              <span>{t('local_automation.col_rssi')}</span>
              <span>{t('local_automation.col_lock_away')}</span>
              <span>{t('local_automation.col_unlock_near')}</span>
            </div>
            {pairedBtDevices.map((dev) => (
              <div key={dev.id} class={`la-device-row ${dev.connected ? 'is-connected' : ''}`} role="row">
                <div class="la-device-name">
                  <span class={`la-status-dot ${dev.connected ? 'is-online' : ''}`} aria-hidden="true" />
                  <span class="la-device-title">{dev.name}</span>
                  <span class={`la-pill ${dev.connected ? 'is-online' : ''}`}>
                    {dev.connected ? t('local_automation.connected') : t('local_automation.paired')}
                  </span>
                </div>
                <span class="la-rssi">
                  <SignalBars rssi={dev.rssi} />
                  <span>{typeof dev.rssi === 'number' ? `${dev.rssi} dBm` : '--'}</span>
                </span>
                <label class="la-checkbox-cell">
                  <input
                    type="checkbox"
                    class="la-check-pill"
                    data-testid={`la-bt-lock-${dev.id}`}
                    checked={bt.lockDeviceIds.includes(dev.id)}
                    onChange={() => toggleBtDevice('lockDeviceIds', dev.id)}
                  />
                  <span>{t('local_automation.lock_short')}</span>
                </label>
                <label class="la-checkbox-cell">
                  <input
                    type="checkbox"
                    class="la-check-pill"
                    data-testid={`la-bt-unlock-${dev.id}`}
                    checked={bt.unlockDeviceIds.includes(dev.id)}
                    onChange={() => toggleBtDevice('unlockDeviceIds', dev.id)}
                  />
                  <span>{t('local_automation.unlock_short')}</span>
                </label>
              </div>
            ))}
          </div>
        )}

        <div class="la-config-group">
          <div class="la-field-grid">
            <label class="la-field">
              <span>{t('local_automation.lock_threshold_dbm')}</span>
              <input
                type="number"
                class="settings-input la-tabular"
                data-testid="la-lock-threshold"
                min="-120"
                max="0"
                value={bt.lockThresholdDbm}
                onInput={(e) => updateDraftConfig({
                  ...draftConfig,
                  bluetooth: { ...bt, lockThresholdDbm: Number((e.currentTarget as HTMLInputElement).value) },
                })}
              />
            </label>
            <label class="la-field">
              <span>{t('local_automation.unlock_threshold_dbm')}</span>
              <input
                type="number"
                class="settings-input la-tabular"
                data-testid="la-unlock-threshold"
                min="-120"
                max="0"
                value={bt.unlockThresholdDbm}
                onInput={(e) => updateDraftConfig({
                  ...draftConfig,
                  bluetooth: { ...bt, unlockThresholdDbm: Number((e.currentTarget as HTMLInputElement).value) },
                })}
              />
            </label>
            <label class="la-field">
              <span>{t('local_automation.lock_mode')}</span>
              <select
                class="settings-input"
                value={bt.lockMode}
                onChange={(e) => updateDraftConfig({
                  ...draftConfig,
                  bluetooth: { ...bt, lockMode: (e.currentTarget as HTMLSelectElement).value as LocalAutomationBtLockMode },
                })}
              >
                <option value="any">{t('local_automation.lock_mode_any')}</option>
                <option value="all">{t('local_automation.lock_mode_all')}</option>
              </select>
            </label>
            <label class="la-field">
              <span>{t('local_automation.cooldown_seconds')}</span>
              <input
                type="number"
                class="settings-input la-tabular"
                min="0"
                value={bt.cooldownSeconds}
                onInput={(e) => updateDraftConfig({
                  ...draftConfig,
                  bluetooth: { ...bt, cooldownSeconds: Number((e.currentTarget as HTMLInputElement).value) },
                })}
              />
            </label>
          </div>
          {thresholdInvalid && (
            <p class="la-error-text la-mt-sm" data-testid="la-threshold-error">
              {t('local_automation.error_threshold_hysteresis')}
            </p>
          )}
          <KeepAwakeToggleRow
            disabled={!configReady}
            checked={pendingToggleOverrides.keepAwakeWhileNear ?? Boolean(bt.keepAwakeWhileNear)}
            active={Boolean(state?.proximityStatus?.keepAwakeActive)}
            onChange={(nextValue) => void handlePersistBluetoothToggle('keepAwakeWhileNear', nextValue)}
            t={t}
          />
        </div>

        <div class="la-readiness-box">
          <div class="la-readiness-head">
            <div class="la-readiness-title-row">
              <span class="la-mini-icon">
                <ShieldCheckIcon size={15} />
              </span>
              <div>
                <strong class="la-subcard-title">{t('local_automation.proximity_unlock_title')}</strong>
                <p class="la-muted">{t('local_automation.proximity_unlock_desc')}</p>
              </div>
            </div>
            <label class="la-switch-label">
              <input
                type="checkbox"
                class="la-switch-input"
                data-testid="la-proximity-unlock-toggle"
                disabled={!configReady || togglingUnlock}
                checked={Boolean(state?.proximityUnlockEnabled)}
                onChange={(e) => void handleToggleProximityUnlock((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>{state?.proximityUnlockEnabled ? t('local_automation.enabled') : t('local_automation.disabled')}</span>
            </label>
          </div>
          <div class="la-readiness-pills">
            <span class={`la-pill ${readiness?.edgeReachable ? 'is-online' : ''}`}>
              <span class={`la-pill-dot ${readiness?.edgeReachable ? 'is-online' : ''}`} aria-hidden="true" />
              {readiness?.edgeReachable ? t('local_automation.edge_connected') : t('local_automation.edge_unreachable')}
            </span>
            <span class={`la-pill ${readiness?.autoUnlockConfigured ? 'is-online' : 'is-warn'}`}>
              <span class={`la-pill-dot ${readiness?.autoUnlockConfigured ? 'is-online' : 'is-warn'}`} aria-hidden="true" />
              {readiness?.autoUnlockConfigured
                ? t('local_automation.auto_unlock_ready')
                : t('local_automation.auto_unlock_not_ready')}
            </span>
            <span class={`la-pill ${state?.proximityUnlockProofPaired ? 'is-online' : ''}`}>
              <span class={`la-pill-dot ${state?.proximityUnlockProofPaired ? 'is-online' : ''}`} aria-hidden="true" />
              {state?.proximityUnlockProofPaired
                ? t('local_automation.phone_proof_paired')
                : t('local_automation.phone_proof_unpaired')}
            </span>
          </div>

          <div class="la-subblock">
            <div class={`la-pair-layout ${pairQr ? 'has-qr' : ''}`}>
              <div class="la-pair-controls">
                <label class="la-switch-label">
                  <input
                    type="checkbox"
                    class="la-switch-input"
                    data-testid="la-require-device-unlocked-toggle"
                    disabled={!configReady}
                    checked={pendingToggleOverrides.requireDeviceUnlocked ?? Boolean(bt.requireDeviceUnlocked)}
                    onChange={(e) => void handlePersistBluetoothToggle(
                      'requireDeviceUnlocked',
                      (e.currentTarget as HTMLInputElement).checked,
                    )}
                  />
                  <span>{t('local_automation.require_device_unlocked_label')}</span>
                </label>
                <p class="la-muted">{t('local_automation.require_device_unlocked_desc')}</p>

                {state?.lastUnlockBlockReason && (
                  <div
                    class="la-status-banner is-err la-mt-sm"
                    role="status"
                    data-testid="la-unlock-blocked-banner"
                  >
                    <span class="la-status-icon"><WarningIcon size={14} /></span>
                    <span>
                      {state.lastUnlockBlockReason === 'phone_locked'
                        ? t('local_automation.unlock_blocked_phone_locked')
                        : t('local_automation.unlock_blocked_proof_failed')}
                    </span>
                  </div>
                )}

                <div class="la-quick-row la-mt-sm">
                  {bridge.getProximityPairQr && (
                    <button
                      type="button"
                      class="settings-btn-secondary la-btn-icon"
                      data-testid="la-generate-pair-qr-btn"
                      disabled={pairBusy}
                      onClick={() => void handleGeneratePairQr()}
                    >
                      <QrCodeIcon size={14} />
                      <span>{t('local_automation.generate_pair_qr')}</span>
                    </button>
                  )}
                  {pairQr && (
                    <button
                      type="button"
                      class="settings-btn-secondary"
                      onClick={() => setPairQr(null)}
                    >
                      {t('local_automation.hide_pair_qr')}
                    </button>
                  )}
                  {state?.proximityUnlockProofPaired && bridge.clearProximityPairSecret && (
                    <button
                      type="button"
                      class="settings-btn-secondary la-btn-danger-soft"
                      data-testid="la-clear-pair-secret-btn"
                      disabled={pairBusy}
                      onClick={() => void handleClearPairSecret()}
                    >
                      {t('local_automation.clear_pair_secret')}
                    </button>
                  )}
                </div>
              </div>

              {pairQr && (() => {
                const qr = buildQrMatrixPath(pairQr.uri, 3);
                return (
                  <div class="la-pair-qr-box" data-testid="la-pair-qr-box">
                    <div class="la-pair-qr-frame">
                      <svg
                        class="la-pair-qr-svg"
                        viewBox={`0 0 ${qr.size} ${qr.size}`}
                        role="img"
                        aria-label={t('local_automation.pair_qr_aria')}
                      >
                        <rect width={qr.size} height={qr.size} fill="#ffffff" />
                        <path d={qr.path} fill="#0f172a" />
                      </svg>
                    </div>
                    <div class="la-pair-qr-copy">
                      <strong>{pairQr.pcName}</strong>
                      <p class="la-muted">{t('local_automation.pair_qr_hint')}</p>
                    </div>
                  </div>
                );
              })()}
            </div>
          </div>

          <LocalAutomationProximityInspector
            status={state?.proximityStatus ?? null}
            pcLocked={Boolean(state?.pcLocked)}
            hasPairSecret={Boolean(state?.proximityUnlockProofPaired)}
            testingUnlock={testingUnlock}
            canTestUnlock={Boolean(bridge.testAction)}
            canOpenBtSettings={Boolean(bridge.openBluetoothSettings)}
            onTestUnlock={() => void handleTestUnlockLink()}
            onOpenBtSettings={() => void handleOpenBtSettings()}
            t={t}
          />
        </div>

        <details class="la-details">
          <summary class="la-details-summary">
            <ChevronIcon size={14} class="la-details-chevron" />
            <span>{t('local_automation.lifecycle_actions_title')}</span>
          </summary>
          <div class="la-details-body">
            <div class="la-subblock">
              <h3>{t('local_automation.actions_bt_away')}</h3>
              <ActionListEditor
                actions={bt.lockActions}
                onChange={(next) => updateDraftConfig({ ...draftConfig, bluetooth: { ...bt, lockActions: next } })}
                defaultPlatform={defaultPhonePlatform}
                defaultDeviceId={defaultPhoneId}
                hostServerId={activeServerId}
                hostSessionName={activeSessionName}
                availableSessions={effectiveSessions}
                serverNamesById={mergedServerNames}
                t={t}
              />
            </div>
            <div class="la-subblock">
              <h3>{t('local_automation.actions_bt_near')}</h3>
              <ActionListEditor
                actions={bt.unlockActions}
                onChange={(next) => updateDraftConfig({ ...draftConfig, bluetooth: { ...bt, unlockActions: next } })}
                defaultPlatform={defaultPhonePlatform}
                defaultDeviceId={defaultPhoneId}
                hostServerId={activeServerId}
                hostSessionName={activeSessionName}
                availableSessions={effectiveSessions}
                serverNamesById={mergedServerNames}
                t={t}
              />
            </div>
            <div class="la-subblock">
              <h3>{t('local_automation.actions_pc_locked')}</h3>
              <ActionListEditor
                actions={draftConfig.pcLockActions}
                onChange={(next) => updateDraftConfig({ ...draftConfig, pcLockActions: next })}
                defaultPlatform={defaultPhonePlatform}
                defaultDeviceId={defaultPhoneId}
                hostServerId={activeServerId}
                hostSessionName={activeSessionName}
                availableSessions={effectiveSessions}
                serverNamesById={mergedServerNames}
                t={t}
              />
            </div>
            <div class="la-subblock">
              <h3>{t('local_automation.actions_pc_unlocked')}</h3>
              <ActionListEditor
                actions={draftConfig.pcUnlockActions}
                onChange={(next) => updateDraftConfig({ ...draftConfig, pcUnlockActions: next })}
                defaultPlatform={defaultPhonePlatform}
                defaultDeviceId={defaultPhoneId}
                hostServerId={activeServerId}
                hostSessionName={activeSessionName}
                availableSessions={effectiveSessions}
                serverNamesById={mergedServerNames}
                t={t}
              />
            </div>
          </div>
        </details>

        <div class="la-footer-actions">
          <button
            type="button"
            class="settings-btn-primary"
            disabled={!configReady || saving || thresholdInvalid}
            onClick={() => void handleSaveConfig()}
          >
            {t('local_automation.save_config')}
          </button>
        </div>
      </section>

      {/* Section 2: Phone Screen Custom Keyword & Custom Actions */}
      <section class="settings-card la-card la-section-phone">
        <div class="la-card-head">
          <div class="la-section-title-group">
            <span class="la-section-icon is-emerald">
              <SmartphoneIcon size={17} />
            </span>
            <div class="la-section-copy">
              <h2 class="settings-card-heading la-heading">{t('local_automation.phone_title')}</h2>
              <p class="la-desc">{t('local_automation.phone_desc')}</p>
            </div>
          </div>
          <div class="la-card-head-actions">
            <button
              type="button"
              class="settings-btn-secondary la-btn-icon"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              <RefreshIcon size={13} />
              <span>{t('local_automation.refresh_devices')}</span>
            </button>
            <button
              type="button"
              class="settings-btn-primary la-btn-icon"
              data-testid="la-add-rule-btn"
              onClick={beginNewRule}
            >
              <PlusIcon size={14} />
              <span>{t('local_automation.add_rule')}</span>
            </button>
          </div>
        </div>

        <PhoneDeviceList
          phones={state?.phoneDevices ?? []}
          pairing={state?.iosWifiPairing ?? null}
          canPairIosWifi={Boolean(bridge.pairIosWifi)}
          pairingBusy={wifiPairStarting}
          onPairIosWifi={(opts) => void handlePairIosWifi(opts)}
          t={t}
        />

        {draftConfig.phoneKeywordRules.length === 0 && !editingRule ? (
          <div class="la-empty-state">
            <SmartphoneIcon size={18} />
            <p class="la-muted">{t('local_automation.no_rules')}</p>
          </div>
        ) : (
          <div class="la-rule-list la-mt">
            {draftConfig.phoneKeywordRules.map((rule) => {
              const rs = ruleStatusMap.get(rule.id);
              const hasErr = Boolean(rs?.lastError);
              const actionFailed = !hasErr && rs?.lastActionOk === false;
              const cardStateClass = hasErr ? 'is-err' : actionFailed ? 'is-warn' : rule.enabled ? 'is-enabled' : '';
              return (
                <div
                  key={rule.id}
                  class={`la-rule-card ${cardStateClass}`}
                  data-testid={`la-rule-card-${rule.id}`}
                >
                  <div class="la-rule-card-top">
                    <div class="la-rule-card-main">
                      <label class="la-switch-label">
                        <input
                          type="checkbox"
                          class="la-switch-input"
                          checked={rule.enabled}
                          onChange={() => void handleToggleRuleEnabled(rule)}
                        />
                        <strong class="la-rule-title">{rule.name || rule.id}</strong>
                      </label>
                      <div class="la-readiness-pills">
                        <span class="la-pill is-accent">{t(`local_automation.detection_${rule.detectionMode}`)}</span>
                        <span class="la-pill la-tabular">{rule.checkIntervalSec}s</span>
                        <span class="la-pill la-pill-keywords">{rule.keywords.join(', ')}</span>
                        <RuleAppFilterPills rule={rule} status={rs} t={t} />
                        {hasErr && (
                          <span class="la-pill is-err" data-testid={`la-rule-error-${rule.id}`}>
                            <span class="la-pill-dot is-err" aria-hidden="true" />
                            {t('local_automation.rule_last_error', { error: rs?.lastError ?? '' })}
                          </span>
                        )}
                        {actionFailed && (
                          <span class="la-pill is-warn" data-testid={`la-rule-error-${rule.id}`}>
                            <span class="la-pill-dot is-warn" aria-hidden="true" />
                            {t('local_automation.rule_last_error', { error: rs?.lastActionDetail ?? '' })}
                          </span>
                        )}
                        {!hasErr && !actionFailed && rs?.lastTriggeredAtMs ? (
                          <span class="la-pill is-online la-tabular" data-testid={`la-rule-triggered-${rule.id}`}>
                            <span class="la-pill-dot is-online" aria-hidden="true" />
                            {t('local_automation.rule_last_triggered', {
                              time: new Date(rs.lastTriggeredAtMs).toLocaleTimeString(),
                            })}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div class="la-rule-card-actions">
                      <button
                        type="button"
                        class="settings-btn-secondary la-btn-icon la-chip-btn"
                        onClick={() => beginEditRule(rule)}
                      >
                        <EditIcon size={12} />
                        <span>{t('local_automation.edit')}</span>
                      </button>
                      <button
                        type="button"
                        class="settings-btn-secondary la-btn-icon la-chip-btn la-btn-danger-soft"
                        onClick={() => void handleDeleteRule(rule.id)}
                      >
                        <TrashIcon size={12} />
                        <span>{t('local_automation.delete')}</span>
                      </button>
                    </div>
                  </div>
                  <LocalAutomationRuleInspector rule={rule} status={rs} t={t} />
                </div>
              );
            })}
          </div>
        )}

        {editingRule && (
          <div class="la-rule-editor" data-testid="la-rule-editor">
            <div class="la-editor-head">
              <h3>{t('local_automation.rule_editor_title')}</h3>
            </div>

            <div class="la-editor-section">
              <div class="la-field-grid">
                <label class="la-field">
                  <span>{t('local_automation.rule_name')}</span>
                  <input
                    class="settings-input"
                    data-testid="la-rule-name"
                    value={editingRule.name}
                    onInput={(e) => setEditingRule({ ...editingRule, name: (e.currentTarget as HTMLInputElement).value })}
                  />
                </label>
                <label class="la-field">
                  <span>{t('local_automation.detection_mode')}</span>
                  <select
                    class="settings-input"
                    data-testid="la-detection-mode"
                    value={editingRule.detectionMode}
                    onChange={(e) => setEditingRule({
                      ...editingRule,
                      detectionMode: (e.currentTarget as HTMLSelectElement).value as LocalAutomationDetectionMode,
                    })}
                  >
                    <option value="ui_text">{t('local_automation.detection_ui_text')}</option>
                    <option value="ocr">{t('local_automation.detection_ocr')}</option>
                    <option value="ui_text_then_ocr">{t('local_automation.detection_ui_text_then_ocr')}</option>
                  </select>
                </label>
                <label class="la-field">
                  <span>{t('local_automation.check_interval_sec')}</span>
                  <input
                    type="number"
                    step="0.5"
                    min={LOCAL_AUTOMATION_DEFAULTS.minPhoneCheckIntervalSec}
                    max={LOCAL_AUTOMATION_DEFAULTS.maxPhoneCheckIntervalSec}
                    class="settings-input la-tabular"
                    data-testid="la-check-interval"
                    value={editingRule.checkIntervalSec}
                    onInput={(e) => setEditingRule({
                      ...editingRule,
                      checkIntervalSec: Number((e.currentTarget as HTMLInputElement).value),
                    })}
                  />
                </label>
                <label class="la-field">
                  <span>{t('local_automation.match_mode')}</span>
                  <select
                    class="settings-input"
                    value={editingRule.matchMode}
                    onChange={(e) => setEditingRule({
                      ...editingRule,
                      matchMode: (e.currentTarget as HTMLSelectElement).value as LocalAutomationMatchMode,
                    })}
                  >
                    <option value="any">{t('local_automation.match_mode_any')}</option>
                    <option value="all">{t('local_automation.match_mode_all')}</option>
                    <option value="regex">{t('local_automation.match_mode_regex')}</option>
                  </select>
                </label>
                <label class="la-field">
                  <span>{t('local_automation.target_device')}</span>
                  <select
                    class="settings-input"
                    value={editingRule.deviceId ? `${editingRule.devicePlatform ?? 'android'}:${editingRule.deviceId}` : ''}
                    onChange={(e) => {
                      const val = (e.currentTarget as HTMLSelectElement).value;
                      if (!val) {
                        setEditingRule({ ...editingRule, devicePlatform: null, deviceId: null });
                        return;
                      }
                      const [plat, ...rest] = val.split(':');
                      const nextId = rest.join(':');
                      const nextPlat = plat as LocalAutomationPhonePlatform;
                      const picked = (state?.phoneDevices ?? []).find((p) => p.platform === nextPlat && p.id === nextId);
                      const nextMode = editingRule.detectionMode === 'ui_text' && phoneLacksUiText(picked)
                        ? 'ocr'
                        : editingRule.detectionMode;
                      setEditingRule({
                        ...editingRule,
                        devicePlatform: nextPlat,
                        deviceId: nextId,
                        detectionMode: nextMode,
                      });
                    }}
                  >
                    <option value="">{t('local_automation.any_connected_phone')}</option>
                    {(state?.phoneDevices ?? []).map((p) => (
                      <option key={`${p.platform}:${p.id}`} value={`${p.platform}:${p.id}`}>
                        {p.platform.toUpperCase()} · {p.name || p.id}
                      </option>
                    ))}
                  </select>
                </label>
                <label class="la-field">
                  <span>{t('local_automation.scan_region')}</span>
                  <select
                    class="settings-input"
                    value={editingRule.scanRegion.kind}
                    onChange={(e) => {
                      const kind = (e.currentTarget as HTMLSelectElement).value as LocalAutomationScanRegion['kind'];
                      if (kind === 'full') setEditingRule({ ...editingRule, scanRegion: { kind: 'full' } });
                      else if (kind === 'top_percent') setEditingRule({ ...editingRule, scanRegion: { kind: 'top_percent', percent: LOCAL_AUTOMATION_DEFAULTS.scanPercent } });
                      else if (kind === 'rect') setEditingRule({ ...editingRule, scanRegion: { kind: 'rect', x: 0, y: 0.7, w: 1, h: 0.3 } });
                      else setEditingRule({ ...editingRule, scanRegion: { kind: 'bottom_percent', percent: LOCAL_AUTOMATION_DEFAULTS.scanPercent } });
                    }}
                  >
                    <option value="bottom_percent">{t('local_automation.region_bottom_percent')}</option>
                    <option value="top_percent">{t('local_automation.region_top_percent')}</option>
                    <option value="full">{t('local_automation.region_full')}</option>
                    <option value="rect">{t('local_automation.region_rect')}</option>
                  </select>
                </label>
              </div>

              <RuleTargetPhoneHint
                targetPhone={resolveRuleTargetPhone(editingRule)}
                detectionMode={editingRule.detectionMode}
                canPairIosWifi={Boolean(bridge.pairIosWifi)}
                pairingDisabled={Boolean(state?.iosWifiPairing?.active || wifiPairStarting)}
                onPairIosWifi={(opts) => void handlePairIosWifi(opts)}
                t={t}
              />

              <ScanRegionEditor
                scanRegion={editingRule.scanRegion}
                onChange={(scanRegion) => setEditingRule({ ...editingRule, scanRegion })}
                t={t}
              />
            </div>

            <div class="la-editor-section">
              <div class="la-field-grid">
                <label class="la-field">
                  <span>{t('local_automation.keywords_label')}</span>
                  <textarea
                    class="settings-input la-textarea"
                    data-testid="la-rule-keywords"
                    placeholder={t('local_automation.keywords_placeholder')}
                    value={keywordsText}
                    onInput={(e) => setKeywordsText((e.currentTarget as HTMLTextAreaElement).value)}
                  />
                </label>
                <label class="la-field">
                  <span>{t('local_automation.exclude_keywords_label')}</span>
                  <textarea
                    class="settings-input la-textarea"
                    value={excludeText}
                    onInput={(e) => setExcludeText((e.currentTarget as HTMLTextAreaElement).value)}
                  />
                </label>
              </div>
              <RuleAppFilterFields
                allowedAppsText={allowedAppsText}
                blockedAppsText={blockedAppsText}
                onAllowedAppsChange={setAllowedAppsText}
                onBlockedAppsChange={setBlockedAppsText}
                canAddCurrentApp={Boolean(bridge.getPhoneForegroundApp)}
                addingCurrentAppTarget={addingCurrentAppTarget}
                addCurrentAppFeedback={addCurrentAppFeedback}
                onAddCurrentApp={(target) => void handleAddCurrentApp(target)}
                t={t}
              />

              <label class="la-switch-label la-mt-sm">
                <input
                  type="checkbox"
                  class="la-switch-input"
                  checked={editingRule.pauseWhenPcLocked}
                  onChange={(e) => setEditingRule({
                    ...editingRule,
                    pauseWhenPcLocked: (e.currentTarget as HTMLInputElement).checked,
                  })}
                />
                <span>{t('local_automation.pause_when_pc_locked')}</span>
              </label>
            </div>

            <div class="la-editor-section">
              <h4 class="la-editor-subtitle">{t('local_automation.custom_actions_title')}</h4>
              <ActionListEditor
                actions={editingRule.actions}
                onChange={(next) => setEditingRule({ ...editingRule, actions: next })}
                defaultPlatform={editingRule.devicePlatform ?? defaultPhonePlatform}
                defaultDeviceId={editingRule.deviceId ?? defaultPhoneId}
                hostServerId={activeServerId}
                hostSessionName={activeSessionName}
                availableSessions={effectiveSessions}
                serverNamesById={mergedServerNames}
                onTest={() => void handleTestActions(editingRule.actions)}
                testing={testing}
                t={t}
              />
            </div>

            <div class="la-footer-actions">
              <button type="button" class="settings-btn-secondary" onClick={() => setEditingRule(null)}>
                {t('local_automation.cancel')}
              </button>
              <button
                type="button"
                class="settings-btn-primary"
                data-testid="la-save-rule-btn"
                disabled={saving}
                onClick={() => void handleSaveRule()}
              >
                {t('local_automation.save_rule')}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* AI Configurability Card */}
      <section class="settings-card la-card la-cli-card">
        <div class="la-section-title-group">
          <span class="la-section-icon is-violet">
            <TerminalIcon size={16} />
          </span>
          <div class="la-section-copy">
            <h2 class="settings-card-heading la-heading">{t('local_automation.ai_cli_title')}</h2>
            <p class="la-desc">{t('local_automation.ai_cli_desc')}</p>
          </div>
        </div>
        <div class="la-cli-row">
          <code class="la-cli-code">{cliExample}</code>
          <button
            type="button"
            class={`settings-btn-secondary la-btn-icon ${copiedCli ? 'is-copied' : ''}`}
            onClick={() => void handleCopyCli()}
          >
            {copiedCli ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            <span>{copiedCli ? t('local_automation.copied') : t('local_automation.copy')}</span>
          </button>
        </div>
      </section>
    </div>
  );
}
