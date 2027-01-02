import { useTranslation } from 'react-i18next';
import type { MiniAppState } from '@shared/mini-apps.js';

export interface MiniAppStatusBadgeProps {
  state: MiniAppState;
  compact?: boolean;
}

export function getMiniAppStateClass(state: MiniAppState): string {
  switch (state) {
    case 'healthy': return 'is-healthy';
    case 'starting': return 'is-starting';
    case 'stopped': return 'is-stopped';
    case 'unhealthy': return 'is-unhealthy';
    case 'crash_loop_backoff': return 'is-crash-loop';
    default: return 'is-stopped';
  }
}

export function MiniAppStatusDot({ state }: { state: MiniAppState }) {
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
      default: return t('miniApps.state.stopped');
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
