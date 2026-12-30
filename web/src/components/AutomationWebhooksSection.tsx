import { createPortal } from 'preact/compat';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  AUTOMATION_WEBHOOK_PROVIDER_VALUES,
  type AutomationWebhookDto,
  type AutomationWebhookFilters,
  type AutomationWebhookProvider,
} from '@shared/automation-webhooks.js';
import type { AutomationWebhookProviderCatalogEntry } from '@shared/automation-webhook-providers.js';
import {
  createAutomationWebhook,
  deleteAutomationWebhook,
  listAutomationWebhookProviders,
  listAutomationWebhooks,
  rotateAutomationWebhookSecret,
  updateAutomationWebhook,
} from '../api/channels.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';
import {
  AgentSessionPickerModal,
  AgentSessionPickerTrigger,
  hasOpenAgentSessionPicker,
} from './AgentSessionPicker.js';
import {
  buildWebhookCurlSnippet,
  copyTextToClipboard,
  extractApiErrorMessage,
  formatListInput,
  isHttpInsecureUrl,
  parseListInput,
  resolveLocalizedFieldText,
  resolveSelectedSessionOption,
  resolveWebhookDisplayUrl,
} from '../util/channel-plugins-ui.js';

export interface AutomationWebhooksSectionProps {
  serverUrl?: string | null;
  serverNamesById?: Record<string, string> | null;
  availableSessions: WorkPlanSessionOption[];
}

interface IssuedSecretState {
  triggerId: string;
  triggerName: string;
  secret: string;
  webhookUrl: string;
}

export function AutomationWebhooksSection({
  serverUrl = null,
  serverNamesById = null,
  availableSessions,
}: AutomationWebhooksSectionProps) {
  const { t } = useTranslation();
  const [providers, setProviders] = useState<AutomationWebhookProviderCatalogEntry[]>([]);
  const [triggers, setTriggers] = useState<AutomationWebhookDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [issuedSecret, setIssuedSecret] = useState<IssuedSecretState | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editorMode, setEditorMode] = useState<'create' | 'edit'>('create');
  const [editingTrigger, setEditingTrigger] = useState<AutomationWebhookDto | null>(null);
  const [provider, setProvider] = useState<AutomationWebhookProvider>('github');
  const [name, setName] = useState('');
  const [selectedSession, setSelectedSession] = useState<WorkPlanSessionOption | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [customSecret, setCustomSecret] = useState('');
  const [eventsText, setEventsText] = useState('');
  const [branchesText, setBranchesText] = useState('');
  const [conclusionsText, setConclusionsText] = useState('');
  const [actionsText, setActionsText] = useState('');
  const [labelsText, setLabelsText] = useState('');
  const [promptTemplate, setPromptTemplate] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);

  const tRef = useRef(t);
  tRef.current = t;

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [provList, trigList] = await Promise.all([
        listAutomationWebhookProviders(),
        listAutomationWebhooks(),
      ]);
      setProviders(provList);
      setTriggers(trigList);
    } catch (err) {
      setError(extractApiErrorMessage(err, tRef.current('channels.error_load_webhooks')));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (!editorOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (pickerOpen || hasOpenAgentSessionPicker()) return;
      e.preventDefault();
      setEditorOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [editorOpen, pickerOpen]);

  const providerMap = useMemo(() => {
    const map = new Map<AutomationWebhookProvider, AutomationWebhookProviderCatalogEntry>();
    for (const p of providers) map.set(p.id, p);
    return map;
  }, [providers]);

  const activeProviderEntry = providerMap.get(provider);

  const providerLabel = (id: AutomationWebhookProvider) => {
    const entry = providerMap.get(id);
    return resolveLocalizedFieldText(t, entry?.labelKey ?? `automation_webhooks.providers.${id}`, id);
  };

  const handleCopy = async (key: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    }
  };

  const openCreateModal = (initialProvider?: AutomationWebhookProvider) => {
    const nextProvider = initialProvider
      ?? providers[0]?.id
      ?? AUTOMATION_WEBHOOK_PROVIDER_VALUES[0];
    setEditorMode('create');
    setEditingTrigger(null);
    setProvider(nextProvider);
    setName('');
    setSelectedSession(null);
    setCustomSecret('');
    setEventsText('');
    setBranchesText('');
    setConclusionsText('');
    setActionsText('');
    setLabelsText('');
    setPromptTemplate('');
    setEnabled(true);
    setEditorError(null);
    setEditorOpen(true);
  };

  const openEditModal = (trigger: AutomationWebhookDto) => {
    setEditorMode('edit');
    setEditingTrigger(trigger);
    setProvider(trigger.provider);
    setName(trigger.name);
    setSelectedSession(
      resolveSelectedSessionOption(trigger.serverId, trigger.sessionName, availableSessions, serverNamesById),
    );
    setCustomSecret('');
    setEventsText(formatListInput(trigger.filters.events));
    setBranchesText(formatListInput(trigger.filters.branches));
    setConclusionsText(formatListInput(trigger.filters.conclusions));
    setActionsText(formatListInput(trigger.filters.actions));
    setLabelsText(formatListInput(trigger.filters.labels));
    setPromptTemplate(trigger.promptTemplate ?? '');
    setEnabled(trigger.enabled);
    setEditorError(null);
    setEditorOpen(true);
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (saving) return;
    if (!name.trim()) {
      setEditorError(t('channels.webhooks_error_name_required'));
      return;
    }
    if (!selectedSession) {
      setEditorError(t('channels.webhooks_error_session_required'));
      return;
    }
    const cleanSecret = customSecret.trim();
    if (cleanSecret && activeProviderEntry?.maxSecretChars && cleanSecret.length > activeProviderEntry.maxSecretChars) {
      setEditorError(t('channels.webhooks_error_secret_too_long', { max: activeProviderEntry.maxSecretChars }));
      return;
    }

    const filters: AutomationWebhookFilters = {
      events: parseListInput(eventsText),
      branches: parseListInput(branchesText),
      conclusions: parseListInput(conclusionsText),
      actions: parseListInput(actionsText),
      labels: parseListInput(labelsText),
    };

    setSaving(true);
    setEditorError(null);
    try {
      if (editorMode === 'create') {
        const res = await createAutomationWebhook({
          serverId: selectedSession.serverId,
          sessionName: selectedSession.sessionName,
          name: name.trim(),
          provider,
          filters,
          promptTemplate,
          enabled,
          ...(cleanSecret ? { secret: cleanSecret } : {}),
        });
        setTriggers((prev) => [res.trigger, ...prev]);
        setIssuedSecret({
          triggerId: res.trigger.id,
          triggerName: res.trigger.name,
          secret: res.secret,
          webhookUrl: resolveWebhookDisplayUrl(res.webhookPath || res.trigger.webhookPath, serverUrl),
        });
      } else if (editingTrigger) {
        const updated = await updateAutomationWebhook(editingTrigger.id, {
          sessionName: selectedSession.sessionName,
          name: name.trim(),
          filters,
          promptTemplate,
          enabled,
          ...(cleanSecret ? { secret: cleanSecret } : {}),
        });
        setTriggers((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      }
      setEditorOpen(false);
    } catch (err) {
      setEditorError(extractApiErrorMessage(err, t('channels.error_save_failed')));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (trigger: AutomationWebhookDto) => {
    setError(null);
    try {
      const updated = await updateAutomationWebhook(trigger.id, { enabled: !trigger.enabled });
      setTriggers((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } catch (err) {
      setError(extractApiErrorMessage(err, t('channels.error_save_failed')));
    }
  };

  const handleRotateSecret = async (trigger: AutomationWebhookDto) => {
    setError(null);
    try {
      const res = await rotateAutomationWebhookSecret(trigger.id);
      setIssuedSecret({
        triggerId: trigger.id,
        triggerName: trigger.name,
        secret: res.secret,
        webhookUrl: resolveWebhookDisplayUrl(trigger.webhookPath, serverUrl),
      });
    } catch (err) {
      setError(extractApiErrorMessage(err, t('channels.webhooks_error_rotate_failed')));
    }
  };

  const handleDelete = async (triggerId: string) => {
    setError(null);
    try {
      await deleteAutomationWebhook(triggerId);
      setTriggers((prev) => prev.filter((item) => item.id !== triggerId));
      setConfirmDeleteId(null);
    } catch (err) {
      setError(extractApiErrorMessage(err, t('channels.error_delete_failed')));
    }
  };

  const appendEventChip = (eventName: string) => {
    const existing = parseListInput(eventsText);
    if (existing.includes(eventName)) return;
    setEventsText([...existing, eventName].join(', '));
  };

  const displayProviders = providers.length > 0
    ? providers
    : AUTOMATION_WEBHOOK_PROVIDER_VALUES.map((id) => ({
        id,
        labelKey: `automation_webhooks.providers.${id}`,
        category: 'generic' as const,
        authMode: 'hmac_sha256_or_bearer' as const,
        defaultEvents: [],
        supportsChallenge: false,
        supportsReplayProtection: false,
      }));

  return (
    <div class="cp-webhooks-wrap" data-testid="cp-webhooks-section">
      <div class="cp-section-head">
        <div>
          <h3 class="cp-heading">{t('channels.webhooks_title')}</h3>
          <p class="cp-desc">{t('channels.webhooks_desc')}</p>
        </div>
        <button
          type="button"
          class="settings-btn-primary"
          data-testid="cp-webhook-create-btn"
          onClick={() => openCreateModal()}
        >
          {t('channels.webhooks_create_btn')}
        </button>
      </div>

      {issuedSecret && (
        <div class="cp-banner is-warn cp-secret-reveal" data-testid="cp-webhook-issued-secret" role="status">
          <div class="cp-secret-reveal-body">
            <strong>{t('channels.webhooks_secret_once_title', { name: issuedSecret.triggerName })}</strong>
            <p class="cp-field-help">{t('channels.webhooks_secret_once_desc')}</p>
            <div class="cp-secret-row">
              <code class="cp-code-box" data-testid="cp-webhook-issued-secret-value">{issuedSecret.secret}</code>
              <button
                type="button"
                class="cp-btn-sm"
                data-testid="cp-webhook-copy-secret-btn"
                onClick={() => { void handleCopy('issued-secret', issuedSecret.secret); }}
              >
                {copiedKey === 'issued-secret' ? t('channels.copied') : t('channels.copy_secret')}
              </button>
            </div>
            <div class="cp-secret-row">
              <code class="cp-code-box">{issuedSecret.webhookUrl}</code>
              <button
                type="button"
                class="cp-btn-sm"
                onClick={() => { void handleCopy('issued-url', issuedSecret.webhookUrl); }}
              >
                {copiedKey === 'issued-url' ? t('channels.copied') : t('channels.copy_url')}
              </button>
            </div>
          </div>
          <button
            type="button"
            class="cp-btn-sm"
            onClick={() => setIssuedSecret(null)}
          >
            {t('common.close')}
          </button>
        </div>
      )}

      {error && <div class="cp-banner is-err" role="alert">{error}</div>}

      <div class="cp-provider-pills" aria-label={t('channels.webhooks_quick_add')}>
        {displayProviders.map((entry) => (
          <button
            key={entry.id}
            type="button"
            class="cp-provider-pill"
            data-testid={`cp-webhook-provider-add-${entry.id}`}
            onClick={() => openCreateModal(entry.id)}
          >
            <span>+ {providerLabel(entry.id)}</span>
          </button>
        ))}
      </div>

      {loading ? (
        <p class="cp-empty-text">{t('common.loading')}</p>
      ) : triggers.length === 0 ? (
        <div class="cp-empty-card" data-testid="cp-webhooks-empty">
          <p class="cp-empty-text">{t('channels.webhooks_empty')}</p>
        </div>
      ) : (
        <div class="cp-bot-list">
          {triggers.map((trigger) => {
            const fullUrl = resolveWebhookDisplayUrl(trigger.webhookPath, serverUrl);
            const entry = providerMap.get(trigger.provider);
            const curlSnippet = buildWebhookCurlSnippet(fullUrl, entry);
            const isDeleting = confirmDeleteId === trigger.id;
            const targetServer = serverNamesById?.[trigger.serverId] || trigger.serverId;
            return (
              <article key={trigger.id} class="cp-card" data-testid={`cp-webhook-card-${trigger.id}`}>
                <div class="cp-card-head">
                  <div class="cp-card-title-group">
                    <span class={`cp-status-dot ${trigger.enabled ? 'is-online' : 'is-stopped'}`} />
                    <strong class="cp-card-name">{trigger.name}</strong>
                    <span class="cp-pill">{providerLabel(trigger.provider)}</span>
                    {!trigger.enabled && <span class="cp-pill is-muted">{t('channels.disabled')}</span>}
                  </div>
                  <label class="cp-checkbox-row cp-enabled-inline">
                    <input
                      type="checkbox"
                      checked={trigger.enabled}
                      data-testid={`cp-webhook-toggle-${trigger.id}`}
                      onChange={() => { void handleToggleEnabled(trigger); }}
                    />
                    <span>{trigger.enabled ? t('channels.enabled') : t('channels.disabled')}</span>
                  </label>
                </div>

                <div class="cp-meta-row">
                  <span class="cp-meta-item">
                    {t('channels.target_session_label')}: <strong>{targetServer} · {trigger.sessionName}</strong>
                  </span>
                  <span class="cp-meta-item">
                    {t('channels.webhooks_trigger_count', { count: trigger.triggerCount })}
                  </span>
                  {trigger.lastStatus && (
                    <span class="cp-pill is-muted">{trigger.lastStatus}</span>
                  )}
                </div>

                <div class="cp-webhook-inline">
                  <code class="cp-inline-code cp-url-truncate">{fullUrl}</code>
                  <button
                    type="button"
                    class="cp-btn-sm"
                    data-testid={`cp-webhook-copy-${trigger.id}`}
                    onClick={() => { void handleCopy(`url-${trigger.id}`, fullUrl); }}
                  >
                    {copiedKey === `url-${trigger.id}` ? t('channels.copied') : t('channels.copy_url')}
                  </button>
                  <button
                    type="button"
                    class="cp-btn-sm"
                    onClick={() => { void handleCopy(`curl-${trigger.id}`, curlSnippet); }}
                  >
                    {copiedKey === `curl-${trigger.id}` ? t('channels.copied') : t('channels.webhooks_copy_curl')}
                  </button>
                </div>

                <div class="cp-card-actions">
                  <button
                    type="button"
                    class="cp-btn-sm"
                    data-testid={`cp-webhook-edit-${trigger.id}`}
                    onClick={() => openEditModal(trigger)}
                  >
                    {t('channels.edit')}
                  </button>
                  <button
                    type="button"
                    class="cp-btn-sm"
                    data-testid={`cp-webhook-rotate-${trigger.id}`}
                    onClick={() => { void handleRotateSecret(trigger); }}
                  >
                    {t('channels.webhooks_rotate_secret')}
                  </button>
                  {isDeleting ? (
                    <>
                      <button
                        type="button"
                        class="cp-btn-sm is-danger"
                        data-testid={`cp-webhook-confirm-delete-${trigger.id}`}
                        onClick={() => { void handleDelete(trigger.id); }}
                      >
                        {t('channels.confirm_delete')}
                      </button>
                      <button type="button" class="cp-btn-sm" onClick={() => setConfirmDeleteId(null)}>
                        {t('common.cancel')}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      class="cp-btn-sm is-danger"
                      data-testid={`cp-webhook-delete-${trigger.id}`}
                      onClick={() => setConfirmDeleteId(trigger.id)}
                    >
                      {t('common.delete')}
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {editorOpen && typeof document !== 'undefined' && createPortal(
        <div
          class="quick-collab-modal-backdrop cp-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={editorMode === 'create' ? t('channels.webhooks_create_title') : t('channels.webhooks_edit_title')}
          data-testid="cp-webhook-editor-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditorOpen(false);
          }}
        >
          <div class="quick-collab-modal-card cp-modal-card">
            <header class="quick-collab-modal-header cp-modal-header">
              <h2 class="quick-collab-modal-title cp-modal-title">
                {editorMode === 'create' ? t('channels.webhooks_create_title') : t('channels.webhooks_edit_title')}
              </h2>
              <button
                type="button"
                class="quick-collab-close-btn"
                aria-label={t('common.close')}
                onClick={() => setEditorOpen(false)}
              >
                ✕
              </button>
            </header>

            <form class="quick-collab-modal-body cp-modal-body" onSubmit={handleSubmit}>
              <div class="cp-fields-grid">
                <div class="cp-field">
                  <label class="cp-label" for="cp-wh-provider">{t('channels.webhooks_field_provider')}</label>
                  <select
                    id="cp-wh-provider"
                    class="cp-input"
                    data-testid="cp-wh-provider-select"
                    value={provider}
                    disabled={editorMode === 'edit'}
                    onInput={(e) => setProvider((e.currentTarget as HTMLSelectElement).value as AutomationWebhookProvider)}
                    onChange={(e) => setProvider((e.currentTarget as HTMLSelectElement).value as AutomationWebhookProvider)}
                  >
                    {displayProviders.map((entry) => (
                      <option key={entry.id} value={entry.id}>{providerLabel(entry.id)}</option>
                    ))}
                  </select>
                </div>
                <div class="cp-field">
                  <label class="cp-label" for="cp-wh-name">
                    {t('channels.webhooks_field_name')}
                    <span class="cp-required"> *</span>
                  </label>
                  <input
                    id="cp-wh-name"
                    type="text"
                    class="cp-input"
                    data-testid="cp-wh-name-input"
                    value={name}
                    placeholder={t('channels.webhooks_field_name_placeholder')}
                    onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
              </div>

              {activeProviderEntry && (
                <div class="cp-provider-meta">
                  {activeProviderEntry.signatureHeader && (
                    <span class="cp-pill">{activeProviderEntry.signatureHeader}</span>
                  )}
                  {activeProviderEntry.eventHeader && (
                    <span class="cp-pill">{activeProviderEntry.eventHeader}</span>
                  )}
                  {activeProviderEntry.supportsReplayProtection && (
                    <span class="cp-pill is-configured">{t('channels.webhooks_replay_protection')}</span>
                  )}
                  {activeProviderEntry.supportsChallenge && (
                    <span class="cp-pill is-configured">{t('channels.webhooks_challenge_support')}</span>
                  )}
                </div>
              )}

              <div class="cp-field">
                <label class="cp-label">
                  {t('channels.target_session_label')}
                  <span class="cp-required"> *</span>
                </label>
                <AgentSessionPickerTrigger
                  selected={selectedSession}
                  placeholder={t('channels.pick_session_placeholder')}
                  allowClear
                  testId="cp-wh-session-trigger"
                  onOpen={() => setPickerOpen(true)}
                  onClear={() => setSelectedSession(null)}
                />
              </div>

              {activeProviderEntry?.supportsCustomSecret && (
                <div class="cp-field">
                  <label class="cp-label" for="cp-wh-secret">
                    {t('channels.webhooks_field_custom_secret')}
                  </label>
                  <input
                    id="cp-wh-secret"
                    type="password"
                    class="cp-input"
                    autoComplete="new-password"
                    data-testid="cp-wh-secret-input"
                    value={customSecret}
                    maxLength={activeProviderEntry.maxSecretChars}
                    placeholder={editorMode === 'edit'
                      ? t('channels.secret_configured_placeholder')
                      : t('channels.webhooks_field_custom_secret_placeholder')}
                    onInput={(e) => setCustomSecret((e.currentTarget as HTMLInputElement).value)}
                  />
                  {activeProviderEntry.maxSecretChars !== undefined && (
                    <p class="cp-field-help">
                      {t('channels.webhooks_secret_max_hint', { max: activeProviderEntry.maxSecretChars })}
                    </p>
                  )}
                </div>
              )}

              <div class="cp-section">
                <h3 class="cp-section-title">{t('channels.webhooks_section_filters')}</h3>
                {activeProviderEntry && activeProviderEntry.defaultEvents.length > 0 && (
                  <div class="cp-chip-row">
                    {activeProviderEntry.defaultEvents.slice(0, 8).map((ev) => (
                      <button
                        key={ev}
                        type="button"
                        class="cp-chip-btn"
                        onClick={() => appendEventChip(ev)}
                      >
                        + {ev}
                      </button>
                    ))}
                  </div>
                )}
                <div class="cp-fields-grid">
                  <div class="cp-field">
                    <label class="cp-label" for="cp-wh-events">{t('channels.webhooks_filter_events')}</label>
                    <input
                      id="cp-wh-events"
                      type="text"
                      class="cp-input"
                      data-testid="cp-wh-events-input"
                      value={eventsText}
                      placeholder={t('channels.allowlist_placeholder')}
                      onInput={(e) => setEventsText((e.currentTarget as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="cp-field">
                    <label class="cp-label" for="cp-wh-branches">{t('channels.webhooks_filter_branches')}</label>
                    <input
                      id="cp-wh-branches"
                      type="text"
                      class="cp-input"
                      value={branchesText}
                      placeholder={t('channels.allowlist_placeholder')}
                      onInput={(e) => setBranchesText((e.currentTarget as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="cp-field">
                    <label class="cp-label" for="cp-wh-conclusions">{t('channels.webhooks_filter_conclusions')}</label>
                    <input
                      id="cp-wh-conclusions"
                      type="text"
                      class="cp-input"
                      value={conclusionsText}
                      onInput={(e) => setConclusionsText((e.currentTarget as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="cp-field">
                    <label class="cp-label" for="cp-wh-actions">{t('channels.webhooks_filter_actions')}</label>
                    <input
                      id="cp-wh-actions"
                      type="text"
                      class="cp-input"
                      value={actionsText}
                      onInput={(e) => setActionsText((e.currentTarget as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="cp-field">
                    <label class="cp-label" for="cp-wh-labels">{t('channels.webhooks_filter_labels')}</label>
                    <input
                      id="cp-wh-labels"
                      type="text"
                      class="cp-input"
                      value={labelsText}
                      onInput={(e) => setLabelsText((e.currentTarget as HTMLInputElement).value)}
                    />
                  </div>
                </div>
              </div>

              <div class="cp-field">
                <label class="cp-label" for="cp-wh-template">{t('channels.webhooks_field_template')}</label>
                <textarea
                  id="cp-wh-template"
                  class="cp-textarea"
                  rows={3}
                  value={promptTemplate}
                  placeholder={t('channels.webhooks_field_template_placeholder')}
                  onInput={(e) => setPromptTemplate((e.currentTarget as HTMLTextAreaElement).value)}
                />
              </div>

              <label class="cp-checkbox-row" for="cp-wh-enabled">
                <input
                  id="cp-wh-enabled"
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>{t('channels.enabled')}</span>
              </label>

              {serverUrl && isHttpInsecureUrl(serverUrl) && (
                <p class="cp-field-help is-warn">{t('channels.webhook_https_warn')}</p>
              )}

              {editorError && <div class="cp-banner is-err" role="alert">{editorError}</div>}

              <footer class="cp-modal-footer">
                <div class="cp-modal-footer-spacer" />
                <button type="button" class="settings-btn-secondary" onClick={() => setEditorOpen(false)} disabled={saving}>
                  {t('common.cancel')}
                </button>
                <button type="submit" class="settings-btn-primary" data-testid="cp-wh-save-btn" disabled={saving}>
                  {saving ? t('channels.saving') : t('common.save')}
                </button>
              </footer>
            </form>
          </div>

          <AgentSessionPickerModal
            open={pickerOpen}
            title={t('channels.pick_session_title')}
            availableSessions={
              editorMode === 'edit' && editingTrigger
                ? availableSessions.filter((s) => s.serverId === editingTrigger.serverId)
                : availableSessions
            }
            selectedTarget={selectedSession}
            allowClear
            testIdPrefix="cp-wh-session-picker"
            onSelect={(next) => setSelectedSession(next)}
            onClose={() => setPickerOpen(false)}
          />
        </div>,
        document.body,
      )}
    </div>
  );
}
