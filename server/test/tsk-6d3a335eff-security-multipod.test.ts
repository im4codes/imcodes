import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { ClusterPubSubBus } from '../src/enterprise-contract.js';
import type { Env } from '../src/env.js';
import type { EffectiveCoverage, ShareTarget } from '../../shared/tab-sharing.js';
import { TRANSPORT_MSG } from '../../shared/transport-events.js';
import { TIMELINE_MESSAGES } from '../../shared/timeline-protocol.js';
import {
  REMOTE_DESKTOP_PRIVACY_MSG,
  REMOTE_DESKTOP_PRIVACY_PHASE,
  REMOTE_DESKTOP_PRESENTATION_SOURCE,
} from '../../shared/remote-desktop-access.js';
import { REMOTE_DESKTOP_TERMINAL_REASON } from '../../shared/remote-desktop.js';
import {
  evaluateShareCommand,
  type ShareScopedSocketState,
} from '../src/ws/share-policy.js';
import {
  BOT_INBOUND_ROUTE_CLUSTER_CHANNEL,
  REMOTE_DESKTOP_CONTROL_CLUSTER_ACK_CHANNEL,
  REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL,
  WsBridge,
} from '../src/ws/bridge.js';
import {
  PrivacyBarrierError,
  endSignedShellPrivacy,
  setRemoteDesktopManagementPrivacyDispatcher,
} from '../src/services/remote-desktop-management-privacy.js';
import { routeInbound } from '../src/routes/outbound.js';

function makeShareState(
  target: ShareTarget,
  effectiveRole: EffectiveCoverage['effectiveRole'] = 'participant',
): ShareScopedSocketState {
  const now = 1_800_000_000_000;
  return {
    userId: 'shared-user-1',
    target,
    connectedAt: now,
    ticketId: 'ticket-1',
    snapshot: {
      target,
      effectiveRole,
      historyCutoffAt: 0,
      nextCoverageRecheckAt: null,
      coveringShareIds: ['share-1'],
      primaryShareId: 'share-1',
      authorizedAt: now,
    },
  };
}

function makeFakeBus(options: { withPublishToPod?: boolean } = {}) {
  const handlers = new Map<string, Set<(payload: string) => void>>();
  const published: Array<{ channel: string; payload: string; podId?: string }> = [];

  const emit = (channel: string, payload: string) => {
    for (const h of handlers.get(channel) ?? []) {
      h(payload);
    }
  };

  const bus: ClusterPubSubBus = {
    publish: vi.fn(async (channel, payload) => {
      published.push({ channel, payload });
    }),
    ...(options.withPublishToPod
      ? {
          publishToPod: vi.fn(async (podId, channel, payload) => {
            published.push({ channel, payload, podId });
          }),
        }
      : {}),
    subscribe: vi.fn(async (channel, handler) => {
      let set = handlers.get(channel);
      if (!set) {
        set = new Set();
        handlers.set(channel, set);
      }
      set.add(handler);
      return () => {
        set!.delete(handler);
      };
    }),
  };

  return { bus, published, emit };
}

function getBridgeInstancesMap(): Map<string, unknown> {
  return (WsBridge as unknown as { instances: Map<string, unknown> }).instances;
}

describe('tsk_6d3a335eff security, sticky routing, multi-pod & guest WS fixes', () => {
  beforeEach(() => {
    getBridgeInstancesMap().clear();
    setRemoteDesktopManagementPrivacyDispatcher(null);
  });

  afterEach(async () => {
    await WsBridge.stopRemoteDesktopControlCluster();
    setRemoteDesktopManagementPrivacyDispatcher(null);
    getBridgeInstancesMap().clear();
    vi.restoreAllMocks();
  });

  describe('P0-01 & P1-01: Tab Share session alias conflict rejection', () => {
    const mainTarget: ShareTarget = {
      kind: 'main',
      serverId: 'srv-share-1',
      sessionName: 'deck_allowed_brain',
    };
    const state = makeShareState(mainTarget, 'participant');
    const now = 1_800_000_000_000;

    it('rejects conflicting sessionName/sessionId/session/parentSession across approval, subscribe, send, and timeline commands', () => {
      const cases: Array<Record<string, unknown>> = [
        { type: TRANSPORT_MSG.APPROVAL_RESPONSE, sessionName: 'deck_allowed_brain', sessionId: 'deck_victim_brain', requestId: 'req-1', approved: true },
        { type: 'terminal.subscribe', sessionName: 'deck_allowed_brain', session: 'deck_victim_brain', raw: true },
        { type: 'terminal.subscribe', session: 'deck_allowed_brain', sessionId: 'deck_victim_brain', raw: true },
        { type: 'terminal.unsubscribe', sessionName: 'deck_allowed_brain', session: 'deck_victim_brain' },
        { type: TRANSPORT_MSG.CHAT_SUBSCRIBE, sessionName: 'deck_allowed_brain', sessionId: 'deck_victim_brain' },
        { type: TRANSPORT_MSG.CHAT_UNSUBSCRIBE, sessionName: 'deck_allowed_brain', sessionId: 'deck_victim_brain' },
        { type: 'session.send', sessionName: 'deck_allowed_brain', sessionId: 'deck_victim_brain', text: 'pwn' },
        { type: 'session.send', sessionName: 'deck_allowed_brain', parentSession: 'deck_victim_brain', text: 'pwn' },
        { type: TIMELINE_MESSAGES.SUBSCRIBE, sessionName: 'deck_allowed_brain', sessionId: 'deck_victim_brain' },
        { type: TRANSPORT_MSG.APPROVAL_RESPONSE, sessionName: 'deck_allowed_brain', sessionId: '   ', requestId: 'req-2', approved: true },
        { type: TRANSPORT_MSG.APPROVAL_RESPONSE, sessionName: 'deck_allowed_brain', sessionId: 42, requestId: 'req-3', approved: true },
      ];

      for (const msg of cases) {
        const decision = evaluateShareCommand({
          msg,
          state,
          now,
          runtimeType: 'transport',
          activeDispatchId: null,
        });
        expect(decision.allowed, `expected denial for ${JSON.stringify(msg)}`).toBe(false);
      }
    });

    it('keeps single-field and matching-alias commands working', () => {
      const allowedCases: Array<Record<string, unknown>> = [
        { type: TRANSPORT_MSG.APPROVAL_RESPONSE, sessionId: 'deck_allowed_brain', requestId: 'req-ok-1', approved: true },
        { type: TRANSPORT_MSG.APPROVAL_RESPONSE, sessionName: 'deck_allowed_brain', sessionId: 'deck_allowed_brain', requestId: 'req-ok-2', approved: true },
        { type: 'terminal.subscribe', session: 'deck_allowed_brain', raw: true },
        { type: TRANSPORT_MSG.CHAT_SUBSCRIBE, sessionId: 'deck_allowed_brain' },
        { type: 'session.send', sessionName: 'deck_allowed_brain', text: 'hello' },
        { type: TIMELINE_MESSAGES.SUBSCRIBE, sessionName: 'deck_allowed_brain' },
      ];

      for (const msg of allowedCases) {
        const decision = evaluateShareCommand({
          msg,
          state,
          now,
          runtimeType: 'transport',
          activeDispatchId: null,
        });
        expect(decision.allowed, `expected allow for ${JSON.stringify(msg)}`).toBe(true);
      }
    });
  });

  describe('SRV-P1-1 & SRV-P1-2: Multi-pod privacy, route-cancel & shell launch cluster dispatch', () => {
    it('delivers privacy END/BEGIN commands across pods via cluster pub/sub with no echo loop', async () => {
      const { bus, published, emit } = makeFakeBus({ withPublishToPod: true });
      await WsBridge.startRemoteDesktopControlCluster({ bus, podId: 'pod-non-owner' });

      const message = {
        type: REMOTE_DESKTOP_PRIVACY_MSG.END,
        hostId: 'host-1',
        epochId: 'epoch-1',
        revision: 5,
        freshFrameWorkerGeneration: 2,
      } as const;

      const promise = WsBridge.dispatchRemoteDesktopManagementPrivacyCluster({
        executionServerId: 'srv-on-pod-b',
        daemonGeneration: 9,
        message,
      });

      await vi.waitFor(() => expect(published).toHaveLength(1));
      expect(published[0]!.channel).toBe(REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL);
      const envelope = JSON.parse(published[0]!.payload) as { originPodId: string; requestId: string; kind: string };
      expect(envelope.originPodId).toBe('pod-non-owner');
      expect(envelope.kind).toBe('privacy_command');

      // Self-echo must be ignored.
      emit(REMOTE_DESKTOP_CONTROL_CLUSTER_CHANNEL, published[0]!.payload);

      // Owning pod B acks delivery.
      emit(
        REMOTE_DESKTOP_CONTROL_CLUSTER_ACK_CHANNEL,
        JSON.stringify({ originPodId: 'pod-owner', requestId: envelope.requestId, ok: true }),
      );
      await expect(promise).resolves.toBe(true);
    });

    it('rejects ambiguous shell endpoints across pods and awaits remote dispatch', async () => {
      const { bus, published, emit } = makeFakeBus();
      await WsBridge.startRemoteDesktopControlCluster({ bus, podId: 'pod-a' });

      const localBridge = {
        currentRemoteDesktopShellEndpoint: vi.fn(async () => ({ serverId: 'srv-local', endpointGeneration: 3 })),
        trySendRemoteDesktopShellLaunchContext: vi.fn(async () => false),
      };
      getBridgeInstancesMap().set('srv-local', localBridge);

      const dispatcher = WsBridge.remoteDesktopShellLaunchContextDispatcher();
      const queryPromise = dispatcher.currentControlledEndpoint({ ownerUserId: 'u1', hostId: 'host-1' });
      await vi.waitFor(() => expect(published).toHaveLength(1));
      const queryEnv = JSON.parse(published[0]!.payload) as { requestId: string; kind: string };
      expect(queryEnv.kind).toBe('shell_endpoint_query');
      // Peer pod B reports a DIFFERENT live controlled endpoint -> ambiguous -> null.
      emit(
        REMOTE_DESKTOP_CONTROL_CLUSTER_ACK_CHANNEL,
        JSON.stringify({
          originPodId: 'pod-b',
          requestId: queryEnv.requestId,
          ok: true,
          endpoint: { serverId: 'srv-remote', endpointGeneration: 4 },
        }),
      );
      await expect(queryPromise).resolves.toBeNull();

      // Dispatch for remote endpoint goes through cluster and resolves true on peer ack.
      const dispatchPromise = dispatcher.dispatch({
        ownerUserId: 'u1',
        hostId: 'host-1',
        context: {
          hostId: 'host-1',
          launchId: 'launch-000000000000001',
          issuedAt: 1000,
          expiresAt: 60_000,
          endpointGeneration: 4,
        },
        executionServerId: 'srv-remote',
        endpointGeneration: 4,
      });
      await vi.waitFor(() => expect(published).toHaveLength(2));
      const dispatchEnv = JSON.parse(published[1]!.payload) as { requestId: string; kind: string };
      expect(dispatchEnv.kind).toBe('shell_launch_dispatch');
      emit(
        REMOTE_DESKTOP_CONTROL_CLUSTER_ACK_CHANNEL,
        JSON.stringify({ originPodId: 'pod-b', requestId: dispatchEnv.requestId, ok: true }),
      );
      await expect(dispatchPromise).resolves.toBe(true);
    });

    it('fails closed in endSignedShellPrivacy when END command cannot reach any owning pod, then safely redelivers on retry from ENDING', async () => {
      const baseRow = {
        host_id: 'host-1',
        epoch_id: 'epoch-1',
        revision: 3,
        admission_open: false,
        presentation_source: REMOTE_DESKTOP_PRESENTATION_SOURCE.SIGNED_SHELL,
        initiating_session_hash: 'h',
        execution_server_id: 'srv-owner',
        daemon_generation: 7,
        worker_generation: 2,
        route_snapshot: [{ routeId: 'r1', routeGeneration: 1 }],
        acknowledged_routes: [{ routeId: 'r1', routeGeneration: 1 }],
        lease_expires_at: 99999,
        deadline: 99999,
        recovery_reason: null,
        fresh_frame_generation: null,
        updated_at: 1000,
      };
      const endingRow = { ...baseRow, phase: REMOTE_DESKTOP_PRIVACY_PHASE.ENDING, updated_at: 1001 };
      const tx = {
        queryOne: vi.fn()
          .mockResolvedValueOnce({ ...baseRow, phase: REMOTE_DESKTOP_PRIVACY_PHASE.ACTIVE })
          .mockResolvedValueOnce(endingRow)
          .mockResolvedValueOnce(endingRow)
          .mockResolvedValueOnce(endingRow)
          .mockResolvedValueOnce({ ...endingRow, presentation_source: REMOTE_DESKTOP_PRESENTATION_SOURCE.MANAGEMENT_WEB }),
      };
      const db = {
        transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
      };
      const sent: unknown[] = [];
      setRemoteDesktopManagementPrivacyDispatcher(async (cmd) => {
        sent.push(cmd);
        return sent.length >= 2;
      });

      // Attempt 1: commits ENDING fail-closed, dispatch fails -> WRONG_POD.
      await expect(endSignedShellPrivacy(db as never, {
        hostId: 'host-1',
        epochId: 'epoch-1',
        revision: 3,
        now: 1001,
      })).rejects.toBeInstanceOf(PrivacyBarrierError);
      expect(sent).toHaveLength(1);

      // Attempt 2: mismatched expectedExecutionServerId on ENDING is rejected before dispatch.
      await expect(endSignedShellPrivacy(db as never, {
        hostId: 'host-1',
        epochId: 'epoch-1',
        revision: 3,
        expectedExecutionServerId: 'srv-other',
        now: 1002,
      })).rejects.toBeInstanceOf(PrivacyBarrierError);
      expect(sent).toHaveLength(1);

      // Attempt 3: owning pod recovered -> retry on ENDING redelivers exact END command and succeeds.
      const retried = await endSignedShellPrivacy(db as never, {
        hostId: 'host-1',
        epochId: 'epoch-1',
        revision: 3,
        expectedExecutionServerId: 'srv-owner',
        now: 1003,
      });
      expect(retried.phase).toBe(REMOTE_DESKTOP_PRIVACY_PHASE.ENDING);
      expect(retried.admissionOpen).toBe(false);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual(sent[0]);

      // Attempt 4: non-SIGNED_SHELL source on ENDING is still rejected.
      await expect(endSignedShellPrivacy(db as never, {
        hostId: 'host-1',
        epochId: 'epoch-1',
        revision: 3,
        now: 1004,
      })).rejects.toBeInstanceOf(PrivacyBarrierError);
      expect(sent).toHaveLength(2);
    });
  });

  describe('SRV-P1-3 & SRV-P1-4: WsBridge guest RD lifecycle & WsBridge.find leak guard', () => {
    it('guards maybeCleanup against active guest RD sessions, stops routes on grace expiry & dispose', () => {
      const bridge = WsBridge.get('srv-rd-guest-life');
      const router = (bridge as unknown as {
        remoteDesktopRouter: {
          hasActiveSessions: () => boolean;
          stopAll: (reason: string) => void;
        };
      }).remoteDesktopRouter;
      const activeSpy = vi.spyOn(router, 'hasActiveSessions').mockReturnValue(true);
      const stopSpy = vi.spyOn(router, 'stopAll').mockImplementation(() => {});

      // Active guest RD route keeps bridge alive during maybeCleanup().
      (bridge as unknown as { maybeCleanup: () => void }).maybeCleanup();
      expect(WsBridge.find('srv-rd-guest-life')).toBe(bridge);

      // Reconnect grace expiry notifies/stops suspended routes before cleanup disposes.
      activeSpy.mockReturnValue(false);
      (bridge as unknown as { onReconnectGraceExpired: () => void }).onReconnectGraceExpired();
      expect(stopSpy).toHaveBeenCalledWith(REMOTE_DESKTOP_TERMINAL_REASON.CAPABILITY_UNAVAILABLE);
      expect(WsBridge.find('srv-rd-guest-life')).toBeUndefined();
    });

    it('WsBridge.find returns undefined for unknown serverIds without growing instances map', () => {
      expect(getBridgeInstancesMap().size).toBe(0);
      expect(WsBridge.find('forged-random-server-id')).toBeUndefined();
      expect(getBridgeInstancesMap().size).toBe(0);
    });
  });

  describe('SRV-P2-1: stepUpCompleteSchema rejects response: null with 400 (no 500)', () => {
    it('returns 400 on null response for both /step-up/complete and /step-up/complete-native', async () => {
      const { remoteDesktopAccountAuthRoutes } = await import('../src/routes/remote-desktop-account-auth.js');
      const app = new Hono<{ Bindings: Env }>();
      app.route('/api/auth/remote-desktop', remoteDesktopAccountAuthRoutes);
      const env = { DB: {} } as unknown as Env;

      for (const path of ['/api/auth/remote-desktop/step-up/complete', '/api/auth/remote-desktop/step-up/complete-native']) {
        const res = await app.request(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ challengeId: 'c'.repeat(32), response: null }),
        }, env);
        expect(res.status, `expected 400 for ${path}`).toBe(400);
      }
    });
  });

  describe('P2-19: routeInbound multi-pod forwarding without empty bridge allocation', () => {
    it('publishes cross-pod when daemon is not connected locally and delivers on owning peer pod', async () => {
      const { bus, published, emit } = makeFakeBus();
      await WsBridge.startRemoteDesktopControlCluster({ bus, podId: 'pod-webhook' });

      const env = {
        DB: {
          queryOne: vi.fn(async () => ({ server_id: 'srv-bot-1' })),
        },
      } as unknown as Env;

      await routeInbound({
        platform: 'telegram',
        channelId: 'ch-1',
        userId: 'u-1',
        text: 'hi',
      } as never, env, 'bot-1');

      expect(getBridgeInstancesMap().size).toBe(0);
      expect(published).toHaveLength(1);
      expect(published[0]!.channel).toBe(BOT_INBOUND_ROUTE_CLUSTER_CHANNEL);

      // Register a connected peer bridge and confirm inbound cluster delivery invokes sendToDaemon.
      const sendToDaemon = vi.fn();
      getBridgeInstancesMap().set('srv-bot-1', {
        isDaemonConnected: () => true,
        sendToDaemon,
      });
      const peerPayload = JSON.stringify({
        originPodId: 'pod-other',
        serverId: 'srv-bot-1',
        payload: JSON.stringify({ type: 'inbound', msg: { text: 'hi' } }),
      });
      emit(BOT_INBOUND_ROUTE_CLUSTER_CHANNEL, peerPayload);
      expect(sendToDaemon).toHaveBeenCalledWith(JSON.stringify({ type: 'inbound', msg: { text: 'hi' } }));
    });
  });
});
