import { useEffect, useRef, useState } from 'preact/hooks';

let currentLatencyMs: number | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getServerLatencyMs(): number | null {
  return currentLatencyMs;
}

export function setServerLatencyMs(next: number | null): void {
  if (Object.is(currentLatencyMs, next)) return;
  currentLatencyMs = next;
  notifyListeners();
}

export function subscribeServerLatency(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Fine-grained subscription to the current WS RTT latency (ms) so heartbeat
 * latency updates re-render only the tiny indicator leaf instead of App().
 */
export function useServerLatencyMs(enabled = true): number | null {
  const rendered = enabled ? currentLatencyMs : null;
  const renderedRef = useRef<number | null>(rendered);
  renderedRef.current = rendered;
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!enabled) return undefined;
    const sync = () => {
      if (Object.is(renderedRef.current, currentLatencyMs)) return;
      setTick((tick) => tick + 1);
    };
    sync();
    return subscribeServerLatency(sync);
  }, [enabled]);

  return rendered;
}
