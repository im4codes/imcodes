import { useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  MOBILE_ASSISTANT_SMS_FILTER_MODE,
  MOBILE_ASSISTANT_SMS_LIMITS,
  defaultMobileAssistantSmsFilterConfig,
  parseSmsMatchTokens,
  type MobileAssistantSmsFilterConfig,
  type MobileAssistantSmsWebhook,
} from '@shared/mobile-assistant-sms.js';
import {
  formatSmsTokensForInput,
  sendSmsWebhookTest,
  type CreateSmsWebhookInput,
  type SmsWebhookSecretResponse,
  type SmsWebhookTestResult,
  type UpdateSmsWebhookInput,
} from '../api/mobile-assistant-sms.js';
import { getNativePersonalAssistantPlatform } from '../mobile-assistant-bridge.js';
import { extractApiErrorMessage } from '../util/channel-plugins-ui.js';
import { MasDisclosure } from './MasDisclosure.js';

export interface MobileAssistantSmsIphoneSectionProps {
  webhooks: MobileAssistantSmsWebhook[];
  platform?: string;
  onCreate: (input: CreateSmsWebhookInput) => Promise<SmsWebhookSecretResponse>;
  onUpdate: (id: string, input: UpdateSmsWebhookInput) => Promise<MobileAssistantSmsWebhook>;
  onRotate: (id: string) => Promise<SmsWebhookSecretResponse>;
  onDelete: (id: string) => Promise<void>;
  onMessageReceived: () => void;
}

function formatTime(ms: number | null): string {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return '';
  }
}

export function MobileAssistantSmsIphoneSection({
  webhooks,
  platform,
  onCreate,
  onUpdate,
  onRotate,
  onDelete,
  onMessageReceived,
}: MobileAssistantSmsIphoneSectionProps) {
  const { t } = useTranslation();
  const resolvedPlatform = platform ?? getNativePersonalAssistantPlatform();
  const isAndroid = resolvedPlatform === 'android';
  const showIosGuides = !isAndroid;
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<MobileAssistantSmsWebhook | null>(null);
  const [name, setName] = useState('');
  const [deviceLabel, setDeviceLabel] = useState('');
  const [blockOtp, setBlockOtp] = useState(true);
  const [useCustomFilter, setUseCustomFilter] = useState(false);
  const [customMode, setCustomMode] = useState(MOBILE_ASSISTANT_SMS_FILTER_MODE.BLACKLIST as MobileAssistantSmsFilterConfig['filterMode']);
  const [customAllowSenders, setCustomAllowSenders] = useState('');
  const [customAllowKeywords, setCustomAllowKeywords] = useState('');
  const [customDenySenders, setCustomDenySenders] = useState('');
  const [customDenyKeywords, setCustomDenyKeywords] = useState('');
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmRotateId, setConfirmRotateId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Plaintext URL/token is held ONLY in transient React state right after create/rotate.
  const [revealed, setRevealed] = useState<SmsWebhookSecretResponse | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedJson, setCopiedJson] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testOutcome, setTestOutcome] = useState<SmsWebhookTestResult | null>(null);
  const [optionAOpen, setOptionAOpen] = useState(true);
  const [shortcutsGuideOpen, setShortcutsGuideOpen] = useState(false);
  const [webhookTutorialOpen, setWebhookTutorialOpen] = useState(false);

  const openCreateForm = () => {
    setEditing(null);
    setName('');
    setDeviceLabel('');
    setBlockOtp(true);
    setUseCustomFilter(false);
    setCustomMode(MOBILE_ASSISTANT_SMS_FILTER_MODE.BLACKLIST);
    setCustomAllowSenders('');
    setCustomAllowKeywords('');
    setCustomDenySenders('');
    setCustomDenyKeywords('');
    setError(null);
    setFormOpen(true);
  };

  const openEditForm = (wh: MobileAssistantSmsWebhook) => {
    setEditing(wh);
    setName(wh.name);
    setDeviceLabel(wh.deviceLabel ?? '');
    setBlockOtp(wh.blockOtp);
    const cfg = wh.filterConfig;
    setUseCustomFilter(Boolean(cfg));
    setCustomMode(cfg?.filterMode ?? MOBILE_ASSISTANT_SMS_FILTER_MODE.BLACKLIST);
    setCustomAllowSenders(cfg ? formatSmsTokensForInput(cfg.allowSenders) : '');
    setCustomAllowKeywords(cfg ? formatSmsTokensForInput(cfg.allowKeywords) : '');
    setCustomDenySenders(cfg ? formatSmsTokensForInput(cfg.denySenders) : '');
    setCustomDenyKeywords(cfg ? formatSmsTokensForInput(cfg.denyKeywords) : '');
    setError(null);
    setFormOpen(true);
  };

  const buildFilterConfig = (): MobileAssistantSmsFilterConfig | null => {
    if (!useCustomFilter) return null;
    const base = defaultMobileAssistantSmsFilterConfig();
    return {
      ...base,
      filterMode: customMode,
      blockOtp,
      allowSenders: parseSmsMatchTokens(customAllowSenders),
      allowKeywords: parseSmsMatchTokens(customAllowKeywords),
      denySenders: parseSmsMatchTokens(customDenySenders),
      denyKeywords: parseSmsMatchTokens(customDenyKeywords),
    };
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      setError(t('mobile_assistant_sms.iphone.error_name_required'));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const filterConfig = buildFilterConfig();
      if (editing) {
        await onUpdate(editing.id, {
          name: cleanName,
          deviceLabel: deviceLabel.trim() || null,
          blockOtp,
          filterConfig,
        });
      } else {
        const created = await onCreate({
          name: cleanName,
          deviceLabel: deviceLabel.trim() || null,
          blockOtp,
          filterConfig,
        });
        setRevealed(created);
        setCopiedUrl(false);
        setTestOutcome(null);
      }
      setFormOpen(false);
    } catch (err) {
      setError(extractApiErrorMessage(err, t('mobile_assistant_sms.iphone.error_save')));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (wh: MobileAssistantSmsWebhook) => {
    setBusyId(wh.id);
    setError(null);
    try {
      await onUpdate(wh.id, { enabled: !wh.enabled });
    } catch (err) {
      setError(extractApiErrorMessage(err, t('mobile_assistant_sms.iphone.error_save')));
    } finally {
      setBusyId(null);
    }
  };

  const handleRotate = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      const rotated = await onRotate(id);
      setRevealed(rotated);
      setCopiedUrl(false);
      setTestOutcome(null);
      setConfirmRotateId(null);
    } catch (err) {
      setError(extractApiErrorMessage(err, t('mobile_assistant_sms.iphone.error_rotate')));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      await onDelete(id);
      if (revealed?.webhook.id === id) setRevealed(null);
      setConfirmDeleteId(null);
    } catch (err) {
      setError(extractApiErrorMessage(err, t('mobile_assistant_sms.iphone.error_delete')));
    } finally {
      setBusyId(null);
    }
  };

  const copyText = async (text: string, which: 'url' | 'json') => {
    try {
      await navigator.clipboard.writeText(text);
      if (which === 'url') {
        setCopiedUrl(true);
        setTimeout(() => setCopiedUrl(false), 2000);
      } else {
        setCopiedJson(true);
        setTimeout(() => setCopiedJson(false), 2000);
      }
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  };

  const sampleJsonTemplate = JSON.stringify(
    {
      sender: t('mobile_assistant_sms.iphone.sample_sender'),
      body: t('mobile_assistant_sms.iphone.sample_body'),
    },
    null,
    2,
  );

  const isCustomWhitelistEmpty = useCustomFilter
    && customMode === MOBILE_ASSISTANT_SMS_FILTER_MODE.WHITELIST
    && parseSmsMatchTokens(customAllowSenders).length === 0
    && parseSmsMatchTokens(customAllowKeywords).length === 0;

  const handleTestSend = async () => {
    if (!revealed) return;
    setTesting(true);
    setTestOutcome(null);
    try {
      const outcome = await sendSmsWebhookTest(revealed.webhookUrl, {
        sender: t('mobile_assistant_sms.iphone.test_sms_sender'),
        body: t('mobile_assistant_sms.iphone.test_sms_body'),
        receivedAt: Date.now(),
      });
      setTestOutcome(outcome);
      if (outcome.ok && (outcome.accepted ?? 0) > 0) {
        onMessageReceived();
      }
    } catch (err) {
      setTestOutcome({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <section class="mas-section" data-testid="mas-iphone-section">
      <div class="mas-section-head">
        <div>
          <h3 class="mas-section-title">{t('mobile_assistant_sms.iphone.title')}</h3>
          <p class="mas-section-desc">
            {t(isAndroid ? 'mobile_assistant_sms.iphone.desc_android' : 'mobile_assistant_sms.iphone.desc')}
          </p>
        </div>
      </div>

      {isAndroid && (
        <div class="mas-path-card" data-testid="mas-android-native-setup-note">
          <h4 class="mas-path-title">{t('mobile_assistant_sms.iphone.android_native_title')}</h4>
          <p class="mas-help">{t('mobile_assistant_sms.iphone.android_native_desc')}</p>
        </div>
      )}

      {/* Option A: Recommended native AppIntent path (iOS & cross-device Web only) — expanded by default */}
      {showIosGuides && (
      <MasDisclosure
        id="mas-iphone-option-a-disclosure"
        open={optionAOpen}
        onToggle={() => setOptionAOpen((prev) => !prev)}
        tone="recommended"
        title={t('mobile_assistant_sms.iphone.option_a_title')}
        summary={t('mobile_assistant_sms.iphone.option_a_desc')}
        badge={t('mobile_assistant_sms.iphone.recommended_badge')}
        badgeTone="ok"
        testId="mas-iphone-option-a-toggle"
        bodyTestId="mas-iphone-option-a"
      >
        <ol class="mas-steps">
          <li>{t('mobile_assistant_sms.iphone.option_a_step1')}</li>
          <li>{t('mobile_assistant_sms.iphone.option_a_step2')}</li>
          <li>{t('mobile_assistant_sms.iphone.option_a_step3')}</li>
          <li>{t('mobile_assistant_sms.iphone.option_a_step4')}</li>
        </ol>
        <p class="mas-help is-emphasis">{t('mobile_assistant_sms.iphone.option_a_filter_note')}</p>
      </MasDisclosure>
      )}

      {/* All 6 iOS Super-Assistant actions & Pull-to-Run queue guide (iOS & cross-device Web only) — collapsed by default */}
      {showIosGuides && (
      <MasDisclosure
        id="mas-shortcuts-guide-disclosure"
        open={shortcutsGuideOpen}
        onToggle={() => setShortcutsGuideOpen((prev) => !prev)}
        title={t('mobile_assistant_sms.iphone.guide_6_title')}
        summary={t('mobile_assistant_sms.iphone.guide_6_summary')}
        testId="mas-shortcuts-guide-toggle"
        bodyTestId="mas-shortcuts-6-guide"
      >
        <div class="maa-shortcuts-guide mas-disclosure-tight">
          <div class="maa-guide-grid">
            <div class="maa-guide-item" data-testid="mas-guide-send-message">
              <strong>{t('mobile_assistant_sms.iphone.guide_1_title')}</strong>
              <p class="mas-help">{t('mobile_assistant_sms.iphone.guide_1_desc')}</p>
            </div>
            <div class="maa-guide-item" data-testid="mas-guide-send-file">
              <strong>{t('mobile_assistant_sms.iphone.guide_2_title')}</strong>
              <p class="mas-help">{t('mobile_assistant_sms.iphone.guide_2_desc')}</p>
            </div>
            <div class="maa-guide-item" data-testid="mas-guide-voice">
              <strong>{t('mobile_assistant_sms.iphone.guide_3_title')}</strong>
              <p class="mas-help">{t('mobile_assistant_sms.iphone.guide_3_desc')}</p>
            </div>
            <div class="maa-guide-item" data-testid="mas-guide-multi-event">
              <strong>{t('mobile_assistant_sms.iphone.guide_4_title')}</strong>
              <p class="mas-help">{t('mobile_assistant_sms.iphone.guide_4_desc')}</p>
            </div>
            <div class="maa-guide-item" data-testid="mas-guide-brief">
              <strong>{t('mobile_assistant_sms.iphone.guide_5_title')}</strong>
              <p class="mas-help">{t('mobile_assistant_sms.iphone.guide_5_desc')}</p>
            </div>
            <div class="maa-guide-item" data-testid="mas-guide-open-target">
              <strong>{t('mobile_assistant_sms.iphone.guide_6_item_title')}</strong>
              <p class="mas-help">{t('mobile_assistant_sms.iphone.guide_6_item_desc')}</p>
            </div>
          </div>

          <div class="maa-pull-card" data-testid="mas-shortcuts-pull-guide">
            <strong class="maa-pull-title">{t('mobile_assistant_sms.iphone.pull_title')}</strong>
            <ol class="mas-steps">
              <li>{t('mobile_assistant_sms.iphone.pull_step1')}</li>
              <li>{t('mobile_assistant_sms.iphone.pull_step2')}</li>
              <li>{t('mobile_assistant_sms.iphone.pull_step3')}</li>
            </ol>
            <p class="maa-tip" data-testid="mas-shortcuts-send-sms-tip">
              {t('mobile_assistant_sms.iphone.pull_sms_tip')}
            </p>
          </div>
        </div>
      </MasDisclosure>
      )}

      {/* Option B: Spare device without IM.codes App / Generic Webhook */}
      <div class="mas-path-card" data-testid="mas-iphone-option-b">
        <div class="mas-path-head">
          <div>
            <h4 class="mas-path-title">
              {t(isAndroid ? 'mobile_assistant_sms.iphone.option_b_title_neutral' : 'mobile_assistant_sms.iphone.option_b_title')}
            </h4>
            <p class="mas-help">
              {t(isAndroid ? 'mobile_assistant_sms.iphone.option_b_desc_neutral' : 'mobile_assistant_sms.iphone.option_b_desc')}
            </p>
          </div>
          <button
            type="button"
            class="settings-btn-primary mas-btn-compact"
            data-testid="mas-webhook-add-btn"
            onClick={openCreateForm}
          >
            {t('mobile_assistant_sms.iphone.add_webhook')}
          </button>
        </div>

        <MasDisclosure
          id="mas-webhook-tutorial-disclosure"
          open={webhookTutorialOpen}
          onToggle={() => setWebhookTutorialOpen((prev) => !prev)}
          title={t('mobile_assistant_sms.iphone.webhook_tutorial_toggle')}
          testId="mas-webhook-tutorial-toggle"
          bodyTestId="mas-webhook-tutorial-body"
        >
          <ol class="mas-steps">
            <li>{t('mobile_assistant_sms.iphone.option_b_step1')}</li>
            <li>{t(isAndroid ? 'mobile_assistant_sms.iphone.option_b_step2_neutral' : 'mobile_assistant_sms.iphone.option_b_step2')}</li>
            <li>{t(isAndroid ? 'mobile_assistant_sms.iphone.option_b_step3_neutral' : 'mobile_assistant_sms.iphone.option_b_step3')}</li>
            <li>{t(isAndroid ? 'mobile_assistant_sms.iphone.option_b_step4_neutral' : 'mobile_assistant_sms.iphone.option_b_step4')}</li>
          </ol>

          <div class="mas-template-box">
            <div class="mas-template-head">
              <span class="mas-label">{t('mobile_assistant_sms.iphone.json_template_label')}</span>
              <button
                type="button"
                class="settings-btn-secondary mas-btn-compact"
                onClick={() => void copyText(sampleJsonTemplate, 'json')}
              >
                {copiedJson ? t('mobile_assistant_sms.iphone.copied') : t('mobile_assistant_sms.iphone.copy_json')}
              </button>
            </div>
            <pre class="mas-code" data-testid="mas-webhook-json-template">{sampleJsonTemplate}</pre>
          </div>
        </MasDisclosure>

        {error && (
          <div class="mas-banner is-err" role="alert" data-testid="mas-webhook-error">
            {error}
          </div>
        )}

        {revealed && (
          <div class="mas-secret-card" data-testid="mas-webhook-secret-card">
            <div class="mas-secret-head">
              <strong>{t('mobile_assistant_sms.iphone.secret_once_title', { name: revealed.webhook.name })}</strong>
              <button
                type="button"
                class="settings-btn-secondary mas-btn-compact"
                data-testid="mas-webhook-secret-dismiss-btn"
                onClick={() => setRevealed(null)}
              >
                {t('mobile_assistant_sms.iphone.dismiss_secret')}
              </button>
            </div>
            <p class="mas-help">{t('mobile_assistant_sms.iphone.secret_once_hint')}</p>
            <code class="mas-secret-url" data-testid="mas-webhook-secret-url">{revealed.webhookUrl}</code>
            <div class="mas-secret-actions">
              <button
                type="button"
                class="settings-btn-primary mas-btn-compact"
                data-testid="mas-webhook-copy-url-btn"
                onClick={() => void copyText(revealed.webhookUrl, 'url')}
              >
                {copiedUrl ? t('mobile_assistant_sms.iphone.copied') : t('mobile_assistant_sms.iphone.copy_url')}
              </button>
              <button
                type="button"
                class="settings-btn-secondary mas-btn-compact"
                data-testid="mas-webhook-test-btn"
                disabled={testing}
                onClick={() => void handleTestSend()}
              >
                {testing ? t('common.loading') : t('mobile_assistant_sms.iphone.send_test_btn')}
              </button>
            </div>
            {testOutcome && (
              <p
                class={`mas-inline-notice ${testOutcome.ok ? 'is-ok' : 'is-err'}`}
                data-testid="mas-webhook-test-result"
              >
                {testOutcome.ok
                  ? t('mobile_assistant_sms.iphone.test_ok', {
                      accepted: testOutcome.accepted ?? 0,
                      filtered: (testOutcome.filteredOtp ?? 0) + (testOutcome.filteredByRule ?? 0),
                    })
                  : t('mobile_assistant_sms.iphone.test_failed', { error: testOutcome.error || 'unknown' })}
              </p>
            )}
          </div>
        )}

        {formOpen && (
          <form class="mas-inline-form" data-testid="mas-webhook-form" onSubmit={(e) => void handleSubmit(e)}>
            <h5 class="mas-form-title">
              {editing
                ? t('mobile_assistant_sms.iphone.edit_webhook_title')
                : t('mobile_assistant_sms.iphone.add_webhook')}
            </h5>
            <div class="mas-grid-2">
              <div class="mas-field">
                <label class="mas-label" for="mas-wh-name">{t('mobile_assistant_sms.iphone.webhook_name')}</label>
                <input
                  id="mas-wh-name"
                  type="text"
                  class="mas-input"
                  data-testid="mas-webhook-name-input"
                  maxLength={MOBILE_ASSISTANT_SMS_LIMITS.MAX_WEBHOOK_NAME_CHARS}
                  placeholder={t(isAndroid
                    ? 'mobile_assistant_sms.iphone.webhook_name_placeholder_neutral'
                    : 'mobile_assistant_sms.iphone.webhook_name_placeholder')}
                  value={name}
                  onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
                />
              </div>
              <div class="mas-field">
                <label class="mas-label" for="mas-wh-device">{t('mobile_assistant_sms.iphone.device_label')}</label>
                <input
                  id="mas-wh-device"
                  type="text"
                  class="mas-input"
                  data-testid="mas-webhook-device-input"
                  maxLength={MOBILE_ASSISTANT_SMS_LIMITS.MAX_DEVICE_LABEL_CHARS}
                  placeholder={t('mobile_assistant_sms.iphone.device_label_placeholder')}
                  value={deviceLabel}
                  onInput={(e) => setDeviceLabel((e.currentTarget as HTMLInputElement).value)}
                />
              </div>
            </div>
            <label class="mas-check-row">
              <input
                type="checkbox"
                data-testid="mas-webhook-block-otp"
                checked={blockOtp}
                onChange={(e) => setBlockOtp((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>{t('mobile_assistant_sms.filter.block_otp')}</span>
            </label>
            <label class="mas-check-row">
              <input
                type="checkbox"
                data-testid="mas-webhook-custom-filter"
                checked={useCustomFilter}
                onChange={(e) => setUseCustomFilter((e.currentTarget as HTMLInputElement).checked)}
              />
              <span>{t('mobile_assistant_sms.iphone.use_custom_filter')}</span>
            </label>
            {useCustomFilter && (
              <div class="mas-custom-filter-box">
                <div class="mas-field">
                  <span class="mas-label">{t('mobile_assistant_sms.filter.mode_label')}</span>
                  <div class="mas-mini-toggle">
                    <button
                      type="button"
                      class={`mas-mini-btn ${customMode === MOBILE_ASSISTANT_SMS_FILTER_MODE.BLACKLIST ? 'is-active' : ''}`}
                      onClick={() => setCustomMode(MOBILE_ASSISTANT_SMS_FILTER_MODE.BLACKLIST)}
                    >
                      {t('mobile_assistant_sms.filter.mode_blacklist')}
                    </button>
                    <button
                      type="button"
                      class={`mas-mini-btn ${customMode === MOBILE_ASSISTANT_SMS_FILTER_MODE.WHITELIST ? 'is-active' : ''}`}
                      onClick={() => setCustomMode(MOBILE_ASSISTANT_SMS_FILTER_MODE.WHITELIST)}
                    >
                      {t('mobile_assistant_sms.filter.mode_whitelist')}
                    </button>
                  </div>
                </div>
                {isCustomWhitelistEmpty && (
                  <div class="mas-banner is-warn" role="alert" data-testid="mas-webhook-whitelist-empty-warning">
                    {t('mobile_assistant_sms.filter.whitelist_empty_warning')}
                  </div>
                )}
                <p class="mas-help">{t('mobile_assistant_sms.filter.separator_hint')}</p>
                <div class="mas-grid-2">
                  <textarea
                    rows={1}
                    class="mas-input mas-token-textarea"
                    data-testid="mas-webhook-allow-senders-input"
                    placeholder={t('mobile_assistant_sms.filter.allow_senders_placeholder')}
                    value={customAllowSenders}
                    onInput={(e) => setCustomAllowSenders((e.currentTarget as HTMLTextAreaElement).value)}
                  />
                  <textarea
                    rows={1}
                    class="mas-input mas-token-textarea"
                    data-testid="mas-webhook-allow-keywords-input"
                    placeholder={t('mobile_assistant_sms.filter.allow_keywords_placeholder')}
                    value={customAllowKeywords}
                    onInput={(e) => setCustomAllowKeywords((e.currentTarget as HTMLTextAreaElement).value)}
                  />
                  <textarea
                    rows={1}
                    class="mas-input mas-token-textarea"
                    data-testid="mas-webhook-deny-senders-input"
                    placeholder={t('mobile_assistant_sms.filter.deny_senders_placeholder')}
                    value={customDenySenders}
                    onInput={(e) => setCustomDenySenders((e.currentTarget as HTMLTextAreaElement).value)}
                  />
                  <textarea
                    rows={1}
                    class="mas-input mas-token-textarea"
                    data-testid="mas-webhook-deny-keywords-input"
                    placeholder={t('mobile_assistant_sms.filter.deny_keywords_placeholder')}
                    value={customDenyKeywords}
                    onInput={(e) => setCustomDenyKeywords((e.currentTarget as HTMLTextAreaElement).value)}
                  />
                </div>
              </div>
            )}
            <div class="mas-form-actions">
              <button type="button" class="settings-btn-secondary mas-btn-compact" onClick={() => setFormOpen(false)}>
                {t('common.cancel')}
              </button>
              <button type="submit" class="settings-btn-primary mas-btn-compact" data-testid="mas-webhook-submit-btn" disabled={saving}>
                {saving ? t('common.loading') : t('common.save')}
              </button>
            </div>
          </form>
        )}

        {webhooks.length === 0 ? (
          <p class="mas-muted" data-testid="mas-webhooks-empty">{t('mobile_assistant_sms.iphone.webhooks_empty')}</p>
        ) : (
          <div class="mas-item-list" data-testid="mas-webhooks-list">
            {webhooks.map((wh) => (
              <div key={wh.id} class="mas-item-row" data-testid={`mas-webhook-row-${wh.id}`}>
                <div class="mas-item-main">
                  <div class="mas-item-title-line">
                    <span class="mas-item-title">{wh.name}</span>
                    <span class={`mas-badge ${wh.enabled ? 'is-ok' : 'is-off'}`}>
                      {wh.enabled ? t('mobile_assistant.on') : t('mobile_assistant.off')}
                    </span>
                    <span class="mas-badge">
                      {wh.filterConfig
                        ? t('mobile_assistant_sms.iphone.custom_filter_badge')
                        : t('mobile_assistant_sms.iphone.inherit_filter_badge')}
                    </span>
                  </div>
                  <div class="mas-item-meta">
                    <span class="mas-mono">{wh.tokenPrefix}…</span>
                    {wh.deviceLabel && <span>{wh.deviceLabel}</span>}
                    <span>{t('mobile_assistant_sms.iphone.receive_count', { count: wh.receiveCount })}</span>
                    {wh.lastReceivedAt && <span>{formatTime(wh.lastReceivedAt)}</span>}
                  </div>
                </div>
                <div class="mas-item-actions">
                  <button
                    type="button"
                    class="settings-btn-secondary mas-btn-compact"
                    disabled={busyId === wh.id}
                    onClick={() => void handleToggleEnabled(wh)}
                  >
                    {wh.enabled ? t('mobile_assistant_sms.disable') : t('mobile_assistant_sms.enable')}
                  </button>
                  <button
                    type="button"
                    class="settings-btn-secondary mas-btn-compact"
                    disabled={busyId === wh.id}
                    onClick={() => openEditForm(wh)}
                  >
                    {t('mobile_assistant_geofences.edit')}
                  </button>
                  {confirmRotateId === wh.id ? (
                    <>
                      <button
                        type="button"
                        class="settings-btn-primary mas-btn-compact"
                        data-testid={`mas-webhook-rotate-confirm-${wh.id}`}
                        disabled={busyId === wh.id}
                        onClick={() => void handleRotate(wh.id)}
                      >
                        {t('mobile_assistant_sms.iphone.confirm_rotate')}
                      </button>
                      <button
                        type="button"
                        class="settings-btn-secondary mas-btn-compact"
                        onClick={() => setConfirmRotateId(null)}
                      >
                        {t('common.cancel')}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      class="settings-btn-secondary mas-btn-compact"
                      data-testid={`mas-webhook-rotate-btn-${wh.id}`}
                      disabled={busyId === wh.id}
                      onClick={() => { setConfirmDeleteId(null); setConfirmRotateId(wh.id); }}
                    >
                      {t('mobile_assistant_sms.iphone.rotate_btn')}
                    </button>
                  )}
                  {confirmDeleteId === wh.id ? (
                    <>
                      <button
                        type="button"
                        class="mas-btn-danger mas-btn-compact"
                        data-testid={`mas-webhook-delete-confirm-${wh.id}`}
                        disabled={busyId === wh.id}
                        onClick={() => void handleDelete(wh.id)}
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
                      data-testid={`mas-webhook-delete-btn-${wh.id}`}
                      disabled={busyId === wh.id}
                      onClick={() => { setConfirmRotateId(null); setConfirmDeleteId(wh.id); }}
                    >
                      {t('common.delete')}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
