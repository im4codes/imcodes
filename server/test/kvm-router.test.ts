/**
 * Tests for server-side generic AIKVM routing (`KvmRouter`) and `WsBridge` controlled-node integration.
 *
 * @vitest-environment node
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WsBridge } from '../src/ws/bridge.js';
import { KvmRouter } from '../src/ws/kvm-router.js';
import { resetMachineActionGateForTests } from '../src/security/machine-action-gate.js';
import {
  KVM_BACKEND,
  KVM_CAPABILITY,
  KVM_ENCODER_BACKEND,
  KVM_ERROR,
  KVM_FRAME_MIME_TYPE,
  KVM_HID_EVENT,
  KVM_LIMITS,
  KVM_MSG,
  KVM_MSD_ACTION,
  KVM_MSD_DRIVE_MODE,
  KVM_ATX_ACTION,
  KVM_PERFORMANCE_TIER,
  KVM_STREAM_STATE,
  KVM_VIDEO_CODEC,
} from '../../shared/kvm.js';

vi.mock('../src/security/crypto.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/security/crypto.js')>();
  return {
    ...actual,
    sha256Hex: (_s: string) => 'valid-hash',
  };
});

vi.mock('../src/routes/push.js', () => ({
  dispatchPush: vi.fn(),
}));

class MockWs extends EventEmitter {
  sent: string[] = [];
  closed = false;
  readyState = 1;
  bufferedAmount = 0;

  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void): void {
    if (this.closed) {
      callback?.(new Error('socket closed'));
      return;
    }
    this.sent.push(typeof data === 'string' ? data : data.toString('utf8'));
    callback?.();
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }

  parsed(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

interface MockAccessState {
  ownerId: string;
  execEnabled: boolean;
  shares: Record<string, { role: 'participant' | 'viewer'; execGranted: boolean; revoked?: boolean }>;
}

function makeControlledDb(serverId: string, state: MockAccessState) {
  const execAuditInserts: Array<unknown[]> = [];
  const tx = {
    queryOne: async () => null,
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('actor_id')) {
        const requested = Array.isArray(params[1]) ? (params[1] as string[]) : [];
        return requested
          .filter((actorId) => {
            if (actorId === state.ownerId) return true;
            const share = state.shares[actorId];
            return Boolean(share && !share.revoked && share.role === 'participant');
          })
          .map((actorId) => ({ actor_id: actorId }));
      }
      return [];
    },
    execute: async () => ({ changes: 0 }),
  };
  const db = {
    queryOne: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('token_hash')) {
        return {
          token_hash: 'valid-hash',
          user_id: state.ownerId,
          name: 'AIKVM Edge',
          owner_status: 'active',
          node_role: 'controlled',
          revoked_at: null,
        };
      }
      if (sql.includes('FROM servers s')) {
        const actor = String(params[0] ?? '');
        const target = String(params[2] ?? '');
        if (target !== serverId) return null;
        if (actor === state.ownerId) {
          return {
            id: serverId,
            user_id: state.ownerId,
            node_id: '5287571491',
            ref_name: 'kvm-1',
            display_name: 'AIKVM Box',
            remark: null,
            status: 'online',
            node_role: 'controlled',
            host_server_id: null,
            last_heartbeat_at: Date.now(),
            created_at: Date.now(),
            last_online_at: Date.now(),
            last_offline_at: null,
            exec_enabled: state.execEnabled,
            os: 'linux',
            arch: 'aarch64',
            abi_profile: 'edge',
            daemon_version: '0.1.0',
            revoked_at: null,
            auto_unlock_configured: false,
            controlled_capabilities: [
              KVM_CAPABILITY.AIKVM,
              KVM_CAPABILITY.VIDEO_MJPEG,
              KVM_CAPABILITY.VIDEO_H264,
              KVM_CAPABILITY.HID,
              KVM_CAPABILITY.MSD,
              KVM_CAPABILITY.ATX,
            ],
            team_ids: [],
            team_names: [],
            access_role: 'owner',
            access_source: 'owner',
            exec_granted: false,
            can_rename: true,
            access_expires_at: null,
          };
        }
        const share = state.shares[actor];
        if (!share || share.revoked) return null;
        return {
          id: serverId,
          user_id: state.ownerId,
          node_id: '5287571491',
          ref_name: 'kvm-1',
          display_name: 'AIKVM Box',
          remark: null,
          status: 'online',
          node_role: 'controlled',
          host_server_id: null,
          last_heartbeat_at: Date.now(),
          created_at: Date.now(),
          last_online_at: Date.now(),
          last_offline_at: null,
          exec_enabled: state.execEnabled,
          os: 'linux',
          arch: 'aarch64',
          abi_profile: 'edge',
          daemon_version: '0.1.0',
          revoked_at: null,
          auto_unlock_configured: false,
          controlled_capabilities: [KVM_CAPABILITY.AIKVM],
          team_ids: [],
          team_names: [],
          access_role: share.role,
          access_source: 'share',
          exec_granted: share.execGranted,
          can_rename: false,
          access_expires_at: null,
        };
      }
      return null;
    },
    query: tx.query,
    execute: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('INSERT INTO machine_exec_audit')) {
        execAuditInserts.push(params);
      }
      return { changes: 1 };
    },
    transaction: async <T>(fn: (t: typeof tx) => Promise<T>): Promise<T> => fn(tx),
  };
  return { db: db as never, execAuditInserts };
}

describe('KvmRouter unit behavior', () => {
  beforeEach(() => {
    resetMachineActionGateForTests();
  });

  function setupRouter(access: MockAccessState) {
    const serverId = 'srv-kvm-unit-1';
    const { db } = makeControlledDb(serverId, access);
    const daemonSent: Array<Record<string, unknown>> = [];
    const browserSent = new Map<MockWs, Array<Record<string, unknown>>>();
    const shareSockets = new Set<MockWs>();
    let generation = 1;
    let daemonUp = true;

    const router = new KvmRouter({
      serverId: () => serverId,
      database: () => db,
      daemonAvailable: () => daemonUp,
      daemonSupportsKvm: () => true,
      daemonCapabilities: () => [
        KVM_CAPABILITY.AIKVM,
        KVM_CAPABILITY.VIDEO_MJPEG,
        KVM_CAPABILITY.VIDEO_H264,
        KVM_CAPABILITY.HID,
        KVM_CAPABILITY.MSD,
        KVM_CAPABILITY.ATX,
      ],
      daemonGeneration: () => generation,
      sendDaemon: (msg, gen) => {
        if (gen !== generation) return false;
        daemonSent.push(msg);
        return true;
      },
      sendBrowser: (ws, msg) => {
        const sock = ws as unknown as MockWs;
        const list = browserSent.get(sock) ?? [];
        list.push(msg);
        browserSent.set(sock, list);
      },
      browserBufferedBytes: (ws) => (ws as unknown as MockWs).bufferedAmount,
      isShareScopedSocket: (ws) => shareSockets.has(ws as unknown as MockWs),
    });
    router.setDaemonGeneration(generation);

    return {
      router,
      daemonSent,
      browserSent,
      shareSockets,
      setGeneration: (g: number) => {
        generation = g;
        router.setDaemonGeneration(g);
      },
      setDaemonUp: (up: boolean) => { daemonUp = up; },
    };
  }

  it('authorizes owner and participant, rejects read-only viewer, share-scoped socket, and exec_disabled', async () => {
    const access: MockAccessState = {
      ownerId: 'owner-1',
      execEnabled: true,
      shares: {
        'part-1': { role: 'participant', execGranted: true },
        'viewer-1': { role: 'viewer', execGranted: false },
      },
    };
    const { router, daemonSent, browserSent, shareSockets } = setupRouter(access);

    const viewerWs = new MockWs();
    await router.handleBrowser(viewerWs as never, 'viewer-1', {
      type: KVM_MSG.START,
      viewerId: 'v-viewer',
      requestId: 'req-v',
      codec: KVM_VIDEO_CODEC.AUTO,
    });
    expect(daemonSent).toHaveLength(0);
    expect(browserSent.get(viewerWs)?.[0]).toMatchObject({
      type: KVM_MSG.STATE,
      error: KVM_ERROR.TARGET_FORBIDDEN,
      requestId: 'req-v',
    });

    const shareWs = new MockWs();
    shareSockets.add(shareWs);
    await router.handleBrowser(shareWs as never, 'owner-1', {
      type: KVM_MSG.START,
      viewerId: 'v-share',
      requestId: 'req-s',
    });
    expect(daemonSent).toHaveLength(0);
    expect(browserSent.get(shareWs)?.[0]).toMatchObject({
      type: KVM_MSG.STATE,
      error: KVM_ERROR.TARGET_FORBIDDEN,
      requestId: 'req-s',
    });

    const partWs = new MockWs();
    await router.handleBrowser(partWs as never, 'part-1', {
      type: KVM_MSG.START,
      viewerId: 'v-part',
      requestId: 'req-p',
      codec: KVM_VIDEO_CODEC.H264,
      maxWidth: 1280,
      maxHeight: 720,
      maxBitrateKbps: 2000,
    });
    expect(daemonSent).toHaveLength(1);
    expect(daemonSent[0]).toMatchObject({
      type: KVM_MSG.START,
      codec: KVM_VIDEO_CODEC.H264,
      maxWidth: 1280,
      maxHeight: 720,
      maxBitrateKbps: 2000,
    });
    expect(daemonSent[0]!.viewerId).not.toBe('v-part');

    // Exec switch turned off mid-session -> new commands fail AND revalidateUser revokes active viewer
    access.execEnabled = false;
    const ownerWs = new MockWs();
    await router.handleBrowser(ownerWs as never, 'owner-1', {
      type: KVM_MSG.ATX,
      action: KVM_ATX_ACTION.POWER,
      requestId: 'req-atx',
    });
    expect(browserSent.get(ownerWs)?.[0]).toMatchObject({
      type: KVM_MSG.ATX,
      ok: false,
      error: KVM_ERROR.EXEC_DISABLED,
      requestId: 'req-atx',
    });

    await router.revalidateUser('part-1');
    expect(router.activeViewerCount()).toBe(0);
    expect(daemonSent.some((m) => m.type === KVM_MSG.STOP)).toBe(true);
  });

  it('drops non-keyframe H.264 frames on slow consumers and recovers cleanly at the next keyframe', async () => {
    const access: MockAccessState = { ownerId: 'owner-1', execEnabled: true, shares: {} };
    const { router, daemonSent, browserSent } = setupRouter(access);

    const fastWs = new MockWs();
    const slowWs = new MockWs();
    await router.handleBrowser(fastWs as never, 'owner-1', {
      type: KVM_MSG.START,
      viewerId: 'v-fast',
      codec: KVM_VIDEO_CODEC.H264,
      requestId: 'req-f',
    });
    await router.handleBrowser(slowWs as never, 'owner-1', {
      type: KVM_MSG.START,
      viewerId: 'v-slow',
      codec: KVM_VIDEO_CODEC.H264,
      requestId: 'req-s',
    });
    expect(daemonSent).toHaveLength(2);

    // Keyframe 1 arrives -> both receive it
    router.handleDaemon({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      codec: KVM_VIDEO_CODEC.H264,
      keyframe: true,
      data: 'AAAA',
      seq: 1,
      timestampMs: 1000,
    }, 1);
    expect(browserSent.get(fastWs)).toHaveLength(1);
    expect(browserSent.get(slowWs)).toHaveLength(1);

    // Slow socket backs up -> P-frame 2 is dropped on slowWs only, fastWs still gets it
    slowWs.bufferedAmount = KVM_LIMITS.SERVER_BROWSER_BACKPRESSURE_HIGH_WATER_BYTES;
    router.handleDaemon({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      codec: KVM_VIDEO_CODEC.H264,
      keyframe: false,
      data: 'BBBB',
      seq: 2,
      timestampMs: 1033,
    }, 1);
    expect(browserSent.get(fastWs)).toHaveLength(2);
    expect(browserSent.get(slowWs)).toHaveLength(1);

    // Even if slowWs drains its buffer, orphan P-frame 3 stays dropped until IDR!
    slowWs.bufferedAmount = 0;
    router.handleDaemon({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      codec: KVM_VIDEO_CODEC.H264,
      keyframe: false,
      data: 'CCCC',
      seq: 3,
      timestampMs: 1066,
    }, 1);
    expect(browserSent.get(fastWs)).toHaveLength(3);
    expect(browserSent.get(slowWs)).toHaveLength(1);

    // Late-joiner JPEG preview still delivers to fast socket while slowWs waits for next IDR
    router.handleDaemon({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.JPEG,
      codec: KVM_VIDEO_CODEC.MJPEG,
      data: 'JPEGDATA',
      seq: 4,
      timestampMs: 1080,
    }, 1);
    expect(browserSent.get(fastWs)).toHaveLength(4);
    expect(browserSent.get(slowWs)).toHaveLength(2);

    // Keyframe 5 arrives -> slowWs recovers!
    router.handleDaemon({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      codec: KVM_VIDEO_CODEC.H264,
      keyframe: true,
      data: 'SURSUg==',
      seq: 5,
      timestampMs: 1100,
    }, 1);
    expect(browserSent.get(fastWs)).toHaveLength(5);
    expect(browserSent.get(slowWs)).toHaveLength(3);
    expect(router.droppedFramesCount()).toBe(2);
  });

  it('forwards state metadata, isolates viewerId rewrites, and resolves HTTP MSD/ATX RPCs', async () => {
    const access: MockAccessState = { ownerId: 'owner-1', execEnabled: true, shares: {} };
    const { router, daemonSent, browserSent } = setupRouter(access);

    const wsA = new MockWs();
    await router.handleBrowser(wsA as never, 'owner-1', {
      type: KVM_MSG.START,
      viewerId: 'same-id',
      requestId: 'r-start',
    });
    const serverViewerId = String(daemonSent[0]!.viewerId);
    const startReqId = String(daemonSent[0]!.requestId);

    router.handleDaemon({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.MSD, KVM_CAPABILITY.ATX],
      backend: KVM_BACKEND.ONEKVM,
      codec: KVM_VIDEO_CODEC.H264,
      encoder: KVM_ENCODER_BACKEND.FFMPEG_LIBX264,
      performanceTier: KVM_PERFORMANCE_TIER.STANDARD,
      width: 1920,
      height: 1080,
      fps: 15,
      requestId: startReqId,
    }, 1);
    expect(browserSent.get(wsA)?.[0]).toMatchObject({
      type: KVM_MSG.STATE,
      backend: KVM_BACKEND.ONEKVM,
      codec: KVM_VIDEO_CODEC.H264,
      encoder: KVM_ENCODER_BACKEND.FFMPEG_LIBX264,
      performanceTier: KVM_PERFORMANCE_TIER.STANDARD,
      requestId: 'r-start',
    });

    router.handleDaemon({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.JPEG,
      data: 'UFJFVklFVw==',
      seq: 10,
      timestampMs: 2000,
      viewerId: serverViewerId,
    }, 1);
    expect(browserSent.get(wsA)?.[1]).toMatchObject({
      type: KVM_MSG.FRAME,
      viewerId: 'same-id',
      data: 'UFJFVklFVw==',
    });

    // HTTP MSD RPC
    const msdPromise = router.dispatchHttpRequest({
      type: KVM_MSG.MSD,
      action: KVM_MSD_ACTION.MOUNT,
      image: 'ubuntu.iso',
      mode: KVM_MSD_DRIVE_MODE.CDROM,
    }, 1, 5000);
    const msdFrame = daemonSent.find((m) => m.type === KVM_MSG.MSD)!;
    router.handleDaemon({
      type: KVM_MSG.MSD,
      action: KVM_MSD_ACTION.MOUNT,
      ok: true,
      result: { mounted: true },
      requestId: msdFrame.requestId,
    }, 1);
    await expect(msdPromise).resolves.toMatchObject({
      type: KVM_MSG.MSD,
      ok: true,
      result: { mounted: true },
    });

    // Socket disconnect auto-stops edge viewer
    router.dropSocket(wsA as never);
    expect(router.activeViewerCount()).toBe(0);
    expect(daemonSent.some((m) => m.type === KVM_MSG.STOP && m.viewerId === serverViewerId)).toBe(true);
  });
});

describe('WsBridge AIKVM integration', () => {
  const createdSockets: MockWs[] = [];

  afterEach(() => {
    for (const sock of createdSockets.splice(0)) {
      sock.close();
    }
  });

  it('persists kvm.* capabilities on controlled auth, relays KVM traffic for authorized owner, and blocks HID/viewer misuse', async () => {
    const serverId = `srv-kvm-bridge-${Date.now()}`;
    resetMachineActionGateForTests();
    const { db } = makeControlledDb(serverId, {
      ownerId: 'owner-bridge-1',
      execEnabled: true,
      shares: {
        'viewer-bridge-1': { role: 'viewer', execGranted: false },
      },
    });

    const bridge = WsBridge.get(serverId);
    const daemonWs = new MockWs();
    createdSockets.push(daemonWs);
    bridge.handleDaemonConnection(daemonWs as never, db, { JWT_SIGNING_KEY: 'test-key' } as never);

    daemonWs.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId,
      token: 'valid-token',
      abiProfile: 'edge',
      capabilities: [
        KVM_CAPABILITY.AIKVM,
        KVM_CAPABILITY.VIDEO_MJPEG,
        KVM_CAPABILITY.VIDEO_H264,
        KVM_CAPABILITY.HID,
        KVM_CAPABILITY.MSD,
        KVM_CAPABILITY.ATX,
      ],
    })));

    // Wait for async auth completion
    await vi.waitFor(() => {
      expect(bridge.isDaemonConnected()).toBe(true);
    });
    expect(bridge.hasDaemonCapability(KVM_CAPABILITY.AIKVM)).toBe(true);
    expect(bridge.hasDaemonCapability(KVM_CAPABILITY.MSD)).toBe(true);

    const ownerBrowser = new MockWs();
    const viewerBrowser = new MockWs();
    createdSockets.push(ownerBrowser, viewerBrowser);
    bridge.handleBrowserConnection(ownerBrowser as never, 'owner-bridge-1', db, false, true);
    bridge.handleBrowserConnection(viewerBrowser as never, 'viewer-bridge-1', db, false, true);

    // Viewer cannot send kvm.start or kvm.hid
    viewerBrowser.emit('message', Buffer.from(JSON.stringify({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.MOUSE_MOVE_ABS,
      x: 0.5,
      y: 0.5,
      requestId: 'hid-denied',
    })));
    await vi.waitFor(() => {
      expect(viewerBrowser.parsed().some((m) => m.type === KVM_MSG.HID && m.error === KVM_ERROR.TARGET_FORBIDDEN)).toBe(true);
    });

    // Owner starts KVM and sends HID
    ownerBrowser.emit('message', Buffer.from(JSON.stringify({
      type: KVM_MSG.START,
      viewerId: 'owner-v1',
      codec: KVM_VIDEO_CODEC.AUTO,
      requestId: 'start-1',
    })));
    await vi.waitFor(() => {
      expect(daemonWs.parsed().some((m) => m.type === KVM_MSG.START)).toBe(true);
    });
    const startFrame = daemonWs.parsed().find((m) => m.type === KVM_MSG.START)!;

    daemonWs.emit('message', Buffer.from(JSON.stringify({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_H264],
      backend: KVM_BACKEND.KVMD,
      codec: KVM_VIDEO_CODEC.H264,
      encoder: KVM_ENCODER_BACKEND.FFMPEG_LIBX264,
      performanceTier: KVM_PERFORMANCE_TIER.CONSTRAINED,
      requestId: startFrame.requestId,
    })));
    await vi.waitFor(() => {
      expect(ownerBrowser.parsed().some((m) => m.type === KVM_MSG.STATE && m.requestId === 'start-1')).toBe(true);
    });
    expect(bridge.getKvmStateSnapshot()).toMatchObject({
      backend: KVM_BACKEND.KVMD,
      performanceTier: KVM_PERFORMANCE_TIER.CONSTRAINED,
    });
    // Viewer browser did NOT receive owner's KVM state/frames
    expect(viewerBrowser.parsed().some((m) => m.type === KVM_MSG.STATE && m.state === KVM_STREAM_STATE.STREAMING)).toBe(false);

    // Owner HID forwards cleanly
    ownerBrowser.emit('message', Buffer.from(JSON.stringify({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.TYPE_TEXT,
      text: 'ls -la\n',
      requestId: 'hid-1',
    })));
    await vi.waitFor(() => {
      expect(daemonWs.parsed().some((m) => m.type === KVM_MSG.HID && m.event === KVM_HID_EVENT.TYPE_TEXT)).toBe(true);
    });
  });
});
