import { useState } from 'preact/hooks';
import type {
  LocalAutomationPhoneKeywordRule,
  LocalAutomationRuleStatus,
} from '@shared/local-automation.js';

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
  const truncated = totalHits > hits.length;
  const sourceLabel = status?.lastSource === 'ui_text'
    ? t('local_automation.inspector_source_ui_text')
    : status?.lastSource === 'ocr'
      ? t('local_automation.inspector_source_ocr')
      : '--';
  const scanTime = status?.lastScanAtMs
    ? new Date(status.lastScanAtMs).toLocaleTimeString()
    : '--';

  return (
    <div class="la-inspector">
      <button
        type="button"
        class="settings-btn-secondary la-chip-btn la-inspector-toggle"
        data-testid={`la-inspector-toggle-${rule.id}`}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        {open
          ? t('local_automation.inspector_hide')
          : t('local_automation.inspector_show')}
      </button>

      {open && (
        <div
          class="la-inspector-body"
          data-testid={`la-inspector-body-${rule.id}`}
        >
          <div class="la-inspector-meta">
            <span class="la-pill">
              {t('local_automation.inspector_last_scan', { time: scanTime })}
            </span>
            <span class="la-pill">
              {t('local_automation.inspector_source', { source: sourceLabel })}
            </span>
            <span class="la-pill">
              {t('local_automation.inspector_orientation', {
                orientation: t(orientationLabelKey(status?.lastOrientation)),
              })}
            </span>
            <span class="la-pill">
              {t('local_automation.inspector_hit_count', { count: totalHits })}
            </span>
          </div>

          {status?.lastError && (
            <p class="la-error-text" data-testid={`la-inspector-error-${rule.id}`}>
              {t('local_automation.rule_last_error', { error: status.lastError })}
            </p>
          )}
          {!status?.lastError && status?.lastActionDetail && (
            <p
              class={status.lastActionOk === false ? 'la-error-text' : 'la-muted'}
              data-testid={`la-inspector-action-${rule.id}`}
            >
              {t('local_automation.inspector_last_action', { detail: status.lastActionDetail })}
            </p>
          )}

          {truncated && (
            <p class="la-muted" data-testid={`la-inspector-truncated-${rule.id}`}>
              {t('local_automation.inspector_truncated', { shown: hits.length, total: totalHits })}
            </p>
          )}

          {hits.length === 0 ? (
            <p class="la-muted">{t('local_automation.inspector_empty')}</p>
          ) : (
            <ul class="la-inspector-list">
              {hits.map((entry, idx) => (
                <li
                  key={`${idx}-${entry.bbox.join(',')}`}
                  class={`la-inspector-item ${entry.matched ? 'is-matched' : ''}`}
                  data-matched={entry.matched ? 'true' : 'false'}
                >
                  <span class="la-inspector-text">{entry.text}</span>
                  <span class="la-inspector-bbox">{formatBbox(entry.bbox)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
