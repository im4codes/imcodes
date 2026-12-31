import {
  LOCAL_AUTOMATION_APP_FILTER_STATUS,
  type LocalAutomationPhoneKeywordRule,
  type LocalAutomationRuleStatus,
} from '@shared/local-automation.js';

export type RuleAppFilterTarget = 'allowed' | 'blocked';

export interface RuleAppFilterFeedback {
  target: RuleAppFilterTarget;
  kind: 'ok' | 'info' | 'err';
  text: string;
}

export interface RuleAppFilterFieldsProps {
  allowedAppsText: string;
  blockedAppsText: string;
  onAllowedAppsChange: (next: string) => void;
  onBlockedAppsChange: (next: string) => void;
  canAddCurrentApp?: boolean;
  addingCurrentAppTarget?: RuleAppFilterTarget | null;
  addCurrentAppFeedback?: RuleAppFilterFeedback | null;
  onAddCurrentApp?: (target: RuleAppFilterTarget) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

export function RuleAppFilterFields({
  allowedAppsText,
  blockedAppsText,
  onAllowedAppsChange,
  onBlockedAppsChange,
  canAddCurrentApp = false,
  addingCurrentAppTarget = null,
  addCurrentAppFeedback = null,
  onAddCurrentApp,
  t,
}: RuleAppFilterFieldsProps) {
  const renderField = (
    target: RuleAppFilterTarget,
    value: string,
    onChange: (next: string) => void,
    labelKey: string,
    placeholderKey: string,
    hintKey: string,
    inputId: string,
    inputTestId: string,
    btnTestId: string,
    feedbackTestId: string,
  ) => {
    const isLoading = addingCurrentAppTarget === target;
    const feedback = addCurrentAppFeedback?.target === target ? addCurrentAppFeedback : null;
    return (
      <div class="la-field">
        <div class="la-field-header">
          <label for={inputId}>{t(labelKey)}</label>
          <button
            type="button"
            class="btn btn-xs la-btn-accent-soft la-app-filter-add-btn"
            data-testid={btnTestId}
            disabled={!canAddCurrentApp || addingCurrentAppTarget !== null}
            onClick={() => onAddCurrentApp?.(target)}
          >
            {isLoading
              ? t('local_automation.add_current_app_loading')
              : t('local_automation.add_current_app')}
          </button>
        </div>
        <textarea
          id={inputId}
          class="settings-input la-textarea"
          data-testid={inputTestId}
          placeholder={t(placeholderKey)}
          value={value}
          onInput={(e) => onChange((e.currentTarget as HTMLTextAreaElement).value)}
        />
        <span class="la-muted">{t(hintKey)}</span>
        {feedback && (
          <span
            class={`la-app-filter-feedback is-${feedback.kind}`}
            data-testid={feedbackTestId}
            role="status"
          >
            {feedback.text}
          </span>
        )}
      </div>
    );
  };

  return (
    <div class="la-field-grid la-mt-sm" data-testid="la-rule-app-filters">
      {renderField(
        'allowed',
        allowedAppsText,
        onAllowedAppsChange,
        'local_automation.allowed_apps_label',
        'local_automation.allowed_apps_placeholder',
        'local_automation.allowed_apps_hint',
        'la-rule-allowed-apps-input',
        'la-rule-allowed-apps',
        'la-add-current-allowed-btn',
        'la-add-current-allowed-feedback',
      )}
      {renderField(
        'blocked',
        blockedAppsText,
        onBlockedAppsChange,
        'local_automation.blocked_apps_label',
        'local_automation.blocked_apps_placeholder',
        'local_automation.blocked_apps_hint',
        'la-rule-blocked-apps-input',
        'la-rule-blocked-apps',
        'la-add-current-blocked-btn',
        'la-add-current-blocked-feedback',
      )}
    </div>
  );
}

export interface RuleAppFilterPillsProps {
  rule: LocalAutomationPhoneKeywordRule;
  status?: LocalAutomationRuleStatus | null;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

export function RuleAppFilterPills({ rule, status, t }: RuleAppFilterPillsProps) {
  const allowedCount = rule.allowedApps?.length ?? 0;
  const blockedCount = rule.blockedApps?.length ?? 0;
  const filterStatus = status?.appFilterStatus;
  if (allowedCount === 0 && blockedCount === 0 && !filterStatus) return null;
  return (
    <>
      {allowedCount > 0 && (
        <span class="la-pill" data-testid={`la-rule-allowed-pill-${rule.id}`}>
          {t('local_automation.app_filter_allowed_badge', { count: allowedCount })}
        </span>
      )}
      {blockedCount > 0 && (
        <span class="la-pill" data-testid={`la-rule-blocked-pill-${rule.id}`}>
          {t('local_automation.app_filter_blocked_badge', { count: blockedCount })}
        </span>
      )}
      {filterStatus === LOCAL_AUTOMATION_APP_FILTER_STATUS.foregroundUnavailable && (
        <span class="la-pill is-warn" data-testid={`la-rule-fg-unavail-${rule.id}`}>
          <span class="la-pill-dot is-warn" aria-hidden="true" />
          {t('local_automation.app_filter_foreground_unavailable')}
        </span>
      )}
    </>
  );
}
