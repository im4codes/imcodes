import { useServerLatencyMs } from '../server-latency-store.js';

export interface ServerLatencyIndicatorProps {
  connected?: boolean;
  latencyMs?: number | null;
  className?: string;
}

export function ServerLatencyIndicator({ connected, latencyMs, className }: ServerLatencyIndicatorProps) {
  const hasExplicitLatency = latencyMs !== undefined;
  const storeLatencyMs = useServerLatencyMs(!hasExplicitLatency);
  const resolvedLatencyMs = hasExplicitLatency ? latencyMs : storeLatencyMs;
  const latencyColor = !connected
    ? '#ef4444'
    : resolvedLatencyMs == null
      ? '#4ade80'
      : resolvedLatencyMs < 150
        ? '#4ade80'
        : resolvedLatencyMs < 400
          ? '#f59e0b'
          : '#ef4444';
  const latencyTitle = connected
    ? (resolvedLatencyMs != null ? `${resolvedLatencyMs}ms` : 'Connected')
    : 'Disconnected';
  const valClass = className ? `${className}-val` : 'server-latency-val';

  return (
    <span
      class={className}
      style={{ color: latencyColor }}
      title={latencyTitle}
    >
      ●{connected && resolvedLatencyMs != null && <span class={valClass}> {resolvedLatencyMs}ms</span>}
    </span>
  );
}
