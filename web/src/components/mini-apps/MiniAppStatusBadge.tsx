import { useTranslation } from 'react-i18next';
import type { MiniAppState } from '@shared/mini-apps.js';

export type MiniAppDisplayState = MiniAppState | 'unknown' | 'offline' | 'unsupported' | 'error';

export interface MiniAppStatusBadgeProps {
  state: MiniAppDisplayState;
  compact?: boolean;
}

export function getMiniAppStateClass(state: MiniAppDisplayState): string {
  switch (state) {
    case 'healthy': return 'is-healthy';
    case 'starting': return 'is-starting';
    case 'stopped': return 'is-stopped';
    case 'unhealthy': return 'is-unhealthy';
    case 'crash_loop_backoff': return 'is-crash-loop';
    case 'offline': return 'is-offline';
    case 'unsupported': return 'is-unsupported';
    case 'error': return 'is-error';
    case 'unknown':
    default:
      return 'is-unknown';
  }
}

export function MiniAppStatusDot({ state }: { state: MiniAppDisplayState }) {
  const cls = getMiniAppStateClass(state);
  return <span class={`ma-status-dot ${cls}`} aria-hidden="true" data-state={state} />;
}

export function MiniAppStatusBadge({ state, compact = false }: MiniAppStatusBadgeProps) {
  const { t } = useTranslation();
  const cls = getMiniAppStateClass(state);
  const label = (() => {
    switch (state) {
      case 'healthy': return t('miniApps.state.healthy');
      case 'starting': return t('miniApps.state.starting');
      case 'stopped': return t('miniApps.state.stopped');
      case 'unhealthy': return t('miniApps.state.unhealthy');
      case 'crash_loop_backoff': return t('miniApps.state.crashLoop');
      case 'offline': return t('miniApps.state.offline');
      case 'unsupported': return t('miniApps.state.unsupported');
      case 'error': return t('miniApps.state.error');
      case 'unknown':
      default:
        return t('miniApps.state.unknown');
    }
  })();

  return (
    <span
      class={`ma-status-badge ${cls}${compact ? ' is-compact' : ''}`}
      data-testid="ma-status-badge"
      data-state={state}
    >
      <MiniAppStatusDot state={state} />
      <span class="ma-status-badge-label">{label}</span>
    </span>
  );
}
