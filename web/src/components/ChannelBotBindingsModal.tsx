import { createPortal } from 'preact/compat';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { ChannelBindingDto, ChannelBotDto } from '@shared/channel-plugins.js';
import {
  createChannelBotBinding,
  deleteChannelBotBinding,
  listChannelBotBindings,
  type ChannelServerSummary,
} from '../api/channels.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';
import {
  AgentSessionPickerModal,
  AgentSessionPickerTrigger,
  hasOpenAgentSessionPicker,
} from './AgentSessionPicker.js';
import { extractApiErrorMessage } from '../util/channel-plugins-ui.js';

export interface ChannelBotBindingsModalProps {
  open: boolean;
  bot: ChannelBotDto | null;
  pluginName: string;
  servers: ChannelServerSummary[];
  availableSessions: WorkPlanSessionOption[];
  onClose: () => void;
}

export function ChannelBotBindingsModal({
  open,
  bot,
  pluginName,
  servers,
  availableSessions,
  onClose,
}: ChannelBotBindingsModalProps) {
  const { t } = useTranslation();
  const [bindings, setBindings] = useState<ChannelBindingDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [channelId, setChannelId] = useState('');
  const [bindingType, setBindingType] = useState<'session' | 'project'>('session');
  const [selectedSession, setSelectedSession] = useState<WorkPlanSessionOption | null>(null);
  const [projectServerId, setProjectServerId] = useState('');
  const [projectTarget, setProjectTarget] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);

  const tRef = useRef(t);
  tRef.current = t;

  const loadBindings = useCallback(async (botId: string) => {
    setLoading(true);
    setError(null);
    try {
      const list = await listChannelBotBindings(botId);
      setBindings(list);
    } catch (err) {
      setError(extractApiErrorMessage(err, tRef.current('channels.error_load_bindings')));
    } finally {
      setLoading(false);
    }
  }, []);

  const botId = bot?.botId ?? null;
  const botDefaultServerId = bot?.defaultServerId ?? null;
  const fallbackServerId = servers[0]?.id ?? '';

  useEffect(() => {
    if (!open || !botId) return;
    setChannelId('');
    setBindingType('session');
    setSelectedSession(null);
    setProjectServerId(botDefaultServerId || fallbackServerId);
    setProjectTarget('');
    setPickerOpen(false);
    void loadBindings(botId);
  }, [open, botId, botDefaultServerId, fallbackServerId, loadBindings]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (pickerOpen || hasOpenAgentSessionPicker()) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, pickerOpen, onClose]);

  if (!open || !bot) return null;

  const handleAdd = async (e: Event) => {
    e.preventDefault();
    const cleanChannel = channelId.trim();
    const targetServerId = bindingType === 'session' ? (selectedSession?.serverId ?? '') : projectServerId.trim();
    const target = bindingType === 'session' ? (selectedSession?.sessionName ?? '') : projectTarget.trim();

    if (!cleanChannel || !targetServerId || !target) {
      setError(t('channels.error_binding_incomplete'));
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const updated = await createChannelBotBinding(bot.botId, {
        serverId: targetServerId,
        channelId: cleanChannel,
        bindingType,
        target,
      });
      setBindings(updated);
      setChannelId('');
      if (bindingType === 'project') setProjectTarget('');
      else setSelectedSession(null);
    } catch (err) {
      setError(extractApiErrorMessage(err, t('channels.error_save_binding')));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (bindingId: string) => {
    setError(null);
    try {
      await deleteChannelBotBinding(bot.botId, bindingId);
      setBindings((prev) => prev.filter((b) => b.id !== bindingId));
    } catch (err) {
      setError(extractApiErrorMessage(err, t('channels.error_delete_binding')));
    }
  };

  const serverNameFor = (serverId: string) =>
    servers.find((s) => s.id === serverId)?.name || serverId;

  const modal = (
    <div
      class="quick-collab-modal-backdrop cp-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('channels.bindings_title', { name: bot.label || pluginName })}
      data-testid="cp-bindings-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="quick-collab-modal-card cp-modal-card cp-modal-compact">
        <header class="quick-collab-modal-header cp-modal-header">
          <div class="quick-collab-modal-title-wrap cp-modal-title-wrap">
            <h2 class="quick-collab-modal-title cp-modal-title">
              {t('channels.bindings_title', { name: bot.label || pluginName })}
            </h2>
          </div>
          <button
            type="button"
            class="quick-collab-close-btn"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            ✕
          </button>
        </header>

        <div class="quick-collab-modal-body cp-modal-body">
          <p class="cp-field-help">{t('channels.bindings_desc')}</p>

          {loading ? (
            <p class="cp-empty-text">{t('common.loading')}</p>
          ) : bindings.length === 0 ? (
            <p class="cp-empty-text" data-testid="cp-bindings-empty">{t('channels.bindings_empty')}</p>
          ) : (
            <div class="cp-bindings-list">
              {bindings.map((b) => (
                <div key={b.id} class="cp-binding-row" data-testid={`cp-binding-row-${b.id}`}>
                  <div class="cp-binding-info">
                    <code class="cp-inline-code">{b.channelId}</code>
                    <span class="cp-arrow">→</span>
                    <span class="cp-binding-target">
                      {serverNameFor(b.serverId)} · {b.target}
                    </span>
                    <span class="cp-pill">{b.bindingType === 'project' ? t('channels.binding_type_project') : t('channels.binding_type_session')}</span>
                  </div>
                  <button
                    type="button"
                    class="cp-btn-sm is-danger"
                    data-testid={`cp-binding-delete-${b.id}`}
                    onClick={() => { void handleDelete(b.id); }}
                  >
                    {t('common.delete')}
                  </button>
                </div>
              ))}
            </div>
          )}

          <form class="cp-section cp-binding-form" onSubmit={handleAdd}>
            <h3 class="cp-section-title">{t('channels.bindings_add_title')}</h3>
            <div class="cp-fields-grid">
              <div class="cp-field">
                <label class="cp-label" for="cp-binding-channel">{t('channels.field_binding_channel_id')}</label>
                <input
                  id="cp-binding-channel"
                  type="text"
                  class="cp-input"
                  data-testid="cp-binding-channel-input"
                  value={channelId}
                  placeholder={t('channels.field_binding_channel_placeholder')}
                  onInput={(e) => setChannelId((e.currentTarget as HTMLInputElement).value)}
                />
              </div>
              <div class="cp-field">
                <label class="cp-label" for="cp-binding-type">{t('channels.field_binding_type')}</label>
                <select
                  id="cp-binding-type"
                  class="cp-input"
                  value={bindingType}
                  onChange={(e) => setBindingType((e.currentTarget as HTMLSelectElement).value as 'session' | 'project')}
                >
                  <option value="session">{t('channels.binding_type_session')}</option>
                  <option value="project">{t('channels.binding_type_project')}</option>
                </select>
              </div>
            </div>

            {bindingType === 'session' ? (
              <div class="cp-field cp-mt-8">
                <label class="cp-label">{t('channels.field_binding_target')}</label>
                <AgentSessionPickerTrigger
                  selected={selectedSession}
                  placeholder={t('channels.pick_session_placeholder')}
                  allowClear
                  testId="cp-binding-session-trigger"
                  onOpen={() => setPickerOpen(true)}
                  onClear={() => setSelectedSession(null)}
                />
              </div>
            ) : (
              <div class="cp-fields-grid cp-mt-8">
                <div class="cp-field">
                  <label class="cp-label" for="cp-binding-server">{t('channels.field_server')}</label>
                  <select
                    id="cp-binding-server"
                    class="cp-input"
                    value={projectServerId}
                    onChange={(e) => setProjectServerId((e.currentTarget as HTMLSelectElement).value)}
                  >
                    {servers.map((s) => (
                      <option key={s.id} value={s.id}>{s.name}</option>
                    ))}
                  </select>
                </div>
                <div class="cp-field">
                  <label class="cp-label" for="cp-binding-project">{t('channels.field_binding_project')}</label>
                  <input
                    id="cp-binding-project"
                    type="text"
                    class="cp-input"
                    value={projectTarget}
                    onInput={(e) => setProjectTarget((e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
              </div>
            )}

            {error && <div class="cp-banner is-err cp-mt-8" role="alert">{error}</div>}

            <div class="cp-modal-footer">
              <div class="cp-modal-footer-spacer" />
              <button type="submit" class="settings-btn-primary" data-testid="cp-binding-add-btn" disabled={saving}>
                {saving ? t('channels.saving') : t('channels.bindings_add_btn')}
              </button>
            </div>
          </form>
        </div>
      </div>

      <AgentSessionPickerModal
        open={pickerOpen}
        title={t('channels.pick_session_title')}
        availableSessions={availableSessions}
        selectedTarget={selectedSession}
        allowClear
        testIdPrefix="cp-binding-session-picker"
        onSelect={(next) => setSelectedSession(next)}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
