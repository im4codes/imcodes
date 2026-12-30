import { useMemo, useState } from 'preact/hooks';
import {
  LOCAL_AUTOMATION_DEFAULTS,
  type LocalAutomationAction,
  type LocalAutomationPhonePlatform,
} from '@shared/local-automation.js';
import type { WorkPlanSessionOption } from '../../api/work-plans.js';
import { isLegacyWorkerSessionKey } from '../../util/agent-session-picker.js';
import { AgentSessionPickerModal, AgentSessionPickerTrigger } from '../AgentSessionPicker.js';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  PlayIcon,
  PlusIcon,
  TrashIcon,
} from './LocalAutomationIcons.js';

const QUICK_GESTURES: ReadonlyArray<Extract<LocalAutomationAction, { type: 'phone_gesture' }>['gesture']> = [
  'swipe_up',
  'swipe_down',
  'swipe_left',
  'swipe_right',
  'tap_matched',
  'tap_xy',
  'key_home',
  'key_back',
];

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

function sessionOptionKey(serverId: string, sessionName: string): string {
  return `${serverId}\0${sessionName}`;
}

interface ResolvedNotifySessionDisplay {
  option: WorkPlanSessionOption;
  fallbackLabel: string | null;
}

function formatFallbackNotifyLabel(sessionName: string, serverName: string | null | undefined): string {
  const cleanServer = serverName?.trim() || '';
  return cleanServer ? `${sessionName} · ${cleanServer}` : sessionName;
}

function resolveNotifySessionDisplay(
  action: Extract<LocalAutomationAction, { type: 'notify_session' }>,
  availableSessions: readonly WorkPlanSessionOption[],
  pickedOptions: Record<string, WorkPlanSessionOption>,
  hostServerId: string | null,
  serverNamesById?: Record<string, string> | null,
): ResolvedNotifySessionDisplay | null {
  const trimmedSession = action.sessionName?.trim() || '';
  if (!trimmedSession) return null;
  const trimmedServer = action.serverId?.trim() || '';

  if (trimmedServer) {
    const exactLive = availableSessions.find(
      (opt) => opt.serverId === trimmedServer && opt.sessionName === trimmedSession,
    );
    if (exactLive) {
      return {
        option: exactLive,
        fallbackLabel: exactLive.sessionLabel?.trim() || exactLive.projectName?.trim()
          ? null
          : formatFallbackNotifyLabel(trimmedSession, exactLive.serverName || serverNamesById?.[trimmedServer] || trimmedServer),
      };
    }
    const exactPicked = pickedOptions[sessionOptionKey(trimmedServer, trimmedSession)];
    if (exactPicked) {
      return {
        option: exactPicked,
        fallbackLabel: exactPicked.sessionLabel?.trim() || exactPicked.projectName?.trim()
          ? null
          : formatFallbackNotifyLabel(trimmedSession, exactPicked.serverName || serverNamesById?.[trimmedServer] || trimmedServer),
      };
    }
    const serverName = serverNamesById?.[trimmedServer]?.trim() || trimmedServer;
    return {
      option: {
        serverId: trimmedServer,
        serverName,
        sessionName: trimmedSession,
        sessionLabel: null,
        projectName: null,
        online: null,
      },
      fallbackLabel: formatFallbackNotifyLabel(trimmedSession, serverName),
    };
  }

  // Legacy sessionName-only config: only resolve against the active host server
  // (matching runtime delivery in useLocalAutomationNotifySession), never remote servers.
  if (hostServerId) {
    const hostLive = availableSessions.find(
      (opt) => opt.serverId === hostServerId && opt.sessionName === trimmedSession,
    );
    if (hostLive) {
      return {
        option: hostLive,
        fallbackLabel: hostLive.sessionLabel?.trim() || hostLive.projectName?.trim()
          ? null
          : formatFallbackNotifyLabel(trimmedSession, hostLive.serverName || serverNamesById?.[hostServerId] || hostServerId),
      };
    }
    const hostPicked = pickedOptions[sessionOptionKey(hostServerId, trimmedSession)];
    if (hostPicked) {
      return {
        option: hostPicked,
        fallbackLabel: hostPicked.sessionLabel?.trim() || hostPicked.projectName?.trim()
          ? null
          : formatFallbackNotifyLabel(trimmedSession, hostPicked.serverName || serverNamesById?.[hostServerId] || hostServerId),
      };
    }
  }

  return {
    option: {
      serverId: '',
      serverName: null,
      sessionName: trimmedSession,
      sessionLabel: null,
      projectName: null,
      online: null,
    },
    fallbackLabel: formatFallbackNotifyLabel(trimmedSession, null),
  };
}

export interface ActionListEditorProps {
  actions: LocalAutomationAction[];
  onChange: (next: LocalAutomationAction[]) => void;
  defaultPlatform: LocalAutomationPhonePlatform;
  defaultDeviceId: string;
  hostServerId?: string | null;
  hostSessionName?: string | null;
  availableSessions?: WorkPlanSessionOption[];
  serverNamesById?: Record<string, string> | null;
  onTest?: () => void;
  testing?: boolean;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

export function ActionListEditor({
  actions,
  onChange,
  defaultPlatform,
  defaultDeviceId,
  hostServerId = null,
  hostSessionName = null,
  availableSessions = [],
  serverNamesById = null,
  onTest,
  testing,
  t,
}: ActionListEditorProps) {
  const [addKind, setAddKind] = useState<string>('notify_session');
  const [pickerIndex, setPickerIndex] = useState<number | null>(null);
  const [pickedOptions, setPickedOptions] = useState<Record<string, WorkPlanSessionOption>>({});

  const cleanHostServerId = hostServerId?.trim() || null;
  const cleanHostSessionName = hostSessionName?.trim() || null;
  const pickerHostServerId = cleanHostServerId && cleanHostSessionName && !isLegacyWorkerSessionKey(cleanHostSessionName)
    ? cleanHostServerId
    : null;
  const pickerHostSessionKey = pickerHostServerId ? cleanHostSessionName : null;

  const activeNotifyAction = useMemo(() => {
    if (pickerIndex === null) return null;
    const item = actions[pickerIndex];
    return item && item.type === 'notify_session' ? item : null;
  }, [actions, pickerIndex]);

  const activeSelectedDisplay = useMemo(
    () => (activeNotifyAction
      ? resolveNotifySessionDisplay(activeNotifyAction, availableSessions, pickedOptions, cleanHostServerId, serverNamesById)
      : null),
    [activeNotifyAction, availableSessions, pickedOptions, cleanHostServerId, serverNamesById],
  );

  const activeSelectedTarget = useMemo(() => {
    if (!activeNotifyAction) return null;
    const trimmedSession = activeNotifyAction.sessionName?.trim() || '';
    if (!trimmedSession) return null;
    const trimmedServer = activeNotifyAction.serverId?.trim() || '';
    return {
      serverId: trimmedServer || activeSelectedDisplay?.option.serverId || '',
      sessionName: trimmedSession,
    };
  }, [activeNotifyAction, activeSelectedDisplay]);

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
    setPickerIndex((prev) => {
      if (prev === null) return null;
      if (prev === index) return null;
      return index < prev ? prev - 1 : prev;
    });
  };

  return (
    <div class="la-action-editor">
      <div class="la-action-toolbar">
        <div class="la-quick-chips">
          <button
            type="button"
            class="settings-btn-secondary la-chip-btn la-btn-icon"
            data-testid="la-quick-swipe-up"
            onClick={() => addAction('swipe_up')}
          >
            <ArrowUpIcon size={13} />
            <span>{t('local_automation.quick_swipe_up')}</span>
          </button>
          <button
            type="button"
            class="settings-btn-secondary la-chip-btn la-btn-icon"
            data-testid="la-quick-swipe-down"
            onClick={() => addAction('swipe_down')}
          >
            <ArrowDownIcon size={13} />
            <span>{t('local_automation.quick_swipe_down')}</span>
          </button>
        </div>

        <div class="la-add-action-group">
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
          <button
            type="button"
            class="settings-btn-secondary la-chip-btn la-btn-icon"
            onClick={() => addAction(addKind)}
          >
            <PlusIcon size={13} />
            <span>{t('local_automation.add_action')}</span>
          </button>
          {onTest && actions.length > 0 && (
            <button
              type="button"
              class="settings-btn-secondary la-chip-btn la-btn-icon la-btn-accent-soft"
              disabled={testing}
              onClick={onTest}
            >
              <PlayIcon size={12} />
              <span>{t('local_automation.test_actions')}</span>
            </button>
          )}
        </div>
      </div>

      {actions.length === 0 ? (
        <div class="la-empty-inline">
          <span>{t('local_automation.no_actions')}</span>
        </div>
      ) : (
        <div class="la-action-list">
          {actions.map((action, idx) => (
            <div key={`${action.type}-${idx}`} class="la-action-item">
              <div class="la-action-item-head">
                <div class="la-action-item-title">
                  <span class="la-action-index">{idx + 1}</span>
                  <span class="la-badge">{t(actionDisplayKey(action))}</span>
                </div>
                <button
                  type="button"
                  class="settings-btn-secondary la-remove-btn la-btn-icon"
                  onClick={() => removeAt(idx)}
                >
                  <TrashIcon size={12} />
                  <span>{t('local_automation.remove')}</span>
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
                          class="settings-input la-tabular"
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
                          class="settings-input la-tabular"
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
                      class="settings-input la-mono-input"
                      value={action.command}
                      onInput={(e) => updateAt(idx, { ...action, command: (e.currentTarget as HTMLInputElement).value })}
                    />
                  </label>
                  <label class="la-field">
                    <span>{t('local_automation.field_args')}</span>
                    <input
                      class="settings-input la-mono-input"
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
                      class="settings-input la-mono-input"
                      value={action.url}
                      onInput={(e) => updateAt(idx, { ...action, url: (e.currentTarget as HTMLInputElement).value })}
                    />
                  </label>
                  <label class="la-field la-field-wide">
                    <span>{t('local_automation.field_body_template')}</span>
                    <input
                      class="settings-input la-mono-input"
                      value={action.bodyTemplate ?? ''}
                      onInput={(e) => updateAt(idx, { ...action, bodyTemplate: (e.currentTarget as HTMLInputElement).value })}
                    />
                  </label>
                </div>
              )}
              {action.type === 'notify_session' && (() => {
                const resolved = resolveNotifySessionDisplay(
                  action,
                  availableSessions,
                  pickedOptions,
                  cleanHostServerId,
                  serverNamesById,
                );
                return (
                  <div class="la-field-grid">
                    <div class="la-field la-field-wide">
                      <span>{t('local_automation.field_session_name')}</span>
                      <AgentSessionPickerTrigger
                        selected={resolved?.option ?? null}
                        displayLabelOverride={resolved?.fallbackLabel}
                        placeholder={t('local_automation.notify_session_default_placeholder')}
                        allowClear
                        testId={`la-notify-session-trigger-${idx}`}
                        clearTestId={`la-notify-session-clear-${idx}`}
                        onOpen={() => setPickerIndex(idx)}
                        onClear={() => updateAt(idx, { ...action, serverId: null, sessionName: null })}
                      />
                    </div>
                    <label class="la-field la-field-wide">
                      <span>{t('local_automation.field_message_template')}</span>
                      <input
                        class="settings-input"
                        value={action.messageTemplate}
                        onInput={(e) => updateAt(idx, { ...action, messageTemplate: (e.currentTarget as HTMLInputElement).value })}
                      />
                    </label>
                  </div>
                );
              })()}
            </div>
          ))}
        </div>
      )}

      <AgentSessionPickerModal
        open={activeNotifyAction !== null}
        title={t('local_automation.notify_session_picker_title')}
        hostServerId={pickerHostServerId}
        hostSessionKey={pickerHostSessionKey}
        availableSessions={availableSessions}
        selectedTarget={activeSelectedTarget}
        allowClear
        testIdPrefix="la-notify-session-picker"
        onSelect={(chosen) => {
          if (pickerIndex === null || !activeNotifyAction) return;
          if (!chosen) {
            updateAt(pickerIndex, { ...activeNotifyAction, serverId: null, sessionName: null });
            return;
          }
          setPickedOptions((prev) => ({
            ...prev,
            [sessionOptionKey(chosen.serverId, chosen.sessionName)]: chosen,
          }));
          updateAt(pickerIndex, {
            ...activeNotifyAction,
            serverId: chosen.serverId,
            sessionName: chosen.sessionName,
          });
        }}
        onClose={() => setPickerIndex(null)}
      />
    </div>
  );
}
