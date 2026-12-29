// @vitest-environment jsdom
import { act, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PC_SCREEN_CAPTURE_LIMITS,
  type PcCaptureDeliveryAck,
  type PcCaptureDeliveryRequest,
  type PcCaptureTargetSession,
} from '@shared/pc-screen-capture.js';
import type { PcAppScreenCaptureBridge } from '../src/native-platform.js';
import type { PendingSharedSessionUpload } from '../src/services/share-receiver.js';
import {
  PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS,
  buildCaptureDeliveryFile,
  buildPcCaptureTargetSessions,
  decodeBase64ToBytes,
  usePcScreenCaptureBridge,
  validateCaptureDeliveryScope,
  type UsePcScreenCaptureBridgeOptions,
} from '../src/hooks/usePcScreenCaptureBridge.js';

function makeBridgeMock() {
  let deliverListener: ((req: PcCaptureDeliveryRequest) => void) | null = null;
  const syncTargetSessions = vi.fn<(sessions: PcCaptureTargetSession[]) => Promise<boolean>>(async () => true);
  const ackDelivery = vi.fn<(ack: PcCaptureDeliveryAck) => Promise<boolean>>(async () => true);
  const onDeliverCapture = vi.fn((listener: (req: PcCaptureDeliveryRequest) => void) => {
    deliverListener = listener;
    return () => {
      if (deliverListener === listener) deliverListener = null;
    };
  });
  const bridge: PcAppScreenCaptureBridge = {
    syncTargetSessions,
    ackDelivery,
    onDeliverCapture,
  };
  return {
    bridge,
    syncTargetSessions,
    ackDelivery,
    onDeliverCapture,
    emitDeliver: (req: PcCaptureDeliveryRequest) => deliverListener?.(req),
  };
}

function Harness({ opts }: { opts: UsePcScreenCaptureBridgeOptions }) {
  usePcScreenCaptureBridge(opts);
  return null;
}

describe('usePcScreenCaptureBridge helpers', () => {
  it('decodes base64 and rejects invalid or oversized payloads', () => {
    const ok = decodeBase64ToBytes('data:image/png;base64,aGVsbG8=', 100);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(new TextDecoder().decode(ok.bytes)).toBe('hello');
    }
    expect(decodeBase64ToBytes('', 100)).toEqual({ ok: false, error: 'empty_payload' });
    expect(decodeBase64ToBytes('***not-base64***', 100)).toEqual({ ok: false, error: 'invalid_base64' });
    expect(decodeBase64ToBytes(btoa('abcdef'), 4)).toEqual({ ok: false, error: 'file_too_large' });
  });

  it('builds sanitized File objects for image and video deliveries', () => {
    const built = buildCaptureDeliveryFile({
      requestId: 'req-1',
      kind: 'image',
      mode: 'attach',
      target: {
        serverId: 'srv-1',
        serverName: 'Mini',
        sessionName: 'deck_app_brain',
        label: 'Brain',
        isSub: false,
        isActive: true,
        state: 'idle',
      },
      fileName: '../../evil/shot.png',
      mimeType: 'image/png',
      bytesBase64: btoa('png-data'),
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.file).toBeInstanceOf(File);
      expect(built.file.name).toBe('.._.._evil_shot.png');
      expect(built.file.type).toBe('image/png');
      expect(built.file.size).toBe(8);
    }

    const oversized = buildCaptureDeliveryFile({
      requestId: 'req-2',
      kind: 'image',
      mode: 'attach',
      target: {
        serverId: 'srv-1',
        serverName: 'Mini',
        sessionName: 'deck_app_brain',
        label: 'Brain',
        isSub: false,
        isActive: true,
        state: 'idle',
      },
      fileName: 'huge.png',
      mimeType: 'image/png',
      bytesBase64: 'AAAA'.repeat(Math.ceil((PC_SCREEN_CAPTURE_LIMITS.maxImageBytes + 12) / 3)),
    });
    expect(oversized).toEqual({ ok: false, error: 'file_too_large' });
  });

  it('orders active session first and prioritizes open sub-sessions with account/relay isolation', () => {
    const targets = buildPcCaptureTargetSessions({
      authenticated: true,
      selectedServerId: 'srv-1',
      selectedServerName: 'Mini',
      accountUserId: 'user-1',
      relayOrigin: null,
      manualDashboard: false,
      activeSession: 'deck_app_brain',
      focusedSubId: 'sub-open',
      openSubIds: new Set(['sub-open']),
      sessions: [
        { name: 'deck_app_brain', label: 'Brain', state: 'idle' },
        { name: 'deck_app_w1', label: 'Worker', state: 'running' },
      ],
      subSessions: [
        { id: 'sub-closed-win', sessionName: 'deck_sub_closed', label: 'Closed', parentSession: 'deck_app_brain', state: 'idle', closedAt: 123 },
        { id: 'sub-bg', sessionName: 'deck_sub_bg', label: 'Background', parentSession: 'deck_app_brain', state: 'idle' },
        { id: 'sub-open', sessionName: 'deck_sub_open', label: 'Focused Sub', parentSession: 'deck_app_brain', state: 'running' },
      ],
      aggregateTabs: [
        {
          serverId: 'srv-2',
          serverName: 'Remote',
          sessionName: 'deck_remote_brain',
          label: 'Remote Brain',
          state: 'idle',
          isExternalRelay: true,
          relayOrigin: 'https://relay.example.com/',
        },
        {
          serverId: 'srv-1',
          serverName: 'Mini',
          sessionName: 'deck_app_brain',
          label: 'Dup',
        },
      ],
    });

    expect(targets.map((t) => t.sessionName)).toEqual([
      'deck_sub_open',
      'deck_app_brain',
      'deck_app_w1',
      'deck_sub_bg',
      'deck_remote_brain',
    ]);
    expect(targets[0]).toMatchObject({ isSub: true, isActive: true, accountUserId: 'user-1', relayOrigin: null });
    expect(targets[4]).toMatchObject({ isSub: false, isActive: false, relayOrigin: 'https://relay.example.com', accountUserId: null });
  });

  it('enforces auth, relay origin, account, and server existence checks', () => {
    const baseReq: PcCaptureDeliveryRequest = {
      requestId: 'r1',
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
        relayOrigin: null,
      },
      fileName: 'ocr.txt',
      mimeType: 'text/plain',
      text: 'hello',
    };

    expect(validateCaptureDeliveryScope(baseReq, {
      authenticated: false,
      selectedServerId: 'srv-1',
      accountUserId: 'user-1',
      relayOrigin: null,
      servers: [{ id: 'srv-1' }],
    })).toEqual({ ok: false, error: 'unauthenticated' });

    expect(validateCaptureDeliveryScope(baseReq, {
      authenticated: true,
      selectedServerId: 'srv-1',
      accountUserId: 'user-2',
      relayOrigin: null,
      servers: [{ id: 'srv-1' }],
    })).toEqual({ ok: false, error: 'account_mismatch' });

    expect(validateCaptureDeliveryScope({
      ...baseReq,
      target: { ...baseReq.target, relayOrigin: 'https://other.relay.test' },
    }, {
      authenticated: true,
      selectedServerId: 'srv-1',
      accountUserId: 'user-1',
      relayOrigin: null,
      servers: [{ id: 'srv-1' }],
    })).toEqual({ ok: false, error: 'relay_origin_mismatch' });

    expect(validateCaptureDeliveryScope({
      ...baseReq,
      target: { ...baseReq.target, serverId: 'srv-missing' },
    }, {
      authenticated: true,
      selectedServerId: 'srv-1',
      accountUserId: 'user-1',
      relayOrigin: null,
      servers: [{ id: 'srv-1' }],
    })).toEqual({ ok: false, error: 'target_server_not_found' });
  });
});

describe('usePcScreenCaptureBridge hook', () => {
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
      accountUserId: 'user-1',
      relayOrigin: null,
      manualDashboard: false,
      activeSession: 'deck_app_brain',
      focusedSubId: null,
      openSubIds: new Set(),
      sessions: [{ name: 'deck_app_brain', label: 'Brain', state: 'idle' }],
      subSessions: [{ id: 'sub-1', sessionName: 'deck_sub_1', label: 'Sub 1', parentSession: 'deck_app_brain', state: 'idle' }],
      servers: [{ id: 'srv-1', name: 'Mini' }, { id: 'srv-2', name: 'Remote' }],
      onEnqueueUpload: vi.fn(),
      onFocusSubSession: vi.fn(),
      ...overrides,
    };
  }

  it('is a no-op when bridge is null', () => {
    const onEnqueueUpload = vi.fn();
    render(<Harness opts={baseOpts({ bridgeOverride: null, onEnqueueUpload })} />);
    expect(onEnqueueUpload).not.toHaveBeenCalled();
  });

  it('deduplicates and throttles session target sync pushes', () => {
    const mock = makeBridgeMock();
    const initial = baseOpts({ bridgeOverride: mock.bridge });
    const { rerender } = render(<Harness opts={initial} />);
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(1);

    // Same structural snapshot -> no extra push.
    rerender(<Harness opts={{ ...initial, sessions: [{ name: 'deck_app_brain', label: 'Brain', state: 'idle' }] }} />);
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(1);

    // Rapid state change (same active target identity) -> throttled.
    rerender(<Harness opts={{ ...initial, sessions: [{ name: 'deck_app_brain', label: 'Brain', state: 'running' }] }} />);
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS);
    });
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(2);
    expect(mock.syncTargetSessions.mock.calls[1]![0][0]!.state).toBe('running');

    // Active target identity change -> immediate push.
    rerender(<Harness opts={{
      ...initial,
      focusedSubId: 'sub-1',
      openSubIds: new Set(['sub-1']),
    }} />);
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(3);
    expect(mock.syncTargetSessions.mock.calls[2]![0][0]).toMatchObject({
      sessionName: 'deck_sub_1',
      isSub: true,
      isActive: true,
    });
  });

  it('delivers image, video, and OCR text with isolation checks and idempotent acks', () => {
    const mock = makeBridgeMock();
    const uploads: PendingSharedSessionUpload[] = [];
    const onFocusSubSession = vi.fn();
    const onEnqueueUpload = vi.fn((upload: PendingSharedSessionUpload) => {
      uploads.push(upload);
    });
    render(<Harness opts={baseOpts({
      bridgeOverride: mock.bridge,
      onEnqueueUpload,
      onFocusSubSession,
      ackTimeoutMs: 5_000,
    })} />);

    // 1. Cross-account delivery rejected before enqueue.
    mock.emitDeliver({
      requestId: 'req-bad-acct',
      kind: 'image',
      mode: 'attach',
      target: {
        serverId: 'srv-1',
        serverName: 'Mini',
        sessionName: 'deck_app_brain',
        label: 'Brain',
        isSub: false,
        isActive: true,
        state: 'idle',
        accountUserId: 'other-user',
      },
      fileName: 'shot.png',
      mimeType: 'image/png',
      bytesBase64: btoa('abc'),
    });
    expect(onEnqueueUpload).not.toHaveBeenCalled();
    expect(mock.ackDelivery).toHaveBeenCalledWith({
      requestId: 'req-bad-acct',
      ok: false,
      error: 'account_mismatch',
    });

    // 2. Image attach delivery to current main session.
    mock.emitDeliver({
      requestId: 'req-img',
      kind: 'image',
      mode: 'attach',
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
      fileName: 'shot.png',
      mimeType: 'image/png',
      bytesBase64: btoa('pngbytes'),
      caption: 'Check this',
    });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.autoSend).toBe(false);
    expect(uploads[0]!.text).toBe('Check this');
    expect(uploads[0]!.files[0]).toBeInstanceOf(File);
    uploads[0]!.onDeliveryResult?.({ ok: true });
    expect(mock.ackDelivery).toHaveBeenCalledWith({ requestId: 'req-img', ok: true });

    // 3. Video send_now to local sub-session focuses sub and forwards subSessionId.
    mock.emitDeliver({
      requestId: 'req-vid',
      kind: 'video',
      mode: 'send_now',
      target: {
        serverId: 'srv-1',
        serverName: 'Mini',
        sessionName: 'deck_sub_1',
        label: 'Sub 1',
        isSub: true,
        isActive: false,
        state: 'idle',
        parentSessionName: 'deck_app_brain',
        accountUserId: 'user-1',
      },
      fileName: 'clip.mp4',
      mimeType: 'video/mp4',
      bytesBase64: btoa('mp4bytes'),
    });
    expect(onFocusSubSession).toHaveBeenCalledWith('sub-1');
    expect(uploads).toHaveLength(2);
    expect(uploads[1]).toMatchObject({
      serverId: 'srv-1',
      sessionName: 'deck_sub_1',
      isSub: true,
      subSessionId: 'sub-1',
      parentSessionName: 'deck_app_brain',
      autoSend: true,
    });
    uploads[1]!.onDeliveryResult?.({ ok: false, error: 'upload_failed' });
    expect(mock.ackDelivery).toHaveBeenCalledWith({ requestId: 'req-vid', ok: false, error: 'upload_failed' });

    // 4. OCR text send_now to another server's sub-session times out cleanly once.
    mock.emitDeliver({
      requestId: 'req-ocr',
      kind: 'text',
      mode: 'send_now',
      target: {
        serverId: 'srv-2',
        serverName: 'Remote',
        sessionName: 'deck_sub_remote',
        label: 'Remote Sub',
        isSub: true,
        isActive: false,
        state: 'idle',
        parentSessionName: 'deck_remote_brain',
        accountUserId: 'user-1',
      },
      fileName: 'ocr.txt',
      mimeType: 'text/plain',
      text: 'Recognized text',
    });
    expect(uploads[2]).toMatchObject({
      serverId: 'srv-2',
      sessionName: 'deck_sub_remote',
      isSub: true,
      parentSessionName: 'deck_remote_brain',
      text: 'Recognized text',
      autoSend: true,
    });
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(mock.ackDelivery).toHaveBeenCalledWith({ requestId: 'req-ocr', ok: false, error: 'delivery_timeout' });
    const countAfterTimeout = mock.ackDelivery.mock.calls.length;
    uploads[2]!.onDeliveryResult?.({ ok: true });
    expect(mock.ackDelivery).toHaveBeenCalledTimes(countAfterTimeout);
  });
});
