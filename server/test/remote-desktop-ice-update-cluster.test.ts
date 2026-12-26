import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClusterPubSubBus, PresenceRouteStore } from '../src/enterprise-contract.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import {
  REMOTE_DESKTOP_ICE_UPDATE_ACK_CHANNEL,
  REMOTE_DESKTOP_ICE_UPDATE_CHANNEL,
  WsBridge,
} from '../src/ws/bridge.js';

interface FakeBridgeHandle {
  serverId: string;
  updateRouteIceServers: ReturnType<typeof vi.fn>;
}

function getBridgeInstancesMap(): Map<string, unknown> {
  return (WsBridge as unknown as { instances: Map<string, unknown> }).instances;
}

function registerFakeBridge(serverId: string, returnCount = 1): FakeBridgeHandle {
  const updateRouteIceServers = vi.fn(() => returnCount);
  const fake = {
    serverId,
    remoteDesktopRouter: { updateRouteIceServers },
  };
  getBridgeInstancesMap().set(serverId, fake);
  return { serverId, updateRouteIceServers };
}

function makeFakeBus(options: { withPublishToPod?: boolean } = {}) {
  const handlers = new Map<string, Set<(payload: string) => void>>();
  const published: Array<{ channel: string; payload: string; podId?: string }> = [];
  const unsubCalls: string[] = [];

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
        unsubCalls.push(channel);
        set!.delete(handler);
      };
    }),
  };

  return { bus, published, unsubCalls, emit };
}

describe('WsBridge.updateActiveRemoteDesktopIceServers cross-pod fan-out', () => {
  const instances = getBridgeInstancesMap();

  beforeEach(() => {
    instances.clear();
  });

  afterEach(async () => {
    await WsBridge.stopRemoteDesktopIceUpdateCluster();
    __setLoadedEnterpriseServerPluginForTests(null);
    instances.clear();
  });

  it('updates local bridges cleanly when no clusterPubSubBus is active (single-pod mode)', async () => {
    const local = registerFakeBridge('srv-local', 2);
    const updated = await WsBridge.updateActiveRemoteDesktopIceServers({
      serverId: 'srv-local',
      sessionId: 'sess-1',
      authority: { iceServers: [] },
      restartIce: true,
    });
    expect(updated).toBe(2);
    expect(local.updateRouteIceServers).toHaveBeenCalledWith(
      { sessionId: 'sess-1' },
      { iceServers: [] },
      { restartIce: true },
    );
  });

  it('skips cross-pod fan-out when the target serverId is hosted locally', async () => {
    const local = registerFakeBridge('srv-local', 1);
    const { bus, published } = makeFakeBus();
    await WsBridge.startRemoteDesktopIceUpdateCluster({ bus, podId: 'pod-a' });

    const updated = await WsBridge.updateActiveRemoteDesktopIceServers({
      serverId: 'srv-local',
      authority: { iceServers: [{ urls: 'stun:stun.example.test:3478' }] },
      restartIce: false,
    });
    expect(updated).toBe(1);
    expect(local.updateRouteIceServers).toHaveBeenCalledTimes(1);
    expect(published).toHaveLength(0);
  });

  it('publishes cross-pod updates, ignores self-echo, and applies peer updates with ack', async () => {
    const local = registerFakeBridge('srv-local', 1);
    const { bus, published, emit } = makeFakeBus();
    await WsBridge.startRemoteDesktopIceUpdateCluster({ bus, podId: 'pod-a' });

    const p = WsBridge.updateActiveRemoteDesktopIceServers({
      serverId: 'srv-remote',
      sessionId: 'sess-r',
      authority: { iceServers: [] },
      restartIce: true,
    });

    // Wait until the publish call completes.
    await vi.waitFor(() => expect(published.length).toBe(1));
    const outgoing = published[0]!;
    expect(outgoing.channel).toBe(REMOTE_DESKTOP_ICE_UPDATE_CHANNEL);
    const envelope = JSON.parse(outgoing.payload) as {
      originPodId: string;
      requestId: string;
      params: { serverId: string; sessionId: string; authority: { iceServers: unknown[] }; restartIce: boolean };
    };
    expect(envelope.originPodId).toBe('pod-a');
    expect(envelope.params).toEqual({
      serverId: 'srv-remote',
      sessionId: 'sess-r',
      authority: { iceServers: [] },
      restartIce: true,
    });

    // Self-echo must be ignored (no second local run or re-publish loop).
    emit(REMOTE_DESKTOP_ICE_UPDATE_CHANNEL, outgoing.payload);
    expect(local.updateRouteIceServers).not.toHaveBeenCalled();

    // Deliver peer ack back to pod-a.
    emit(
      REMOTE_DESKTOP_ICE_UPDATE_ACK_CHANNEL,
      JSON.stringify({ originPodId: 'pod-b', requestId: envelope.requestId, updated: 3 }),
    );
    expect(await p).toBe(3);

    // Malformed payloads are ignored safely.
    emit(REMOTE_DESKTOP_ICE_UPDATE_CHANNEL, '{not-json');
    emit(REMOTE_DESKTOP_ICE_UPDATE_CHANNEL, JSON.stringify({ originPodId: 'pod-b', requestId: 'r-bad', params: {} }));
    expect(local.updateRouteIceServers).not.toHaveBeenCalled();

    // Valid peer-origin message targeting local bridge applies verbatim (including empty iceServers) and emits ack.
    emit(
      REMOTE_DESKTOP_ICE_UPDATE_CHANNEL,
      JSON.stringify({
        originPodId: 'pod-b',
        requestId: 'req-from-b',
        params: {
          serverId: 'srv-local',
          userId: 'u-1',
          authority: { iceServers: [] },
          restartIce: true,
        },
      }),
    );
    expect(local.updateRouteIceServers).toHaveBeenCalledTimes(1);
    expect(local.updateRouteIceServers).toHaveBeenCalledWith(
      { userId: 'u-1' },
      { iceServers: [] },
      { restartIce: true },
    );
    await vi.waitFor(() => {
      const ack = published.find((m) => m.channel === REMOTE_DESKTOP_ICE_UPDATE_ACK_CHANNEL);
      expect(ack).toBeDefined();
      expect(JSON.parse(ack!.payload)).toEqual({
        originPodId: 'pod-a',
        requestId: 'req-from-b',
        updated: 1,
      });
    });
  });

  it('uses publishToPod via presenceRouteStore and resolves immediately on target pod ack', async () => {
    const { bus, published, emit } = makeFakeBus({ withPublishToPod: true });
    const presenceRouteStore: PresenceRouteStore = {
      recordLease: vi.fn(),
      getRoute: vi.fn(async (id: string) => (id === 'srv-peer'
        ? {
            serverId: 'srv-peer',
            podId: 'pod-b',
            generation: 1,
            status: 'online' as const,
            ttlMs: 30_000,
            updatedAt: Date.now(),
          }
        : null)),
    };
    __setLoadedEnterpriseServerPluginForTests({
      name: 'ice-fanout-test-plugin',
      schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
      registerRoutes() {},
      clusterPubSubBus: bus,
      presenceRouteStore,
    });
    await WsBridge.startRemoteDesktopIceUpdateCluster({ bus, podId: 'pod-a' });

    const p = WsBridge.updateActiveRemoteDesktopIceServers({
      serverId: 'srv-peer',
      authority: { iceServers: [{ urls: 'turn:relay.example.test:3478', username: 'u', credential: 'c' }] },
      restartIce: true,
    });

    await vi.waitFor(() => expect(published.length).toBe(1));
    expect(published[0]!.podId).toBe('pod-b');
    expect(published[0]!.channel).toBe(REMOTE_DESKTOP_ICE_UPDATE_CHANNEL);
    const { requestId } = JSON.parse(published[0]!.payload) as { requestId: string };

    emit(
      REMOTE_DESKTOP_ICE_UPDATE_ACK_CHANNEL,
      JSON.stringify({ originPodId: 'pod-b', requestId, updated: 4 }),
    );
    expect(await p).toBe(4);
  });

  it('aggregates local + peer acks on broadcast updates and ignores self-echo acks', async () => {
    registerFakeBridge('srv-a', 1);
    const { bus, published, emit } = makeFakeBus();
    await WsBridge.startRemoteDesktopIceUpdateCluster({ bus, podId: 'pod-a' });

    const p = WsBridge.updateActiveRemoteDesktopIceServers({
      userId: 'u-shared',
      authority: { iceServers: [] },
      restartIce: true,
    });

    await vi.waitFor(() => expect(published.length).toBe(1));
    const { requestId } = JSON.parse(published[0]!.payload) as { requestId: string };
    emit(REMOTE_DESKTOP_ICE_UPDATE_ACK_CHANNEL, JSON.stringify({ originPodId: 'pod-a', requestId, updated: 99 }));
    emit(REMOTE_DESKTOP_ICE_UPDATE_ACK_CHANNEL, JSON.stringify({ originPodId: 'pod-b', requestId, updated: 2 }));
    emit(REMOTE_DESKTOP_ICE_UPDATE_ACK_CHANNEL, JSON.stringify({ originPodId: 'pod-c', requestId, updated: 5 }));

    expect(await p).toBe(8);
  });

  it('cleans up first subscription if second subscribe fails', async () => {
    const unsubFirst = vi.fn();
    let count = 0;
    const bus: ClusterPubSubBus = {
      publish: vi.fn(),
      subscribe: vi.fn(async () => {
        count += 1;
        if (count === 1) return unsubFirst;
        throw new Error('subscribe failed');
      }),
    };
    await expect(WsBridge.startRemoteDesktopIceUpdateCluster({ bus, podId: 'pod-a' })).rejects.toThrow('subscribe failed');
    expect(unsubFirst).toHaveBeenCalledTimes(1);
  });
});
