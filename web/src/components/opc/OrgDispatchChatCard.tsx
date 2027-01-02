import { useTranslation } from 'react-i18next';
import {
  deriveOrgDispatchDisplayState,
  type OrgDispatchLiveRuntime,
  type OrgDispatchRecord,
} from '@shared/org-dispatches.js';

export interface OrgDispatchChatCardProps {
  dispatch: OrgDispatchRecord;
  departmentName?: string | null;
  liveRuntime?: OrgDispatchLiveRuntime;
  /** Compact strip mode strips raw markdown noise and clamps summary to 3 lines. */
  compact?: boolean;
  onJumpToDepartment?: (dispatch: OrgDispatchRecord) => void;
  onDismiss?: (dispatch: OrgDispatchRecord) => void;
}

/**
 * Strip common inline/block markdown markers so compact dispatch previews
 * read cleanly instead of displaying raw `**`, `#`, or backtick noise.
 */
export function stripDispatchPreviewMarkdown(raw: string): string {
  return raw
    .replace(/\r\n?/gu, '\n')
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/^#{1,6}\s+/gmu, '')
    .replace(/^\s*[-*+]\s+/gmu, '')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .replace(/\*([^*\n]+)\*/gu, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Clean human-facing dispatch status card for CEO Office chat timelines.
 * Never displays raw internal dispatch IDs or session keys.
 */
export function OrgDispatchChatCard({
  dispatch,
  departmentName,
  liveRuntime,
  compact = false,
  onJumpToDepartment,
  onDismiss,
}: OrgDispatchChatCardProps) {
  const { t } = useTranslation();
  const display = deriveOrgDispatchDisplayState(dispatch, liveRuntime);
  const resolvedDept = (departmentName || dispatch.targetUnitName || t('opcHub.unknownDepartment')).trim();
  const canJump = Boolean(onJumpToDepartment && dispatch.targetServerId && dispatch.targetSessionKey);
  const rawBody = dispatch.resultSummary || dispatch.summary || '';
  const displayBody = compact && rawBody ? stripDispatchPreviewMarkdown(rawBody) : rawBody;

  return (
    <div
      class={`opc-dispatch-card is-${display.badge}${compact ? ' is-compact' : ''}`}
      data-testid="org-dispatch-chat-card"
      data-badge={display.badge}
    >
      <div class="opc-dispatch-card-head">
        <div class="opc-dispatch-card-head-left">
          <span class="opc-dispatch-dept-badge">{resolvedDept}</span>
          <span class={`opc-dispatch-status-badge is-${display.badge}`}>
            {t(`opcHub.dispatchStatus.${display.badge}`)}
          </span>
        </div>
        {onDismiss && (
          <button
            type="button"
            class="opc-dispatch-icon-btn"
            data-testid="org-dispatch-card-dismiss"
            aria-label={t('opcHub.dispatchStrip.dismiss')}
            title={t('opcHub.dispatchStrip.dismiss')}
            onClick={() => onDismiss(dispatch)}
          >
            <span aria-hidden="true">×</span>
          </button>
        )}
      </div>
      <div class="opc-dispatch-card-title">{dispatch.title}</div>
      {displayBody && (
        <div class={`opc-dispatch-card-body${compact ? ' is-clamped' : ''}`}>
          {displayBody}
        </div>
      )}
      {canJump && (
        <div class="opc-dispatch-card-foot">
          <button
            type="button"
            class="opc-btn opc-btn-ghost opc-btn-xs"
            data-testid="org-dispatch-jump-btn"
            onClick={() => onJumpToDepartment?.(dispatch)}
          >
            {t('opcHub.actions.openDepartmentChat')}
          </button>
        </div>
      )}
    </div>
  );
}
