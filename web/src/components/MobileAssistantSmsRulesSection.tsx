import { createPortal } from 'preact/compat';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { MobileAssistantDeviceSummary } from '@shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_EVENT_CATEGORY_LIST,
  MOBILE_ASSISTANT_SMS_LIMITS,
  parseSmsMatchTokens,
  type MobileAssistantEventCategory,
  type MobileAssistantSmsRule,
  type MobileAssistantSmsWebhook,
} from '@shared/mobile-assistant-sms.js';
import type { CreateSmsRuleInput, UpdateSmsRuleInput } from '../api/mobile-assistant-sms.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';
import { extractApiErrorMessage, resolveSelectedSessionOption } from '../util/channel-plugins-ui.js';
import {
  AgentSessionPickerModal,
  AgentSessionPickerTrigger,
  hasOpenAgentSessionPicker,
} from './AgentSessionPicker.js';
import { MasDisclosure } from './MasDisclosure.js';

export interface MobileAssistantSmsRulesSectionProps {
  rules: MobileAssistantSmsRule[];
  devices: MobileAssistantDeviceSummary[];
  webhooks: MobileAssistantSmsWebhook[];
  availableSessions: WorkPlanSessionOption[];
  serverNamesById?: Record<string, string> | null;
  activeServerId?: string | null;
  activeSessionName?: string | null;
  onCreate: (input: CreateSmsRuleInput) => Promise<MobileAssistantSmsRule>;
  onUpdate: (id: string, input: UpdateSmsRuleInput) => Promise<MobileAssistantSmsRule>;
  onDelete: (id: string) => Promise<void>;
}

function countRuleConditions(opts: {
  sourceScope: string;
  categories: readonly string[];
  titleContains: string;
  appContains: string;
  senderContains: string;
  bodyContains: string;
  skipOtp: boolean;
}): number {
  return (opts.sourceScope ? 1 : 0)
    + opts.categories.length
    + (parseSmsMatchTokens(opts.titleContains).length > 0 ? 1 : 0)
    + (parseSmsMatchTokens(opts.appContains).length > 0 ? 1 : 0)
    + (parseSmsMatchTokens(opts.senderContains).length > 0 ? 1 : 0)
    + (parseSmsMatchTokens(opts.bodyContains).length > 0 ? 1 : 0)
    + (opts.skipOtp ? 1 : 0);
}

export function MobileAssistantSmsRulesSection({
  rules,
  devices,
  webhooks,
  availableSessions,
  serverNamesById = null,
  activeServerId = null,
  activeSessionName = null,
  onCreate,
  onUpdate,
  onDelete,
}: MobileAssistantSmsRulesSectionProps) {
  const { t } = useTranslation();
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<MobileAssistantSmsRule | null>(null);
  const [name, setName] = useState('');
  const [sourceScope, setSourceScope] = useState(''); // '' | `dev:<id>` | `wh:<id>`
  const [selectedCategories, setSelectedCategories] = useState<MobileAssistantEventCategory[]>([]);
  const [titleContains, setTitleContains] = useState('');
  const [appContains, setAppContains] = useState('');
  const [senderContains, setSenderContains] = useState('');
  const [bodyContains, setBodyContains] = useState('');
  const [skipOtp, setSkipOtp] = useState(true);
  const [selectedSession, setSelectedSession] = useState<WorkPlanSessionOption | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [conditionsOpen, setConditionsOpen] = useState(false);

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

  const parsedSenderTokens = useMemo(() => parseSmsMatchTokens(senderContains), [senderContains]);
  const parsedBodyTokens = useMemo(() => parseSmsMatchTokens(bodyContains), [bodyContains]);

  const deviceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of devices) map.set(d.deviceId, d.deviceName);
    return map;
  }, [devices]);

  const webhookNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const wh of webhooks) map.set(wh.id, wh.name);
    return map;
  }, [webhooks]);

  const openCreate = () => {
    setEditing(null);
    setName('');
    setSourceScope('');
    setSelectedCategories([]);
    setTitleContains('');
    setAppContains('');
    setSenderContains('');
    setBodyContains('');
    setSkipOtp(true);
    setSelectedSession(null);
    setPrompt('');
    setEnabled(true);
    setEditorError(null);
    setConditionsOpen(false);
    setEditorOpen(true);
  };

  const openEdit = (rule: MobileAssistantSmsRule) => {
    setEditing(rule);
    setName(rule.name);
    const scope = rule.deviceId ? `dev:${rule.deviceId}` : rule.webhookId ? `wh:${rule.webhookId}` : '';
    const cats = Array.isArray(rule.categories) ? [...rule.categories] : [];
    const nextTitle = rule.titleContains ?? '';
    const nextApp = rule.appContains ?? '';
    const nextSender = rule.senderContains ?? '';
    const nextBody = rule.bodyContains ?? '';
    const hasMatchConditions = countRuleConditions({
      sourceScope: scope,
      categories: cats,
      titleContains: nextTitle,
      appContains: nextApp,
      senderContains: nextSender,
      bodyContains: nextBody,
      skipOtp: rule.skipOtp,
    }) > 0;
    setSourceScope(scope);
    setSelectedCategories(cats);
    setTitleContains(nextTitle);
    setAppContains(nextApp);
    setSenderContains(nextSender);
    setBodyContains(nextBody);
    setSkipOtp(rule.skipOtp);
    setSelectedSession(
      resolveSelectedSessionOption(
        rule.targetServerId,
        rule.targetSessionName,
        availableSessions,
        serverNamesById,
      ),
    );
    setPrompt(rule.prompt);
    setEnabled(rule.enabled);
    setEditorError(null);
    setConditionsOpen(hasMatchConditions);
    setEditorOpen(true);
  };

  const handleSave = async (e: Event) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      setEditorError(t('mobile_assistant_sms.rules.error_name_required'));
      return;
    }
    if (!selectedSession) {
      setEditorError(t('mobile_assistant_sms.rules.error_session_required'));
      return;
    }
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      setEditorError(t('mobile_assistant_sms.rules.error_prompt_required'));
      return;
    }
    const deviceId = sourceScope.startsWith('dev:') ? sourceScope.slice(4) : null;
    const webhookId = sourceScope.startsWith('wh:') ? sourceScope.slice(3) : null;

    setSaving(true);
    setEditorError(null);
    try {
      const payload = {
        name: cleanName,
        enabled,
        deviceId,
        webhookId,
        categories: selectedCategories.length > 0 ? selectedCategories : null,
        titleContains: parseSmsMatchTokens(titleContains).length > 0 ? titleContains.trim() : null,
        appContains: parseSmsMatchTokens(appContains).length > 0 ? appContains.trim() : null,
        senderContains: parsedSenderTokens.length > 0 ? senderContains.trim() : null,
        bodyContains: parsedBodyTokens.length > 0 ? bodyContains.trim() : null,
        skipOtp,
        targetServerId: selectedSession.serverId,
        targetSessionName: selectedSession.sessionName,
        prompt: cleanPrompt,
      };
      if (editing) {
        await onUpdate(editing.id, payload);
      } else {
        await onCreate(payload);
      }
      setEditorOpen(false);
    } catch (err) {
      setEditorError(extractApiErrorMessage(err, t('mobile_assistant_sms.rules.error_save')));
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (rule: MobileAssistantSmsRule) => {
    setBusyId(rule.id);
    try {
      await onUpdate(rule.id, { enabled: !rule.enabled });
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (id: string) => {
    setBusyId(id);
    try {
      await onDelete(id);
      setConfirmDeleteId(null);
    } finally {
      setBusyId(null);
    }
  };

  const activeConditionCount = countRuleConditions({
    sourceScope,
    categories: selectedCategories,
    titleContains,
    appContains,
    senderContains,
    bodyContains,
    skipOtp,
  });

  const nonOtpConditionCount = activeConditionCount - (skipOtp ? 1 : 0);
  const conditionsSummary = activeConditionCount === 0
    ? t('mobile_assistant_sms.rules.conditions_summary_all')
    : nonOtpConditionCount === 0
      ? t('mobile_assistant_sms.rules.conditions_summary_skip_otp')
      : skipOtp
        ? t('mobile_assistant_sms.rules.conditions_summary_filtered_skip_otp')
        : t('mobile_assistant_sms.rules.conditions_summary_filtered');

  const modalNode = editorOpen ? (
    <div
      class="mag-modal-backdrop"
      data-testid="mas-rule-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !pickerOpen) setEditorOpen(false);
      }}
    >
      <div class="mag-modal-card mas-modal-card" role="dialog" aria-modal="true" aria-labelledby="mas-rule-modal-title">
        <div class="mag-modal-header">
          <h3 id="mas-rule-modal-title" class="mag-modal-title">
            {editing ? t('mobile_assistant_sms.rules.edit_title') : t('mobile_assistant_sms.rules.add_rule')}
          </h3>
          <button type="button" class="mag-close-btn" aria-label={t('common.cancel')} onClick={() => setEditorOpen(false)}>
            ×
          </button>
        </div>
        <form class="mag-form" onSubmit={(e) => void handleSave(e)}>
          <div class="mas-field">
            <label class="mas-label" for="mas-rule-name">{t('mobile_assistant_sms.rules.name_label')}</label>
            <input
              id="mas-rule-name"
              type="text"
              class="mas-input"
              data-testid="mas-rule-name-input"
              maxLength={MOBILE_ASSISTANT_SMS_LIMITS.MAX_RULE_NAME_CHARS}
              placeholder={t('mobile_assistant_sms.rules.name_placeholder')}
              value={name}
              onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
            />
          </div>

          <div class="mas-field">
            <span class="mas-label">{t('mobile_assistant_sms.rules.target_session')}</span>
            <AgentSessionPickerTrigger
              selected={selectedSession}
              placeholder={t('mobile_assistant_sms.rules.pick_session')}
              allowClear
              testId="mas-rule-session-trigger"
              onOpen={() => setPickerOpen(true)}
              onClear={() => setSelectedSession(null)}
            />
          </div>

          <div class="mas-field">
            <label class="mas-label" for="mas-rule-prompt">{t('mobile_assistant_sms.rules.prompt_label')}</label>
            <textarea
              id="mas-rule-prompt"
              class="mas-textarea"
              data-testid="mas-rule-prompt-input"
              rows={3}
              maxLength={MOBILE_ASSISTANT_SMS_LIMITS.MAX_PROMPT_CHARS}
              placeholder={t('mobile_assistant_sms.rules.prompt_placeholder')}
              value={prompt}
              onInput={(e) => setPrompt((e.currentTarget as HTMLTextAreaElement).value)}
            />
          </div>

          <label class="mas-check-row">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled((e.currentTarget as HTMLInputElement).checked)}
            />
            <span>{t('mobile_assistant_sms.rules.enabled_label')}</span>
          </label>

          <MasDisclosure
            id="mas-rule-conditions"
            open={conditionsOpen}
            onToggle={() => setConditionsOpen((prev) => !prev)}
            title={t('mobile_assistant_sms.rules.conditions_toggle')}
            summary={conditionsSummary}
            badge={activeConditionCount > 0 ? String(activeConditionCount) : undefined}
            testId="mas-rule-conditions-toggle"
            bodyTestId="mas-rule-conditions-body"
          >
            <div class="mas-field">
              <label class="mas-label" for="mas-rule-source">{t('mobile_assistant_sms.rules.source_label')}</label>
              <select
                id="mas-rule-source"
                class="mas-input"
                data-testid="mas-rule-source-select"
                value={sourceScope}
                onInput={(e) => setSourceScope((e.currentTarget as HTMLSelectElement).value)}
                onChange={(e) => setSourceScope((e.currentTarget as HTMLSelectElement).value)}
              >
                <option value="">{t('mobile_assistant_sms.rules.source_any')}</option>
                {devices.map((d) => (
                  <option key={`dev:${d.deviceId}`} value={`dev:${d.deviceId}`}>
                    {d.deviceName} ({d.platform})
                  </option>
                ))}
                {webhooks.map((wh) => (
                  <option key={`wh:${wh.id}`} value={`wh:${wh.id}`}>
                    {t('mobile_assistant_sms.inbox.source_webhook')}: {wh.name}
                  </option>
                ))}
              </select>
            </div>

            <div class="mas-field">
              <span class="mas-label">{t('mobile_assistant_sms.rules.categories_label')}</span>
              <div class="maa-pill-row" role="group" aria-label={t('mobile_assistant_sms.rules.categories_label')} data-testid="mas-rule-categories">
                {MOBILE_ASSISTANT_EVENT_CATEGORY_LIST.map((cat) => {
                  const active = selectedCategories.includes(cat);
                  return (
                    <button
                      key={cat}
                      type="button"
                      class={`maa-filter-pill${active ? ' is-active' : ''}`}
                      data-testid={`mas-rule-cat-${cat}`}
                      aria-pressed={active}
                      onClick={() => {
                        setSelectedCategories((prev) => (
                          prev.includes(cat) ? prev.filter((item) => item !== cat) : [...prev, cat]
                        ));
                      }}
                    >
                      {t(`mobile_assistant_sms.categories.${cat}`)}
                    </button>
                  );
                })}
              </div>
              <span class="mas-help">{t('mobile_assistant_sms.rules.categories_hint')}</span>
            </div>

            <p class="mas-help">{t('mobile_assistant_sms.filter.separator_hint')}</p>

            <div class="mas-grid-2">
              <div class="mas-field">
                <label class="mas-label" for="mas-rule-title-contains">{t('mobile_assistant_sms.rules.title_filter')}</label>
                <textarea
                  id="mas-rule-title-contains"
                  rows={1}
                  class="mas-input mas-token-textarea"
                  data-testid="mas-rule-title-input"
                  maxLength={MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_CHARS}
                  placeholder={t('mobile_assistant_sms.rules.title_placeholder')}
                  value={titleContains}
                  onInput={(e) => setTitleContains((e.currentTarget as HTMLTextAreaElement).value)}
                />
              </div>
              <div class="mas-field">
                <label class="mas-label" for="mas-rule-app-contains">{t('mobile_assistant_sms.rules.app_filter')}</label>
                <textarea
                  id="mas-rule-app-contains"
                  rows={1}
                  class="mas-input mas-token-textarea"
                  data-testid="mas-rule-app-input"
                  maxLength={MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_CHARS}
                  placeholder={t('mobile_assistant_sms.rules.app_placeholder')}
                  value={appContains}
                  onInput={(e) => setAppContains((e.currentTarget as HTMLTextAreaElement).value)}
                />
              </div>
            </div>

            <div class="mas-field">
              <label class="mas-label" for="mas-rule-sender">{t('mobile_assistant_sms.rules.sender_filter')}</label>
              <textarea
                id="mas-rule-sender"
                rows={1}
                class="mas-input mas-token-textarea"
                data-testid="mas-rule-sender-input"
                maxLength={MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_CHARS}
                placeholder={t('mobile_assistant_sms.rules.sender_placeholder')}
                value={senderContains}
                onInput={(e) => setSenderContains((e.currentTarget as HTMLTextAreaElement).value)}
              />
              {parsedSenderTokens.length > 0 && (
                <div class="mas-chip-list" data-testid="mas-rule-sender-chips">
                  {parsedSenderTokens.map((tok) => (
                    <span key={tok} class="mas-chip is-static">{tok}</span>
                  ))}
                </div>
              )}
            </div>

            <div class="mas-field">
              <label class="mas-label" for="mas-rule-body">{t('mobile_assistant_sms.rules.body_filter')}</label>
              <textarea
                id="mas-rule-body"
                rows={1}
                class="mas-input mas-token-textarea"
                data-testid="mas-rule-body-input"
                maxLength={MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_CHARS}
                placeholder={t('mobile_assistant_sms.rules.body_placeholder')}
                value={bodyContains}
                onInput={(e) => setBodyContains((e.currentTarget as HTMLTextAreaElement).value)}
              />
              {parsedBodyTokens.length > 0 && (
                <div class="mas-chip-list" data-testid="mas-rule-body-chips">
                  {parsedBodyTokens.map((tok) => (
                    <span key={tok} class="mas-chip is-static">{tok}</span>
                  ))}
                </div>
              )}
            </div>

            <label class="mas-check-row">
              <input
                type="checkbox"
                checked={skipOtp}
                onChange={(e) => setSkipOtp((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>{t('mobile_assistant_sms.rules.skip_otp')}</span>
            </label>
          </MasDisclosure>

          {editorError && (
            <div class="mas-banner is-err" role="alert" data-testid="mas-rule-editor-error">
              {editorError}
            </div>
          )}

          <div class="mas-form-actions">
            <button type="button" class="settings-btn-secondary" onClick={() => setEditorOpen(false)}>
              {t('common.cancel')}
            </button>
            <button type="submit" class="settings-btn-primary" data-testid="mas-rule-save-btn" disabled={saving}>
              {saving ? t('common.loading') : t('common.save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  ) : null;

  return (
    <section class="mas-section" data-testid="mas-rules-section">
      <div class="mas-section-head">
        <div>
          <h3 class="mas-section-title">{t('mobile_assistant_sms.rules.title')}</h3>
          <p class="mas-section-desc">{t('mobile_assistant_sms.rules.desc')}</p>
        </div>
        <button
          type="button"
          class="settings-btn-primary mas-btn-compact"
          data-testid="mas-rule-add-btn"
          onClick={openCreate}
        >
          {t('mobile_assistant_sms.rules.add_rule')}
        </button>
      </div>

      {rules.length === 0 ? (
        <p class="mas-muted" data-testid="mas-rules-empty">{t('mobile_assistant_sms.rules.empty')}</p>
      ) : (
        <div class="mas-item-list" data-testid="mas-rules-list">
          {rules.map((rule) => {
            const targetSessionLabel = resolveSelectedSessionOption(
              rule.targetServerId,
              rule.targetSessionName,
              availableSessions,
              serverNamesById,
            );
            const scopeLabel = rule.deviceId
              ? (deviceNameById.get(rule.deviceId) ?? rule.deviceId)
              : rule.webhookId
                ? (webhookNameById.get(rule.webhookId) ?? rule.webhookId)
                : t('mobile_assistant_sms.rules.source_any');
            return (
              <div key={rule.id} class="mas-item-row" data-testid={`mas-rule-row-${rule.id}`}>
                <div class="mas-item-main">
                  <div class="mas-item-title-line">
                    <span class="mas-item-title">{rule.name}</span>
                    <span class={`mas-badge ${rule.enabled ? 'is-ok' : 'is-off'}`}>
                      {rule.enabled ? t('mobile_assistant.on') : t('mobile_assistant.off')}
                    </span>
                    {rule.skipOtp && <span class="mas-badge">{t('mobile_assistant_sms.rules.skip_otp_badge')}</span>}
                  </div>
                  <div class="mas-item-meta">
                    <span>{scopeLabel}</span>
                    {Array.isArray(rule.categories) && rule.categories.length > 0 && rule.categories.map((cat) => (
                      <span key={cat} class={`maa-cat-badge is-cat-${cat}`}>
                        {t(`mobile_assistant_sms.categories.${cat}`)}
                      </span>
                    ))}
                    {rule.titleContains && <span>{t('mobile_assistant_sms.rules.title_chip', { value: rule.titleContains })}</span>}
                    {rule.appContains && <span>{t('mobile_assistant_sms.rules.app_chip', { value: rule.appContains })}</span>}
                    {rule.senderContains && <span>{t('mobile_assistant_sms.rules.sender_chip', { value: rule.senderContains })}</span>}
                    {rule.bodyContains && <span>{t('mobile_assistant_sms.rules.body_chip', { value: rule.bodyContains })}</span>}
                    <span>→ {targetSessionLabel?.sessionLabel || rule.targetSessionName}</span>
                    <span>{t('mobile_assistant_sms.rules.trigger_count', { count: rule.triggerCount })}</span>
                  </div>
                </div>
                <div class="mas-item-actions">
                  <button
                    type="button"
                    class="settings-btn-secondary mas-btn-compact"
                    disabled={busyId === rule.id}
                    onClick={() => void handleToggle(rule)}
                  >
                    {rule.enabled ? t('mobile_assistant_sms.disable') : t('mobile_assistant_sms.enable')}
                  </button>
                  <button
                    type="button"
                    class="settings-btn-secondary mas-btn-compact"
                    disabled={busyId === rule.id}
                    onClick={() => openEdit(rule)}
                  >
                    {t('mobile_assistant_geofences.edit')}
                  </button>
                  {confirmDeleteId === rule.id ? (
                    <>
                      <button
                        type="button"
                        class="mas-btn-danger mas-btn-compact"
                        data-testid={`mas-rule-delete-confirm-${rule.id}`}
                        disabled={busyId === rule.id}
                        onClick={() => void handleDelete(rule.id)}
                      >
                        {t('common.delete')}
                      </button>
                      <button
                        type="button"
                        class="settings-btn-secondary mas-btn-compact"
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        {t('common.cancel')}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      class="mas-btn-danger mas-btn-compact"
                      data-testid={`mas-rule-delete-btn-${rule.id}`}
                      disabled={busyId === rule.id}
                      onClick={() => setConfirmDeleteId(rule.id)}
                    >
                      {t('common.delete')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {modalNode && (typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode)}

      <AgentSessionPickerModal
        open={pickerOpen}
        title={t('mobile_assistant_sms.rules.pick_session')}
        hostServerId={activeServerId}
        hostSessionKey={activeSessionName}
        availableSessions={availableSessions}
        selectedTarget={selectedSession}
        allowClear
        testIdPrefix="mas-rule-session-picker"
        onSelect={(option) => {
          setSelectedSession(option);
          setPickerOpen(false);
        }}
        onClose={() => setPickerOpen(false)}
      />
    </section>
  );
}
