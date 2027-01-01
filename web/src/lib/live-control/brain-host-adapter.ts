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
import type { TimelineEvent } from '../../ws-client.js';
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
      const shareTarget = (scope?.routing?.shareTarget ?? deps.getActiveBoundTarget().shareTarget ?? null) as TShareTarget | null;
      if (!shareTarget) return false;
      return Boolean(deps.isReadOnlyShareTarget?.(shareTarget));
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
      if (!ws?.connected || typeof ws.requestTimelinePage !== 'function') return [];
      return ws.requestTimelinePage(sessionName, opts?.beforeTs, opts?.limit);
    },
  };
}
