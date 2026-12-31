import {
  LOCAL_AUTOMATION_APP_FILTER_STATUS,
  type LocalAutomationPhoneKeywordRule,
  type LocalAutomationRuleStatus,
} from '@shared/local-automation.js';

export interface RuleAppFilterFieldsProps {
  allowedAppsText: string;
  blockedAppsText: string;
  onAllowedAppsChange: (next: string) => void;
  onBlockedAppsChange: (next: string) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

export function RuleAppFilterFields({
  allowedAppsText,
  blockedAppsText,
  onAllowedAppsChange,
  onBlockedAppsChange,
  t,
}: RuleAppFilterFieldsProps) {
  return (
    <div class="la-field-grid la-mt-sm" data-testid="la-rule-app-filters">
      <label class="la-field">
        <span>{t('local_automation.allowed_apps_label')}</span>
        <textarea
          class="settings-input la-textarea"
          data-testid="la-rule-allowed-apps"
          placeholder={t('local_automation.allowed_apps_placeholder')}
          value={allowedAppsText}
          onInput={(e) => onAllowedAppsChange((e.currentTarget as HTMLTextAreaElement).value)}
        />
        <span class="la-muted">{t('local_automation.allowed_apps_hint')}</span>
      </label>
      <label class="la-field">
        <span>{t('local_automation.blocked_apps_label')}</span>
        <textarea
          class="settings-input la-textarea"
          data-testid="la-rule-blocked-apps"
          placeholder={t('local_automation.blocked_apps_placeholder')}
          value={blockedAppsText}
          onInput={(e) => onBlockedAppsChange((e.currentTarget as HTMLTextAreaElement).value)}
        />
        <span class="la-muted">{t('local_automation.blocked_apps_hint')}</span>
      </label>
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
