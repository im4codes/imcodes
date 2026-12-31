import { useState } from 'preact/hooks';
import {
  LOCAL_AUTOMATION_APP_FILTER_STATUS,
  type LocalAutomationPhoneKeywordRule,
  type LocalAutomationRuleStatus,
} from '@shared/local-automation.js';
import { ChevronIcon, ScanTextIcon, WarningIcon } from './local-automation/LocalAutomationIcons.js';

export interface LocalAutomationRuleInspectorProps {
  rule: LocalAutomationPhoneKeywordRule;
  status?: LocalAutomationRuleStatus | null;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

function formatBbox(bbox: [number, number, number, number]): string {
  return `[${bbox.map((v) => (Number.isFinite(v) ? v.toFixed(2) : '0.00')).join(', ')}]`;
}

function orientationLabelKey(orientation: string | null | undefined): string {
  switch (orientation) {
    case 'portrait':
      return 'local_automation.orientation_portrait';
    case 'landscape_left':
      return 'local_automation.orientation_landscape_left';
    case 'landscape_right':
      return 'local_automation.orientation_landscape_right';
    case 'portrait_upside_down':
      return 'local_automation.orientation_portrait_upside_down';
    default:
      return 'local_automation.orientation_unknown';
  }
}

export function LocalAutomationRuleInspector({
  rule,
  status,
  t,
}: LocalAutomationRuleInspectorProps) {
  const [open, setOpen] = useState(false);

  const hits = status?.lastRecognizedTexts ?? [];
  const totalHits = typeof status?.lastScanTotalHits === 'number'
    ? status.lastScanTotalHits
    : hits.length;
  const matchedCount = hits.filter((h) => h.matched).length;
  const truncated = totalHits > hits.length;
  const sourceLabel = status?.lastSource === 'ui_text'
    ? t('local_automation.inspector_source_ui_text')
    : status?.lastSource === 'ocr'
      ? t('local_automation.inspector_source_ocr')
      : '--';
  const scanTime = status?.lastScanAtMs
    ? new Date(status.lastScanAtMs).toLocaleTimeString()
    : '--';
  const fgLabel = status?.foregroundApp?.name && status?.foregroundApp?.bundleId
    ? `${status.foregroundApp.name} (${status.foregroundApp.bundleId})`
    : status?.foregroundApp?.name || status?.foregroundApp?.bundleId || null;
  const filterStatus = status?.appFilterStatus ?? null;

  return (
    <div class={`la-inspector ${open ? 'is-open' : ''}`}>
      <button
        type="button"
        class="la-inspector-toggle"
        data-testid={`la-inspector-toggle-${rule.id}`}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span class="la-inspector-toggle-left">
          <ChevronIcon size={13} class="la-inspector-chevron" />
          <ScanTextIcon size={13} />
          <span>
            {open
              ? t('local_automation.inspector_hide')
              : t('local_automation.inspector_show')}
          </span>
        </span>
        <span class="la-inspector-toggle-right">
          {totalHits > 0 && (
            <span class={`la-inspector-count-badge ${matchedCount > 0 ? 'is-matched' : ''}`}>
              {totalHits}
            </span>
          )}
        </span>
      </button>

      {open && (
        <div
          class="la-inspector-body"
          data-testid={`la-inspector-body-${rule.id}`}
        >
          <div class="la-inspector-meta">
            <span class="la-inspector-meta-chip la-tabular">
              {t('local_automation.inspector_last_scan', { time: scanTime })}
            </span>
            <span class="la-inspector-meta-chip is-source">
              {t('local_automation.inspector_source', { source: sourceLabel })}
            </span>
            <span class="la-inspector-meta-chip">
              {t('local_automation.inspector_orientation', {
                orientation: t(orientationLabelKey(status?.lastOrientation)),
              })}
            </span>
            <span class="la-inspector-meta-chip la-tabular">
              {t('local_automation.inspector_hit_count', { count: totalHits })}
            </span>
            {fgLabel && (
              <span class="la-inspector-meta-chip" data-testid={`la-inspector-fg-app-${rule.id}`}>
                {t('local_automation.inspector_foreground_app', { app: fgLabel })}
              </span>
            )}
          </div>

          {filterStatus === LOCAL_AUTOMATION_APP_FILTER_STATUS.foregroundUnavailable && (
            <div class="la-inspector-alert is-warn" data-testid={`la-inspector-app-filter-${rule.id}`}>
              <WarningIcon size={13} />
              <span>{t('local_automation.app_filter_foreground_unavailable')}</span>
            </div>
          )}
          {filterStatus === LOCAL_AUTOMATION_APP_FILTER_STATUS.blocked && (
            <div class="la-inspector-alert is-info" data-testid={`la-inspector-app-filter-${rule.id}`}>
              <span>{t('local_automation.app_filter_skipped_blocked', { app: fgLabel ?? '--' })}</span>
            </div>
          )}
          {filterStatus === LOCAL_AUTOMATION_APP_FILTER_STATUS.notAllowed && (
            <div class="la-inspector-alert is-info" data-testid={`la-inspector-app-filter-${rule.id}`}>
              <span>{t('local_automation.app_filter_skipped_not_allowed', { app: fgLabel ?? '--' })}</span>
            </div>
          )}

          {status?.lastError && (
            <div class="la-inspector-alert is-err" data-testid={`la-inspector-error-${rule.id}`}>
              <WarningIcon size={13} />
              <span>{t('local_automation.rule_last_error', { error: status.lastError })}</span>
            </div>
          )}
          {!status?.lastError && status?.lastActionDetail && (
            <div
              class={`la-inspector-alert ${status.lastActionOk === false ? 'is-err' : 'is-info'}`}
              data-testid={`la-inspector-action-${rule.id}`}
            >
              <span>{t('local_automation.inspector_last_action', { detail: status.lastActionDetail })}</span>
            </div>
          )}

          {truncated && (
            <p class="la-inspector-truncated la-tabular" data-testid={`la-inspector-truncated-${rule.id}`}>
              {t('local_automation.inspector_truncated', { shown: hits.length, total: totalHits })}
            </p>
          )}

          {hits.length === 0 ? (
            <div class="la-inspector-empty">{t('local_automation.inspector_empty')}</div>
          ) : (
            <ul class="la-inspector-list">
              {hits.map((entry, idx) => (
                <li
                  key={`${idx}-${entry.bbox.join(',')}`}
                  class={`la-inspector-item ${entry.matched ? 'is-matched' : ''}`}
                  data-matched={entry.matched ? 'true' : 'false'}
                >
                  <span class="la-inspector-text">{entry.text}</span>
                  <code class="la-inspector-bbox">{formatBbox(entry.bbox)}</code>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
