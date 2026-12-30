// @vitest-environment jsdom
import { act, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PC_SCREEN_CAPTURE_LIMITS,
  type PcCaptureDeliveryAck,
  type PcCaptureDeliveryRequest,
  type PcCaptureReadDeliveryFileRequest,
  type PcCaptureReadDeliveryFileResult,
  type PcCaptureTargetSession,
} from '@shared/pc-screen-capture.js';
import type { PcAppScreenCaptureBridge } from '../src/native-platform.js';
import type { PendingSharedSessionUpload } from '../src/services/share-receiver.js';
import {
  matchesPendingCaptureTarget,
  readCaptureDeliveryVideoFile,
  resolvePendingSharedUploadRoute,
  validateCaptureDeliveryScope,
} from '../src/pc-screen-capture-delivery.js';
import {
  PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS,
  buildPcCaptureTargetSessions,
  usePcScreenCaptureBridge,
  type UsePcScreenCaptureBridgeOptions,
} from '../src/hooks/usePcScreenCaptureBridge.js';

const mockPrimaryAccountSynced = new Set<(userId: string | null) => void>();

vi.mock('../src/multi-relay.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/multi-relay.js')>();
  return {
    ...actual,
    subscribePcPrimaryAccountSynced: (cb: (userId: string | null) => void) => {
      mockPrimaryAccountSynced.add(cb);
      return () => { mockPrimaryAccountSynced.delete(cb); };
    },
  };
});

function readFileBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer().then((buf) => new Uint8Array(buf));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('read_failed'));
    reader.readAsArrayBuffer(blob);
  });
}

function makeBridgeMock(opts?: {
  readDeliveryFile?: (req: PcCaptureReadDeliveryFileRequest) => Promise<PcCaptureReadDeliveryFileResult>;
}) {
  let deliverListener: ((req: PcCaptureDeliveryRequest) => void) | null = null;
  const syncTargetSessions = vi.fn<(sessions: PcCaptureTargetSession[]) => Promise<boolean>>(async () => true);
  const ackDelivery = vi.fn<(ack: PcCaptureDeliveryAck) => Promise<boolean>>(async () => true);
  const readDeliveryFile = vi.fn(
    opts?.readDeliveryFile ?? (async () => ({ ok: false as const, error: 'delivery_not_found' })),
  );
  const onDeliverCapture = vi.fn((listener: (req: PcCaptureDeliveryRequest) => void) => {
    deliverListener = listener;
    return () => {
      if (deliverListener === listener) deliverListener = null;
    };
  });
  const bridge: PcAppScreenCaptureBridge = {
    syncTargetSessions,
    ackDelivery,
    readDeliveryFile,
    onDeliverCapture,
  };
  return {
    bridge,
    syncTargetSessions,
    ackDelivery,
    readDeliveryFile,
    emitDeliver: (req: PcCaptureDeliveryRequest) => deliverListener?.(req),
  };
}

function Harness({ opts }: { opts: UsePcScreenCaptureBridgeOptions }) {
  usePcScreenCaptureBridge(opts);
  return null;
}

describe('pc-screen-capture-delivery scope, routing & file reading', () => {
  it('streams native filePath video deliveries across chunks preserving exact bytes and MIME', async () => {
    const fullBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const bridge: PcAppScreenCaptureBridge = {
      readDeliveryFile: vi.fn(async ({ offset = 0 }) => {
        if (offset === 0) {
          return { ok: true, data: fullBytes.slice(0, 5), offset: 0, totalBytes: 9, eof: false };
        }
        return { ok: true, data: fullBytes.slice(5), offset: 5, totalBytes: 9, eof: true };
      }),
    };
    const res = await readCaptureDeliveryVideoFile(bridge, {
      requestId: 'req-vid-native',
      kind: 'video',
      mode: 'send_now',
      target: {
        serverId: 'srv-1',
        serverName: 'Mini',
        sessionName: 'deck_app_brain',
        label: 'Brain',
        isSub: false,
        isActive: true,
        state: 'idle',
        accountUserId: 'user-1',
      },
      fileName: 'clip.mp4',
      mimeType: 'video/mp4',
      filePath: '/Users/k/captures/clip.mp4',
    }, new AbortController().signal);

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.file.type).toBe('video/mp4');
      expect(res.file.name).toBe('clip.mp4');
      expect(await readFileBytes(res.file)).toEqual(fullBytes);
    }
  });

  it('rejects primary-relay requests missing accountUserId and checks relay/account isolation', () => {
    const baseTarget: PcCaptureTargetSession = {
      serverId: 'srv-1',
      serverName: 'Mini',
      sessionName: 'deck_app_brain',
      label: 'Brain',
      isSub: false,
      isActive: true,
      state: 'idle',
      accountUserId: 'user-1',
      relayOrigin: null,
    };
    const makeReq = (target: PcCaptureTargetSession): PcCaptureDeliveryRequest => ({
      requestId: 'r1',
      kind: 'text',
      mode: 'send_now',
      target,
      fileName: 'ocr.txt',
      mimeType: 'text/plain',
      text: 'hi',
    });

    const scope = {
      authenticated: true,
      selectedServerId: 'srv-1',
      selectedAccountUserId: 'user-1',
      authUserId: 'user-1',
      relayOrigin: null,
      servers: [{ id: 'srv-1', name: 'Mini', accountUserId: 'user-1' }],
    };

    expect(validateCaptureDeliveryScope(makeReq({ ...baseTarget, accountUserId: null }), scope))
      .toEqual({ ok: false, error: 'account_mismatch' });
    expect(validateCaptureDeliveryScope(makeReq({ ...baseTarget, accountUserId: 'user-2' }), scope))
      .toEqual({ ok: false, error: 'account_mismatch' });
    expect(validateCaptureDeliveryScope(makeReq({ ...baseTarget, relayOrigin: 'https://other.relay.test' }), scope))
      .toEqual({ ok: false, error: 'relay_origin_mismatch' });
    expect(validateCaptureDeliveryScope(makeReq(baseTarget), scope)).toEqual({ ok: true });
  });

  it('matches pending uploads strictly by serverId, sessionName, isSub, relayOrigin, and accountUserId', () => {
    const upload: PendingSharedSessionUpload = {
      id: 'pc-capture:1',
      requestId: '1',
      serverId: 'srv-1',
      sessionName: 'deck_app_brain',
      files: [],
      isSub: false,
      relayOrigin: null,
      accountUserId: 'user-a',
    };
    expect(matchesPendingCaptureTarget(upload, {
      serverId: 'srv-1', sessionName: 'deck_app_brain', isSub: false, relayOrigin: null, accountUserId: 'user-a',
    })).toBe(true);
    expect(matchesPendingCaptureTarget(upload, {
      serverId: 'srv-1', sessionName: 'deck_app_brain', isSub: false, relayOrigin: null, accountUserId: 'user-b',
    })).toBe(false);
    expect(matchesPendingCaptureTarget(upload, {
      serverId: 'srv-1', sessionName: 'deck_app_brain', isSub: false, relayOrigin: 'https://ext.relay', accountUserId: null,
    })).toBe(false);
    expect(matchesPendingCaptureTarget(upload, {
      serverId: 'srv-1', sessionName: 'deck_app_brain', isSub: true, relayOrigin: null, accountUserId: 'user-a',
    })).toBe(false);
  });

  it('routes external-relay targets via aggregate switcher instead of owned handleSelectServer', () => {
    const extUpload: PendingSharedSessionUpload = {
      id: 'pc-capture:ext',
      requestId: 'ext',
      serverId: 'srv-ext',
      sessionName: 'deck_ext_brain',
      files: [],
      relayOrigin: 'https://relay.example.com',
      accountUserId: null,
    };
    expect(resolvePendingSharedUploadRoute({
      upload: extUpload,
      selectedServerId: 'srv-1',
      selectedAccountUserId: 'user-1',
      authUserId: 'user-1',
      activeRelayOrigin: null,
      activeSession: 'deck_app_brain',
      aggregateViewActive: true,
      showTaskMode: false,
      focusedSubId: null,
      openSubIds: new Set(),
      subSessions: [],
      servers: [{ id: 'srv-1', name: 'Local' }],
      hasMatchingAggregateTab: true,
    })).toEqual({ action: 'switch_aggregate', serverId: 'srv-ext', sessionName: 'deck_ext_brain' });

    expect(resolvePendingSharedUploadRoute({
      upload: { ...extUpload, serverId: 'srv-ext' },
      selectedServerId: 'srv-1',
      selectedAccountUserId: 'user-1',
      authUserId: 'user-1',
      activeRelayOrigin: null,
      activeSession: 'deck_app_brain',
      aggregateViewActive: true,
      showTaskMode: false,
      focusedSubId: null,
      openSubIds: new Set(),
      subSessions: [],
      servers: [{ id: 'srv-1', name: 'Local' }],
      hasMatchingAggregateTab: false,
    })).toEqual({ action: 'abort_scope' });
  });

  it('retains the active target even when more than maxSessions entries exist', () => {
    const manySessions = Array.from({ length: PC_SCREEN_CAPTURE_LIMITS.maxSessions + 40 }, (_, i) => ({
      name: `deck_proj_${i}`,
      label: `Session ${i}`,
      state: 'idle',
    }));
    const activeName = `deck_proj_${PC_SCREEN_CAPTURE_LIMITS.maxSessions + 35}`;
    const targets = buildPcCaptureTargetSessions({
      authenticated: true,
      selectedServerId: 'srv-1',
      selectedServerName: 'Mini',
      selectedAccountUserId: 'user-1',
      authUserId: 'user-1',
      relayOrigin: null,
      manualDashboard: false,
      activeSession: activeName,
      focusedSubId: null,
      openSubIds: new Set(),
      sessions: manySessions,
      subSessions: [],
      directoryEntries: [
        {
          serverId: 'srv-2',
          serverName: 'Remote',
          sessionName: 'deck_unpinned_main',
          label: 'Unpinned Main',
          state: 'idle',
          accountUserId: 'user-1',
        },
      ],
    });
    expect(targets.length).toBe(PC_SCREEN_CAPTURE_LIMITS.maxSessions);
    expect(targets[0]).toMatchObject({ sessionName: activeName, isActive: true });
  });
});

describe('usePcScreenCaptureBridge lifecycle & cross-server integration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function baseOpts(overrides: Partial<UsePcScreenCaptureBridgeOptions> = {}): UsePcScreenCaptureBridgeOptions {
    return {
      authenticated: true,
      selectedServerId: 'srv-1',
      selectedServerName: 'Mini',
      selectedAccountUserId: 'user-1',
      authUserId: 'user-1',
      relayOrigin: null,
      manualDashboard: false,
      activeSession: 'deck_app_brain',
      focusedSubId: null,
      openSubIds: new Set(),
      sessions: [{ name: 'deck_app_brain', label: 'Brain', state: 'idle' }],
      subSessions: [{ id: 'sub-1', sessionName: 'deck_sub_1', label: 'Sub 1', parentSession: 'deck_app_brain', state: 'idle' }],
      servers: [{ id: 'srv-1', name: 'Mini', accountUserId: 'user-1' }, { id: 'srv-2', name: 'Remote', accountUserId: 'user-1' }],
      onEnqueueUpload: vi.fn(),
      onRemoveUpload: vi.fn(),
      onFocusSubSession: vi.fn(),
      readCachedSessions: (serverId) => serverId === 'srv-2'
        ? [{ name: 'deck_srv2_main', label: 'Remote Main', state: 'idle' }]
        : [],
      ...overrides,
    };
  }

  it('includes non-aggregate cross-server sessions from cache and delivers native filePath videos', async () => {
    const videoBytes = new Uint8Array([10, 20, 30, 40]);
    const mock = makeBridgeMock({
      readDeliveryFile: async () => ({
        ok: true,
        data: videoBytes,
        offset: 0,
        totalBytes: videoBytes.byteLength,
        eof: true,
      }),
    });
    const uploads: PendingSharedSessionUpload[] = [];
    render(<Harness opts={baseOpts({
      bridgeOverride: mock.bridge,
      onEnqueueUpload: (u) => uploads.push(u),
    })} />);

    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(1);
    const synced = mock.syncTargetSessions.mock.calls[0]![0];
    expect(synced.some((t) => t.serverId === 'srv-2' && t.sessionName === 'deck_srv2_main')).toBe(true);

    // Deliver native video shape (filePath only, no bytesBase64) to unpinned srv-2 session.
    mock.emitDeliver({
      requestId: 'vid-cross-1',
      kind: 'video',
      mode: 'send_now',
      target: {
        serverId: 'srv-2',
        serverName: 'Remote',
        sessionName: 'deck_srv2_main',
        label: 'Remote Main',
        isSub: false,
        isActive: false,
        state: 'idle',
        accountUserId: 'user-1',
      },
      fileName: 'rec.mp4',
      mimeType: 'video/mp4',
      filePath: '/Users/k/captures/rec.mp4',
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.serverId).toBe('srv-2');
    expect(uploads[0]!.accountUserId).toBe('user-1');
    expect(uploads[0]!.files[0]!.type).toBe('video/mp4');
    let fileBytes: Uint8Array;
    vi.useRealTimers();
    try {
      fileBytes = await readFileBytes(uploads[0]!.files[0]!);
    } finally {
      vi.useFakeTimers();
    }
    expect(fileBytes).toEqual(videoBytes);
    uploads[0]!.onDeliveryResult?.({ ok: true });
    expect(mock.ackDelivery).toHaveBeenCalledWith({ requestId: 'vid-cross-1', ok: true });

    // Duplicate requestId must NOT re-enqueue even after settlement.
    mock.emitDeliver({
      requestId: 'vid-cross-1',
      kind: 'video',
      mode: 'send_now',
      target: {
        serverId: 'srv-2',
        serverName: 'Remote',
        sessionName: 'deck_srv2_main',
        label: 'Remote Main',
        isSub: false,
        isActive: false,
        state: 'idle',
        accountUserId: 'user-1',
      },
      fileName: 'rec.mp4',
      mimeType: 'video/mp4',
      filePath: '/Users/k/captures/rec.mp4',
    });
    expect(uploads).toHaveLength(1);
  });

  it('removes timed-out request from queue, aborts signal, and acks unmount', async () => {
    const mock = makeBridgeMock();
    const uploads: PendingSharedSessionUpload[] = [];
    const onRemoveUpload = vi.fn();
    const { unmount } = render(<Harness opts={baseOpts({
      bridgeOverride: mock.bridge,
      onEnqueueUpload: (u) => uploads.push(u),
      onRemoveUpload,
      ackTimeoutMs: 5_000,
    })} />);

    mock.emitDeliver({
      requestId: 'req-timeout',
      kind: 'text',
      mode: 'send_now',
      target: {
        serverId: 'srv-1',
        serverName: 'Mini',
        sessionName: 'deck_app_brain',
        label: 'Brain',
        isSub: false,
        isActive: true,
        state: 'idle',
        accountUserId: 'user-1',
      },
      fileName: 'ocr.txt',
      mimeType: 'text/plain',
      text: 'slow',
    });
    await act(async () => { await Promise.resolve(); });
    expect(uploads).toHaveLength(1);
    const signal = uploads[0]!.signal!;
    expect(signal.aborted).toBe(false);

    act(() => { vi.advanceTimersByTime(5_000); });
    expect(signal.aborted).toBe(true);
    expect(onRemoveUpload).toHaveBeenCalledWith('pc-capture:req-timeout');
    expect(mock.ackDelivery).toHaveBeenCalledWith({
      requestId: 'req-timeout',
      ok: false,
      error: 'delivery_timeout',
    });

    // Late completion after timeout is ignored.
    const ackCount = mock.ackDelivery.mock.calls.length;
    uploads[0]!.onDeliveryResult?.({ ok: true });
    expect(mock.ackDelivery).toHaveBeenCalledTimes(ackCount);

    // Enqueue a second request and unmount -> must ack renderer_unmounted.
    mock.emitDeliver({
      requestId: 'req-unmount',
      kind: 'text',
      mode: 'send_now',
      target: {
        serverId: 'srv-1',
        serverName: 'Mini',
        sessionName: 'deck_app_brain',
        label: 'Brain',
        isSub: false,
        isActive: true,
        state: 'idle',
        accountUserId: 'user-1',
      },
      fileName: 'ocr.txt',
      mimeType: 'text/plain',
      text: 'bye',
    });
    await act(async () => { await Promise.resolve(); });
    unmount();
    expect(mock.ackDelivery).toHaveBeenCalledWith({
      requestId: 'req-unmount',
      ok: false,
      error: 'renderer_unmounted',
    });
  });

  it('throttles rapid sync updates while pushing active-target switches immediately', () => {
    const mock = makeBridgeMock();
    const initial = baseOpts({ bridgeOverride: mock.bridge });
    const { rerender } = render(<Harness opts={initial} />);
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(1);

    rerender(<Harness opts={{ ...initial, sessions: [{ name: 'deck_app_brain', label: 'Brain', state: 'running' }] }} />);
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(1);

    act(() => { vi.advanceTimersByTime(PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS); });
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(2);

    rerender(<Harness opts={{ ...initial, focusedSubId: 'sub-1', openSubIds: new Set(['sub-1']) }} />);
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(3);
  });

  it('re-pushes target sessions immediately on verified primary account sync and unsubscribes on unmount', () => {
    const mock = makeBridgeMock();
    const initial = baseOpts({ bridgeOverride: mock.bridge });
    const { rerender, unmount } = render(<Harness opts={initial} />);
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(1);

    // Same fingerprint would normally be suppressed; non-null account sync forces immediate re-push.
    act(() => {
      for (const cb of mockPrimaryAccountSynced) cb('user-1');
    });
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(2);

    // null userId or unauthenticated state MUST NOT re-push.
    act(() => {
      for (const cb of mockPrimaryAccountSynced) cb(null);
    });
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(2);

    rerender(<Harness opts={{ ...initial, authenticated: false }} />);
    const countWhileUnauth = mock.syncTargetSessions.mock.calls.length;
    act(() => {
      for (const cb of mockPrimaryAccountSynced) cb('user-1');
    });
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(countWhileUnauth);

    // Unmount removes subscription cleanly.
    unmount();
    act(() => {
      for (const cb of mockPrimaryAccountSynced) cb('user-1');
    });
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(countWhileUnauth);
  });
});
