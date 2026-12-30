import { createPortal } from 'preact/compat';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  CHANNEL_FIELD_TYPES,
  CHANNEL_TRANSPORTS,
  type ChannelBotDto,
  type ChannelFieldSchema,
  type ChannelNotifyConfig,
  type ChannelPluginManifest,
  type ChannelTransport,
} from '@shared/channel-plugins.js';
import {
  createChannelBot,
  testChannelBot,
  updateChannelBot,
  type ChannelBotTestResult,
  type ChannelServerSummary,
} from '../api/channels.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';
import {
  AgentSessionPickerModal,
  AgentSessionPickerTrigger,
  hasOpenAgentSessionPicker,
} from './AgentSessionPicker.js';
import {
  applyTransportFieldDefaults,
  buildBotConfigPayload,
  buildInitialFieldDraft,
  copyTextToClipboard,
  extractApiErrorMessage,
  findMissingRequiredFields,
  formatListInput,
  getTransportHintKey,
  getTransportLabelKey,
  isFieldRequiredForTransport,
  isFieldVisibleForTransport,
  isHttpInsecureUrl,
  parseListInput,
  resolveLocalizedFieldText,
  resolveSelectedSessionOption,
  resolveWebhookDisplayUrl,
} from '../util/channel-plugins-ui.js';

export interface ChannelBotEditorModalProps {
  open: boolean;
  mode: 'create' | 'edit';
  manifest: ChannelPluginManifest | null;
  bot?: ChannelBotDto | null;
  servers: ChannelServerSummary[];
  serverUrl?: string | null;
  serverNamesById?: Record<string, string> | null;
  availableSessions: WorkPlanSessionOption[];
  onSaved: (bot: ChannelBotDto) => void;
  onClose: () => void;
}

export function ChannelBotEditorModal({
  open,
  mode,
  manifest,
  bot = null,
  servers,
  serverUrl = null,
  serverNamesById = null,
  availableSessions,
  onSaved,
  onClose,
}: ChannelBotEditorModalProps) {
  const { t } = useTranslation();

  const initialTransport: ChannelTransport = useMemo(() => {
    if (mode === 'edit' && bot && manifest?.transports.includes(bot.transport)) {
      return bot.transport;
    }
    return manifest?.defaultTransport ?? manifest?.transports[0] ?? CHANNEL_TRANSPORTS.WEBHOOK;
  }, [mode, bot, manifest]);

  const [label, setLabel] = useState('');
  const [transport, setTransport] = useState<ChannelTransport>(initialTransport);
  const [enabled, setEnabled] = useState(true);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [dirtyKeys, setDirtyKeys] = useState<Set<string>>(() => new Set());
  const [hostServerId, setHostServerId] = useState('');
  const [hostServerDirty, setHostServerDirty] = useState(false);
  const [selectedSession, setSelectedSession] = useState<WorkPlanSessionOption | null>(null);
  const [sessionDirty, setSessionDirty] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  const [askQuestion, setAskQuestion] = useState(false);
  const [workReports, setWorkReports] = useState(false);
  const [cronAlerts, setCronAlerts] = useState(false);
  const [targetChannelId, setTargetChannelId] = useState('');
  const [allowedChannelsText, setAllowedChannelsText] = useState('');
  const [allowedUsersText, setAllowedUsersText] = useState('');

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ChannelBotTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const lastInitKeyRef = useRef<string | null>(null);

  const initKey = open && manifest
    ? `${mode}\0${manifest.id}\0${bot?.botId ?? ''}\0${bot?.updatedAt ?? ''}\0${initialTransport}`
    : null;

  if (initKey !== lastInitKeyRef.current) {
    lastInitKeyRef.current = initKey;
    if (initKey && manifest) {
      setLabel(mode === 'edit' ? (bot?.label ?? '') : '');
      setTransport(initialTransport);
      setEnabled(mode === 'edit' ? (bot?.enabled ?? true) : true);
      setFieldValues(buildInitialFieldDraft(manifest, mode, initialTransport));
      setDirtyKeys(new Set());
      setHostServerId(mode === 'edit' ? (bot?.defaultServerId ?? '') : '');
      setHostServerDirty(false);
      setSelectedSession(
        mode === 'edit' && bot
          ? resolveSelectedSessionOption(bot.defaultServerId, bot.defaultSessionName, availableSessions, serverNamesById)
          : null,
      );
      setSessionDirty(false);
      setPickerOpen(false);
      setAskQuestion(mode === 'edit' ? Boolean(bot?.notifyConfig?.askQuestion) : Boolean(manifest.supportsApprovalCards));
      setWorkReports(mode === 'edit' ? Boolean(bot?.notifyConfig?.workReports) : false);
      setCronAlerts(mode === 'edit' ? Boolean(bot?.notifyConfig?.cronAlerts) : false);
      setTargetChannelId(mode === 'edit' ? (bot?.notifyConfig?.targetChannelId ?? '') : '');
      setAllowedChannelsText(mode === 'edit' ? formatListInput(bot?.allowedChannels) : '');
      setAllowedUsersText(mode === 'edit' ? formatListInput(bot?.allowedUsers) : '');
      setSaving(false);
      setTesting(false);
      setTestResult(null);
      setError(null);
      setCopiedWebhook(false);
    }
  }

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

  if (!open || !manifest) return null;

  const visibleFields = manifest.configFields.filter((f) => isFieldVisibleForTransport(f, transport));
  const configuredKeySet = new Set(mode === 'edit' && bot ? bot.configuredKeys : []);
  const webhookUrl = mode === 'edit' && bot?.webhookUrl
    ? resolveWebhookDisplayUrl(bot.webhookUrl, serverUrl)
    : '';
  const showWebhookPanel = transport === CHANNEL_TRANSPORTS.WEBHOOK;
  const webhookIsHttp = webhookUrl ? isHttpInsecureUrl(webhookUrl) : false;

  const handleFieldChange = (key: string, value: string) => {
    setFieldValues((prev) => ({ ...prev, [key]: value }));
    setDirtyKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    if (error) setError(null);
  };

  const handleCopyWebhook = async () => {
    if (!webhookUrl) return;
    const ok = await copyTextToClipboard(webhookUrl);
    if (ok) {
      setCopiedWebhook(true);
      setTimeout(() => setCopiedWebhook(false), 2000);
    }
  };

  const handleTest = async () => {
    if (mode !== 'edit' || !bot || testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testChannelBot(bot.botId);
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, error: extractApiErrorMessage(err, t('channels.test_failed')) });
    } finally {
      setTesting(false);
    }
  };

  const isLongConn = transport === CHANNEL_TRANSPORTS.LONG_CONN;
  const effectiveHostServerId = hostServerId.trim() || selectedSession?.serverId || '';
  const pickerSessions = isLongConn && hostServerId.trim()
    ? availableSessions.filter((s) => s.serverId === hostServerId.trim())
    : availableSessions;
  const hostServerOptions = servers.some((s) => s.id === hostServerId) || !hostServerId
    ? servers
    : [{ id: hostServerId, name: serverNamesById?.[hostServerId] || hostServerId, online: false }, ...servers];

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (saving) return;

    if (isLongConn && enabled && !effectiveHostServerId) {
      setError(t('channels.error_host_server_required'));
      return;
    }

    const missing = findMissingRequiredFields(
      manifest,
      transport,
      fieldValues,
      mode === 'edit' && bot ? bot.configuredKeys : [],
      mode,
    );
    if (missing.length > 0) {
      const names = missing
        .map((f) => resolveLocalizedFieldText(t, f.labelKey, f.labelFallback))
        .join(', ');
      setError(t('channels.error_missing_fields', { fields: names }));
      return;
    }

    const configPayload = buildBotConfigPayload(manifest, transport, fieldValues, dirtyKeys, mode);
    const notifyConfig: ChannelNotifyConfig = {
      askQuestion,
      workReports,
      cronAlerts,
      ...(targetChannelId.trim() ? { targetChannelId: targetChannelId.trim() } : {}),
    };
    const allowedChannels = parseListInput(allowedChannelsText);
    const allowedUsers = parseListInput(allowedUsersText);

    setSaving(true);
    setError(null);
    try {
      const saved = mode === 'create'
        ? await createChannelBot({
            pluginId: manifest.id,
            label: label.trim() || null,
            transport,
            enabled,
            config: configPayload,
            defaultServerId: effectiveHostServerId || null,
            defaultSessionName: selectedSession?.sessionName ?? null,
            allowedChannels,
            allowedUsers,
            notifyConfig,
          })
        : await updateChannelBot(bot!.botId, {
            label: label.trim() || null,
            transport,
            enabled,
            ...(Object.keys(configPayload).length > 0 ? { config: configPayload } : {}),
            ...(hostServerDirty ? { defaultServerId: effectiveHostServerId || null } : {}),
            ...(sessionDirty ? { defaultSessionName: selectedSession?.sessionName ?? null } : {}),
            allowedChannels,
            allowedUsers,
            notifyConfig,
          });
      onSaved(saved);
    } catch (err) {
      setError(extractApiErrorMessage(err, t('channels.error_save_failed')));
    } finally {
      setSaving(false);
    }
  };

  const renderFieldInput = (field: ChannelFieldSchema) => {
    const fieldLabel = resolveLocalizedFieldText(t, field.labelKey, field.labelFallback);
    const fieldHelp = field.helpKey || field.helpFallback
      ? resolveLocalizedFieldText(t, field.helpKey, field.helpFallback)
      : '';
    const isRequired = isFieldRequiredForTransport(field, transport);
    const isSecret = field.type === CHANNEL_FIELD_TYPES.SECRET;
    const alreadyConfigured = mode === 'edit' && configuredKeySet.has(field.key);
    const value = fieldValues[field.key] ?? '';
    const inputId = `cp-field-${manifest.id}-${field.key}`;

    if (field.type === CHANNEL_FIELD_TYPES.BOOLEAN) {
      if (mode === 'edit') {
        return (
          <div key={field.key} class="cp-field">
            <label class="cp-label" for={inputId}>
              <span>
                {fieldLabel}
                {isRequired && <span class="cp-required"> *</span>}
              </span>
              {alreadyConfigured && (
                <span class="cp-pill is-configured" data-testid={`cp-configured-${field.key}`}>
                  {t('channels.field_configured_badge')}
                </span>
              )}
            </label>
            <select
              id={inputId}
              class="cp-input"
              data-testid={`cp-field-${field.key}`}
              value={value}
              onInput={(e) => handleFieldChange(field.key, (e.currentTarget as HTMLSelectElement).value)}
              onChange={(e) => handleFieldChange(field.key, (e.currentTarget as HTMLSelectElement).value)}
            >
              <option value="">
                {alreadyConfigured ? t('channels.option_keep_current') : t('channels.option_default')}
              </option>
              <option value="true">{t('channels.boolean_true')}</option>
              <option value="false">{t('channels.boolean_false')}</option>
            </select>
            {fieldHelp && <p class="cp-field-help">{fieldHelp}</p>}
          </div>
        );
      }
      const checked = value === 'true';
      return (
        <div key={field.key} class="cp-field cp-field-toggle">
          <label class="cp-checkbox-row" for={inputId}>
            <input
              id={inputId}
              type="checkbox"
              data-testid={`cp-field-${field.key}`}
              checked={checked}
              onChange={(e) => handleFieldChange(field.key, (e.currentTarget as HTMLInputElement).checked ? 'true' : 'false')}
            />
            <span>
              {fieldLabel}
              {isRequired && <span class="cp-required"> *</span>}
            </span>
          </label>
          {fieldHelp && <p class="cp-field-help">{fieldHelp}</p>}
        </div>
      );
    }

    if (field.type === CHANNEL_FIELD_TYPES.SELECT) {
      const showEmptyOption = mode === 'edit' || !isRequired || value === '';
      const emptyLabel = mode === 'edit' && alreadyConfigured
        ? t('channels.option_keep_current')
        : (isRequired && mode === 'create' ? t('channels.option_select_placeholder') : t('channels.option_default'));
      return (
        <div key={field.key} class="cp-field">
          <label class="cp-label" for={inputId}>
            <span>
              {fieldLabel}
              {isRequired && <span class="cp-required"> *</span>}
            </span>
            {alreadyConfigured && (
              <span class="cp-pill is-configured" data-testid={`cp-configured-${field.key}`}>
                {t('channels.field_configured_badge')}
              </span>
            )}
          </label>
          <select
            id={inputId}
            class="cp-input"
            data-testid={`cp-field-${field.key}`}
            value={value}
            onInput={(e) => handleFieldChange(field.key, (e.currentTarget as HTMLSelectElement).value)}
            onChange={(e) => handleFieldChange(field.key, (e.currentTarget as HTMLSelectElement).value)}
          >
            {showEmptyOption && <option value="">{emptyLabel}</option>}
            {(field.options ?? []).map((opt) => (
              <option key={opt.value} value={opt.value}>
                {resolveLocalizedFieldText(t, opt.labelKey, opt.labelFallback)}
              </option>
            ))}
          </select>
          {fieldHelp && <p class="cp-field-help">{fieldHelp}</p>}
        </div>
      );
    }

    const inputType = isSecret
      ? 'password'
      : field.type === CHANNEL_FIELD_TYPES.URL
        ? 'url'
        : field.type === CHANNEL_FIELD_TYPES.NUMBER
          ? 'number'
          : 'text';

    const placeholder = isSecret && alreadyConfigured
      ? t('channels.secret_configured_placeholder')
      : (field.placeholder ?? (mode === 'edit' && alreadyConfigured ? t('channels.field_configured_placeholder') : ''));

    return (
      <div key={field.key} class="cp-field">
        <label class="cp-label" for={inputId}>
          <span>
            {fieldLabel}
            {isRequired && <span class="cp-required"> *</span>}
          </span>
          {alreadyConfigured && (
            <span class="cp-pill is-configured" data-testid={`cp-configured-${field.key}`}>
              {t('channels.field_configured_badge')}
            </span>
          )}
        </label>
        <input
          id={inputId}
          type={inputType}
          class="cp-input"
          data-testid={`cp-field-${field.key}`}
          autoComplete={isSecret ? 'new-password' : 'off'}
          spellcheck={false}
          value={value}
          placeholder={placeholder}
          onInput={(e) => handleFieldChange(field.key, (e.currentTarget as HTMLInputElement).value)}
        />
        {fieldHelp && <p class="cp-field-help">{fieldHelp}</p>}
      </div>
    );
  };

  const modal = (
    <div
      class="quick-collab-modal-backdrop cp-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'create'
        ? t('channels.editor_title_create', { name: manifest.name })
        : t('channels.editor_title_edit', { name: manifest.name })}
      data-testid="cp-bot-editor-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="quick-collab-modal-card cp-modal-card">
        <header class="quick-collab-modal-header cp-modal-header">
          <div class="quick-collab-modal-title-wrap cp-modal-title-wrap">
            <h2 class="quick-collab-modal-title cp-modal-title">
              {mode === 'create'
                ? t('channels.editor_title_create', { name: manifest.name })
                : t('channels.editor_title_edit', { name: manifest.name })}
            </h2>
            <span class={`cp-transport-badge is-${transport}`}>{t(getTransportLabelKey(transport))}</span>
          </div>
          <button
            type="button"
            class="quick-collab-close-btn"
            aria-label={t('common.close')}
            data-testid="cp-bot-editor-close"
            onClick={onClose}
          >
            ✕
          </button>
        </header>

        <form class="quick-collab-modal-body cp-modal-body" onSubmit={handleSubmit}>
          <div class="cp-section">
            <div class="cp-field-row">
              <div class="cp-field cp-field-grow">
                <label class="cp-label" for="cp-bot-label">{t('channels.field_label')}</label>
                <input
                  id="cp-bot-label"
                  type="text"
                  class="cp-input"
                  data-testid="cp-bot-label-input"
                  value={label}
                  placeholder={t('channels.field_label_placeholder', { name: manifest.name })}
                  onInput={(e) => setLabel((e.currentTarget as HTMLInputElement).value)}
                />
              </div>
              <label class="cp-checkbox-row cp-enabled-inline" for="cp-bot-enabled">
                <input
                  id="cp-bot-enabled"
                  type="checkbox"
                  data-testid="cp-bot-enabled-toggle"
                  checked={enabled}
                  onChange={(e) => setEnabled((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>{t('channels.enabled')}</span>
              </label>
            </div>
          </div>

          <div class="cp-section">
            <h3 class="cp-section-title">{t('channels.section_transport')}</h3>
            <div class="cp-transport-grid" role="radiogroup" aria-label={t('channels.section_transport')}>
              {manifest.transports.map((tr) => {
                const active = transport === tr;
                return (
                  <button
                    key={tr}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-testid={`cp-transport-${tr}`}
                    class={`cp-transport-option${active ? ' is-active' : ''}`}
                    onClick={() => {
                      setTransport(tr);
                      setFieldValues((prev) => applyTransportFieldDefaults(manifest, tr, prev, mode));
                      if (error) setError(null);
                    }}
                  >
                    <span class="cp-transport-option-title">{t(getTransportLabelKey(tr))}</span>
                    <span class="cp-transport-option-hint">{t(getTransportHintKey(tr))}</span>
                  </button>
                );
              })}
            </div>

            {showWebhookPanel && (
              <div class="cp-webhook-box" data-testid="cp-webhook-url-box">
                <div class="cp-webhook-box-head">
                  <span class="cp-label">{t('channels.webhook_callback_label')}</span>
                  {webhookUrl && (
                    <button
                      type="button"
                      class="cp-btn-sm"
                      data-testid="cp-webhook-copy-btn"
                      onClick={() => { void handleCopyWebhook(); }}
                    >
                      {copiedWebhook ? t('channels.copied') : t('channels.copy_url')}
                    </button>
                  )}
                </div>
                {webhookUrl ? (
                  <code class="cp-code-box" data-testid="cp-webhook-url-value">{webhookUrl}</code>
                ) : (
                  <p class="cp-field-help">{t('channels.webhook_url_after_save')}</p>
                )}
                <p class={`cp-field-help${webhookIsHttp ? ' is-warn' : ''}`}>
                  {webhookIsHttp ? t('channels.webhook_https_warn') : t('channels.webhook_https_hint')}
                </p>
              </div>
            )}
          </div>

          <div class="cp-section">
            <h3 class="cp-section-title">{t('channels.section_config')}</h3>
            {visibleFields.length > 0 ? (
              <div class="cp-fields-grid">
                {visibleFields.map(renderFieldInput)}
              </div>
            ) : (
              <p class="cp-field-help">{t('channels.no_config_fields')}</p>
            )}
            {manifest.docsHint && <p class="cp-field-help">{manifest.docsHint}</p>}
          </div>

          <div class="cp-section">
            <h3 class="cp-section-title">{t('channels.section_default_session')}</h3>
            <div class="cp-field">
              <label class="cp-label" for="cp-host-server">
                <span>
                  {t('channels.field_host_server')}
                  {isLongConn && enabled && <span class="cp-required"> *</span>}
                </span>
              </label>
              <select
                id="cp-host-server"
                class="cp-input"
                data-testid="cp-host-server-select"
                value={hostServerId}
                onInput={(e) => {
                  const nextServerId = (e.currentTarget as HTMLSelectElement).value;
                  setHostServerId(nextServerId);
                  setHostServerDirty(true);
                  if (selectedSession && selectedSession.serverId !== nextServerId) {
                    setSelectedSession(null);
                    setSessionDirty(true);
                  }
                  if (error) setError(null);
                }}
                onChange={(e) => {
                  const nextServerId = (e.currentTarget as HTMLSelectElement).value;
                  setHostServerId(nextServerId);
                  setHostServerDirty(true);
                  if (selectedSession && selectedSession.serverId !== nextServerId) {
                    setSelectedSession(null);
                    setSessionDirty(true);
                  }
                  if (error) setError(null);
                }}
              >
                <option value="">{t('channels.field_host_server_placeholder')}</option>
                {hostServerOptions.map((srv) => (
                  <option key={srv.id} value={srv.id}>{srv.name}</option>
                ))}
              </select>
              <p class="cp-field-help">
                {isLongConn ? t('channels.host_server_long_conn_hint') : t('channels.host_server_optional_hint')}
              </p>
            </div>
            <p class="cp-field-help">{t('channels.default_session_hint')}</p>
            <AgentSessionPickerTrigger
              selected={selectedSession}
              placeholder={t('channels.pick_session_placeholder')}
              allowClear
              testId="cp-default-session-trigger"
              clearTestId="cp-default-session-clear"
              onOpen={() => setPickerOpen(true)}
              onClear={() => {
                setSelectedSession(null);
                setSessionDirty(true);
              }}
            />
          </div>

          <div class="cp-section">
            <h3 class="cp-section-title">{t('channels.section_notify')}</h3>
            <div class="cp-checkbox-list">
              <label class="cp-checkbox-row" for="cp-notify-ask">
                <input
                  id="cp-notify-ask"
                  type="checkbox"
                  data-testid="cp-notify-ask"
                  checked={askQuestion}
                  onChange={(e) => setAskQuestion((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>{t('channels.notify_ask_question')}</span>
              </label>
              {!manifest.supportsApprovalCards && askQuestion && (
                <p class="cp-field-help">{t('channels.notify_ask_fallback_hint')}</p>
              )}
              <label class="cp-checkbox-row" for="cp-notify-reports">
                <input
                  id="cp-notify-reports"
                  type="checkbox"
                  data-testid="cp-notify-reports"
                  checked={workReports}
                  onChange={(e) => setWorkReports((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>{t('channels.notify_work_reports')}</span>
              </label>
              <label class="cp-checkbox-row" for="cp-notify-cron">
                <input
                  id="cp-notify-cron"
                  type="checkbox"
                  data-testid="cp-notify-cron"
                  checked={cronAlerts}
                  onChange={(e) => setCronAlerts((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>{t('channels.notify_cron_alerts')}</span>
              </label>
            </div>
            <div class="cp-field cp-mt-8">
              <label class="cp-label" for="cp-target-channel">{t('channels.field_target_channel_id')}</label>
              <input
                id="cp-target-channel"
                type="text"
                class="cp-input"
                data-testid="cp-target-channel-input"
                value={targetChannelId}
                placeholder={t('channels.field_target_channel_placeholder')}
                onInput={(e) => setTargetChannelId((e.currentTarget as HTMLInputElement).value)}
              />
            </div>
          </div>

          <div class="cp-section">
            <h3 class="cp-section-title">{t('channels.section_allowlists')}</h3>
            <div class="cp-fields-grid">
              <div class="cp-field">
                <label class="cp-label" for="cp-allowed-channels">{t('channels.field_allowed_channels')}</label>
                <textarea
                  id="cp-allowed-channels"
                  class="cp-textarea"
                  rows={2}
                  data-testid="cp-allowed-channels-input"
                  value={allowedChannelsText}
                  placeholder={t('channels.allowlist_placeholder')}
                  onInput={(e) => setAllowedChannelsText((e.currentTarget as HTMLTextAreaElement).value)}
                />
              </div>
              <div class="cp-field">
                <label class="cp-label" for="cp-allowed-users">{t('channels.field_allowed_users')}</label>
                <textarea
                  id="cp-allowed-users"
                  class="cp-textarea"
                  rows={2}
                  data-testid="cp-allowed-users-input"
                  value={allowedUsersText}
                  placeholder={t('channels.allowlist_placeholder')}
                  onInput={(e) => setAllowedUsersText((e.currentTarget as HTMLTextAreaElement).value)}
                />
              </div>
            </div>
          </div>

          {testResult && (
            <div
              class={`cp-banner ${testResult.ok ? 'is-ok' : 'is-err'}`}
              data-testid="cp-editor-test-result"
              role="status"
            >
              {testResult.ok
                ? (testResult.message || t('channels.test_ok'))
                : (testResult.error || testResult.message || t('channels.test_failed'))}
            </div>
          )}

          {error && (
            <div class="cp-banner is-err" data-testid="cp-editor-error" role="alert">
              {error}
            </div>
          )}

          <footer class="cp-modal-footer">
            {mode === 'edit' && bot && (
              <button
                type="button"
                class="settings-btn-secondary"
                data-testid="cp-editor-test-btn"
                disabled={testing || saving}
                onClick={() => { void handleTest(); }}
              >
                {testing ? t('channels.testing') : t('channels.test_send')}
              </button>
            )}
            <div class="cp-modal-footer-spacer" />
            <button type="button" class="settings-btn-secondary" onClick={onClose} disabled={saving}>
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              class="settings-btn-primary"
              data-testid="cp-editor-save-btn"
              disabled={saving}
            >
              {saving ? t('channels.saving') : t('common.save')}
            </button>
          </footer>
        </form>
      </div>

      <AgentSessionPickerModal
        open={pickerOpen}
        title={t('channels.pick_session_title')}
        availableSessions={pickerSessions}
        selectedTarget={selectedSession}
        allowClear
        testIdPrefix="cp-session-picker"
        onSelect={(next) => {
          setSelectedSession(next);
          setSessionDirty(true);
          if (next && next.serverId !== hostServerId) {
            setHostServerId(next.serverId);
            setHostServerDirty(true);
          }
          if (error) setError(null);
        }}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
