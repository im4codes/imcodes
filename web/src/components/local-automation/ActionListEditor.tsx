import { useState } from 'preact/hooks';
import {
  LOCAL_AUTOMATION_DEFAULTS,
  type LocalAutomationAction,
  type LocalAutomationPhonePlatform,
} from '@shared/local-automation.js';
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

export interface ActionListEditorProps {
  actions: LocalAutomationAction[];
  onChange: (next: LocalAutomationAction[]) => void;
  defaultPlatform: LocalAutomationPhonePlatform;
  defaultDeviceId: string;
  onTest?: () => void;
  testing?: boolean;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

export function ActionListEditor({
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
              {action.type === 'notify_session' && (
                <div class="la-field-grid">
                  <label class="la-field">
                    <span>{t('local_automation.field_session_name')}</span>
                    <input
                      class="settings-input la-mono-input"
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
