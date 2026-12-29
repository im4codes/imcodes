import { useEffect, useRef } from 'preact/hooks';
import { doesTimelineEventMatchSessionInstance } from '../session-state-updates.js';
import type { TimelineEvent } from '../ws-client.js';
import { seedSessionUsageFromEvents } from './session-usage-store.js';

function computeUsageSeedSignature(
  cacheKey: string | null | undefined,
  instanceKey: string,
  matchingUsage: readonly TimelineEvent[],
): string {
  if (matchingUsage.length === 0) return `${cacheKey ?? ''}\0${instanceKey}\0empty`;
  let tokenSig = '';
  let ctxSig = '';
  let modelSig = '';
  let codexSig = '';
  for (let i = matchingUsage.length - 1; i >= 0; i -= 1) {
    const ev = matchingUsage[i]!;
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    const stamp = `${ev.eventId}:${ev.ts ?? 0}:${ev.seq ?? 0}`;
    if (!tokenSig && typeof p.inputTokens === 'number') {
      tokenSig = `${stamp}:${p.inputTokens}:${typeof p.cacheTokens === 'number' ? p.cacheTokens : 0}`;
    }
    if (!ctxSig && typeof p.contextWindow === 'number' && p.contextWindow > 0) {
      ctxSig = `${stamp}:${p.contextWindow}:${String(p.contextWindowSource ?? '')}`;
    }
    if (!modelSig && typeof p.model === 'string' && p.model.length > 0) {
      modelSig = `${stamp}:${p.model}`;
    }
    if (!codexSig && p.codexStatus && typeof p.codexStatus === 'object' && 'capturedAt' in p.codexStatus) {
      codexSig = `${stamp}:${String((p.codexStatus as { capturedAt?: unknown }).capturedAt ?? '')}`;
    }
    if (tokenSig && ctxSig && modelSig && codexSig) break;
  }
  return `${cacheKey ?? ''}\0${instanceKey}\0t=${tokenSig}\0c=${ctxSig}\0m=${modelSig}\0s=${codexSig}\0n=${matchingUsage.length}`;
}

/**
 * Seed `session-usage-store` from timeline history/backfill snapshots while
 * preventing cross-server/cross-relay leaks when `cacheKey` transitions.
 * Extracted from `useTimeline.ts` to keep the host hook thin.
 */
export function useSeedSessionUsageFromTimeline(params: {
  sessionId: string | null;
  serverId: string | null | undefined;
  externalRelayOrigin: string | null | undefined;
  cacheKey: string | null | undefined;
  events: TimelineEvent[];
  blockedStaleEventsRef: { current: TimelineEvent[] | null };
  sessionInstanceId: string | null | undefined;
  runtimeEpoch: string | number | null | undefined;
}): void {
  const {
    sessionId,
    serverId,
    externalRelayOrigin,
    cacheKey,
    events,
    blockedStaleEventsRef,
    sessionInstanceId,
    runtimeEpoch,
  } = params;
  const lastSigRef = useRef<string | null>(null);

  useEffect(() => {
    if (!sessionId) return;
    // Refuse to seed an old server/relay's non-empty event array into the newly
    // selected cacheKey during the render where `useLayoutEffect` has queued `setEvents(...)`.
    if (blockedStaleEventsRef.current !== null && events === blockedStaleEventsRef.current && events.length > 0) {
      return;
    }
    blockedStaleEventsRef.current = null;
    const instanceIdentity = {
      sessionInstanceId: sessionInstanceId ?? null,
      runtimeEpoch: runtimeEpoch ?? null,
    };
    const instanceKey = `${instanceIdentity.sessionInstanceId ?? ''}\0${instanceIdentity.runtimeEpoch ?? ''}`;
    const matchingTarget = {
      sessionInstanceId: instanceIdentity.sessionInstanceId ?? undefined,
      runtimeEpoch: instanceIdentity.runtimeEpoch != null ? String(instanceIdentity.runtimeEpoch) : undefined,
    };
    const matchingUsage = events.filter(
      (ev) => ev.type === 'usage.update' && doesTimelineEventMatchSessionInstance(ev, matchingTarget),
    );
    const sig = computeUsageSeedSignature(cacheKey, instanceKey, matchingUsage);
    if (lastSigRef.current === sig) return;
    lastSigRef.current = sig;
    seedSessionUsageFromEvents(
      {
        sessionName: sessionId,
        serverId: serverId ?? null,
        externalRelayOrigin: externalRelayOrigin ?? null,
      },
      matchingUsage,
      instanceIdentity,
    );
  }, [blockedStaleEventsRef, cacheKey, events, externalRelayOrigin, runtimeEpoch, serverId, sessionId, sessionInstanceId]);
}
