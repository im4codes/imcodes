import { useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  MOBILE_ASSISTANT_SMS_FILTER_MODE,
  MOBILE_ASSISTANT_SMS_FILTER_REASON,
  MOBILE_ASSISTANT_SMS_LIMITS,
  evaluateSmsFilter,
  parseSmsMatchTokens,
  type MobileAssistantSmsFilterConfig,
  type MobileAssistantSmsFilterMode,
} from '@shared/mobile-assistant-sms.js';
import { getNativePersonalAssistantPlatform } from '../mobile-assistant-bridge.js';
import { MasDisclosure } from './MasDisclosure.js';

type ListFieldKey = 'allowSenders' | 'allowKeywords' | 'denySenders' | 'denyKeywords' | 'allowApps' | 'denyApps';

export interface MobileAssistantSmsFilterSectionProps {
  config: MobileAssistantSmsFilterConfig;
  saving: boolean;
  disabled?: boolean;
  notice: { kind: 'ok' | 'err'; text: string } | null;
  androidSynced: boolean;
  platform?: string;
  onSave: (next: MobileAssistantSmsFilterConfig) => Promise<void>;
}

function mergeTokens(existing: readonly string[], incoming: readonly string[]): string[] {
  const seen = new Set(existing.map((item) => item.toLowerCase()));
  const out = [...existing];
  for (const token of incoming) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    if (out.length >= MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_ENTRIES) break;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function filterDraftWithPending(
  base: MobileAssistantSmsFilterConfig,
  drafts: Record<ListFieldKey, string>,
  showAppFilters: boolean,
): MobileAssistantSmsFilterConfig {
  return {
    ...base,
    allowSenders: mergeTokens(base.allowSenders, parseSmsMatchTokens(drafts.allowSenders)),
    allowKeywords: mergeTokens(base.allowKeywords, parseSmsMatchTokens(drafts.allowKeywords)),
    denySenders: mergeTokens(base.denySenders, parseSmsMatchTokens(drafts.denySenders)),
    denyKeywords: mergeTokens(base.denyKeywords, parseSmsMatchTokens(drafts.denyKeywords)),
    // Preserve server-stored Android app filters untouched when editing on iOS.
    allowApps: showAppFilters
      ? mergeTokens(base.allowApps ?? [], parseSmsMatchTokens(drafts.allowApps))
      : base.allowApps,
    denyApps: showAppFilters
      ? mergeTokens(base.denyApps ?? [], parseSmsMatchTokens(drafts.denyApps))
      : base.denyApps,
  };
}

function reasonLabelKey(reason: string): string {
  if (reason === MOBILE_ASSISTANT_SMS_FILTER_REASON.OTP) return 'mobile_assistant_sms.filter.reason_otp';
  if (reason === MOBILE_ASSISTANT_SMS_FILTER_REASON.DENY_SENDER) return 'mobile_assistant_sms.filter.reason_deny_sender';
  if (reason === MOBILE_ASSISTANT_SMS_FILTER_REASON.DENY_KEYWORD) return 'mobile_assistant_sms.filter.reason_deny_keyword';
  if (reason === MOBILE_ASSISTANT_SMS_FILTER_REASON.DENY_APP) return 'mobile_assistant_sms.filter.reason_deny_app';
  if (reason === MOBILE_ASSISTANT_SMS_FILTER_REASON.WHITELIST_MISS) return 'mobile_assistant_sms.filter.reason_whitelist_miss';
  return 'mobile_assistant_sms.filter.reason_ok';
}

export function MobileAssistantSmsFilterSection({
  config,
  saving,
  disabled = false,
  notice,
  androidSynced,
  platform,
  onSave,
}: MobileAssistantSmsFilterSectionProps) {
  const { t } = useTranslation();
  const controlsDisabled = saving || disabled;
  const resolvedPlatform = platform ?? getNativePersonalAssistantPlatform();
  const isIos = resolvedPlatform === 'ios';
  const isAndroid = resolvedPlatform === 'android';
  const showAppFilters = !isIos;
  const [draft, setDraft] = useState<MobileAssistantSmsFilterConfig>(config);
  const [tokenInputs, setTokenInputs] = useState<Record<ListFieldKey, string>>({
    allowSenders: '',
    allowKeywords: '',
    denySenders: '',
    denyKeywords: '',
    allowApps: '',
    denyApps: '',
  });
  const [testSender, setTestSender] = useState('');
  const [testBody, setTestBody] = useState('');
  const [testApp, setTestApp] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [testerOpen, setTesterOpen] = useState(false);

  // Keep draft aligned when server finishes initial/subsequent load.
  const [syncedSignature, setSyncedSignature] = useState(() => JSON.stringify(config));
  const incomingSignature = JSON.stringify(config);
  if (incomingSignature !== syncedSignature) {
    setSyncedSignature(incomingSignature);
    setDraft(config);
  }

  const effectiveDraft = useMemo(
    () => filterDraftWithPending(draft, tokenInputs, showAppFilters),
    [draft, tokenInputs, showAppFilters],
  );

  const isWhitelistEmpty = effectiveDraft.filterMode === MOBILE_ASSISTANT_SMS_FILTER_MODE.WHITELIST
    && effectiveDraft.allowSenders.length === 0
    && effectiveDraft.allowKeywords.length === 0
    && (!showAppFilters || (effectiveDraft.allowApps?.length ?? 0) === 0);

  const hasTestInput = Boolean(testSender.trim() || testBody.trim() || (showAppFilters && testApp.trim()));
  const testResult = useMemo(
    () => (hasTestInput
      ? evaluateSmsFilter(
          effectiveDraft,
          testSender,
          testBody,
          undefined,
          showAppFilters && testApp.trim() ? { appName: testApp.trim(), packageName: testApp.trim() } : undefined,
        )
      : null),
    [effectiveDraft, hasTestInput, testSender, testBody, showAppFilters, testApp],
  );

  const commitTokens = (field: ListFieldKey) => {
    const raw = tokenInputs[field];
    const parsed = parseSmsMatchTokens(raw);
    if (parsed.length === 0) {
      setTokenInputs((prev) => ({ ...prev, [field]: '' }));
      return;
    }
    setDraft((prev) => ({
      ...prev,
      [field]: mergeTokens(prev[field] ?? [], parsed),
    }));
    setTokenInputs((prev) => ({ ...prev, [field]: '' }));
  };

  const removeToken = (field: ListFieldKey, value: string) => {
    setDraft((prev) => ({
      ...prev,
      [field]: (prev[field] ?? []).filter((item) => item !== value),
    }));
  };

  const setMode = (mode: MobileAssistantSmsFilterMode) => {
    setDraft((prev) => ({ ...prev, filterMode: mode }));
  };

  const applyPreset = (target: 'allowKeywords' | 'denyKeywords', rawTokens: string) => {
    const parsed = parseSmsMatchTokens(rawTokens);
    setDraft((prev) => ({
      ...prev,
      [target]: mergeTokens(prev[target], parsed),
    }));
  };

  const handleSave = async () => {
    if (controlsDisabled) return;
    const next = filterDraftWithPending(draft, tokenInputs, showAppFilters);
    setDraft(next);
    setTokenInputs({
      allowSenders: '',
      allowKeywords: '',
      denySenders: '',
      denyKeywords: '',
      allowApps: '',
      denyApps: '',
    });
    await onSave(next);
  };

  const renderTokenEditor = (
    field: ListFieldKey,
    labelKey: string,
    placeholderKey: string,
    testIdPrefix: string,
  ) => {
    const values = draft[field] ?? [];
    return (
      <div class="mas-field" key={field}>
        <label class="mas-label" for={`mas-${field}-input`}>
          {t(labelKey)}
        </label>
        <div class="mas-chip-input-row">
          <textarea
            id={`mas-${field}-input`}
            rows={1}
            class="mas-input mas-token-textarea"
            data-testid={`mas-${testIdPrefix}-input`}
            placeholder={t(placeholderKey)}
            value={tokenInputs[field]}
            disabled={controlsDisabled}
            onInput={(e) => {
              const val = (e.currentTarget as HTMLTextAreaElement).value;
              setTokenInputs((prev) => ({ ...prev, [field]: val }));
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                commitTokens(field);
              }
            }}
          />
          <button
            type="button"
            class="settings-btn-secondary mas-btn-compact"
            data-testid={`mas-${testIdPrefix}-add-btn`}
            disabled={controlsDisabled || !tokenInputs[field].trim()}
            onClick={() => commitTokens(field)}
          >
            {t('mobile_assistant_sms.filter.add_btn')}
          </button>
        </div>
        {values.length > 0 && (
          <div class="mas-chip-list" data-testid={`mas-${testIdPrefix}-chips`}>
            {values.map((token) => (
              <span key={token} class="mas-chip">
                <span class="mas-chip-text">{token}</span>
                <button
                  type="button"
                  class="mas-chip-remove"
                  aria-label={t('mobile_assistant_sms.filter.remove_chip', { value: token })}
                  data-testid={`mas-${testIdPrefix}-remove-${token}`}
                  disabled={controlsDisabled}
                  onClick={() => removeToken(field, token)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
    );
  };

  const isBlacklist = draft.filterMode === MOBILE_ASSISTANT_SMS_FILTER_MODE.BLACKLIST;
  const secondaryCount = (isBlacklist
    ? effectiveDraft.allowSenders.length + effectiveDraft.allowKeywords.length
    : effectiveDraft.denySenders.length + effectiveDraft.denyKeywords.length)
    + (showAppFilters ? (effectiveDraft.allowApps?.length ?? 0) + (effectiveDraft.denyApps?.length ?? 0) : 0);

  const filterDescKey = isIos
    ? 'mobile_assistant_sms.filter.desc_ios'
    : isAndroid
      ? 'mobile_assistant_sms.filter.desc_android'
      : 'mobile_assistant_sms.filter.desc';

  return (
    <section class="mas-section" data-testid="mas-filter-section">
      <div class="mas-section-head">
        <div>
          <h3 class="mas-section-title">{t('mobile_assistant_sms.filter.title')}</h3>
          <p class="mas-section-desc">{t(filterDescKey)}</p>
        </div>
        {androidSynced && (
          <span class="mas-badge is-ok" data-testid="mas-android-synced-badge">
            {t('mobile_assistant_sms.filter.android_synced')}
          </span>
        )}
      </div>

      <div class="mas-mode-block">
        <div class="mas-mode-switch mas-mode-switch-compact" role="group" aria-label={t('mobile_assistant_sms.filter.mode_label')}>
          <button
            type="button"
            class={`mas-mode-btn is-compact ${isBlacklist ? 'is-active' : ''}`}
            data-testid="mas-mode-blacklist"
            aria-pressed={isBlacklist}
            disabled={controlsDisabled}
            onClick={() => setMode(MOBILE_ASSISTANT_SMS_FILTER_MODE.BLACKLIST)}
          >
            {t('mobile_assistant_sms.filter.mode_blacklist')}
          </button>
          <button
            type="button"
            class={`mas-mode-btn is-compact ${!isBlacklist ? 'is-active' : ''}`}
            data-testid="mas-mode-whitelist"
            aria-pressed={!isBlacklist}
            disabled={controlsDisabled}
            onClick={() => setMode(MOBILE_ASSISTANT_SMS_FILTER_MODE.WHITELIST)}
          >
            {t('mobile_assistant_sms.filter.mode_whitelist')}
          </button>
        </div>
        <p class="mas-help mas-mode-summary" data-testid="mas-mode-summary">
          {isBlacklist
            ? t('mobile_assistant_sms.filter.mode_blacklist_desc')
            : t('mobile_assistant_sms.filter.mode_whitelist_desc')}
        </p>
      </div>

      {isWhitelistEmpty && (
        <div class="mas-banner is-warn" role="alert" data-testid="mas-whitelist-empty-warning">
          {t('mobile_assistant_sms.filter.whitelist_empty_warning')}
        </div>
      )}

      <div class="mas-toggle-row mas-toggle-row-compact">
        <div class="mas-toggle-info">
          <span class="mas-toggle-title">{t('mobile_assistant_sms.filter.block_otp')}</span>
          <span class="mas-help">{t('mobile_assistant_sms.filter.block_otp_hint')}</span>
        </div>
        <label class="la-switch-label">
          <input
            type="checkbox"
            data-testid="mas-block-otp-toggle"
            disabled={controlsDisabled}
            checked={draft.blockOtp}
            onChange={(e) => setDraft((prev) => ({
              ...prev,
              blockOtp: (e.currentTarget as HTMLInputElement).checked,
            }))}
          />
          <span>{draft.blockOtp ? t('mobile_assistant.on') : t('mobile_assistant.off')}</span>
        </label>
      </div>

      {isBlacklist ? (
        <>
          <div class="mas-preset-row" data-testid="mas-preset-chips">
            <span class="mas-preset-label">{t('mobile_assistant_sms.filter.presets_label')}</span>
            <button
              type="button"
              class="mas-preset-btn is-deny"
              data-testid="mas-preset-ads"
              disabled={controlsDisabled}
              onClick={() => applyPreset('denyKeywords', t('mobile_assistant_sms.filter.preset_ads_tokens'))}
            >
              + {t('mobile_assistant_sms.filter.preset_ads')}
            </button>
          </div>
          <div class="mas-grid-2">
            {renderTokenEditor(
              'denySenders',
              'mobile_assistant_sms.filter.deny_senders',
              'mobile_assistant_sms.filter.deny_senders_placeholder',
              'deny-senders',
            )}
            {renderTokenEditor(
              'denyKeywords',
              'mobile_assistant_sms.filter.deny_keywords',
              'mobile_assistant_sms.filter.deny_keywords_placeholder',
              'deny-keywords',
            )}
          </div>
        </>
      ) : (
        <>
          <div class="mas-preset-row" data-testid="mas-preset-chips">
            <span class="mas-preset-label">{t('mobile_assistant_sms.filter.presets_label')}</span>
            <button
              type="button"
              class="mas-preset-btn"
              data-testid="mas-preset-bank"
              disabled={controlsDisabled}
              onClick={() => applyPreset('allowKeywords', t('mobile_assistant_sms.filter.preset_bank_tokens'))}
            >
              + {t('mobile_assistant_sms.filter.preset_bank')}
            </button>
            <button
              type="button"
              class="mas-preset-btn"
              data-testid="mas-preset-parcel"
              disabled={controlsDisabled}
              onClick={() => applyPreset('allowKeywords', t('mobile_assistant_sms.filter.preset_parcel_tokens'))}
            >
              + {t('mobile_assistant_sms.filter.preset_parcel')}
            </button>
            <button
              type="button"
              class="mas-preset-btn"
              data-testid="mas-preset-travel"
              disabled={controlsDisabled}
              onClick={() => applyPreset('allowKeywords', t('mobile_assistant_sms.filter.preset_travel_tokens'))}
            >
              + {t('mobile_assistant_sms.filter.preset_travel')}
            </button>
          </div>
          <div class="mas-grid-2">
            {renderTokenEditor(
              'allowSenders',
              'mobile_assistant_sms.filter.allow_senders',
              'mobile_assistant_sms.filter.allow_senders_placeholder',
              'allow-senders',
            )}
            {renderTokenEditor(
              'allowKeywords',
              'mobile_assistant_sms.filter.allow_keywords',
              'mobile_assistant_sms.filter.allow_keywords_placeholder',
              'allow-keywords',
            )}
          </div>
        </>
      )}

      <MasDisclosure
        id="mas-filter-advanced"
        open={advancedOpen}
        onToggle={() => setAdvancedOpen((prev) => !prev)}
        title={t(showAppFilters
          ? 'mobile_assistant_sms.filter.advanced_toggle'
          : 'mobile_assistant_sms.filter.advanced_toggle_ios')}
        badge={secondaryCount > 0 ? String(secondaryCount) : undefined}
        testId="mas-filter-advanced-toggle"
        bodyTestId="mas-filter-advanced-body"
      >
        <p class="mas-help">{t('mobile_assistant_sms.filter.separator_hint')}</p>
        {isBlacklist ? (
          <div class="mas-preset-row">
            <span class="mas-preset-label">{t('mobile_assistant_sms.filter.presets_label')}</span>
            <button
              type="button"
              class="mas-preset-btn"
              data-testid="mas-preset-bank"
              disabled={controlsDisabled}
              onClick={() => applyPreset('allowKeywords', t('mobile_assistant_sms.filter.preset_bank_tokens'))}
            >
              + {t('mobile_assistant_sms.filter.preset_bank')}
            </button>
            <button
              type="button"
              class="mas-preset-btn"
              data-testid="mas-preset-parcel"
              disabled={controlsDisabled}
              onClick={() => applyPreset('allowKeywords', t('mobile_assistant_sms.filter.preset_parcel_tokens'))}
            >
              + {t('mobile_assistant_sms.filter.preset_parcel')}
            </button>
            <button
              type="button"
              class="mas-preset-btn"
              data-testid="mas-preset-travel"
              disabled={controlsDisabled}
              onClick={() => applyPreset('allowKeywords', t('mobile_assistant_sms.filter.preset_travel_tokens'))}
            >
              + {t('mobile_assistant_sms.filter.preset_travel')}
            </button>
          </div>
        ) : (
          <div class="mas-preset-row">
            <span class="mas-preset-label">{t('mobile_assistant_sms.filter.presets_label')}</span>
            <button
              type="button"
              class="mas-preset-btn is-deny"
              data-testid="mas-preset-ads"
              disabled={controlsDisabled}
              onClick={() => applyPreset('denyKeywords', t('mobile_assistant_sms.filter.preset_ads_tokens'))}
            >
              + {t('mobile_assistant_sms.filter.preset_ads')}
            </button>
          </div>
        )}
        <div class="mas-grid-2">
          {isBlacklist ? (
            <>
              {renderTokenEditor(
                'allowSenders',
                'mobile_assistant_sms.filter.allow_senders',
                'mobile_assistant_sms.filter.allow_senders_placeholder',
                'allow-senders',
              )}
              {renderTokenEditor(
                'allowKeywords',
                'mobile_assistant_sms.filter.allow_keywords',
                'mobile_assistant_sms.filter.allow_keywords_placeholder',
                'allow-keywords',
              )}
            </>
          ) : (
            <>
              {renderTokenEditor(
                'denySenders',
                'mobile_assistant_sms.filter.deny_senders',
                'mobile_assistant_sms.filter.deny_senders_placeholder',
                'deny-senders',
              )}
              {renderTokenEditor(
                'denyKeywords',
                'mobile_assistant_sms.filter.deny_keywords',
                'mobile_assistant_sms.filter.deny_keywords_placeholder',
                'deny-keywords',
              )}
            </>
          )}
          {showAppFilters && (
            <>
              {renderTokenEditor(
                'allowApps',
                'mobile_assistant_sms.filter.allow_apps',
                'mobile_assistant_sms.filter.allow_apps_placeholder',
                'allow-apps',
              )}
              {renderTokenEditor(
                'denyApps',
                'mobile_assistant_sms.filter.deny_apps',
                'mobile_assistant_sms.filter.deny_apps_placeholder',
                'deny-apps',
              )}
            </>
          )}
        </div>
      </MasDisclosure>

      <div class="mas-save-bar">
        <button
          type="button"
          class="settings-btn-primary"
          data-testid="mas-filter-save-btn"
          disabled={controlsDisabled}
          onClick={() => void handleSave()}
        >
          {saving ? t('common.loading') : t('mobile_assistant_sms.filter.save_btn')}
        </button>
        {notice && (
          <span
            class={`mas-inline-notice ${notice.kind === 'err' ? 'is-err' : 'is-ok'}`}
            data-testid="mas-filter-notice"
          >
            {notice.text}
          </span>
        )}
      </div>

      <MasDisclosure
        id="mas-filter-tester-disclosure"
        open={testerOpen}
        onToggle={() => setTesterOpen((prev) => !prev)}
        title={t('mobile_assistant_sms.filter.tester_title')}
        summary={t('mobile_assistant_sms.filter.tester_desc')}
        testId="mas-filter-tester-toggle"
        bodyTestId="mas-filter-tester"
      >
        {showAppFilters ? (
          <div class="mas-grid-2">
            <input
              type="text"
              class="mas-input"
              data-testid="mas-test-sender-input"
              placeholder={t('mobile_assistant_sms.filter.tester_sender_placeholder')}
              value={testSender}
              onInput={(e) => setTestSender((e.currentTarget as HTMLInputElement).value)}
            />
            <input
              type="text"
              class="mas-input"
              data-testid="mas-test-app-input"
              placeholder={t('mobile_assistant_sms.filter.tester_app_placeholder')}
              value={testApp}
              onInput={(e) => setTestApp((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
        ) : (
          <input
            type="text"
            class="mas-input"
            data-testid="mas-test-sender-input"
            placeholder={t('mobile_assistant_sms.filter.tester_sender_placeholder')}
            value={testSender}
            onInput={(e) => setTestSender((e.currentTarget as HTMLInputElement).value)}
          />
        )}
        <input
          type="text"
          class="mas-input"
          data-testid="mas-test-body-input"
          placeholder={t('mobile_assistant_sms.filter.tester_body_placeholder')}
          value={testBody}
          onInput={(e) => setTestBody((e.currentTarget as HTMLInputElement).value)}
        />
        {testResult && (
          <div
            class={`mas-tester-result ${testResult.allow ? 'is-allow' : 'is-block'}`}
            data-testid="mas-test-result"
          >
            <strong>
              {testResult.allow
                ? t('mobile_assistant_sms.filter.tester_allowed')
                : t('mobile_assistant_sms.filter.tester_blocked')}
            </strong>
            <span>{t(reasonLabelKey(testResult.reason))}</span>
          </div>
        )}
      </MasDisclosure>
    </section>
  );
}
