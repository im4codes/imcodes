/**
 * Cross-pod ack tests for `WsBridge.dispatchInboundRouteClusterWithAck`:
 * - Confirms `true` ONLY when a pod actually holds a connected daemon WebSocket and acks.
 * - Returns `false` (`daemon_offline`) when no pod holds the target daemon, even though
 *   `bus.publish` itself succeeds.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  BOT_INBOUND_ROUTE_CLUSTER_CHANNEL,
  REMOTE_DESKTOP_CONTROL_CLUSTER_ACK_CHANNEL,
  WsBridge,
} from '../src/ws/bridge.js';
import type { ClusterPubSubBus } from '../src/ws/cluster-pubsub.js';

function getBridgeInstancesMap(): Map<string, { isDaemonConnected: () => boolean; sendToDaemon: (msg: string) => void }> {
  return (WsBridge as unknown as {
    instances: Map<string, { isDaemonConnected: () => boolean; sendToDaemon: (msg: string) => void }>;
  }).instances;
}

function makeFakeBus() {
  const subs = new Map<string, Set<(raw: string) => void>>();
  const published: Array<{ channel: string; payload: string }> = [];
  const bus: ClusterPubSubBus = {
    publish: vi.fn(async (channel: string, payload: string) => {
      published.push({ channel, payload });
      const handlers = subs.get(channel);
      if (handlers) {
        for (const h of handlers) h(payload);
      }
    }),
    subscribe: vi.fn(async (channel: string, handler: (raw: string) => void) => {
      let set = subs.get(channel);
      if (!set) {
        set = new Set();
        subs.set(channel, set);
      }
      set.add(handler);
      return async () => {
        set?.delete(handler);
      };
    }),
  };
  return { bus, published, subs };
}

describe('WsBridge.dispatchInboundRouteClusterWithAck', () => {
  afterEach(async () => {
    getBridgeInstancesMap().clear();
    await WsBridge.startRemoteDesktopControlCluster({ bus: null, podId: 'pod-reset' });
  });

  it('returns false when bus publish succeeds but no pod holds a connected daemon', async () => {
    const { bus, published } = makeFakeBus();
    await WsBridge.startRemoteDesktopControlCluster({ bus, podId: 'pod-origin' });

    const ok = await WsBridge.dispatchInboundRouteClusterWithAck('srv-offline', '{"type":"session.send"}', 80);
    expect(ok).toBe(false);
    expect(published.some((p) => p.channel === BOT_INBOUND_ROUTE_CLUSTER_CHANNEL)).toBe(true);
    expect(published.some((p) => p.channel === REMOTE_DESKTOP_CONTROL_CLUSTER_ACK_CHANNEL)).toBe(false);
  });

  it('returns true when a peer pod holds the connected daemon, forwards payload, and sends ack', async () => {
    const { bus } = makeFakeBus();
    await WsBridge.startRemoteDesktopControlCluster({ bus, podId: 'pod-origin' });

    // Simulate a second pod listening on the same bus that owns `srv-remote`.
    const sendToDaemon = vi.fn();
    await bus.subscribe(BOT_INBOUND_ROUTE_CLUSTER_CHANNEL, (raw) => {
      const env = JSON.parse(raw) as { originPodId: string; serverId: string; payload: string; requestId?: string };
      if (env.originPodId !== 'pod-peer' && env.serverId === 'srv-remote' && env.requestId) {
        sendToDaemon(env.payload);
        void bus.publish(
          REMOTE_DESKTOP_CONTROL_CLUSTER_ACK_CHANNEL,
          JSON.stringify({ originPodId: 'pod-peer', requestId: env.requestId, ok: true }),
        );
      }
    });

    const wire = JSON.stringify({ type: 'session.send', session: 'deck_app_brain', text: 'hi' });
    const ok = await WsBridge.dispatchInboundRouteClusterWithAck('srv-remote', wire, 300);
    expect(ok).toBe(true);
    expect(sendToDaemon).toHaveBeenCalledWith(wire);
  });
});
