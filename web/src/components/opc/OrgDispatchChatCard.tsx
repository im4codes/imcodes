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
  onJumpToDepartment?: (dispatch: OrgDispatchRecord) => void;
}

/**
 * Clean human-facing dispatch status card for CEO Office chat timelines.
 * Never displays raw internal dispatch IDs or session keys.
 */
export function OrgDispatchChatCard({
  dispatch,
  departmentName,
  liveRuntime,
  onJumpToDepartment,
}: OrgDispatchChatCardProps) {
  const { t } = useTranslation();
  const display = deriveOrgDispatchDisplayState(dispatch, liveRuntime);
  const resolvedDept = (departmentName || dispatch.targetUnitName || t('opcHub.unknownDepartment')).trim();
  const canJump = Boolean(onJumpToDepartment && dispatch.targetServerId && dispatch.targetSessionKey);

  return (
    <div
      class={`opc-dispatch-card is-${display.badge}`}
      data-testid="org-dispatch-chat-card"
      data-badge={display.badge}
    >
      <div class="opc-dispatch-card-head">
        <span class="opc-dispatch-dept-badge">{resolvedDept}</span>
        <span class={`opc-dispatch-status-badge is-${display.badge}`}>
          {t(`opcHub.dispatchStatus.${display.badge}`)}
        </span>
      </div>
      <div class="opc-dispatch-card-title">{dispatch.title}</div>
      {(dispatch.resultSummary || dispatch.summary) && (
        <div class="opc-dispatch-card-body">
          {dispatch.resultSummary || dispatch.summary}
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
