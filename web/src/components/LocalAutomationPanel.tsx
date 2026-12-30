import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  LOCAL_AUTOMATION_DEFAULTS,
  createDefaultLocalAutomationConfig,
  createDefaultPhoneKeywordRule,
  type LocalAutomationAction,
  type LocalAutomationBtLockMode,
  type LocalAutomationConfig,
  type LocalAutomationDetectionMode,
  type LocalAutomationMatchMode,
  type LocalAutomationPhoneGestureKind,
  type LocalAutomationPhoneKeywordRule,
  type LocalAutomationPhonePlatform,
  type LocalAutomationRuleStatus,
  type LocalAutomationScanRegion,
  type LocalAutomationState,
} from '@shared/local-automation.js';
import { getPcAppBridge, type PcAppLocalAutomationBridge } from '../native-platform.js';
import { buildQrMatrixPath } from '../util/qr-svg.js';
import { LocalAutomationRuleInspector } from './LocalAutomationRuleInspector.js';

let pendingLocalAutomationTab = false;

export function markPendingLocalAutomationTab(): void {
  pendingLocalAutomationTab = true;
}

export function consumePendingLocalAutomationTab(): boolean {
  if (!pendingLocalAutomationTab) return false;
  pendingLocalAutomationTab = false;
  return true;
}

const QUICK_GESTURES: ReadonlyArray<LocalAutomationPhoneGestureKind> = [
  'swipe_up',
  'swipe_down',
  'swipe_left',
  'swipe_right',
  'tap_matched',
  'tap_xy',
  'key_home',
  'key_back',
];

function formatKeywordList(list: string[]): string {
  return list.join('\n');
}

function parseKeywordList(raw: string): string[] {
  return raw
    .split(/[\n,]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

function defaultActionForKind(
  kind: string,
  defaultPlatform: LocalAutomationPhonePlatform,
  defaultDeviceId: string,
): LocalAutomationAction {
  switch (kind) {
    case 'swipe_up':
    case 'swipe_down':
    case 'swipe_left':
    case 'swipe_right':
    case 'tap_matched':
    case 'key_home':
    case 'key_back':
      return {
        type: 'phone_gesture',
        devicePlatform: defaultPlatform,
        deviceId: defaultDeviceId,
        gesture: kind,
      };
    case 'tap_xy':
      return {
        type: 'phone_gesture',
        devicePlatform: defaultPlatform,
        deviceId: defaultDeviceId,
        gesture: 'tap_xy',
        x: 0.5,
        y: 0.85,
      };
    case 'lock_phone':
      return {
        type: 'lock_phone',
        devicePlatform: defaultPlatform,
        deviceId: defaultDeviceId,
      };
    case 'lock_pc':
      return { type: 'lock_pc' };
    case 'unlock_pc':
      return { type: 'unlock_pc' };
    case 'run_command':
      return { type: 'run_command', command: '', args: [], timeoutSec: LOCAL_AUTOMATION_DEFAULTS.actionTimeoutSec };
    case 'webhook':
      return { type: 'webhook', url: 'https://', bodyTemplate: '', timeoutSec: LOCAL_AUTOMATION_DEFAULTS.actionTimeoutSec };
    case 'notify_session':
    default:
      return { type: 'notify_session', messageTemplate: '{{keyword}}' };
  }
}

function actionDisplayKey(action: LocalAutomationAction): string {
  if (action.type === 'phone_gesture') return `local_automation.action.${action.gesture}`;
  return `local_automation.action.${action.type}`;
}

interface ActionListEditorProps {
  actions: LocalAutomationAction[];
  onChange: (next: LocalAutomationAction[]) => void;
  defaultPlatform: LocalAutomationPhonePlatform;
  defaultDeviceId: string;
  onTest?: () => void;
  testing?: boolean;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

function ActionListEditor({
  actions,
  onChange,
  defaultPlatform,
  defaultDeviceId,
  onTest,
  testing,
  t,
}: ActionListEditorProps) {
  const [addKind, setAddKind] = useState<string>('notify_session');

  const addAction = (kind: string) => {
    onChange([...actions, defaultActionForKind(kind, defaultPlatform, defaultDeviceId)]);
  };

  const updateAt = (index: number, next: LocalAutomationAction) => {
    const copy = [...actions];
    copy[index] = next;
    onChange(copy);
  };

  const removeAt = (index: number) => {
    onChange(actions.filter((_, i) => i !== index));
  };

  return (
    <div class="la-action-editor">
      <div class="la-quick-row">
        <button
          type="button"
          class="settings-btn-secondary la-chip-btn"
          data-testid="la-quick-swipe-up"
          onClick={() => addAction('swipe_up')}
        >
          {t('local_automation.quick_swipe_up')}
        </button>
        <button
          type="button"
          class="settings-btn-secondary la-chip-btn"
          data-testid="la-quick-swipe-down"
          onClick={() => addAction('swipe_down')}
        >
          {t('local_automation.quick_swipe_down')}
        </button>
        <select
          class="settings-input la-select-compact"
          value={addKind}
          onChange={(e) => setAddKind((e.currentTarget as HTMLSelectElement).value)}
          aria-label={t('local_automation.add_action')}
        >
          {QUICK_GESTURES.map((g) => (
            <option key={g} value={g}>{t(`local_automation.action.${g}`)}</option>
          ))}
          <option value="lock_phone">{t('local_automation.action.lock_phone')}</option>
          <option value="lock_pc">{t('local_automation.action.lock_pc')}</option>
          <option value="unlock_pc">{t('local_automation.action.unlock_pc')}</option>
          <option value="run_command">{t('local_automation.action.run_command')}</option>
          <option value="webhook">{t('local_automation.action.webhook')}</option>
          <option value="notify_session">{t('local_automation.action.notify_session')}</option>
        </select>
        <button type="button" class="settings-btn-secondary la-chip-btn" onClick={() => addAction(addKind)}>
          {t('local_automation.add_action')}
        </button>
        {onTest && actions.length > 0 && (
          <button
            type="button"
            class="settings-btn-secondary la-chip-btn"
            disabled={testing}
            onClick={onTest}
          >
            {t('local_automation.test_actions')}
          </button>
        )}
      </div>

      {actions.length === 0 ? (
        <p class="la-muted">{t('local_automation.no_actions')}</p>
      ) : (
        <div class="la-action-list">
          {actions.map((action, idx) => (
            <div key={`${action.type}-${idx}`} class="la-action-item">
              <div class="la-action-item-head">
                <span class="la-badge">{t(actionDisplayKey(action))}</span>
                <button
                  type="button"
                  class="settings-btn-secondary la-remove-btn"
                  onClick={() => removeAt(idx)}
                >
                  {t('local_automation.remove')}
                </button>
              </div>
              {action.type === 'phone_gesture' && (
                <div class="la-field-grid">
                  <label class="la-field">
                    <span>{t('local_automation.field_device_id')}</span>
                    <input
                      class="settings-input"
                      value={action.deviceId}
                      onInput={(e) => updateAt(idx, { ...action, deviceId: (e.currentTarget as HTMLInputElement).value })}
                    />
                  </label>
                  <label class="la-field">
                    <span>{t('local_automation.field_platform')}</span>
                    <select
                      class="settings-input"
                      value={action.devicePlatform}
                      onChange={(e) => updateAt(idx, {
                        ...action,
                        devicePlatform: (e.currentTarget as HTMLSelectElement).value as LocalAutomationPhonePlatform,
                      })}
                    >
                      <option value="ios">iOS</option>
                      <option value="android">Android</option>
                    </select>
                  </label>
                  {action.gesture === 'tap_xy' && (
                    <>
                      <label class="la-field">
                        <span>X (0–1)</span>
                        <input
                          type="number"
                          min="0"
                          max="1"
                          step="0.01"
                          class="settings-input"
                          value={action.x ?? 0.5}
                          onInput={(e) => updateAt(idx, { ...action, x: Number((e.currentTarget as HTMLInputElement).value) })}
                        />
                      </label>
                      <label class="la-field">
                        <span>Y (0–1)</span>
                        <input
                          type="number"
                          min="0"
                          max="1"
                          step="0.01"
                          class="settings-input"
                          value={action.y ?? 0.85}
                          onInput={(e) => updateAt(idx, { ...action, y: Number((e.currentTarget as HTMLInputElement).value) })}
                        />
                      </label>
                    </>
                  )}
                </div>
              )}
              {action.type === 'lock_phone' && (
                <div class="la-field-grid">
                  <label class="la-field">
                    <span>{t('local_automation.field_device_id')}</span>
                    <input
                      class="settings-input"
                      value={action.deviceId}
                      onInput={(e) => updateAt(idx, { ...action, deviceId: (e.currentTarget as HTMLInputElement).value })}
                    />
                  </label>
                  <label class="la-field">
                    <span>{t('local_automation.field_platform')}</span>
                    <select
                      class="settings-input"
                      value={action.devicePlatform}
                      onChange={(e) => updateAt(idx, {
                        ...action,
                        devicePlatform: (e.currentTarget as HTMLSelectElement).value as LocalAutomationPhonePlatform,
                      })}
                    >
                      <option value="ios">iOS</option>
                      <option value="android">Android</option>
                    </select>
                  </label>
                </div>
              )}
              {action.type === 'run_command' && (
                <div class="la-field-grid">
                  <label class="la-field">
                    <span>{t('local_automation.field_command')}</span>
                    <input
                      class="settings-input"
                      value={action.command}
                      onInput={(e) => updateAt(idx, { ...action, command: (e.currentTarget as HTMLInputElement).value })}
                    />
                  </label>
                  <label class="la-field">
                    <span>{t('local_automation.field_args')}</span>
                    <input
                      class="settings-input"
                      value={(action.args ?? []).join(' ')}
                      onInput={(e) => updateAt(idx, {
                        ...action,
                        args: (e.currentTarget as HTMLInputElement).value.split(/\s+/u).filter(Boolean),
                      })}
                    />
                  </label>
                </div>
              )}
              {action.type === 'webhook' && (
                <div class="la-field-grid">
                  <label class="la-field la-field-wide">
                    <span>{t('local_automation.field_webhook_url')}</span>
                    <input
                      class="settings-input"
                      value={action.url}
                      onInput={(e) => updateAt(idx, { ...action, url: (e.currentTarget as HTMLInputElement).value })}
                    />
                  </label>
                  <label class="la-field la-field-wide">
                    <span>{t('local_automation.field_body_template')}</span>
                    <input
                      class="settings-input"
                      value={action.bodyTemplate ?? ''}
                      onInput={(e) => updateAt(idx, { ...action, bodyTemplate: (e.currentTarget as HTMLInputElement).value })}
                    />
                  </label>
                </div>
              )}
              {action.type === 'notify_session' && (
                <div class="la-field-grid">
                  <label class="la-field">
                    <span>{t('local_automation.field_session_name')}</span>
                    <input
                      class="settings-input"
                      value={action.sessionName ?? ''}
                      onInput={(e) => updateAt(idx, {
                        ...action,
                        sessionName: (e.currentTarget as HTMLInputElement).value.trim() || null,
                      })}
                    />
                  </label>
                  <label class="la-field la-field-wide">
                    <span>{t('local_automation.field_message_template')}</span>
                    <input
                      class="settings-input"
                      value={action.messageTemplate}
                      onInput={(e) => updateAt(idx, { ...action, messageTemplate: (e.currentTarget as HTMLInputElement).value })}
                    />
                  </label>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export interface LocalAutomationPanelProps {
  bridgeOverride?: PcAppLocalAutomationBridge | null;
}

export function LocalAutomationPanel({ bridgeOverride }: LocalAutomationPanelProps = {}) {
  const { t } = useTranslation();
  const bridge = bridgeOverride !== undefined ? bridgeOverride : getPcAppBridge()?.localAutomation ?? null;

  const [state, setState] = useState<LocalAutomationState | null>(null);
  const [draftConfig, setDraftConfig] = useState<LocalAutomationConfig>(createDefaultLocalAutomationConfig);
  const [editingRule, setEditingRule] = useState<LocalAutomationPhoneKeywordRule | null>(null);
  const [keywordsText, setKeywordsText] = useState('');
  const [excludeText, setExcludeText] = useState('');
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [togglingUnlock, setTogglingUnlock] = useState(false);
  const [testing, setTesting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [copiedCli, setCopiedCli] = useState(false);
  const [pairQr, setPairQr] = useState<{ uri: string; pcId: string; pcName: string } | null>(null);
  const [pairBusy, setPairBusy] = useState(false);
  const draftDirtyRef = useRef(false);
  const initialConfigLoadedRef = useRef(false);

  const updateDraftConfig = useCallback((next: LocalAutomationConfig) => {
    draftDirtyRef.current = true;
    setDraftConfig(next);
  }, []);

  const applyIncomingState = useCallback((next: LocalAutomationState, opts?: { forceConfig?: boolean }) => {
    setState(next);
    const shouldReplaceConfig = opts?.forceConfig || !initialConfigLoadedRef.current || !draftDirtyRef.current;
    if (shouldReplaceConfig) {
      setDraftConfig(next.config);
      draftDirtyRef.current = false;
    }
    initialConfigLoadedRef.current = true;
  }, []);

  useEffect(() => {
    if (!bridge?.getState) return;
    let cancelled = false;
    void bridge.getState().then((next) => {
      if (!cancelled && next) applyIncomingState(next);
    }).catch(() => {});
    const unsub = bridge.onChanged?.((next) => {
      if (next) applyIncomingState(next);
    });
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [bridge, applyIncomingState]);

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

  const phoneLacksUiText = (phone: LocalAutomationState['phoneDevices'][number] | null | undefined): boolean => (
    Boolean(phone && phone.platform === 'ios' && !(phone.capabilities ?? []).includes('ui_text'))
  );

  const phoneNeedsUsb = (phone: LocalAutomationState['phoneDevices'][number] | null | undefined): boolean => (
    Boolean(
      phone
      && phone.platform === 'ios'
      && !phone.connected
      && (phone.status === 'usb_required_for_touch' || (phone.capabilities ?? []).includes('usb_required_for_touch')),
    )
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

  const handleSaveConfig = async () => {
    if (!bridge.updateConfig) return;
    if (thresholdInvalid) {
      setStatusMsg({ type: 'err', text: t('local_automation.error_threshold_hysteresis') });
      return;
    }
    setSaving(true);
    setStatusMsg(null);
    try {
      const configToSave: LocalAutomationConfig = state
        ? {
            ...draftConfig,
            bluetooth: {
              ...draftConfig.bluetooth,
              autoUnlockEnabled: state.proximityUnlockEnabled,
            },
          }
        : draftConfig;
      const res = await bridge.updateConfig(configToSave);
      if (res.ok) {
        if (res.state) applyIncomingState(res.state, { forceConfig: true });
        else draftDirtyRef.current = false;
        setStatusMsg({ type: 'ok', text: t('local_automation.saved') });
      } else {
        setStatusMsg({ type: 'err', text: res.error });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleProximityUnlock = async (nextEnabled: boolean) => {
    if (!bridge.setProximityUnlockEnabled) return;
    setTogglingUnlock(true);
    setStatusMsg(null);
    try {
      const res = await bridge.setProximityUnlockEnabled(nextEnabled);
      if (res.ok) {
        if (res.state) {
          if (draftDirtyRef.current) {
            setState(res.state);
            setDraftConfig((prev) => ({
              ...prev,
              bluetooth: { ...prev.bluetooth, autoUnlockEnabled: nextEnabled },
            }));
          } else {
            applyIncomingState(res.state, { forceConfig: true });
          }
        } else {
          setDraftConfig((prev) => ({
            ...prev,
            bluetooth: { ...prev.bluetooth, autoUnlockEnabled: nextEnabled },
          }));
        }
        setStatusMsg({
          type: 'ok',
          text: nextEnabled
            ? t('local_automation.proximity_unlock_enabled')
            : t('local_automation.proximity_unlock_disabled'),
        });
      } else {
        const key = `local_automation.proximity_error.${res.error}`;
        const translated = t(key);
        setStatusMsg({ type: 'err', text: translated === key ? res.error : translated });
      }
      } finally {
      setTogglingUnlock(false);
    }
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
  };

  const beginEditRule = (rule: LocalAutomationPhoneKeywordRule) => {
    setEditingRule({ ...rule, actions: [...rule.actions] });
    setKeywordsText(formatKeywordList(rule.keywords));
    setExcludeText(formatKeywordList(rule.excludeKeywords));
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
      checkIntervalSec: Math.max(
        LOCAL_AUTOMATION_DEFAULTS.minPhoneCheckIntervalSec,
        Math.min(LOCAL_AUTOMATION_DEFAULTS.maxPhoneCheckIntervalSec, Number(editingRule.checkIntervalSec) || LOCAL_AUTOMATION_DEFAULTS.phoneCheckIntervalSec),
      ),
    };
    setSaving(true);
    setStatusMsg(null);
    try {
      const res = await bridge.upsertRule(nextRule);
      if (res.ok) {
        if (res.state) applyIncomingState(res.state);
        setEditingRule(null);
        setStatusMsg({ type: 'ok', text: t('local_automation.rule_saved') });
      } else {
        setStatusMsg({ type: 'err', text: res.error });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteRule = async (ruleId: string) => {
    if (!bridge.deleteRule) return;
    setSaving(true);
    setStatusMsg(null);
    try {
      const res = await bridge.deleteRule(ruleId);
      if (res.ok) {
        if (res.state) applyIncomingState(res.state);
        if (editingRule?.id === ruleId) setEditingRule(null);
      } else {
        setStatusMsg({ type: 'err', text: res.error });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleRuleEnabled = async (rule: LocalAutomationPhoneKeywordRule) => {
    if (!bridge.upsertRule) return;
    const res = await bridge.upsertRule({ ...rule, enabled: !rule.enabled });
    if (res.ok && res.state) applyIncomingState(res.state);
    else if (!res.ok) setStatusMsg({ type: 'err', text: res.error });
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
          <strong>{t('local_automation.helper_unavailable_title')}</strong>
          <p>{t('local_automation.helper_unavailable_desc', { reason: state.reason ?? 'binary_missing' })}</p>
        </div>
      )}

      {statusMsg && (
        <div class={`la-status-banner ${statusMsg.type === 'ok' ? 'is-ok' : 'is-err'}`} role="status">
          {statusMsg.text}
        </div>
      )}

      {/* Section 1: Paired Bluetooth Proximity Lock/Unlock & PC Lock Linkage */}
      <section class="settings-card la-card">
        <div class="la-card-head">
          <div>
            <h2 class="settings-card-heading">{t('local_automation.bt_title')}</h2>
            <p class="la-desc">{t('local_automation.bt_desc')}</p>
          </div>
          <div class="la-card-head-actions">
            <label class="la-switch-label">
              <input
                type="checkbox"
                checked={bt.enabled}
                onChange={(e) => updateDraftConfig({
                  ...draftConfig,
                  bluetooth: { ...bt, enabled: (e.currentTarget as HTMLInputElement).checked },
                })}
              />
              <span>{t('local_automation.enabled')}</span>
            </label>
            <button
              type="button"
              class="settings-btn-secondary"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              {t('local_automation.refresh_devices')}
            </button>
          </div>
        </div>

        <p class="la-paired-note">{t('local_automation.paired_only_note')}</p>

        {pairedBtDevices.length === 0 ? (
          <p class="la-muted">{t('local_automation.no_paired_bt_devices')}</p>
        ) : (
          <div class="la-device-table" role="table" aria-label={t('local_automation.bt_title')}>
            <div class="la-device-row la-device-head" role="row">
              <span>{t('local_automation.col_device')}</span>
              <span>{t('local_automation.col_rssi')}</span>
              <span>{t('local_automation.col_lock_away')}</span>
              <span>{t('local_automation.col_unlock_near')}</span>
            </div>
            {pairedBtDevices.map((dev) => (
              <div key={dev.id} class="la-device-row" role="row">
                <div class="la-device-name">
                  <span>{dev.name}</span>
                  <span class={`la-pill ${dev.connected ? 'is-online' : ''}`}>
                    {dev.connected ? t('local_automation.connected') : t('local_automation.paired')}
                  </span>
                </div>
                <span class="la-rssi">{typeof dev.rssi === 'number' ? `${dev.rssi} dBm` : '--'}</span>
                <label class="la-checkbox-cell">
                  <input
                    type="checkbox"
                    data-testid={`la-bt-lock-${dev.id}`}
                    checked={bt.lockDeviceIds.includes(dev.id)}
                    onChange={() => toggleBtDevice('lockDeviceIds', dev.id)}
                  />
                  <span>{t('local_automation.lock_short')}</span>
                </label>
                <label class="la-checkbox-cell">
                  <input
                    type="checkbox"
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

        <div class="la-field-grid la-mt">
          <label class="la-field">
            <span>{t('local_automation.lock_threshold_dbm')}</span>
            <input
              type="number"
              class="settings-input"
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
              class="settings-input"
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
              class="settings-input"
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
          <p class="la-error-text" data-testid="la-threshold-error">
            {t('local_automation.error_threshold_hysteresis')}
          </p>
        )}

        <div class="la-readiness-box">
          <div class="la-readiness-head">
            <div>
              <strong>{t('local_automation.proximity_unlock_title')}</strong>
              <p class="la-muted">{t('local_automation.proximity_unlock_desc')}</p>
            </div>
            <label class="la-switch-label">
              <input
                type="checkbox"
                data-testid="la-proximity-unlock-toggle"
                disabled={togglingUnlock}
                checked={Boolean(state?.proximityUnlockEnabled)}
                onChange={(e) => void handleToggleProximityUnlock((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>{state?.proximityUnlockEnabled ? t('local_automation.enabled') : t('local_automation.disabled')}</span>
            </label>
          </div>
          <div class="la-readiness-pills">
            <span class={`la-pill ${readiness?.edgeReachable ? 'is-online' : ''}`}>
              {readiness?.edgeReachable ? t('local_automation.edge_connected') : t('local_automation.edge_unreachable')}
            </span>
            <span class={`la-pill ${readiness?.autoUnlockConfigured ? 'is-online' : 'is-warn'}`}>
              {readiness?.autoUnlockConfigured
                ? t('local_automation.auto_unlock_ready')
                : t('local_automation.auto_unlock_not_ready')}
            </span>
            <span class={`la-pill ${state?.proximityUnlockProofPaired ? 'is-online' : ''}`}>
              {state?.proximityUnlockProofPaired
                ? t('local_automation.phone_proof_paired')
                : t('local_automation.phone_proof_unpaired')}
            </span>
          </div>

          <div class="la-subblock">
            <label class="la-switch-label">
              <input
                type="checkbox"
                data-testid="la-require-device-unlocked-toggle"
                checked={Boolean(bt.requireDeviceUnlocked)}
                onChange={(e) => updateDraftConfig({
                  ...draftConfig,
                  bluetooth: {
                    ...bt,
                    requireDeviceUnlocked: (e.currentTarget as HTMLInputElement).checked,
                  },
                })}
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
                {state.lastUnlockBlockReason === 'phone_locked'
                  ? t('local_automation.unlock_blocked_phone_locked')
                  : t('local_automation.unlock_blocked_proof_failed')}
              </div>
            )}

            <div class="la-quick-row la-mt-sm">
              {bridge.getProximityPairQr && (
                <button
                  type="button"
                  class="settings-btn-secondary"
                  data-testid="la-generate-pair-qr-btn"
                  disabled={pairBusy}
                  onClick={() => void handleGeneratePairQr()}
                >
                  {t('local_automation.generate_pair_qr')}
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
                  class="settings-btn-secondary"
                  data-testid="la-clear-pair-secret-btn"
                  disabled={pairBusy}
                  onClick={() => void handleClearPairSecret()}
                >
                  {t('local_automation.clear_pair_secret')}
                </button>
              )}
            </div>

            {pairQr && (() => {
              const qr = buildQrMatrixPath(pairQr.uri, 3);
              return (
                <div class="la-pair-qr-box la-mt-sm" data-testid="la-pair-qr-box">
                  <svg
                    class="la-pair-qr-svg"
                    viewBox={`0 0 ${qr.size} ${qr.size}`}
                    role="img"
                    aria-label={t('local_automation.pair_qr_aria')}
                  >
                    <rect width={qr.size} height={qr.size} fill="#ffffff" />
                    <path d={qr.path} fill="#111827" />
                  </svg>
                  <div class="la-pair-qr-copy">
                    <strong>{pairQr.pcName}</strong>
                    <p class="la-muted">{t('local_automation.pair_qr_hint')}</p>
                  </div>
                </div>
              );
            })()}
          </div>
        </div>

        <details class="la-details">
          <summary>{t('local_automation.lifecycle_actions_title')}</summary>
          <div class="la-subblock">
            <h3>{t('local_automation.actions_bt_away')}</h3>
            <ActionListEditor
              actions={bt.lockActions}
              onChange={(next) => updateDraftConfig({ ...draftConfig, bluetooth: { ...bt, lockActions: next } })}
              defaultPlatform={defaultPhonePlatform}
              defaultDeviceId={defaultPhoneId}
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
              t={t}
            />
          </div>
        </details>

        <div class="la-footer-actions">
          <button
            type="button"
            class="settings-btn-primary"
            disabled={saving || thresholdInvalid}
            onClick={() => void handleSaveConfig()}
          >
            {t('local_automation.save_config')}
          </button>
        </div>
      </section>

      {/* Section 2: Phone Screen Custom Keyword & Custom Actions */}
      <section class="settings-card la-card">
        <div class="la-card-head">
          <div>
            <h2 class="settings-card-heading">{t('local_automation.phone_title')}</h2>
            <p class="la-desc">{t('local_automation.phone_desc')}</p>
          </div>
          <div class="la-card-head-actions">
            <button
              type="button"
              class="settings-btn-secondary"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              {t('local_automation.refresh_devices')}
            </button>
            <button
              type="button"
              class="settings-btn-primary"
              data-testid="la-add-rule-btn"
              onClick={beginNewRule}
            >
              {t('local_automation.add_rule')}
            </button>
          </div>
        </div>

        <div class="la-phone-list">
          {(state?.phoneDevices ?? []).length === 0 ? (
            <p class="la-muted">{t('local_automation.no_phones')}</p>
          ) : (
            (state?.phoneDevices ?? []).map((phone) => {
              const needsUsb = phoneNeedsUsb(phone);
              const badgeText = phone.status === 'wda_ready'
                ? t('local_automation.status_wda_ready')
                : phone.status === 'coredevice_ready'
                  ? t('local_automation.status_coredevice_ready')
                  : needsUsb
                    ? t('local_automation.status_usb_required')
                    : null;
              return (
                <span
                  key={`${phone.platform}-${phone.id}`}
                  class={`la-pill ${phone.connected ? 'is-online' : needsUsb ? 'is-warn' : ''}`}
                >
                  {phone.platform.toUpperCase()} · {phone.name || phone.id}
                  {badgeText ? ` · ${badgeText}` : ''}
                </span>
              );
            })
          )}
        </div>

        {draftConfig.phoneKeywordRules.length === 0 && !editingRule ? (
          <p class="la-muted la-mt">{t('local_automation.no_rules')}</p>
        ) : (
          <div class="la-rule-list la-mt">
            {draftConfig.phoneKeywordRules.map((rule) => {
              const rs = ruleStatusMap.get(rule.id);
              const hasErr = Boolean(rs?.lastError);
              const actionFailed = !hasErr && rs?.lastActionOk === false;
              return (
                <div key={rule.id} class="la-rule-card" data-testid={`la-rule-card-${rule.id}`}>
                  <div class="la-rule-card-main">
                    <label class="la-switch-label">
                      <input
                        type="checkbox"
                        checked={rule.enabled}
                        onChange={() => void handleToggleRuleEnabled(rule)}
                      />
                      <strong>{rule.name || rule.id}</strong>
                    </label>
                    <div class="la-readiness-pills">
                      <span class="la-pill">{t(`local_automation.detection_${rule.detectionMode}`)}</span>
                      <span class="la-pill">{rule.checkIntervalSec}s</span>
                      <span class="la-pill">{rule.keywords.join(', ')}</span>
                      {hasErr && (
                        <span class="la-pill is-err" data-testid={`la-rule-error-${rule.id}`}>
                          {t('local_automation.rule_last_error', { error: rs?.lastError ?? '' })}
                        </span>
                      )}
                      {actionFailed && (
                        <span class="la-pill is-warn" data-testid={`la-rule-error-${rule.id}`}>
                          {t('local_automation.rule_last_error', { error: rs?.lastActionDetail ?? '' })}
                        </span>
                      )}
                      {!hasErr && !actionFailed && rs?.lastTriggeredAtMs ? (
                        <span class="la-pill is-online" data-testid={`la-rule-triggered-${rule.id}`}>
                          {t('local_automation.rule_last_triggered', {
                            time: new Date(rs.lastTriggeredAtMs).toLocaleTimeString(),
                          })}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div class="la-rule-card-actions">
                    <button type="button" class="settings-btn-secondary" onClick={() => beginEditRule(rule)}>
                      {t('local_automation.edit')}
                    </button>
                    <button type="button" class="settings-btn-secondary" onClick={() => void handleDeleteRule(rule.id)}>
                      {t('local_automation.delete')}
                    </button>
                  </div>
                  <LocalAutomationRuleInspector rule={rule} status={rs} t={t} />
                </div>
              );
            })}
          </div>
        )}

        {editingRule && (
          <div class="la-rule-editor" data-testid="la-rule-editor">
            <h3>{t('local_automation.rule_editor_title')}</h3>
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
                  class="settings-input"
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

            {(() => {
              const targetPhone = resolveRuleTargetPhone(editingRule);
              if (phoneNeedsUsb(targetPhone)) {
                return (
                  <p class="la-error-text la-mt-sm" data-testid="la-ios-usb-hint">
                    {t('local_automation.ios_usb_required_hint')}
                  </p>
                );
              }
              if (editingRule.detectionMode === 'ui_text' && phoneLacksUiText(targetPhone)) {
                return (
                  <p class="la-muted la-mt-sm" data-testid="la-ios-ocr-fallback-hint">
                    {t('local_automation.ios_ocr_fallback_hint')}
                  </p>
                );
              }
              return null;
            })()}

            {(editingRule.scanRegion.kind === 'bottom_percent' || editingRule.scanRegion.kind === 'top_percent') && (
              <label class="la-field la-mt-sm">
                <span>{t('local_automation.scan_percent')}</span>
                <input
                  type="number"
                  min="1"
                  max="100"
                  class="settings-input"
                  value={editingRule.scanRegion.percent}
                  onInput={(e) => {
                    const percent = Math.max(1, Math.min(100, Number((e.currentTarget as HTMLInputElement).value) || 15));
                    setEditingRule({
                      ...editingRule,
                      scanRegion: editingRule.scanRegion.kind === 'top_percent'
                        ? { kind: 'top_percent', percent }
                        : { kind: 'bottom_percent', percent },
                    });
                  }}
                />
              </label>
            )}

            {editingRule.scanRegion.kind === 'rect' && (() => {
              const rect = editingRule.scanRegion;
              const clampRect = (next: { x: number; y: number; w: number; h: number }) => {
                const x = Math.max(0, Math.min(0.99, Number.isFinite(next.x) ? next.x : 0));
                const y = Math.max(0, Math.min(0.99, Number.isFinite(next.y) ? next.y : 0));
                const w = Math.max(0.01, Math.min(1 - x, Number.isFinite(next.w) ? next.w : 1 - x));
                const h = Math.max(0.01, Math.min(1 - y, Number.isFinite(next.h) ? next.h : 1 - y));
                return { kind: 'rect' as const, x: Number(x.toFixed(4)), y: Number(y.toFixed(4)), w: Number(w.toFixed(4)), h: Number(h.toFixed(4)) };
              };
              return (
                <div class="la-field-grid la-mt-sm" data-testid="la-rect-inputs">
                  <label class="la-field">
                    <span>{t('local_automation.region_x')}</span>
                    <input
                      type="number"
                      min="0"
                      max="0.99"
                      step="0.01"
                      class="settings-input"
                      data-testid="la-rect-x"
                      value={rect.x}
                      onInput={(e) => setEditingRule({
                        ...editingRule,
                        scanRegion: clampRect({ ...rect, x: Number((e.currentTarget as HTMLInputElement).value) }),
                      })}
                    />
                  </label>
                  <label class="la-field">
                    <span>{t('local_automation.region_y')}</span>
                    <input
                      type="number"
                      min="0"
                      max="0.99"
                      step="0.01"
                      class="settings-input"
                      data-testid="la-rect-y"
                      value={rect.y}
                      onInput={(e) => setEditingRule({
                        ...editingRule,
                        scanRegion: clampRect({ ...rect, y: Number((e.currentTarget as HTMLInputElement).value) }),
                      })}
                    />
                  </label>
                  <label class="la-field">
                    <span>{t('local_automation.region_w')}</span>
                    <input
                      type="number"
                      min="0.01"
                      max="1"
                      step="0.01"
                      class="settings-input"
                      data-testid="la-rect-w"
                      value={rect.w}
                      onInput={(e) => setEditingRule({
                        ...editingRule,
                        scanRegion: clampRect({ ...rect, w: Number((e.currentTarget as HTMLInputElement).value) }),
                      })}
                    />
                  </label>
                  <label class="la-field">
                    <span>{t('local_automation.region_h')}</span>
                    <input
                      type="number"
                      min="0.01"
                      max="1"
                      step="0.01"
                      class="settings-input"
                      data-testid="la-rect-h"
                      value={rect.h}
                      onInput={(e) => setEditingRule({
                        ...editingRule,
                        scanRegion: clampRect({ ...rect, h: Number((e.currentTarget as HTMLInputElement).value) }),
                      })}
                    />
                  </label>
                </div>
              );
            })()}

            <div class="la-field-grid la-mt-sm">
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

            <label class="la-switch-label la-mt-sm">
              <input
                type="checkbox"
                checked={editingRule.pauseWhenPcLocked}
                onChange={(e) => setEditingRule({
                  ...editingRule,
                  pauseWhenPcLocked: (e.currentTarget as HTMLInputElement).checked,
                })}
              />
              <span>{t('local_automation.pause_when_pc_locked')}</span>
            </label>

            <div class="la-subblock">
              <h4>{t('local_automation.custom_actions_title')}</h4>
              <ActionListEditor
                actions={editingRule.actions}
                onChange={(next) => setEditingRule({ ...editingRule, actions: next })}
                defaultPlatform={editingRule.devicePlatform ?? defaultPhonePlatform}
                defaultDeviceId={editingRule.deviceId ?? defaultPhoneId}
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
        <h2 class="settings-card-heading">{t('local_automation.ai_cli_title')}</h2>
        <p class="la-desc">{t('local_automation.ai_cli_desc')}</p>
        <div class="la-cli-row">
          <code class="la-cli-code">{cliExample}</code>
          <button type="button" class="settings-btn-secondary" onClick={() => void handleCopyCli()}>
            {copiedCli ? t('local_automation.copied') : t('local_automation.copy')}
          </button>
        </div>
      </section>
    </div>
  );
}
