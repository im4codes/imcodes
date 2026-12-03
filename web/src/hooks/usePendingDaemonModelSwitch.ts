import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { resolveEffectiveSessionModel } from '@shared/session-model.js';
import {
  applyPendingDaemonModelSwitch,
  doesTimelineEventMatchSessionInstance,
  isDaemonModelSwitchUsagePayload,
  recordPendingDaemonModelSwitch,
  type PendingDaemonModelSwitch,
  type PendingDaemonModelTarget,
  type TimelineEventIdentityLike,
} from '../session-state-updates.js';

type UsageTimelineEventLike = TimelineEventIdentityLike & {
  type: string;
  payload?: Record<string, unknown>;
};

/**
 * Fallback live-event convergence for standalone SessionPane / SubSessionWindow
 * mounts: captures newly appended daemon `/model` confirmation `usage.update`
 * events after mount and clears once authoritative session metadata catches up
 * or the session instance changes.
 */
export function usePendingDaemonModelSwitch<T extends PendingDaemonModelTarget>(
  target: T,
  events: ReadonlyArray<UsageTimelineEventLike>,
): T {
  const sessionKey = target.sessionName ?? target.name ?? '';
  const instanceKey = `${sessionKey}|${target.sessionInstanceId ?? ''}|${target.runtimeEpoch ?? ''}`;
  const effectiveBaseModel = resolveEffectiveSessionModel(target);
  const [pending, setPending] = useState<PendingDaemonModelSwitch | undefined>(undefined);
  const trackedRef = useRef<{ instanceKey: string; seenLen: number }>({
    instanceKey,
    seenLen: events.length,
  });

  useEffect(() => {
    if (trackedRef.current.instanceKey !== instanceKey) {
      trackedRef.current = { instanceKey, seenLen: events.length };
      setPending(undefined);
      return;
    }

    let nextPending = pending;
    if (nextPending && effectiveBaseModel === nextPending.model) {
      nextPending = undefined;
    }

    if (events.length > trackedRef.current.seenLen) {
      for (let i = trackedRef.current.seenLen; i < events.length; i += 1) {
        const event = events[i];
        if (event?.type !== 'usage.update' || !event.payload) continue;
        const payload = event.payload as {
          inputTokens?: number;
          cacheTokens?: number;
          outputTokens?: number;
          model?: string;
        };
        if (!isDaemonModelSwitchUsagePayload(payload)) continue;
        if (!doesTimelineEventMatchSessionInstance(event, target)) continue;
        const prevMap = nextPending ? new Map([[sessionKey, nextPending]]) : new Map<string, PendingDaemonModelSwitch>();
        const updatedMap = recordPendingDaemonModelSwitch(prevMap, sessionKey, payload.model!, target, event);
        nextPending = updatedMap.get(sessionKey);
      }
    }
    trackedRef.current.seenLen = events.length;

    if (
      nextPending?.model !== pending?.model
      || nextPending?.sessionInstanceId !== pending?.sessionInstanceId
      || nextPending?.runtimeEpoch !== pending?.runtimeEpoch
    ) {
      setPending(nextPending);
    }
  }, [effectiveBaseModel, events, instanceKey, pending, sessionKey, target]);

  return useMemo(() => applyPendingDaemonModelSwitch(target, pending), [pending, target]);
}
