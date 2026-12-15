import { useTranslation } from 'react-i18next';
import {
  AGENT_INSTALL_STAGE,
  AGENT_INSTALL_STATUS,
  type AgentInstallStage,
} from '@shared/agent-availability.js';
import type { SessionAgentType } from '@shared/agent-types.js';
import type { AgentInstallState } from '../hooks/useAgentAvailability.js';

type TranslateFn = (key: string, params?: Record<string, unknown>) => string;

export function formatAgentInstallError(t: TranslateFn, state?: AgentInstallState): string {
  if (state?.errorCode === 'unauthorized') return t('session.quickSwitch.installErrors.unauthorized');
  if (state?.errorCode === 'rejected') return t('session.quickSwitch.installErrors.rejected');
  if (state?.errorCode === 'offline') return t('session.quickSwitch.installErrors.offline');
  if (state?.errorCode === 'ack_timeout') return t('session.quickSwitch.installErrors.timeout');
  return state?.error || t('session.quickSwitch.installRetryHint');
}

export function formatAgentInstallStage(t: TranslateFn, stage: AgentInstallStage): string {
  switch (stage) {
    case AGENT_INSTALL_STAGE.STARTING:
      return t('session.quickSwitch.installStage.starting');
    case AGENT_INSTALL_STAGE.RESOLVING:
      return t('session.quickSwitch.installStage.resolving');
    case AGENT_INSTALL_STAGE.DOWNLOADING:
      return t('session.quickSwitch.installStage.downloading');
    case AGENT_INSTALL_STAGE.EXTRACTING:
      return t('session.quickSwitch.installStage.extracting');
    case AGENT_INSTALL_STAGE.INSTALLING:
      return t('session.quickSwitch.installStage.installing');
    case AGENT_INSTALL_STAGE.VERIFYING:
      return t('session.quickSwitch.installStage.verifying');
    case AGENT_INSTALL_STAGE.DONE:
      return t('session.quickSwitch.installStage.verifying');
    case AGENT_INSTALL_STAGE.FAILED:
      return t('session.quickSwitch.installRetry');
  }
}

export interface AgentInstallControlProps {
  agentId: SessionAgentType;
  agentLabel: string;
  installState?: AgentInstallState;
  disabled?: boolean;
  testIdPrefix?: string;
  className?: string;
  onInstall: (agentId: SessionAgentType) => void;
}

/** Shared one-click install / progress / retry control reused across SDK menus and launch dialogs. */
export function AgentInstallControl({
  agentId,
  agentLabel,
  installState,
  disabled = false,
  testIdPrefix = 'agent-install',
  className,
  onInstall,
}: AgentInstallControlProps) {
  const { t } = useTranslation();
  const isInstalling = installState?.status === AGENT_INSTALL_STATUS.RUNNING;
  const isInstallFailed = installState?.status === AGENT_INSTALL_STATUS.FAILED;
  const hasPercent = typeof installState?.percent === 'number';
  const stageLabel = installState ? formatAgentInstallStage(t, installState.stage) : '';
  const progressText = hasPercent ? `${installState.percent}%` : stageLabel;
  const progressTooltip = hasPercent ? `${stageLabel} (${installState.percent}%)` : stageLabel;
  const extraClass = className ? ` ${className}` : '';

  if (isInstalling) {
    return (
      <div
        class={`quick-sdk-install-progress${extraClass}`}
        data-testid={`${testIdPrefix}-progress-${agentId}`}
        role="progressbar"
        aria-label={progressTooltip}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={hasPercent ? installState.percent : undefined}
        title={progressTooltip}
      >
        <span
          class={`quick-sdk-install-progress-bar${hasPercent ? '' : ' is-indeterminate'}`}
          style={hasPercent ? { width: `${installState.percent}%` } : undefined}
        />
        <span class="quick-sdk-install-progress-text">{progressText}</span>
      </div>
    );
  }

  return (
    <button
      type="button"
      class={`quick-sdk-install-btn${isInstallFailed ? ' is-retry' : ''}${extraClass}`}
      data-testid={`${testIdPrefix}-${agentId}`}
      disabled={disabled}
      title={isInstallFailed
        ? formatAgentInstallError(t, installState)
        : t('session.quickSwitch.installHint', { name: agentLabel })}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.stopPropagation();
      }}
      onClick={(e) => {
        e.stopPropagation();
        onInstall(agentId);
      }}
    >
      {isInstallFailed
        ? t('session.quickSwitch.installRetry')
        : t('session.quickSwitch.install')}
    </button>
  );
}
