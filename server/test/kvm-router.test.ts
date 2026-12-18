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

  it('serializes per-socket control messages, prevents cancelled START leaks, enforces 8-viewer cap under concurrency, and preserves HID order', async () => {
    const serverId = 'srv-kvm-conc-1';
    const { db } = makeControlledDb(serverId, { ownerId: 'owner-1', execEnabled: true, shares: {} });
    const daemonSent: Array<Record<string, unknown>> = [];
    const browserSent = new Map<MockWs, Array<Record<string, unknown>>>();
    let releaseGate!: () => void;
    let gatePromise = new Promise<void>((r) => { releaseGate = r; });

    const router = new KvmRouter({
      serverId: () => serverId,
      database: () => db,
      daemonAvailable: () => true,
      daemonSupportsKvm: () => true,
      daemonCapabilities: () => [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
      daemonGeneration: () => 1,
      sendDaemon: (msg) => { daemonSent.push(msg); return true; },
      sendBrowser: (ws, msg) => {
        const sock = ws as unknown as MockWs;
        const list = browserSent.get(sock) ?? [];
        list.push(msg);
        browserSent.set(sock, list);
      },
      authorizeKvmAction: async () => {
        await gatePromise;
        return { allowed: true };
      },
    });
    router.setDaemonGeneration(1);

    // 1) START followed immediately by STOP while gate is pending -> START must not leak a route
    const ws1 = new MockWs();
    const pStart1 = router.handleBrowser(ws1 as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v1', requestId: 'r1' });
    const pStop1 = router.handleBrowser(ws1 as never, 'owner-1', { type: KVM_MSG.STOP, viewerId: 'v1', requestId: 'r2' });
    releaseGate();
    await Promise.all([pStart1, pStop1]);
    expect(router.activeViewerCount()).toBe(0);
    expect(daemonSent.some((m) => m.type === KVM_MSG.START)).toBe(false);

    // 2) START followed by dropSocket while gate is pending -> aborted on resume
    gatePromise = new Promise<void>((r) => { releaseGate = r; });
    const wsDrop = new MockWs();
    const pDropStart = router.handleBrowser(wsDrop as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-drop', requestId: 'r-drop' });
    router.dropSocket(wsDrop as never);
    releaseGate();
    await pDropStart;
    expect(router.activeViewerCount()).toBe(0);
    expect(daemonSent.some((m) => m.type === KVM_MSG.START)).toBe(false);

    // 3) 7 active viewers + 2 concurrent STARTs -> only 8th admitted, 9th rejected
    gatePromise = Promise.resolve();
    const sockets: MockWs[] = [];
    for (let i = 0; i < 7; i += 1) {
      const s = new MockWs();
      sockets.push(s);
      await router.handleBrowser(s as never, 'owner-1', { type: KVM_MSG.START, viewerId: `v-${i}`, requestId: `r-${i}` });
    }
    expect(router.activeViewerCount()).toBe(7);

    gatePromise = new Promise<void>((r) => { releaseGate = r; });
    const ws8 = new MockWs();
    const ws9 = new MockWs();
    const p8 = router.handleBrowser(ws8 as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-8', requestId: 'r-8' });
    const p9 = router.handleBrowser(ws9 as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-9', requestId: 'r-9' });
    releaseGate();
    await Promise.all([p8, p9]);
    expect(router.activeViewerCount()).toBe(8);
    expect(browserSent.get(ws9)?.[0]).toMatchObject({ type: KVM_MSG.STATE, error: KVM_ERROR.KVM_UNAVAILABLE, requestId: 'r-9' });

    // 4) HID move -> press -> release preserves arrival order even under delayed auth
    daemonSent.length = 0;
    const hidWs = sockets[0]!;
    gatePromise = new Promise<void>((r) => { releaseGate = r; });
    const pMove = router.handleBrowser(hidWs as never, 'owner-1', { type: KVM_MSG.HID, event: KVM_HID_EVENT.MOUSE_MOVE_ABS, x: 0.2, y: 0.3 });
    const pDown = router.handleBrowser(hidWs as never, 'owner-1', { type: KVM_MSG.HID, event: KVM_HID_EVENT.MOUSE_BUTTON, button: 'left', state: 'pressed' });
    const pUp = router.handleBrowser(hidWs as never, 'owner-1', { type: KVM_MSG.HID, event: KVM_HID_EVENT.MOUSE_BUTTON, button: 'left', state: 'released' });
    releaseGate();
    await Promise.all([pMove, pDown, pUp]);
    const hidEvents = daemonSent.filter((m) => m.type === KVM_MSG.HID).map((m) => `${m.event}:${m.state ?? ''}`);
    expect(hidEvents).toEqual([
      `${KVM_HID_EVENT.MOUSE_MOVE_ABS}:`,
      `${KVM_HID_EVENT.MOUSE_BUTTON}:pressed`,
      `${KVM_HID_EVENT.MOUSE_BUTTON}:released`,
    ]);
  });

  it('enforces sub-capabilities on WS/HTTP dispatch and follows dynamic capability removal in kvm.state', async () => {
    const { router, daemonSent, browserSent } = setupRouter({ ownerId: 'owner-1', execEnabled: true, shares: {} });

    // Dynamically remove HID, MSD, ATX, and VIDEO_H264 via live kvm.state
    router.handleDaemon({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.IDLE,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG],
    }, 1);

    const ws = new MockWs();
    await router.handleBrowser(ws as never, 'owner-1', {
      type: KVM_MSG.START,
      viewerId: 'v-h264',
      codec: KVM_VIDEO_CODEC.H264,
      requestId: 'req-h264',
    });
    await router.handleBrowser(ws as never, 'owner-1', {
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.RELEASE_ALL,
      requestId: 'req-hid',
    });
    await router.handleBrowser(ws as never, 'owner-1', {
      type: KVM_MSG.MSD,
      action: KVM_MSD_ACTION.LIST,
      requestId: 'req-msd',
    });
    await router.handleBrowser(ws as never, 'owner-1', {
      type: KVM_MSG.ATX,
      action: KVM_ATX_ACTION.STATUS,
      requestId: 'req-atx',
    });
    expect(daemonSent).toHaveLength(0);
    expect(browserSent.get(ws)?.map((m) => [m.type, m.error])).toEqual([
      [KVM_MSG.STATE, KVM_ERROR.KVM_UNAVAILABLE],
      [KVM_MSG.HID, KVM_ERROR.KVM_UNAVAILABLE],
      [KVM_MSG.MSD, KVM_ERROR.KVM_UNAVAILABLE],
      [KVM_MSG.ATX, KVM_ERROR.KVM_UNAVAILABLE],
    ]);

    // AUTO and MJPEG still allowed
    await router.handleBrowser(ws as never, 'owner-1', {
      type: KVM_MSG.START,
      viewerId: 'v-auto',
      codec: KVM_VIDEO_CODEC.AUTO,
      requestId: 'req-auto',
    });
    expect(daemonSent).toHaveLength(1);

    // HTTP dispatch also enforces sub-capability
    const httpMsd = await router.dispatchHttpRequest({ type: KVM_MSG.MSD, action: KVM_MSD_ACTION.LIST }, 1);
    expect(httpMsd).toMatchObject({ ok: false, error: KVM_ERROR.KVM_UNAVAILABLE });
  });

  it('keeps long-running MSD upload_url/bind WS and HTTP requests alive past 60s and clears pending RPCs on disconnect', async () => {
    vi.useFakeTimers();
    try {
      const { router, daemonSent, browserSent, setGeneration } = setupRouter({ ownerId: 'owner-1', execEnabled: true, shares: {} });
      const ws = new MockWs();

      await router.handleBrowser(ws as never, 'owner-1', {
        type: KVM_MSG.MSD,
        action: KVM_MSD_ACTION.UPLOAD_URL,
        url: 'https://example.com/large.iso',
        requestId: 'req-pull-ws',
      });
      const wsFrame = daemonSent.find((m) => m.type === KVM_MSG.MSD)!;

      const httpPromise = router.dispatchHttpRequest({
        type: KVM_MSG.MSD,
        action: KVM_MSD_ACTION.BIND,
        url: 'https://example.com/bind.iso',
      }, 1);
      const httpFrame = daemonSent.filter((m) => m.type === KVM_MSG.MSD)[1]!;

      // Advance 90s and fire an ordinary HID/ATX request that triggers pending-map pruning
      await vi.advanceTimersByTimeAsync(90_000);
      await router.handleBrowser(ws as never, 'owner-1', {
        type: KVM_MSG.ATX,
        action: KVM_ATX_ACTION.STATUS,
        requestId: 'req-atx-90s',
      });

      // Resolve both 90s remote pulls cleanly
      router.handleDaemon({
        type: KVM_MSG.MSD,
        action: KVM_MSD_ACTION.UPLOAD_URL,
        ok: true,
        result: { written: true },
        requestId: wsFrame.requestId,
      }, 1);
      router.handleDaemon({
        type: KVM_MSG.MSD,
        action: KVM_MSD_ACTION.BIND,
        ok: true,
        result: { bound: true },
        requestId: httpFrame.requestId,
      }, 1);

      expect(browserSent.get(ws)?.some((m) => m.requestId === 'req-pull-ws' && m.ok === true)).toBe(true);
      await expect(httpPromise).resolves.toMatchObject({ ok: true, result: { bound: true } });

      // Disconnect / generation replacement notifies pending WS RPCs with OFFLINE
      await router.handleBrowser(ws as never, 'owner-1', {
        type: KVM_MSG.MSD,
        action: KVM_MSD_ACTION.UPLOAD_URL,
        url: 'https://example.com/second.iso',
        requestId: 'req-pull-offline',
      });
      setGeneration(2);
      expect(browserSent.get(ws)?.some((m) => m.requestId === 'req-pull-offline' && m.ok === false && m.error === KVM_ERROR.OFFLINE)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards lastState backend and diagnostics to authorized late-joining START when backend is unavailable', async () => {
    const { router, browserSent } = setupRouter({
      ownerId: 'owner-1',
      execEnabled: true,
      shares: {},
      capabilities: [],
    });
    const ws = new MockWs();

    router.handleDaemon({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.UNAVAILABLE,
      capabilities: [],
      backend: KVM_BACKEND.V4L2_HID,
      error: KVM_ERROR.KVM_UNAVAILABLE,
      message: 'No V4L2 capture device',
      diagnostics: {
        video: {
          status: 'unavailable',
          mode: 'v4l2',
          code: KVM_ERROR.CAPTURE_DEVICE_NOT_FOUND,
        },
        hints: ['wrong_port_or_no_capture'],
      },
    }, 1);

    await router.handleBrowser(ws as never, 'owner-1', {
      type: KVM_MSG.START,
      viewerId: 'v-late-unavail',
      codec: KVM_VIDEO_CODEC.AUTO,
      requestId: 'req-late-unavail',
    });

    const reply = browserSent.get(ws)?.find((m) => m.requestId === 'req-late-unavail');
    expect(reply).toMatchObject({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.UNAVAILABLE,
      backend: KVM_BACKEND.V4L2_HID,
      error: KVM_ERROR.KVM_UNAVAILABLE,
      diagnostics: {
        video: { code: KVM_ERROR.CAPTURE_DEVICE_NOT_FOUND },
        hints: ['wrong_port_or_no_capture'],
      },
    });

    // Unauthorized caller must NOT receive backend/diagnostics when unavailable
    const unauthWs = new MockWs();
    await router.handleBrowser(unauthWs as never, 'stranger-1', {
      type: KVM_MSG.START,
      viewerId: 'v-unauth-unavail',
      codec: KVM_VIDEO_CODEC.AUTO,
      requestId: 'req-unauth-unavail',
    });
    const unauthReply = browserSent.get(unauthWs)?.find((m) => m.requestId === 'req-unauth-unavail');
    expect(unauthReply).toMatchObject({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.UNAVAILABLE,
      error: KVM_ERROR.TARGET_FORBIDDEN,
    });
    expect(unauthReply?.diagnostics).toBeUndefined();
  });

  it('replies OFFLINE with original requestId when unavailable device disconnects during START authorization', async () => {
    const serverId = 'srv-kvm-unavail-disc-1';
    const { db } = makeControlledDb(serverId, { ownerId: 'owner-1', execEnabled: true, shares: {} });
    const browserSent = new Map<MockWs, Array<Record<string, unknown>>>();
    let available = true;
    let generation = 1;
    let releaseGate!: () => void;
    const gatePromise = new Promise<void>((r) => { releaseGate = r; });
    let markEntered!: () => void;
    const entered = new Promise<void>((r) => { markEntered = r; });
    let authCalls = 0;

    const router = new KvmRouter({
      serverId: () => serverId,
      database: () => db,
      daemonAvailable: () => available,
      daemonSupportsKvm: () => available,
      daemonCapabilities: () => [],
      daemonGeneration: () => generation,
      sendDaemon: () => true,
      sendBrowser: (ws, msg) => {
        const sock = ws as unknown as MockWs;
        const list = browserSent.get(sock) ?? [];
        list.push(msg);
        browserSent.set(sock, list);
      },
      authorizeKvmAction: async () => {
        authCalls += 1;
        markEntered();
        await gatePromise;
        return { allowed: true };
      },
    });
    router.setDaemonGeneration(1);

    router.handleDaemon({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.UNAVAILABLE,
      capabilities: [],
      backend: KVM_BACKEND.V4L2_HID,
      error: KVM_ERROR.KVM_UNAVAILABLE,
      message: 'No V4L2 capture device',
      diagnostics: {
        video: {
          status: 'unavailable',
          mode: 'v4l2',
          code: KVM_ERROR.CAPTURE_DEVICE_NOT_FOUND,
        },
        hints: ['wrong_port_or_no_capture'],
      },
    }, 1);

    const ws = new MockWs();
    const startPromise = router.handleBrowser(ws as never, 'owner-1', {
      type: KVM_MSG.START,
      viewerId: 'v-disc-mid-auth',
      codec: KVM_VIDEO_CODEC.AUTO,
      requestId: 'req-disc-mid-auth',
    });

    // Wait until handleBrowser actually enters authorizeKvmAction before disconnecting daemon
    await entered;
    available = false;
    generation = 2;
    router.suspendDaemonGeneration(1);
    releaseGate();
    await startPromise;

    expect(authCalls).toBe(1);
    const replies = (browserSent.get(ws) ?? []).filter((m) => m.requestId === 'req-disc-mid-auth');
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.UNAVAILABLE,
      error: KVM_ERROR.OFFLINE,
      requestId: 'req-disc-mid-auth',
    });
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
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.HID],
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

    // Hot replacement of daemon WS evicts stale viewer routes and notifies browser
    const replacementDaemonWs = new MockWs();
    createdSockets.push(replacementDaemonWs);
    bridge.handleDaemonConnection(replacementDaemonWs as never, db, { JWT_SIGNING_KEY: 'test-key' } as never);
    await vi.waitFor(() => {
      expect(ownerBrowser.parsed().some((m) => m.type === KVM_MSG.STATE && m.state === KVM_STREAM_STATE.UNAVAILABLE && m.error === KVM_ERROR.OFFLINE)).toBe(true);
    });
    // Old daemon WS closing late must not disturb new generation auth
    daemonWs.close();
    replacementDaemonWs.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId,
      token: 'valid-token',
      abiProfile: 'edge',
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
    })));
    await vi.waitFor(() => {
      expect(bridge.isDaemonConnected()).toBe(true);
    });
    // Owner can immediately re-subscribe on the new generation
    ownerBrowser.emit('message', Buffer.from(JSON.stringify({
      type: KVM_MSG.START,
      viewerId: 'owner-v1',
      codec: KVM_VIDEO_CODEC.MJPEG,
      requestId: 'start-after-replace',
    })));
    await vi.waitFor(() => {
      expect(replacementDaemonWs.parsed().some((m) => m.type === KVM_MSG.START)).toBe(true);
    });
  });

  it('drops warm-cache queued HID on Edge replacement, enforces cold-cache (>5s) HID auth order, and keeps STOP/renegotiate cleanup paths working when pendingWsRequests is full', async () => {
    vi.useFakeTimers();
    try {
      let authEnteredResolve: (() => void) | null = null;
      const serverId = 'srv-kvm-r2-p0-12';
      const { db } = makeControlledDb(serverId, { ownerId: 'owner-1', execEnabled: true, shares: {} });
      const daemonSent: Array<{ msg: Record<string, unknown>; gen: number }> = [];
      const browserSent = new Map<MockWs, Array<Record<string, unknown>>>();
      let generation = 1;
      let daemonUp = true;
      let sendAllowed = true;
      let releaseAuth!: () => void;
      let authPromise: Promise<void> = Promise.resolve();

      const router = new KvmRouter({
        serverId: () => serverId,
        database: () => db,
        daemonAvailable: () => daemonUp,
        daemonSupportsKvm: () => true,
        daemonCapabilities: () => [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID, KVM_CAPABILITY.MSD, KVM_CAPABILITY.ATX],
        daemonGeneration: () => generation,
        sendDaemon: (msg, gen) => {
          if (!sendAllowed || gen !== generation) return false;
          daemonSent.push({ msg, gen });
          return true;
        },
        sendBrowser: (ws, msg) => {
          const sock = ws as unknown as MockWs;
          const list = browserSent.get(sock) ?? [];
          list.push(msg);
          browserSent.set(sock, list);
        },
        authorizeKvmAction: async (_userId, msgType) => {
          if (msgType === KVM_MSG.HID || msgType === KVM_MSG.ATX) {
            authEnteredResolve?.();
            authEnteredResolve = null;
            await authPromise;
          }
          return { allowed: true };
        },
      });
      router.setDaemonGeneration(generation);

      const ws = new MockWs();
      await router.handleBrowser(ws as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-warm', requestId: 'req-start-warm' });
      expect(router.activeViewerCount()).toBe(1);

      // 1a) Warm-cache queued HID (<5s, cache still hot!): block lane on ATX after awaiting actual entry, enqueue warm HID, replace Edge -> warm HID MUST NOT hit gen 2
      const atxEntered = new Promise<void>((r) => { authEnteredResolve = r; });
      authPromise = new Promise<void>((r) => { releaseAuth = r; });
      const pBlocker = router.handleBrowser(ws as never, 'owner-1', { type: KVM_MSG.ATX, action: KVM_ATX_ACTION.STATUS, requestId: 'atx-block' });
      await atxEntered;
      const pWarmQueued = router.handleBrowser(ws as never, 'owner-1', { type: KVM_MSG.HID, event: KVM_HID_EVENT.MOUSE_MOVE_ABS, x: 0.9, y: 0.9, requestId: 'h-warm-queued' });
      generation = 2;
      router.setDaemonGeneration(2);
      releaseAuth();
      await Promise.all([pBlocker, pWarmQueued]);
      expect(daemonSent.some((d) => d.gen === 2 && d.msg.type === KVM_MSG.HID)).toBe(false);

      // 1b) Cold-cache HID actually awaiting auth callback when Edge is replaced -> MUST NOT send to gen 3
      await router.handleBrowser(ws as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-cold', requestId: 'req-start-cold' });
      await vi.advanceTimersByTimeAsync(6_000);
      const coldEntered = new Promise<void>((r) => { authEnteredResolve = r; });
      authPromise = new Promise<void>((r) => { releaseAuth = r; });
      const pColdMove = router.handleBrowser(ws as never, 'owner-1', { type: KVM_MSG.HID, event: KVM_HID_EVENT.MOUSE_MOVE_ABS, x: 0.1, y: 0.1, requestId: 'h-cold' });
      await coldEntered;
      generation = 3;
      router.setDaemonGeneration(3);
      releaseAuth();
      await pColdMove;
      expect(daemonSent.some((d) => d.gen === 3 && d.msg.type === KVM_MSG.HID)).toBe(false);

      // 1c) Overlapping revalidateUser: slow allow #1 resolves AFTER fast deny #2 -> must NOT write stale allow into new revoke epoch cache
      let revalEnteredResolve: (() => void) | null = null;
      let releaseReval1!: () => void;
      const reval1Entered = new Promise<void>((r) => { revalEnteredResolve = r; });
      let callIdx = 0;
      const customRouter = new KvmRouter({
        serverId: () => serverId,
        database: () => db,
        daemonAvailable: () => true,
        daemonSupportsKvm: () => true,
        daemonCapabilities: () => [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
        daemonGeneration: () => 1,
        sendDaemon: (msg, gen) => {
          daemonSent.push({ msg, gen });
          return true;
        },
        sendBrowser: (s, msg) => {
          const sock = s as unknown as MockWs;
          const list = browserSent.get(sock) ?? [];
          list.push(msg);
          browserSent.set(sock, list);
        },
        authorizeKvmAction: async (_userId, msgType) => {
          callIdx += 1;
          if (msgType === KVM_MSG.START && callIdx === 1) return { allowed: true };
          if (msgType === KVM_MSG.START && callIdx === 2) {
            revalEnteredResolve?.();
            revalEnteredResolve = null;
            await new Promise<void>((r) => { releaseReval1 = r; });
            return { allowed: true };
          }
          return { allowed: false, code: KVM_ERROR.TARGET_FORBIDDEN };
        },
      });
      customRouter.setDaemonGeneration(1);
      const revalWs = new MockWs();
      await customRouter.handleBrowser(revalWs as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-ov', requestId: 'r-ov' });
      const pReval1 = customRouter.revalidateUser('owner-1');
      await reval1Entered;
      const pReval2 = customRouter.revalidateUser('owner-1');
      await pReval2;
      expect(customRouter.activeViewerCount()).toBe(0);
      releaseReval1();
      await pReval1;
      // Subsequent HID must NOT reuse stale cache -> must reject
      daemonSent.length = 0;
      await vi.advanceTimersByTimeAsync(1_000);
      await customRouter.handleBrowser(revalWs as never, 'owner-1', { type: KVM_MSG.HID, event: KVM_HID_EVENT.MOUSE_MOVE_ABS, x: 0.2, y: 0.2, requestId: 'h-after-deny' });
      expect(daemonSent.some((d) => d.msg.type === KVM_MSG.HID)).toBe(false);
      expect(browserSent.get(revalWs)?.some((m) => m.requestId === 'h-after-deny' && m.ok === false)).toBe(true);

      // Re-subscribe on gen 3, verify warm cache works in-gen AND cold cache (>5s) preserves move -> press -> release order
      authPromise = Promise.resolve();
      await router.handleBrowser(ws as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-gen2', requestId: 'req-start-g2' });
      daemonSent.length = 0;
      await vi.advanceTimersByTimeAsync(6_000);
      const pMoveEntered = new Promise<void>((r) => { authEnteredResolve = r; });
      authPromise = new Promise<void>((r) => { releaseAuth = r; });
      const pMove = router.handleBrowser(ws as never, 'owner-1', { type: KVM_MSG.HID, event: KVM_HID_EVENT.MOUSE_MOVE_ABS, x: 0.4, y: 0.4 });
      await pMoveEntered;
      const pDown = router.handleBrowser(ws as never, 'owner-1', { type: KVM_MSG.HID, event: KVM_HID_EVENT.MOUSE_BUTTON, button: 'left', state: 'pressed' });
      const pUp = router.handleBrowser(ws as never, 'owner-1', { type: KVM_MSG.HID, event: KVM_HID_EVENT.MOUSE_BUTTON, button: 'left', state: 'released' });
      releaseAuth();
      await Promise.all([pMove, pDown, pUp]);
      expect(daemonSent.filter((d) => d.msg.type === KVM_MSG.HID).map((d) => `${d.msg.event}:${d.msg.state ?? ''}`)).toEqual([
        `${KVM_HID_EVENT.MOUSE_MOVE_ABS}:`,
        `${KVM_HID_EVENT.MOUSE_BUTTON}:pressed`,
        `${KVM_HID_EVENT.MOUSE_BUTTON}:released`,
      ]);

      // 2a) Normal STOP without requestId on empty pending table MUST NOT emit RATE_LIMITED
      const stopNoIdWs = new MockWs();
      await router.handleBrowser(stopNoIdWs as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-noid' });
      daemonSent.length = 0;
      browserSent.set(stopNoIdWs, []);
      await router.handleBrowser(stopNoIdWs as never, 'owner-1', { type: KVM_MSG.STOP, viewerId: 'v-noid' });
      expect(daemonSent.some((d) => d.msg.type === KVM_MSG.STOP)).toBe(true);
      expect(browserSent.get(stopNoIdWs)?.some((m) => m.error === KVM_ERROR.RATE_LIMITED)).toBe(false);
      expect(browserSent.get(stopNoIdWs)?.some((m) => m.state === KVM_STREAM_STATE.STOPPED && !m.error)).toBe(true);

      // 2b) Renegotiate START fails sendDaemon -> existing viewer route must NOT be deleted so dropSocket still stops Edge
      sendAllowed = false;
      await router.handleBrowser(ws as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-gen2', codec: KVM_VIDEO_CODEC.MJPEG, requestId: 'req-reneg-fail' });
      expect(router.activeViewerCount()).toBe(1);
      sendAllowed = true;

      // 2c) Failed STOP send on live Edge keeps retryable cleanup, deletes viewer route (no frames pushed),
      //     survives repeated send failure, and delivers STOP cleanly on retry (with requestId + Edge receipt, without requestId, and at full capacity)
      const retryWs = new MockWs();
      await router.handleBrowser(retryWs as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-retry-stop', requestId: 'req-retry-start' });
      const retryViewerId = daemonSent.findLast((d) => d.msg.type === KVM_MSG.START)?.msg.viewerId as string;
      sendAllowed = false;
      daemonSent.length = 0;
      browserSent.set(retryWs, []);
      await router.handleBrowser(retryWs as never, 'owner-1', { type: KVM_MSG.STOP, viewerId: 'v-retry-stop', requestId: 'req-retry-stop' });
      expect(router.activeViewerCount()).toBe(1);
      expect(browserSent.get(retryWs)?.some((m) => m.requestId === 'req-retry-stop' && m.error === KVM_ERROR.OFFLINE)).toBe(true);
      // Frames for stopped viewer MUST NOT be delivered
      browserSent.set(retryWs, []);
      router.handleDaemon({
        type: KVM_MSG.FRAME,
        viewerId: retryViewerId,
        mimeType: KVM_FRAME_MIME_TYPE.JPEG,
        seq: 99,
        timestampMs: 999,
        data: Buffer.from([1, 2, 3]).toString('base64'),
      }, 3);
      expect(browserSent.get(retryWs)).toEqual([]);
      // Retry fails a 2nd time -> browser gets OFFLINE, retryable cleanup stays alive
      browserSent.set(retryWs, []);
      await router.handleBrowser(retryWs as never, 'owner-1', { type: KVM_MSG.STOP, viewerId: 'v-retry-stop', requestId: 'req-retry-stop-fail2' });
      expect(browserSent.get(retryWs)?.some((m) => m.requestId === 'req-retry-stop-fail2' && m.error === KVM_ERROR.OFFLINE)).toBe(true);
      // Recover sendAllowed -> retry with requestId forwards STOP ONCE with serverRequestId, and Edge receipt restores client requestId (never INVALID_REQUEST)
      sendAllowed = true;
      daemonSent.length = 0;
      browserSent.set(retryWs, []);
      await router.handleBrowser(retryWs as never, 'owner-1', { type: KVM_MSG.STOP, viewerId: 'v-retry-stop', requestId: 'req-retry-stop-ok' });
      const retryStops = daemonSent.filter((d) => d.msg.type === KVM_MSG.STOP && d.msg.viewerId === retryViewerId);
      expect(retryStops).toHaveLength(1);
      expect(typeof retryStops[0]?.msg.requestId).toBe('string');
      expect(browserSent.get(retryWs)?.some((m) => m.error === KVM_ERROR.INVALID_REQUEST)).toBe(false);
      router.handleDaemon({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STOPPED,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID, KVM_CAPABILITY.MSD, KVM_CAPABILITY.ATX],
        requestId: retryStops[0]!.msg.requestId,
      }, 3);
      expect(browserSent.get(retryWs)?.some((m) => m.requestId === 'req-retry-stop-ok' && m.state === KVM_STREAM_STATE.STOPPED && !m.error)).toBe(true);

      // Retry without requestId after a failed STOP -> Edge receives STOP once and browser gets clean STOPPED (no INVALID_REQUEST / RATE_LIMITED)
      await router.handleBrowser(retryWs as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-retry-noid', requestId: 'req-retry-noid-start' });
      const retryNoIdViewerId = daemonSent.findLast((d) => d.msg.type === KVM_MSG.START)?.msg.viewerId as string;
      sendAllowed = false;
      await router.handleBrowser(retryWs as never, 'owner-1', { type: KVM_MSG.STOP, viewerId: 'v-retry-noid' });
      sendAllowed = true;
      daemonSent.length = 0;
      browserSent.set(retryWs, []);
      await router.handleBrowser(retryWs as never, 'owner-1', { type: KVM_MSG.STOP, viewerId: 'v-retry-noid' });
      expect(daemonSent.filter((d) => d.msg.type === KVM_MSG.STOP && d.msg.viewerId === retryNoIdViewerId)).toHaveLength(1);
      expect(browserSent.get(retryWs)?.some((m) => m.error === KVM_ERROR.INVALID_REQUEST || m.error === KVM_ERROR.RATE_LIMITED)).toBe(false);
      expect(browserSent.get(retryWs)?.some((m) => m.state === KVM_STREAM_STATE.STOPPED && !m.error)).toBe(true);

      // Retry with requestId when pendingWsRequests is FULL (256) -> Edge receives STOP without requestId and browser gets clean STOPPED with original requestId
      await router.handleBrowser(retryWs as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-retry-full', requestId: 'req-retry-full-start' });
      const retryFullViewerId = daemonSent.findLast((d) => d.msg.type === KVM_MSG.START)?.msg.viewerId as string;
      const fillerWs = new MockWs();
      for (let i = 0; i < KVM_LIMITS.MAX_PENDING_WS_REQUESTS; i += 1) {
        await router.handleBrowser(fillerWs as never, 'owner-1', {
          type: KVM_MSG.ATX,
          action: KVM_ATX_ACTION.STATUS,
          requestId: `fill-${i}`,
        });
      }
      sendAllowed = false;
      await router.handleBrowser(retryWs as never, 'owner-1', { type: KVM_MSG.STOP, viewerId: 'v-retry-full', requestId: 'req-retry-full-1' });
      sendAllowed = true;
      daemonSent.length = 0;
      browserSent.set(retryWs, []);
      await router.handleBrowser(retryWs as never, 'owner-1', { type: KVM_MSG.STOP, viewerId: 'v-retry-full', requestId: 'req-retry-full-ok' });
      const fullRetryStops = daemonSent.filter((d) => d.msg.type === KVM_MSG.STOP && d.msg.viewerId === retryFullViewerId);
      expect(fullRetryStops).toHaveLength(1);
      expect(fullRetryStops[0]?.msg.requestId).toBeUndefined();
      expect(browserSent.get(retryWs)?.some((m) => m.requestId === 'req-retry-full-ok' && m.state === KVM_STREAM_STATE.STOPPED && !m.error)).toBe(true);

      // 3) Verify renegotiate START fails RATE_LIMITED when pendingWsRequests is full without losing route, AND STOP with requestId forwards kvm.stop cleanly
      daemonSent.length = 0;
      browserSent.set(ws, []);
      await router.handleBrowser(ws as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-gen2', codec: KVM_VIDEO_CODEC.MJPEG, requestId: 'req-reneg-full' });
      expect(browserSent.get(ws)?.some((m) => m.requestId === 'req-reneg-full' && m.error === KVM_ERROR.RATE_LIMITED)).toBe(true);
      expect(router.activeViewerCount()).toBe(1);

      browserSent.set(ws, []);
      await router.handleBrowser(ws as never, 'owner-1', { type: KVM_MSG.STOP, viewerId: 'v-gen2', requestId: 'req-stop-full' });
      expect(router.activeViewerCount()).toBe(0);
      expect(daemonSent.some((d) => d.msg.type === KVM_MSG.STOP)).toBe(true);
      expect(browserSent.get(ws)?.some((m) => m.requestId === 'req-stop-full' && m.state === KVM_STREAM_STATE.STOPPED && !m.error)).toBe(true);

      // Verify dropSocket stops an existing viewer even if pending map is full after failed renegotiation
      const atxReq = daemonSent.find((d) => d.msg.type === KVM_MSG.ATX);
      if (atxReq) {
        router.handleDaemon({ type: KVM_MSG.ATX, action: KVM_ATX_ACTION.STATUS, ok: true, requestId: atxReq.msg.requestId }, 3);
      }
      router.dropSocket(fillerWs as never);
      await router.handleBrowser(ws as never, 'owner-1', { type: KVM_MSG.START, viewerId: 'v-drop-check', requestId: 'req-drop-check' });
      expect(router.activeViewerCount()).toBe(1);
      daemonSent.length = 0;
      router.dropSocket(ws as never);
      expect(router.activeViewerCount()).toBe(0);
      expect(daemonSent.some((d) => d.msg.type === KVM_MSG.STOP)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
