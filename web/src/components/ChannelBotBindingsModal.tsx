import { createPortal } from 'preact/compat';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { CHANNEL_TRANSPORTS, type ChannelBindingDto, type ChannelBotDto } from '@shared/channel-plugins.js';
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
  const [selectedSession, setSelectedSession] = useState<WorkPlanSessionOption | null>(null);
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

  useEffect(() => {
    if (!open || !botId) return;
    setChannelId('');
    setSelectedSession(null);
    setPickerOpen(false);
    void loadBindings(botId);
  }, [open, botId, botDefaultServerId, loadBindings]);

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

  const isLongConn = bot.transport === CHANNEL_TRANSPORTS.LONG_CONN;
  const hostServerId = bot.defaultServerId?.trim() || '';
  const longConnMissingHost = isLongConn && !hostServerId;
  const pickerSessions = isLongConn
    ? availableSessions.filter((s) => s.serverId === hostServerId)
    : availableSessions;

  const handleAdd = async (e: Event) => {
    e.preventDefault();
    if (longConnMissingHost) {
      setError(t('channels.error_binding_no_host'));
      return;
    }
    const cleanChannel = channelId.trim();
    const targetServerId = selectedSession?.serverId ?? '';
    const target = selectedSession?.sessionName ?? '';

    if (!cleanChannel || !targetServerId || !target) {
      setError(t('channels.error_binding_incomplete'));
      return;
    }
    if (isLongConn && targetServerId !== hostServerId) {
      setError(t('channels.error_binding_wrong_host'));
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const updated = await createChannelBotBinding(bot.botId, {
        serverId: targetServerId,
        channelId: cleanChannel,
        bindingType: 'session',
        target,
      });
      setBindings(updated);
      setChannelId('');
      setSelectedSession(null);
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
              {bindings.map((b) => {
                const wrongHost = isLongConn && hostServerId && b.serverId !== hostServerId;
                const isLegacyProject = b.bindingType === 'project';
                return (
                  <div key={b.id} class="cp-binding-row" data-testid={`cp-binding-row-${b.id}`}>
                    <div class="cp-binding-info">
                      <code class="cp-inline-code">{b.channelId}</code>
                      <span class="cp-arrow">→</span>
                      <span class="cp-binding-target">
                        {serverNameFor(b.serverId)} · {b.target}
                      </span>
                      <span class="cp-pill">{isLegacyProject ? t('channels.binding_type_project') : t('channels.binding_type_session')}</span>
                      {wrongHost && (
                        <span class="cp-pill is-warn" data-testid={`cp-binding-mismatch-${b.id}`}>
                          {t('channels.binding_host_mismatch_warn')}
                        </span>
                      )}
                      {isLegacyProject && (
                        <span class="cp-pill is-warn" data-testid={`cp-binding-legacy-project-${b.id}`}>
                          {t('channels.binding_legacy_project_note')}
                        </span>
                      )}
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
                );
              })}
            </div>
          )}

          <form class="cp-section cp-binding-form" onSubmit={handleAdd}>
            <h3 class="cp-section-title">{t('channels.bindings_add_title')}</h3>
            {longConnMissingHost && (
              <div class="cp-banner is-warn" data-testid="cp-binding-no-host-warn" role="status">
                {t('channels.error_binding_no_host')}
              </div>
            )}
            <div class="cp-field">
              <label class="cp-label" for="cp-binding-channel">{t('channels.field_binding_channel_id')}</label>
              <input
                id="cp-binding-channel"
                type="text"
                class="cp-input"
                data-testid="cp-binding-channel-input"
                disabled={longConnMissingHost}
                value={channelId}
                placeholder={t('channels.field_binding_channel_placeholder')}
                onInput={(e) => setChannelId((e.currentTarget as HTMLInputElement).value)}
              />
            </div>

            <div class="cp-field cp-mt-8">
              <label class="cp-label">{t('channels.field_binding_target')}</label>
              <AgentSessionPickerTrigger
                selected={selectedSession}
                placeholder={t('channels.pick_session_placeholder')}
                disabled={longConnMissingHost}
                allowClear
                testId="cp-binding-session-trigger"
                onOpen={() => setPickerOpen(true)}
                onClear={() => setSelectedSession(null)}
              />
            </div>

            {error && <div class="cp-banner is-err cp-mt-8" role="alert">{error}</div>}

            <div class="cp-modal-footer">
              <div class="cp-modal-footer-spacer" />
              <button
                type="submit"
                class="settings-btn-primary"
                data-testid="cp-binding-add-btn"
                disabled={saving || longConnMissingHost}
              >
                {saving ? t('channels.saving') : t('channels.bindings_add_btn')}
              </button>
            </div>
          </form>
        </div>
      </div>

      <AgentSessionPickerModal
        open={pickerOpen}
        title={t('channels.pick_session_title')}
        availableSessions={pickerSessions}
        selectedTarget={selectedSession}
        allowClear
        testIdPrefix="cp-binding-session-picker"
        onSelect={(next) => {
          setSelectedSession(next);
          if (error) setError(null);
        }}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
