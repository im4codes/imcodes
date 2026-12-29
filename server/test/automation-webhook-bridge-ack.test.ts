/**
 * Cross-pod ack tests for `WsBridge.dispatchInboundRouteClusterWithAck` exercising
 * the ACTUAL production `BOT_INBOUND_ROUTE_CLUSTER_CHANNEL` subscriber handler:
 * - Local `sendToDaemon` returning `true` / `false`
 * - Remote subscriber when `sendToDaemon` returns `true` (sends positive ACK)
 * - Remote subscriber when `sendToDaemon` returns `false` (does NOT send positive ACK)
 * - Bus publish succeeds when no pod holds the target daemon (returns `false`)
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  BOT_INBOUND_ROUTE_CLUSTER_CHANNEL,
  REMOTE_DESKTOP_CONTROL_CLUSTER_ACK_CHANNEL,
  WsBridge,
} from '../src/ws/bridge.js';
import type { ClusterPubSubBus } from '../src/ws/cluster-pubsub.js';

function getBridgeInstancesMap(): Map<string, { isDaemonConnected: () => boolean; sendToDaemon: (msg: string) => boolean }> {
  return (WsBridge as unknown as {
    instances: Map<string, { isDaemonConnected: () => boolean; sendToDaemon: (msg: string) => boolean }>;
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

  it('returns false locally when sendToDaemon returns false', async () => {
    const sendToDaemon = vi.fn(() => false);
    getBridgeInstancesMap().set('srv-local-fail', {
      isDaemonConnected: () => true,
      sendToDaemon,
    });

    const ok = await WsBridge.dispatchInboundRouteClusterWithAck('srv-local-fail', '{"type":"session.send"}', 80);
    expect(ok).toBe(false);
    expect(sendToDaemon).toHaveBeenCalledTimes(1);
  });

  it('returns false when bus publish succeeds but no pod holds a connected daemon', async () => {
    const { bus, published } = makeFakeBus();
    await WsBridge.startRemoteDesktopControlCluster({ bus, podId: 'pod-origin' });

    const ok = await WsBridge.dispatchInboundRouteClusterWithAck('srv-offline', '{"type":"session.send"}', 80);
    expect(ok).toBe(false);
    expect(published.some((p) => p.channel === BOT_INBOUND_ROUTE_CLUSTER_CHANNEL)).toBe(true);
    expect(published.some((p) => p.channel === REMOTE_DESKTOP_CONTROL_CLUSTER_ACK_CHANNEL)).toBe(false);
  });

  it('production inbound subscriber sends ack ONLY when sendToDaemon returns true', async () => {
    const { bus, published, subs } = makeFakeBus();
    await WsBridge.startRemoteDesktopControlCluster({ bus, podId: 'pod-peer' });

    // Capture the real production subscriber handler registered by startRemoteDesktopControlCluster.
    const handlers = Array.from(subs.get(BOT_INBOUND_ROUTE_CLUSTER_CHANNEL) ?? []);
    expect(handlers.length).toBeGreaterThanOrEqual(1);
    const prodHandler = handlers[0]!;

    // Case 1: sendToDaemon returns false -> NO positive ACK published.
    const sendFail = vi.fn(() => false);
    getBridgeInstancesMap().set('srv-remote', { isDaemonConnected: () => true, sendToDaemon: sendFail });
    prodHandler(JSON.stringify({
      originPodId: 'pod-origin',
      serverId: 'srv-remote',
      requestId: 'req-fail-1',
      payload: '{"type":"session.send","text":"drop"}',
    }));
    expect(sendFail).toHaveBeenCalledTimes(1);
    expect(published.some((p) => p.channel === REMOTE_DESKTOP_CONTROL_CLUSTER_ACK_CHANNEL)).toBe(false);

    // Case 2: sendToDaemon returns true -> positive ACK published for req-ok-1.
    const sendOk = vi.fn(() => true);
    getBridgeInstancesMap().set('srv-remote', { isDaemonConnected: () => true, sendToDaemon: sendOk });
    prodHandler(JSON.stringify({
      originPodId: 'pod-origin',
      serverId: 'srv-remote',
      requestId: 'req-ok-1',
      payload: '{"type":"session.send","text":"hi"}',
    }));
    expect(sendOk).toHaveBeenCalledWith('{"type":"session.send","text":"hi"}');
    const ackEntry = published.find((p) => p.channel === REMOTE_DESKTOP_CONTROL_CLUSTER_ACK_CHANNEL);
    expect(ackEntry).toBeTruthy();
    expect(JSON.parse(ackEntry!.payload)).toMatchObject({
      originPodId: 'pod-peer',
      requestId: 'req-ok-1',
      ok: true,
    });
  });
});
