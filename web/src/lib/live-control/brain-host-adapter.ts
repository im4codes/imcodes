/**
 * Standalone Live Control <-> Brain host adapter extracted from `App()`.
 *
 * Separates two distinct identities that previously collided on primary owned
 * servers:
 * 1. Logical whitelist identity (`BrainTargetScope`): normalized user ID
 *    (`auth.userId` for primary, companion user ID for companion, relay user ID
 *    for external relay) + `shareTargetKey` so cross-account/cross-share events
 *    never collide on identical session names.
 * 2. WS routing snapshot (`BrainWsRoutingSnapshot`): preserves raw nullable
 *    `accountUserId` override (`null` for primary owned servers and external
 *    relays because `buildAggregateWsAccountScope` already encodes `auth.userId`
 *    separately), exact `externalRelayOrigin`, and `shareTarget` so both
 *    `sendMessage` and `stopSession` always target the original bound socket.
 */
import type { LiveControlVoiceSummaryPayload } from '@shared/live-control-voice-summary.js';
import {
  TIMELINE_CURSOR_DIRECTIONS,
  TIMELINE_MESSAGES,
  TIMELINE_PROTOCOL_REVISION,
  type TimelineCursor,
} from '@shared/timeline-protocol.js';
import type { ServerMessage, TimelineEvent } from '../../ws-client.js';
import {
  resolveBrainStopStrategy,
  type BrainEventScope,
  type BrainHostAdapter,
  type BrainSessionDescriptor,
  type BrainTargetScope,
  type BrainWsRoutingSnapshot,
} from './brain-bridge.js';

export interface LiveControlBoundWsClient {
  readonly connected: boolean;
  sendSessionMessage: (sessionName: string, text: string) => boolean;
  subSessionStop: (sessionName: string) => void;
  sendSessionCommandUrgent: (cmd: 'cancel', payload: { sessionName: string }) => void;
  sendInput: (sessionName: string, data: string) => void;
  sendVoiceSummary?: (sessionName: string, payload: LiveControlVoiceSummaryPayload) => boolean;
  sendLiveControlVoiceSummary?: (sessionName: string, payload: LiveControlVoiceSummaryPayload) => boolean;
  requestTimelinePage?: (sessionName: string, beforeTs?: number, limit?: number) => Promise<TimelineEvent[]>;
  sendTimelinePageRequest?: (sessionName: string, cursor: TimelineCursor, limit?: number, budgetBytes?: number) => string;
  supportsTimelineProtocolRevision?: (minRevision?: typeof TIMELINE_PROTOCOL_REVISION) => boolean;
  onMessage?: (handler: (msg: ServerMessage) => void) => () => void;
}

export interface LiveControlBoundTargetSnapshot<TShareTarget = unknown> {
  serverId: string | null;
  externalRelayOrigin: string | null;
  /** Raw WS pool account override: `null` for primary owned servers and external relays. */
  accountUserId: string | null;
  shareTarget?: TShareTarget | null;
}

export interface LiveControlBrainHostDeps<TShareTarget = unknown> {
  getAccountScope: () => string;
  getAuthUserId: () => string | null;
  getActiveBoundTarget: () => LiveControlBoundTargetSnapshot<TShareTarget>;
  getSelectedServerId: () => string | null;
  getExternalRelayUserId?: (origin: string) => string | null;
  getShareTargetKey?: (shareTarget: TShareTarget) => string | null;
  isReadOnlyShareTarget?: (shareTarget: TShareTarget | null | undefined) => boolean;
  canWriteVoiceSummaryTarget?: (shareTarget: TShareTarget | null | undefined) => boolean;
  getSessions: () => BrainSessionDescriptor[];
  getActiveSessionName: () => string | null;
  getBoundWs: (
    serverId?: string | null,
    opts?: {
      externalRelayOrigin?: string | null;
      accountUserId?: string | null;
      shareTarget?: TShareTarget | null;
      isShare?: boolean;
    },
  ) => LiveControlBoundWsClient | null;
}

export interface ResolveBrainScopeInput<TShareTarget = unknown> {
  accountScope: string;
  serverId: string;
  externalRelayOrigin?: string | null;
  rawAccountUserId?: string | null;
  authUserId?: string | null;
  externalRelayUserId?: string | null;
  shareTarget?: TShareTarget | null;
  getShareTargetKey?: (shareTarget: TShareTarget) => string | null;
}

function resolveShareTargetToken<TShareTarget>(
  externalRelayOrigin: string | null,
  shareTarget: TShareTarget | null | undefined,
  getShareTargetKey?: (shareTarget: TShareTarget) => string | null,
): string {
  if (externalRelayOrigin || !shareTarget) return 'owned';
  if (getShareTargetKey) {
    const key = getShareTargetKey(shareTarget)?.trim();
    return key ? `share:${key}` : 'owned';
  }
  return 'share';
}

/** Build both the logical whitelist scope and raw WS routing snapshot for dispatch/stop. */
export function resolveLiveControlBrainTargetScope<TShareTarget = unknown>(
  input: ResolveBrainScopeInput<TShareTarget>,
): BrainTargetScope {
  const relayOrigin = input.externalRelayOrigin ?? null;
  const rawAccountUserId = relayOrigin ? null : (input.rawAccountUserId ?? null);
  const logicalAccountUserId = relayOrigin
    ? (input.externalRelayUserId ?? null)
    : (rawAccountUserId ?? input.authUserId ?? null);
  const shareTarget = relayOrigin ? null : (input.shareTarget ?? null);
  const shareToken = resolveShareTargetToken(relayOrigin, shareTarget, input.getShareTargetKey);
  const routing: BrainWsRoutingSnapshot = {
    serverId: input.serverId,
    externalRelayOrigin: relayOrigin,
    accountUserId: rawAccountUserId,
    shareTarget,
    isShare: Boolean(shareTarget),
  };
  return {
    accountScope: input.accountScope,
    serverId: input.serverId,
    externalRelayOrigin: relayOrigin,
    accountUserId: logicalAccountUserId,
    shareTargetKey: shareToken,
    routing,
  };
}

/** Build the logical whitelist event scope directly from the immutable source socket context. */
export function buildLiveControlBrainEventScope<TShareTarget = unknown>(
  input: ResolveBrainScopeInput<TShareTarget>,
): BrainEventScope {
  const resolved = resolveLiveControlBrainTargetScope(input);
  return {
    accountScope: resolved.accountScope,
    serverId: resolved.serverId,
    externalRelayOrigin: resolved.externalRelayOrigin,
    accountUserId: resolved.accountUserId,
    shareTargetKey: resolved.shareTargetKey,
  };
}

export function createLiveControlBrainHostAdapter<TShareTarget = unknown>(
  deps: LiveControlBrainHostDeps<TShareTarget>,
): BrainHostAdapter {
  const lookupWsByScope = (scope?: BrainTargetScope): LiveControlBoundWsClient | null => {
    if (!scope) return deps.getBoundWs();
    if (scope.routing) {
      return deps.getBoundWs(scope.routing.serverId, {
        externalRelayOrigin: scope.routing.externalRelayOrigin,
        accountUserId: scope.routing.accountUserId,
        shareTarget: scope.routing.isShare
          ? ((scope.routing.shareTarget as TShareTarget | null | undefined) ?? null)
          : null,
        isShare: Boolean(scope.routing.isShare),
      });
    }
    return deps.getBoundWs(scope.serverId, {
      externalRelayOrigin: scope.externalRelayOrigin,
      accountUserId: scope.accountUserId,
      isShare: false,
      shareTarget: null,
    });
  };

  return {
    getCurrentScope: () => {
      const live = deps.getActiveBoundTarget();
      if (!live.serverId) return null;
      const relayOrigin = live.externalRelayOrigin ?? null;
      return resolveLiveControlBrainTargetScope({
        accountScope: deps.getAccountScope(),
        serverId: live.serverId,
        externalRelayOrigin: relayOrigin,
        rawAccountUserId: live.accountUserId ?? null,
        authUserId: deps.getAuthUserId(),
        externalRelayUserId: relayOrigin ? (deps.getExternalRelayUserId?.(relayOrigin) ?? null) : null,
        shareTarget: live.shareTarget ?? null,
        getShareTargetKey: deps.getShareTargetKey,
      });
    },
    getSessions: () => deps.getSessions(),
    getActiveSessionName: () => deps.getActiveSessionName(),
    getCurrentServerId: () => deps.getActiveBoundTarget().serverId ?? deps.getSelectedServerId(),
    sendMessage: (sessionName, text, scope) => {
      const ws = lookupWsByScope(scope);
      return Boolean(ws?.sendSessionMessage(sessionName, text));
    },
    stopSession: (sessionName, isSub, scope, target) => {
      const ws = lookupWsByScope(scope);
      if (!ws || !ws.connected) return { ok: false, error: 'bound_ws_unavailable' };
      if (isSub) ws.subSessionStop(sessionName);
      const strategy = resolveBrainStopStrategy(target);
      if (strategy.kind === 'transport') {
        ws.sendSessionCommandUrgent('cancel', { sessionName });
      } else {
        ws.sendInput(sessionName, strategy.interruptKey);
      }
      return { ok: true };
    },
    isReadOnlyShare: (scope) => {
      if (scope) {
        // Explicit owned scope must NEVER inherit a currently viewed read-only tab's role.
        if (scope.routing?.isShare === false || scope.shareTargetKey === 'owned') return false;
        const shareTarget = (scope.routing?.shareTarget ?? null) as TShareTarget | null;
        if (!shareTarget) return false;
        return Boolean(deps.isReadOnlyShareTarget?.(shareTarget));
      }
      const activeShare = deps.getActiveBoundTarget().shareTarget ?? null;
      if (!activeShare) return false;
      return Boolean(deps.isReadOnlyShareTarget?.(activeShare));
    },
    canWriteVoiceSummary: (scope) => {
      if (scope) {
        if (scope.routing?.isShare === false || scope.shareTargetKey === 'owned') return true;
        const shareTarget = (scope.routing?.shareTarget ?? null) as TShareTarget | null;
        if (!shareTarget) return true;
        if (deps.canWriteVoiceSummaryTarget) {
          return Boolean(deps.canWriteVoiceSummaryTarget(shareTarget));
        }
        return !deps.isReadOnlyShareTarget?.(shareTarget);
      }
      const activeShare = deps.getActiveBoundTarget().shareTarget ?? null;
      if (!activeShare) return true;
      if (deps.canWriteVoiceSummaryTarget) {
        return Boolean(deps.canWriteVoiceSummaryTarget(activeShare));
      }
      return !deps.isReadOnlyShareTarget?.(activeShare);
    },
    sendVoiceSummary: (sessionName, payload, scope) => {
      const ws = lookupWsByScope(scope);
      if (!ws?.connected) return false;
      if (typeof ws.sendVoiceSummary === 'function') {
        return Boolean(ws.sendVoiceSummary(sessionName, payload));
      }
      if (typeof ws.sendLiveControlVoiceSummary === 'function') {
        return Boolean(ws.sendLiveControlVoiceSummary(sessionName, payload));
      }
      return false;
    },
    fetchOlderTimelineEvents: async (sessionName, opts, scope) => {
      const ws = lookupWsByScope(scope);
      if (!ws?.connected) return [];
      if (typeof ws.requestTimelinePage === 'function') {
        return ws.requestTimelinePage(sessionName, opts?.beforeTs, opts?.limit);
      }
      if (
        typeof ws.sendTimelinePageRequest !== 'function'
        || typeof ws.onMessage !== 'function'
      ) {
        return [];
      }
      if (
        typeof ws.supportsTimelineProtocolRevision === 'function'
        && !ws.supportsTimelineProtocolRevision(TIMELINE_PROTOCOL_REVISION)
      ) {
        return [];
      }
      const cursor: TimelineCursor = {
        epoch: 0,
        direction: TIMELINE_CURSOR_DIRECTIONS.OLDER,
        ...(typeof opts?.beforeTs === 'number' && Number.isFinite(opts.beforeTs)
          ? { beforeTs: opts.beforeTs }
          : {}),
      };
      const limit = Math.max(1, Math.min(80, opts?.limit ?? 24));
      return new Promise<TimelineEvent[]>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let off: (() => void) | null = null;
        const finish = (events: TimelineEvent[]) => {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimeout(timer);
          off?.();
          resolve(events);
        };
        let requestId = '';
        off = ws.onMessage!((msg) => {
          if (!msg || typeof msg !== 'object') return;
          const rec = msg as unknown as Record<string, unknown>;
          if (rec.type !== TIMELINE_MESSAGES.PAGE) return;
          if (requestId && rec.requestId !== requestId) return;
          if (typeof rec.sessionName === 'string' && rec.sessionName !== sessionName) return;
          const events = Array.isArray(rec.events) ? (rec.events as TimelineEvent[]) : [];
          finish(events);
        });
        timer = setTimeout(() => finish([]), 4_000);
        try {
          requestId = ws.sendTimelinePageRequest!(sessionName, cursor, limit, 256 * 1024);
        } catch {
          finish([]);
        }
      });
    },
  };
}
