// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { h } from 'preact';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import {
  KVM_ATX_ACTION,
  KVM_BACKEND,
  KVM_CAPABILITY,
  KVM_DIAG_HINT,
  KVM_DIAG_STATUS,
  KVM_ENCODER_BACKEND,
  KVM_ERROR,
  KVM_FRAME_MIME_TYPE,
  KVM_HID_EVENT,
  KVM_INPUT_STATE,
  KVM_LIMITS,
  KVM_MOUSE_BUTTON,
  KVM_MSD_ACTION,
  KVM_MSD_DRIVE_MODE,
  KVM_MSG,
  KVM_PERFORMANCE_TIER,
  KVM_STREAM_STATE,
  KVM_TARGET_OS,
  KVM_VIDEO_CODEC,
  validateKvmOutboundMessage,
} from '@shared/kvm.js';
import {
  KvmRemoteDesktopClient,
  formatKvmBitrate,
  isWebCodecsH264Supported,
  loadKvmCodecPreference,
  parseH264AvcCodecString,
  resolveDefaultStartFps,
  saveKvmCodecPreference,
  splitUtf8Chunks,
  type KvmClientDeps,
  type KvmSnapshot,
} from '../src/kvm-remote-desktop-client.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_ENCODER_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
} from '@shared/remote-desktop-platform.js';
import {
  REMOTE_DESKTOP_INPUT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
} from '@shared/remote-desktop-access.js';
import { CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY } from '@shared/controlled-node-auto-unlock.js';
import { KvmRemoteDesktopView, parseKvmMsdState } from '../src/components/KvmRemoteDesktopView.js';
import {
  KvmAtxPopover,
  KvmMsdDrawer,
  computeKvmAtxPopoverPosition,
  formatKvmErrorMessage,
  parseKvmAtxState,
  useKvmDeviceControls,
} from '../src/components/KvmDeviceControls.js';
import { FILE_UPLOAD_TRANSPORT_MODE } from '../src/direct-file-transfer.js';
import { RemoteDesktopPanel } from '../src/components/RemoteDesktopPanel.js';
import type { ControlledMachineRecord } from '../src/controlled-node-remote-desktop.js';
import type { RemoteDesktopConnectionManager } from '../src/remote-desktop-connection-manager.js';
import { readStylesheetWithImports } from './helpers/read-css.js';
const POINTER_EVENT_PROPS = ['onpointerdown', 'onpointermove', 'onpointerup', 'onpointercancel'] as const;
const originalPointerEventDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'PointerEvent');
const originalHtmlElementPointerDescriptors = POINTER_EVENT_PROPS.map((prop) => ({
  prop,
  descriptor: Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop),
}));

class TestPointerEvent extends MouseEvent {
  pointerId: number;
  pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.pointerType = init.pointerType ?? 'mouse';
  }
}

beforeAll(() => {
  Object.defineProperty(globalThis, 'PointerEvent', {
    configurable: true,
    writable: true,
    value: TestPointerEvent,
  });
  for (const prop of POINTER_EVENT_PROPS) {
    if (!(prop in HTMLElement.prototype)) {
      Object.defineProperty(HTMLElement.prototype, prop, {
        configurable: true,
        writable: true,
        value: null,
      });
    }
  }
});

afterAll(() => {
  if (originalPointerEventDescriptor) {
    Object.defineProperty(globalThis, 'PointerEvent', originalPointerEventDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>).PointerEvent;
  }
  for (const { prop, descriptor } of originalHtmlElementPointerDescriptors) {
    if (descriptor) {
      Object.defineProperty(HTMLElement.prototype, prop, descriptor);
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)[prop];
    }
  }
});

const i18nMock = vi.hoisted(() => ({
  t: (key: string, opts?: Record<string, unknown> | string) => {
    if (!opts) return key;
    if (typeof opts === 'string') return `${key}:${opts}`;
    if ('defaultValue' in opts && opts.defaultValue !== undefined) {
      return `${key}:${String(opts.defaultValue)}`;
    }
    return `${key}(${JSON.stringify(opts)})`;
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: i18nMock.t }),
}));

const uploadFileMock = vi.hoisted(() => vi.fn());
vi.mock('../src/direct-file-transfer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/direct-file-transfer.js')>();
  return {
    ...actual,
    uploadFileWithDirectFallback: (...args: unknown[]) => uploadFileMock(...args),
  };
});

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  binaryType: BinaryType = 'blob';
  sent: string[] = [];

  constructor(public readonly url: string) {
    super();
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(new CloseEvent('close', { code: 1000, reason: 'closed' }));
  }

  triggerOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  triggerJson(payload: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) }));
  }
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function makeKvmMachine(overrides?: Partial<ControlledMachineRecord>): ControlledMachineRecord {
  return {
    serverId: 'srv_kvm_1',
    displayName: 'PiKVM Lab',
    online: true,
    execEnabled: true,
    platform: 'linux_aikvm',
    capabilities: [
      KVM_CAPABILITY.AIKVM,
      KVM_CAPABILITY.VIDEO_MJPEG,
      KVM_CAPABILITY.VIDEO_H264,
      KVM_CAPABILITY.HID,
      KVM_CAPABILITY.MSD,
      KVM_CAPABILITY.ATX,
    ],
    accessRole: 'owner',
    ...overrides,
  };
}

describe('KvmRemoteDesktopClient + KvmRemoteDesktopView', () => {
  const origVideoDecoder = (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
  const origEncodedVideoChunk = (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk;
  const origCreateImageBitmap = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  afterEach(() => {
    cleanup();
    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = origVideoDecoder;
    (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = origEncodedVideoChunk;
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origCreateImageBitmap;
    window.matchMedia = origMatchMedia;
    vi.restoreAllMocks();
  });

  it('parses SPS profile/level into an avc1 codec string and chunks UTF-8 type_text payloads', () => {
    const spsHigh = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1f, 0xac]);
    expect(parseH264AvcCodecString(spsHigh)).toBe('avc1.64001F');

    const longText = '你好世界-'.repeat(60);
    const chunks = splitUtf8Chunks(longText, 128);
    expect(chunks.length).toBeGreaterThan(1);
    const encoder = new TextEncoder();
    for (const chunk of chunks) {
      expect(encoder.encode(chunk).byteLength).toBeLessThanOrEqual(128);
    }
    expect(chunks.join('')).toBe(longText);
  });

  it('falls back to MJPEG when WebCodecs is unsupported in browser', async () => {
    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = undefined;
    (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = undefined;
    expect(isWebCodecsH264Supported()).toBe(false);

    let sock: FakeWebSocket | null = null;
    const snapshots: KvmSnapshot[] = [];
    const client = new KvmRemoteDesktopClient({
      serverId: 'srv_kvm_1',
      initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      fetchTicket: async () => 'ticket-1',
      createSocket: (url) => {
        sock = new FakeWebSocket(url);
        return sock as unknown as WebSocket;
      },
      onSnapshot: (s) => snapshots.push(s),
    });

    client.start();
    await waitFor(() => expect(sock).not.toBeNull());
    sock!.triggerOpen();

    const startPayload = sock!.sent.map((raw) => JSON.parse(raw)).find((m) => m.type === KVM_MSG.START);
    expect(startPayload?.codec).toBe(KVM_VIDEO_CODEC.MJPEG);
    expect(client.current().codecFallbackReason).toBe('webcodecs_unsupported');

    expect(client.sendTypeText('你好', KVM_TARGET_OS.LINUX)).toBe(true);
    expect(client.sendTypeText('hello')).toBe(true);
    const textMsgs = sock!.sent
      .map((raw) => JSON.parse(raw))
      .filter((m) => m.type === KVM_MSG.HID && m.event === KVM_HID_EVENT.TYPE_TEXT);
    expect(textMsgs).toContainEqual({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.TYPE_TEXT,
      text: '你好',
      targetOs: KVM_TARGET_OS.LINUX,
      allowClipboard: true,
    });
    expect(textMsgs).toContainEqual({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.TYPE_TEXT,
      text: 'hello',
      allowClipboard: true,
    });
    client.dispose();
  });

  it('decodes Annex-B H.264 with WebCodecs, drops leading P-frames, and falls back to MJPEG on decoder error', async () => {
    const decodeMock = vi.fn();
    const configureMock = vi.fn();
    const closeMock = vi.fn();
    let decoderInit: {
      output: (frame: { close: () => void; displayWidth?: number; displayHeight?: number }) => void;
      error: (err: Error) => void;
    } | null = null;

    class MockVideoDecoder {
      static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
      state = 'configured';
      constructor(init: typeof decoderInit) {
        decoderInit = init;
      }
      configure(cfg: unknown) { configureMock(cfg); }
      decode(chunk: unknown) { decodeMock(chunk); }
      close() { this.state = 'closed'; closeMock(); }
    }
    class MockEncodedVideoChunk {
      constructor(public init: { type: string; timestamp: number; data: Uint8Array }) {}
    }

    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = MockVideoDecoder;
    (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = MockEncodedVideoChunk;

    const canvas = document.createElement('canvas');
    const drawImage = vi.fn();
    vi.spyOn(canvas, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);

    let sock: FakeWebSocket | null = null;
    const client = new KvmRemoteDesktopClient({
      serverId: 'srv_kvm_1',
      initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      fetchTicket: async () => 'ticket-h264',
      createSocket: (url) => {
        sock = new FakeWebSocket(url);
        return sock as unknown as WebSocket;
      },
    });
    client.attachCanvas(canvas);
    client.start();
    await waitFor(() => expect(sock).not.toBeNull());
    sock!.triggerOpen();

    const initialStart = sock!.sent.map((raw) => JSON.parse(raw)).find((m) => m.type === KVM_MSG.START);
    expect(initialStart?.codec).toBe(KVM_VIDEO_CODEC.H264);

    // Inter-frame arriving before IDR must be ignored while awaiting keyframe
    sock!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      codec: KVM_VIDEO_CODEC.H264,
      seq: 1,
      width: 1280,
      height: 720,
      keyframe: false,
      timestampMs: 1000,
      data: toBase64(new Uint8Array([0, 0, 0, 1, 0x41, 0x9a])),
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(decodeMock).not.toHaveBeenCalled();

    // Keyframe with SPS+IDR configures VideoDecoder without description and decodes
    sock!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      codec: KVM_VIDEO_CODEC.H264,
      seq: 2,
      width: 1280,
      height: 720,
      keyframe: true,
      timestampMs: 1033,
      data: toBase64(new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88])),
    });

    await waitFor(() => expect(configureMock).toHaveBeenCalled());
    expect(configureMock).toHaveBeenCalledWith(expect.objectContaining({ codec: 'avc1.64001F', optimizeForLatency: true }));
    expect(configureMock.mock.calls[0]?.[0]).not.toHaveProperty('description');
    expect(decodeMock).toHaveBeenCalledTimes(1);

    const frameClose = vi.fn();
    decoderInit!.output({ close: frameClose, displayWidth: 1280, displayHeight: 720 });
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(frameClose).toHaveBeenCalledTimes(1);
    expect(client.current().firstFramePresented).toBe(true);
    expect(client.current().activeCodec).toBe(KVM_VIDEO_CODEC.H264);

    // Decoder fatal error switches cleanly to MJPEG
    decoderInit!.error(new Error('hardware decoder reset'));
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(client.current().codecFallbackReason).toBe('decoder_failed');
    const starts = sock!.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === KVM_MSG.START);
    expect(starts[starts.length - 1]?.codec).toBe(KVM_VIDEO_CODEC.MJPEG);
    client.dispose();
  });

  it('presents MJPEG frames, correlates MSD/ATX RPCs, and releases HID keys on dispose', async () => {
    const mockBitmap = { width: 1920, height: 1080, close: vi.fn() };
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi.fn().mockResolvedValue(mockBitmap);

    const canvas = document.createElement('canvas');
    const drawImage = vi.fn();
    vi.spyOn(canvas, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);

    let sock: FakeWebSocket | null = null;
    const client = new KvmRemoteDesktopClient({
      serverId: 'srv_kvm_1',
      initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG],
      initialCodec: KVM_VIDEO_CODEC.MJPEG,
      fetchTicket: async () => 'ticket-mjpeg',
      createSocket: (url) => {
        sock = new FakeWebSocket(url);
        return sock as unknown as WebSocket;
      },
    });
    client.attachCanvas(canvas);
    client.start();
    await waitFor(() => expect(sock).not.toBeNull());
    sock!.triggerOpen();

    sock!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.JPEG,
      codec: KVM_VIDEO_CODEC.MJPEG,
      seq: 1,
      width: 1920,
      height: 1080,
      timestampMs: 500,
      data: toBase64(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
    });

    await waitFor(() => expect(client.current().firstFramePresented).toBe(true));
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(mockBitmap.close).toHaveBeenCalledTimes(1);

    // Correlated MSD RPC
    const msdPromise = client.sendMsdAction({ action: KVM_MSD_ACTION.LIST });
    const msdReq = sock!.sent.map((raw) => JSON.parse(raw)).find((m) => m.type === KVM_MSG.MSD);
    expect(msdReq?.requestId).toBeTruthy();
    sock!.triggerJson({
      type: KVM_MSG.MSD,
      action: KVM_MSD_ACTION.LIST,
      ok: true,
      requestId: msdReq.requestId,
      result: { drive: { image: { name: 'ubuntu.iso' }, cdrom: true, connected: true }, storage: { images: {} } },
    });
    const msdRes = await msdPromise;
    expect(msdRes.ok).toBe(true);

    // HID release_all + kvm.stop sent on dispose
    client.sendKey('KeyA', KVM_INPUT_STATE.PRESSED);
    client.dispose();
    const hidEvents = sock!.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === KVM_MSG.HID);
    expect(hidEvents[0]?.event).toBe(KVM_HID_EVENT.KEY);
    expect(hidEvents[0]?.key).toBe('KeyA');
    expect(hidEvents[hidEvents.length - 1]?.event).toBe(KVM_HID_EVENT.RELEASE_ALL);
    const stopMsg = sock!.sent.map((raw) => JSON.parse(raw)).find((m) => m.type === KVM_MSG.STOP);
    expect(stopMsg).toBeTruthy();
  });

  it('routes AIKVM-only machines through RemoteDesktopPanel, supports HID/MSD/ATX/codec UX, and preserves WebRTC desktop routing', async () => {
    const mockSnapshot: KvmSnapshot = {
      connectionState: 'connected',
      streamState: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.HID, KVM_CAPABILITY.MSD, KVM_CAPABILITY.ATX],
      hasLiveCapabilities: true,
      backend: KVM_BACKEND.KVMD,
      requestedCodec: KVM_VIDEO_CODEC.AUTO,
      activeCodec: KVM_VIDEO_CODEC.H264,
      encoder: KVM_ENCODER_BACKEND.FFMPEG_V4L2M2M,
      performanceTier: KVM_PERFORMANCE_TIER.CONSTRAINED,
      width: 1280,
      height: 720,
      fps: 15,
      measuredFps: 15,
      bitrateBps: 420_000,
      bytesSent: 512,
      bytesReceived: 2_097_152,
      totalBytes: 2_097_664,
      droppedFrames: 2,
      rttMs: null,
      connectedAt: Date.now() - 5_000,
      firstFramePresented: true,
      codecFallbackReason: null,
      error: null,
      message: null,
      reconnectAttempt: 0,
      reconnectCount: 1,
    };

    const sendMsdAction = vi.fn().mockResolvedValue({
      type: KVM_MSG.MSD,
      ok: true,
      result: {
        storage: { images: { 'alpine.iso': { size: 1024, complete: true } }, free: 4096 },
        drive: { connected: false, cdrom: true },
      },
    });
    const sendAtxAction = vi.fn().mockResolvedValue({
      type: KVM_MSG.ATX,
      ok: true,
      result: { leds: { power: true, hdd: false } },
    });

    const mockClient = {
      current: () => mockSnapshot,
      start: vi.fn(),
      dispose: vi.fn(),
      attachCanvas: vi.fn(),
      reconnect: vi.fn(),
      setRequestedCodec: vi.fn(),
      sendMouseMoveAbs: vi.fn(),
      sendMouseButton: vi.fn(),
      sendMouseWheel: vi.fn(),
      sendKey: vi.fn(),
      sendKeyCombo: vi.fn(),
      sendTypeText: vi.fn().mockReturnValue(true),
      sendReleaseAll: vi.fn(),
      sendMsdAction,
      sendAtxAction,
    } as unknown as KvmRemoteDesktopClient;

    const depsCapture: KvmClientDeps[] = [];
    const { getByText, getByPlaceholderText, getByTestId } = render(
      h(KvmRemoteDesktopView, {
        machine: makeKvmMachine(),
        standalone: true,
        clientFactory: (deps) => {
          depsCapture.push(deps);
          deps.onSnapshot?.(mockSnapshot);
          return mockClient;
        },
      }),
    );

    expect(depsCapture).toHaveLength(1);
    await waitFor(() => expect(getByTestId('kvm-telemetry').textContent).toContain('kvm.backend_kvmd'));
    expect(getByTestId('kvm-telemetry').textContent).toContain('kvm.encoder_ffmpeg_v4l2m2m');
    expect(getByTestId('kvm-telemetry').textContent).toContain('kvm.tier_constrained');

    // Keyboard + paste events inside stage
    const stage = document.querySelector('.remote-desktop-stage') as HTMLElement;
    fireEvent.keyDown(stage, { code: 'Enter', key: 'Enter' });
    expect(mockClient.sendKey).toHaveBeenCalledWith('Enter', KVM_INPUT_STATE.PRESSED);

    // Codec switch to MJPEG
    fireEvent.click(getByText('kvm.codec_mjpeg'));
    expect(mockClient.setRequestedCodec).toHaveBeenCalledWith(KVM_VIDEO_CODEC.MJPEG);

    // Open MSD drawer, inspect listed image, validate URL rejection, and check non-OTG hint
    fireEvent.click(getByText('kvm.msd_title'));
    await waitFor(() => expect(sendMsdAction).toHaveBeenCalledWith({ action: KVM_MSD_ACTION.LIST }));
    await waitFor(() => expect(getByText('alpine.iso')).toBeTruthy());

    const urlInput = getByPlaceholderText('kvm.msd_remote_url_placeholder') as HTMLInputElement;
    fireEvent.input(urlInput, { target: { value: 'ftp://invalid.example/test.iso' } });
    fireEvent.click(getByText('kvm.msd_pull_url'));
    await waitFor(() => expect(getByText('kvm.msd_invalid_url')).toBeTruthy());

    // Simulate non-OTG response showing explicit non-OTG hint
    sendMsdAction.mockResolvedValueOnce({
      type: KVM_MSG.MSD,
      ok: false,
      error: KVM_ERROR.MSD_UNAVAILABLE_NON_OTG,
      message: 'MSD gadget unavailable',
    });
    fireEvent.click(getByText('common.refresh'));
    await waitFor(() => expect(getByText('kvm.msd_non_otg_hint')).toBeTruthy());

    // Open ATX popover and verify confirmation prompt before executing power reset
    fireEvent.click(getByText('kvm.atx_title'));
    fireEvent.click(getByText('kvm.atx_action_reset'));
    expect(getByText(/kvm.atx_confirm_prompt/)).toBeTruthy();
    fireEvent.click(getByText('common.confirm'));
    expect(sendAtxAction).toHaveBeenCalledWith(KVM_ATX_ACTION.RESET);

    // Direct RemoteDesktopPanel dispatch: AIKVM-only machine -> KvmRemoteDesktopView, WebRTC desktop -> WebRtcRemoteDesktopPanel
    cleanup();
    render(
      h(RemoteDesktopPanel, {
        machine: makeKvmMachine({ serverId: 'srv_kvm_panel_route' }),
        standalone: true,
      }),
    );
    expect(document.querySelector('[data-testid="kvm-panel-srv_kvm_panel_route"]')).not.toBeNull();

    cleanup();
    const startMock = vi.fn().mockResolvedValue(undefined);
    const presentationMock = vi.fn(() => {
      const snap = {
        state: 'idle',
        connectionState: 'idle',
        route: null,
        videoWidth: 0,
        videoHeight: 0,
        latencyMs: null,
        bitrateBps: null,
        fps: null,
        reconnectAttempt: 0,
        displays: [],
        activeDisplayId: null,
        clipboardSupported: false,
        audioSupported: false,
        audioEnabled: false,
        audioMuted: false,
        audioVolume: 1,
        audioAutoplayBlocked: false,
        lastError: null,
        errorCode: null,
        controlRejectedReason: null,
      };
      return {
        current: () => snap,
        subscribe: (_id: unknown, onSnapshot: (s: unknown) => void) => {
          onSnapshot(snap);
          return () => {};
        },
        attachVideo: vi.fn(),
        start: startMock,
        stop: vi.fn(),
        setQualityPreference: vi.fn(),
      };
    });
    render(
      h(RemoteDesktopPanel, {
        machine: {
          serverId: 'srv_win_1',
          displayName: 'WinBox',
          online: true,
          execEnabled: true,
          platform: 'windows',
          capabilities: [
            'remote_desktop.session.v1',
            'remote_desktop.platform.windows.v1',
            'remote_desktop.capture.windows_dxgi.v1',
            'remote_desktop.encoder.h264.v1',
            'remote_desktop.input.v1',
          ],
          accessRole: 'owner',
        },
        standalone: true,
        connectionManager: { presentation: presentationMock } as unknown as RemoteDesktopConnectionManager,
      }),
    );
    expect(presentationMock).toHaveBeenCalled();
    expect(startMock).toHaveBeenCalled();
    expect(document.querySelector('.kvm-remote-desktop-panel')).toBeNull();

    // WebRTC-capable Linux KVM node routes into WebRtcRemoteDesktopPanel while keeping MSD/ATX controls
    cleanup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: { drive: { connected: false }, storage: { images: [] }, leds: { power: true, hdd: false } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const kvmRtcStartMock = vi.fn().mockResolvedValue(undefined);
    const kvmRtcPresentationMock = vi.fn(() => {
      const snap = {
        state: 'direct',
        connectionState: 'direct',
        route: 'direct',
        videoWidth: 1920,
        videoHeight: 1080,
        latencyMs: 12,
        bitrateBps: 4_000_000,
        fps: 15,
        reconnectAttempt: 0,
        reconnectCount: 0,
        displays: [],
        activeDisplayId: null,
        clipboardSupported: false,
        audioSupported: false,
        audioEnabled: false,
        audioMuted: false,
        audioVolume: 1,
        audioAutoplayBlocked: false,
        inputEnabled: true,
        lastError: null,
        errorCode: null,
        controlRejectedReason: null,
      };
      return {
        current: () => snap,
        subscribe: (_id: unknown, onSnapshot: (s: unknown) => void) => {
          onSnapshot(snap);
          return () => {};
        },
        attachVideo: vi.fn(),
        start: kvmRtcStartMock,
        stop: vi.fn(),
        setQualityPreference: vi.fn(),
      };
    });
    const kvmRtcRendered = render(
      h(RemoteDesktopPanel, {
        machine: {
          serverId: 'srv_kvm_webrtc_1',
          displayName: 'KvmWebRtcBox',
          online: true,
          execEnabled: true,
          platform: 'linux',
          capabilities: [
            REMOTE_DESKTOP_SESSION_CAPABILITY,
            REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
            REMOTE_DESKTOP_CAPTURE_CAPABILITY.KVM,
            REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
            REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
            REMOTE_DESKTOP_INPUT_CAPABILITY,
            KVM_CAPABILITY.AIKVM,
            KVM_CAPABILITY.VIDEO_H264,
            KVM_CAPABILITY.HID,
            KVM_CAPABILITY.MSD,
            KVM_CAPABILITY.ATX,
          ],
          accessRole: 'owner',
        },
        standalone: true,
        connectionManager: { presentation: kvmRtcPresentationMock } as unknown as RemoteDesktopConnectionManager,
      }),
    );
    expect(kvmRtcPresentationMock).toHaveBeenCalled();
    expect(kvmRtcStartMock).toHaveBeenCalled();
    expect(document.querySelector('.kvm-remote-desktop-panel')).toBeNull();
    expect(document.querySelector('.remote-desktop-audio-switch')).toBeNull();
    expect(document.querySelector('.remote-desktop-clipboard-sync-toggle')).toBeNull();
    const webrtcMsdBtn = kvmRtcRendered.getByText('kvm.msd_title');
    fireEvent.click(webrtcMsdBtn);
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/api/kvm/msd?serverId=srv_kvm_webrtc_1'),
        expect.objectContaining({ method: 'POST' }),
      );
    });
    const webrtcAtxBtn = kvmRtcRendered.getByText('kvm.atx_title');
    fireEvent.click(webrtcAtxBtn);
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/api/kvm/atx?serverId=srv_kvm_webrtc_1'),
        expect.objectContaining({ method: 'POST' }),
      );
    });
    fetchSpy.mockRestore();
  });

  it('has complete 7-locale key coverage for every kvm.* key used in KvmRemoteDesktopView and KvmDeviceControls', () => {
    const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const locales = ['en', 'es', 'ja', 'ko', 'ru', 'zh-CN', 'zh-TW'] as const;
    const src = readFileSync(resolve(webRoot, 'src/components/KvmRemoteDesktopView.tsx'), 'utf8')
      + '\n'
      + readFileSync(resolve(webRoot, 'src/components/KvmDeviceControls.tsx'), 'utf8');
    const staticKeys = [...src.matchAll(/\bt\(\s*["']([^"']+)["']/g)].map((m) => m[1]!);

    const localeMaps = new Map<string, Record<string, unknown>>();
    for (const loc of locales) {
      const json = JSON.parse(readFileSync(resolve(webRoot, `src/i18n/locales/${loc}.json`), 'utf8')) as Record<string, unknown>;
      localeMaps.set(loc, json);
    }

    const enKvm = (localeMaps.get('en')!.kvm as Record<string, unknown>) ?? {};
    const enKeys = Object.keys(enKvm).sort();
    expect(enKeys.length).toBeGreaterThanOrEqual(60);

    for (const loc of locales) {
      const root = localeMaps.get(loc)!;
      const kvmObj = (root.kvm as Record<string, unknown>) ?? {};
      expect(Object.keys(kvmObj).sort(), `locale ${loc} kvm keys mismatch en`).toEqual(enKeys);
      for (const fullKey of staticKeys) {
        const parts = fullKey.split('.');
        let cur: unknown = root;
        for (const p of parts) {
          cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[p] : undefined;
        }
        expect(typeof cur, `missing ${fullKey} in ${loc}`).toBe('string');
      }
    }
  });

  it('queues H.264 IDR + P-frames in strict decode order during async isConfigSupported and isolates playback generations', async () => {
    const decodeCalls: Array<{ type: string; timestamp: number }> = [];
    let releaseConfig!: (val: { supported: boolean }) => void;
    let decoderInit: {
      output: (frame: { close: () => void; displayWidth?: number; displayHeight?: number }) => void;
      error: (err: Error) => void;
    } | null = null;

    class MockVideoDecoder {
      static isConfigSupported = vi.fn().mockImplementation(
        () => new Promise<{ supported: boolean }>((resolve) => { releaseConfig = resolve; }),
      );
      state = 'configured';
      constructor(init: typeof decoderInit) { decoderInit = init; }
      configure() {}
      decode(chunk: { type: string; timestamp: number }) { decodeCalls.push({ type: chunk.type, timestamp: chunk.timestamp }); }
      close() { this.state = 'closed'; }
    }
    class MockEncodedVideoChunk {
      constructor(public init: { type: string; timestamp: number; data: Uint8Array }) {}
      get type() { return this.init.type; }
      get timestamp() { return this.init.timestamp; }
    }
    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = MockVideoDecoder;
    (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = MockEncodedVideoChunk;

    let sock: FakeWebSocket | null = null;
    const client = new KvmRemoteDesktopClient({
      serverId: 'srv_kvm_h264_order',
      initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      fetchTicket: async () => 'ticket-h264-order',
      createSocket: (url) => { sock = new FakeWebSocket(url); return sock as unknown as WebSocket; },
    });
    client.start();
    await waitFor(() => expect(sock).not.toBeNull());
    sock!.triggerOpen();

    // Submit IDR followed immediately by delta frame BEFORE isConfigSupported resolves
    sock!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      codec: KVM_VIDEO_CODEC.H264,
      seq: 1,
      width: 1280,
      height: 720,
      keyframe: true,
      timestampMs: 100,
      data: toBase64(new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88])),
    });
    sock!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      codec: KVM_VIDEO_CODEC.H264,
      seq: 2,
      width: 1280,
      height: 720,
      keyframe: false,
      timestampMs: 133,
      data: toBase64(new Uint8Array([0, 0, 0, 1, 0x41, 0x9a])),
    });

    await waitFor(() => expect(MockVideoDecoder.isConfigSupported).toHaveBeenCalledTimes(1));
    releaseConfig({ supported: true });
    await waitFor(() => expect(decodeCalls).toHaveLength(2));
    expect(decodeCalls.map((c) => c.type)).toEqual(['key', 'delta']);

    // Switching codec mid-configuration cancels stale isConfigSupported result
    MockVideoDecoder.isConfigSupported.mockImplementationOnce(
      () => new Promise<{ supported: boolean }>((resolve) => { releaseConfig = resolve; }),
    );
    sock!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      codec: KVM_VIDEO_CODEC.H264,
      seq: 3,
      width: 1280,
      height: 720,
      keyframe: true,
      timestampMs: 200,
      data: toBase64(new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e, 0, 0, 0, 1, 0x65, 0x88])),
    });
    await waitFor(() => expect(MockVideoDecoder.isConfigSupported).toHaveBeenCalledTimes(2));
    client.setRequestedCodec(KVM_VIDEO_CODEC.MJPEG);
    releaseConfig({ supported: true });
    await new Promise((r) => setTimeout(r, 15));
    expect(decodeCalls).toHaveLength(2);
    client.dispose();
  });

  it('recovers via backed-off resubscribe on Edge UNAVAILABLE without closing WS and stops cleanly on authority_revoked', async () => {
    vi.useFakeTimers();
    const mockBitmap = { width: 800, height: 600, close: vi.fn() };
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi.fn().mockResolvedValue(mockBitmap);

    try {
      let sock: FakeWebSocket | null = null;
      const onAuthorityLost = vi.fn();
      const client = new KvmRemoteDesktopClient({
        serverId: 'srv_kvm_recover',
        initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
        initialCodec: KVM_VIDEO_CODEC.MJPEG,
        fetchTicket: async () => 'ticket-rec',
        createSocket: (url) => { sock = new FakeWebSocket(url); return sock as unknown as WebSocket; },
        onAuthorityLost,
      });
      const canvas = document.createElement('canvas');
      vi.spyOn(canvas, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
      client.attachCanvas(canvas);
      client.start();
      await vi.waitFor(() => expect(sock).not.toBeNull());
      sock!.triggerOpen();

      // Deliver initial frame
      sock!.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.JPEG,
        codec: KVM_VIDEO_CODEC.MJPEG,
        seq: 1,
        width: 800,
        height: 600,
        timestampMs: 100,
        data: toBase64(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
      });
      await vi.waitFor(() => expect(client.current().firstFramePresented).toBe(true));

      // Edge disconnects: WS stays open, server sends UNAVAILABLE/OFFLINE
      sock!.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.UNAVAILABLE,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
        error: KVM_ERROR.OFFLINE,
        message: 'controlled node disconnected',
      });
      expect(client.current().connectionState).toBe('reconnecting');
      expect(client.current().firstFramePresented).toBe(false);
      expect(onAuthorityLost).not.toHaveBeenCalled();

      // Backoff timer sends fresh kvm.start over the still-open WS
      const startsBefore = sock!.sent.filter((s) => JSON.parse(s).type === KVM_MSG.START).length;
      await vi.advanceTimersByTimeAsync(1_100);
      const startsAfter = sock!.sent.filter((s) => JSON.parse(s).type === KVM_MSG.START);
      expect(startsAfter.length).toBe(startsBefore + 1);
      const latestReqId = JSON.parse(startsAfter[startsAfter.length - 1]!).requestId;

      // Stale start_* reply is ignored
      sock!.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.ERROR,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG],
        error: KVM_ERROR.OFFLINE,
        requestId: 'start_0_stale',
      });
      expect(client.current().connectionState).toBe('reconnecting');

      // Matching recovery state brings client back to connected
      sock!.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
        requestId: latestReqId,
      });
      expect(client.current().connectionState).toBe('connected');

      // Authority revoked stops retrying and notifies upper layer
      sock!.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STOPPED,
        capabilities: [],
        error: KVM_ERROR.AUTHORITY_REVOKED,
      });
      expect(client.current().connectionState).toBe('error');
      expect(onAuthorityLost).toHaveBeenCalledWith(KVM_ERROR.AUTHORITY_REVOKED);
      const countAtRevoke = sock!.sent.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sock!.sent.length).toBe(countAtRevoke);
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports long-running (90s+) MSD remote URL pull without premature timeout while keeping normal actions at 60s', async () => {
    vi.useFakeTimers();
    try {
      let sock: FakeWebSocket | null = null;
      const client = new KvmRemoteDesktopClient({
        serverId: 'srv_kvm_pull',
        initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.MSD],
        initialCodec: KVM_VIDEO_CODEC.MJPEG,
        fetchTicket: async () => 'ticket-pull',
        createSocket: (url) => { sock = new FakeWebSocket(url); return sock as unknown as WebSocket; },
      });
      client.start();
      await vi.waitFor(() => expect(sock).not.toBeNull());
      sock!.triggerOpen();

      const pullPromise = client.sendMsdAction({
        action: KVM_MSD_ACTION.UPLOAD_URL,
        url: 'https://example.com/distro.iso',
      });
      const pullReq = sock!.sent.map((r) => JSON.parse(r)).find((m) => m.type === KVM_MSG.MSD)!;

      // Parallel LIST request times out at 60s, while UPLOAD_URL survives past 90s and resolves
      const listPromise = client.sendMsdAction({ action: KVM_MSD_ACTION.LIST });
      const listCheck = expect(listPromise).rejects.toThrow(KVM_ERROR.TIMEOUT);
      await vi.advanceTimersByTimeAsync(60_500);
      await listCheck;

      await vi.advanceTimersByTimeAsync(30_000);
      sock!.triggerJson({
        type: KVM_MSG.MSD,
        action: KVM_MSD_ACTION.UPLOAD_URL,
        ok: true,
        requestId: pullReq.requestId,
        result: { written: true },
      });
      await expect(pullPromise).resolves.toMatchObject({ ok: true, result: { written: true } });
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces live sub-capabilities (video-only & dynamic removal), closes ATX popover on tab switch/minimize, handles pointer capture/outside release/wheel sync, and parses MSD drive.image objects + scrollable drawer', async () => {
    let snapListener: ((s: KvmSnapshot) => void) | undefined;
    const snapA: KvmSnapshot = {
      connectionState: 'connected',
      streamState: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG], // Video-only! No HID/MSD/ATX/H264
      hasLiveCapabilities: true,
      backend: KVM_BACKEND.KVMD,
      requestedCodec: KVM_VIDEO_CODEC.MJPEG,
      activeCodec: KVM_VIDEO_CODEC.MJPEG,
      width: 1000,
      height: 500,
      fps: 15,
      measuredFps: 15,
      bitrateBps: 0,
      bytesSent: 0,
      bytesReceived: 0,
      totalBytes: 0,
      droppedFrames: 0,
      rttMs: null,
      connectedAt: Date.now(),
      firstFramePresented: true,
      codecFallbackReason: null,
      error: null,
      message: null,
      reconnectAttempt: 0,
      reconnectCount: 0,
    };

    const sentRaw: Array<Record<string, unknown>> = [];
    const sendMsdMock = vi.fn().mockResolvedValue({
      type: KVM_MSG.MSD,
      ok: true,
      result: {
        drive: { image: { name: 'ubuntu.iso' }, cdrom: false, connected: true },
        storage: {
          images: Array.from({ length: 24 }, (_, i) => ({
            name: i === 0 ? 'ubuntu.iso' : `disk-${i}.iso`,
            size: 1024 * (i + 1),
          })),
          free: 8192,
        },
      },
    });
    const sockByServer = new Map<string, FakeWebSocket>();
    const makeClientForView = (deps: KvmClientDeps) => {
      if (deps.serverId === 'srv_video_only') {
        snapListener = deps.onSnapshot;
        const c = new KvmRemoteDesktopClient({
          ...deps,
          fetchTicket: async () => 't-vo',
          createSocket: (url) => {
            const s = new FakeWebSocket(url);
            sockByServer.set(deps.serverId, s);
            return s as unknown as WebSocket;
          },
        });
        return c;
      }
      const connectedSnap: KvmSnapshot = {
        ...snapA,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID, KVM_CAPABILITY.MSD, KVM_CAPABILITY.ATX],
      };
      deps.onSnapshot?.(connectedSnap);
      return {
        current: () => connectedSnap,
        connectionGeneration: () => 1,
        start: vi.fn(),
        dispose: vi.fn(),
        attachCanvas: vi.fn(),
        reconnect: vi.fn(),
        setRequestedCodec: vi.fn(),
        sendMouseMoveAbs: vi.fn((x, y) => sentRaw.push({ event: KVM_HID_EVENT.MOUSE_MOVE_ABS, x, y })),
        sendMouseButton: vi.fn((button, state, x, y) => {
          if (x !== undefined && y !== undefined) sentRaw.push({ event: KVM_HID_EVENT.MOUSE_MOVE_ABS, x, y });
          sentRaw.push({ event: KVM_HID_EVENT.MOUSE_BUTTON, button, state });
          return true;
        }),
        sendMouseWheel: vi.fn((deltaX, deltaY, x, y) => {
          if (x !== undefined && y !== undefined) sentRaw.push({ event: KVM_HID_EVENT.MOUSE_MOVE_ABS, x, y });
          sentRaw.push({ event: KVM_HID_EVENT.MOUSE_WHEEL, deltaX, deltaY });
          return true;
        }),
        sendKey: vi.fn(),
        sendKeyCombo: vi.fn(),
        sendTypeText: vi.fn().mockReturnValue(true),
        sendReleaseAll: vi.fn(),
        sendMsdAction: sendMsdMock,
        sendAtxAction: vi.fn().mockResolvedValue({
          type: KVM_MSG.ATX,
          ok: true,
          result: { leds: { power: true, hdd: false } },
        }),
      } as unknown as KvmRemoteDesktopClient;
    };

    // 1) Dynamic capability removal via live kvm.state: initial machine claims all 6 caps, then live state strips to video-only
    const { rerender, getByText, queryByText } = render(
      h(KvmRemoteDesktopView, {
        machine: makeKvmMachine({ serverId: 'srv_video_only' }),
        standalone: true,
        clientFactory: makeClientForView,
      }),
    );
    await waitFor(() => expect(sockByServer.has('srv_video_only')).toBe(true));
    const voSock = sockByServer.get('srv_video_only')!;
    voSock.triggerOpen();
    voSock.triggerJson({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.HID, KVM_CAPABILITY.MSD, KVM_CAPABILITY.ATX],
    });
    await waitFor(() => {
      const stage = document.querySelector('.remote-desktop-stage')!;
      expect(stage.className).toContain('is-controlling');
    });

    // Live state removes HID, MSD, ATX, and VIDEO_H264 -> UI must drop all of them (no union with initial machine.capabilities)
    voSock.triggerJson({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG],
    });
    await waitFor(() => {
      const stage = document.querySelector('.remote-desktop-stage')!;
      expect(stage.className).toContain('is-viewing');
    });
    expect((getByText('kvm.codec_h264') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(getByText('kvm.msd_title'));
    expect(getByText('kvm.msd_non_otg_hint')).toBeTruthy();
    fireEvent.click(getByText('kvm.atx_title'));
    expect(getByText('kvm.atx_unavailable_hint')).toBeTruthy();
    void snapListener;

    // 2) Full-capability multi-host ATX isolation on tab switch & minimize
    cleanup();
    const { rerender: rerenderHosts, getAllByText, getByText: getText2, queryByRole } = render(
      h('div', null, [
        h(KvmRemoteDesktopView, {
          key: 'a',
          machine: makeKvmMachine({ serverId: 'host_a', displayName: 'Host A' }),
          embedded: true,
          active: true,
          visible: true,
          inputActive: true,
          clientFactory: makeClientForView,
        }),
        h(KvmRemoteDesktopView, {
          key: 'b',
          machine: makeKvmMachine({ serverId: 'host_b', displayName: 'Host B' }),
          embedded: true,
          active: false,
          visible: false,
          inputActive: false,
          clientFactory: makeClientForView,
        }),
      ]),
    );

    const atxTriggers = getAllByText('kvm.atx_title');
    fireEvent.click(atxTriggers[0]!);
    fireEvent.click(getText2('kvm.atx_action_reset'));
    expect(getText2(/kvm.atx_confirm_prompt/)).toBeTruthy();

    // Switch tab from Host A to Host B -> Host A's ATX popover and confirmation disappear
    rerenderHosts(
      h('div', null, [
        h(KvmRemoteDesktopView, {
          key: 'a',
          machine: makeKvmMachine({ serverId: 'host_a', displayName: 'Host A' }),
          embedded: true,
          active: false,
          visible: false,
          inputActive: false,
          clientFactory: makeClientForView,
        }),
        h(KvmRemoteDesktopView, {
          key: 'b',
          machine: makeKvmMachine({ serverId: 'host_b', displayName: 'Host B' }),
          embedded: true,
          active: true,
          visible: true,
          inputActive: true,
          clientFactory: makeClientForView,
        }),
      ]),
    );
    expect(queryByRole('dialog', { name: 'kvm.atx_title' })).toBeNull();

    // Open ATX on Host B then minimize (active=true, visible=false, inputActive=false) -> closes ATX too
    fireEvent.click(atxTriggers[1]!);
    fireEvent.click(getText2('kvm.atx_action_reset'));
    expect(getText2(/kvm.atx_confirm_prompt/)).toBeTruthy();
    rerenderHosts(
      h('div', null, [
        h(KvmRemoteDesktopView, {
          key: 'a',
          machine: makeKvmMachine({ serverId: 'host_a', displayName: 'Host A' }),
          embedded: true,
          active: false,
          visible: false,
          inputActive: false,
          clientFactory: makeClientForView,
        }),
        h(KvmRemoteDesktopView, {
          key: 'b',
          machine: makeKvmMachine({ serverId: 'host_b', displayName: 'Host B' }),
          embedded: true,
          active: true,
          visible: false,
          inputActive: false,
          clientFactory: makeClientForView,
        }),
      ]),
    );
    expect(queryByRole('dialog', { name: 'kvm.atx_title' })).toBeNull();

    // Restore Host B visible
    rerenderHosts(
      h('div', null, [
        h(KvmRemoteDesktopView, {
          key: 'a',
          machine: makeKvmMachine({ serverId: 'host_a', displayName: 'Host A' }),
          embedded: true,
          active: false,
          visible: false,
          inputActive: false,
          clientFactory: makeClientForView,
        }),
        h(KvmRemoteDesktopView, {
          key: 'b',
          machine: makeKvmMachine({ serverId: 'host_b', displayName: 'Host B' }),
          embedded: true,
          active: true,
          visible: true,
          inputActive: true,
          clientFactory: makeClientForView,
        }),
      ]),
    );

    // 3) MSD object drive.image parsing, long image list scrollability, mount CD-ROM/Flash/unmount, and no dead mode select
    const msdTriggers = getAllByText('kvm.msd_title');
    fireEvent.click(msdTriggers[1]!);
    await waitFor(() => expect(getText2(/kvm\.msd_mounted_detail.*ubuntu\.iso/)).toBeTruthy());
    expect(getText2('ubuntu.iso').closest('li')?.className).toContain('is-mounted');
    expect(getText2('disk-23.iso')).toBeTruthy();
    expect(document.querySelector('select[aria-label="kvm.msd_drive_mode_label"]')).toBeNull();

    // Verify Mount CD-ROM, Mount Flash, and Unmount on long-list items
    const lastItem = getText2('disk-23.iso').closest('li')!;
    fireEvent.click(lastItem.querySelectorAll('button')[0]!);
    await waitFor(() => expect(sendMsdMock).toHaveBeenCalledWith({
      action: KVM_MSD_ACTION.MOUNT,
      image: 'disk-23.iso',
      mode: KVM_MSD_DRIVE_MODE.CDROM,
    }));
    fireEvent.click(lastItem.querySelectorAll('button')[1]!);
    await waitFor(() => expect(sendMsdMock).toHaveBeenCalledWith({
      action: KVM_MSD_ACTION.MOUNT,
      image: 'disk-23.iso',
      mode: KVM_MSD_DRIVE_MODE.FLASH,
    }));
    fireEvent.click(getText2('kvm.msd_unmount'));
    await waitFor(() => expect(sendMsdMock).toHaveBeenCalledWith({
      action: KVM_MSD_ACTION.UNMOUNT,
    }));

    // 4) Pointer drag release outside letterboxed canvas + sync move before wheel
    const stageB = document.querySelectorAll('.remote-desktop-stage')[1] as HTMLElement;
    const canvasB = document.querySelectorAll('.kvm-video-canvas')[1] as HTMLCanvasElement;
    vi.spyOn(stageB, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => {},
    } as DOMRect);
    vi.spyOn(canvasB, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 50, width: 1000, height: 500, right: 1000, bottom: 550, x: 0, y: 50, toJSON: () => {},
    } as DOMRect);

    sentRaw.length = 0;
    fireEvent.pointerDown(stageB, { pointerId: 7, pointerType: 'mouse', button: 0, clientX: 500, clientY: 300 });
    // Release outside canvas (top black bar y=10 -> mapRemoteDesktopVideoPoint returns null)
    fireEvent.pointerUp(stageB, { pointerId: 7, pointerType: 'mouse', button: 0, clientX: 500, clientY: 10 });
    // Also test pointercancel releasing held button
    fireEvent.pointerDown(stageB, { pointerId: 8, pointerType: 'mouse', button: 0, clientX: 250, clientY: 300 });
    fireEvent.pointerCancel(stageB, { pointerId: 8, pointerType: 'mouse', button: 0, clientX: 250, clientY: 300 });
    // Wheel after move sends move then wheel in order
    fireEvent.wheel(stageB, { clientX: 600, clientY: 300, deltaX: 0, deltaY: -120, deltaMode: 0 });

    const btnEvents = sentRaw.filter((e) => e.event === KVM_HID_EVENT.MOUSE_BUTTON);
    expect(btnEvents).toEqual([
      { event: KVM_HID_EVENT.MOUSE_BUTTON, button: KVM_MOUSE_BUTTON.LEFT, state: KVM_INPUT_STATE.PRESSED },
      { event: KVM_HID_EVENT.MOUSE_BUTTON, button: KVM_MOUSE_BUTTON.LEFT, state: KVM_INPUT_STATE.RELEASED },
      { event: KVM_HID_EVENT.MOUSE_BUTTON, button: KVM_MOUSE_BUTTON.LEFT, state: KVM_INPUT_STATE.PRESSED },
      { event: KVM_HID_EVENT.MOUSE_BUTTON, button: KVM_MOUSE_BUTTON.LEFT, state: KVM_INPUT_STATE.RELEASED },
    ]);
    const tail = sentRaw.slice(-2);
    expect(tail.map((e) => e.event)).toEqual([KVM_HID_EVENT.MOUSE_MOVE_ABS, KVM_HID_EVENT.MOUSE_WHEEL]);

    // Direct parseKvmMsdState object image check
    expect(parseKvmMsdState({ drive: { image: { name: 'debian.iso' }, cdrom: true, connected: true } })).toMatchObject({
      connected: true,
      activeImage: 'debian.iso',
      mode: KVM_MSD_DRIVE_MODE.CDROM,
    });

    // CSS contract: .remote-desktop-file-drawer.kvm-msd-drawer has z-index: 35 and scrollable body in dark & light themes
    const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const darkCss = readStylesheetWithImports(resolve(webRoot, 'src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(webRoot, 'src/styles-light.css'));
    expect(darkCss).toMatch(/\.remote-desktop-file-drawer\.kvm-msd-drawer[\s\S]*?z-index:\s*35/);
    expect(darkCss).toMatch(/\.remote-desktop-file-drawer\.kvm-msd-drawer \.kvm-msd-body[\s\S]*?overflow-y:\s*auto/);
    expect(lightCss).toMatch(/html\[data-theme="light"\] \.remote-desktop-file-drawer\.kvm-msd-drawer/);

    void rerender;
    void queryByText;
  });

  it('presents valid JPEG frames when explicit H.264 is requested, downgrades to MJPEG on UNAVAILABLE/kvm_unavailable, unblocks sole IDR across stale config, and rejects MSD/ATX RPCs on manual reconnect', async () => {
    // 1) Explicit H.264 request still presents valid image/jpeg frames (mixed viewer / late preview / fallback) and does not let stale async JPEG overwrite newer H.264
    const drawImage = vi.fn();
    let releaseSlowBitmap!: (bmp: { width: number; height: number; close: () => void }) => void;
    const createBitmapMock = vi.fn()
      .mockResolvedValueOnce({ width: 640, height: 360, close: vi.fn() })
      .mockImplementationOnce(() => new Promise((resolve) => { releaseSlowBitmap = resolve; }));
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = createBitmapMock;

    let releaseConfig1!: (val: { supported: boolean }) => void;
    let releaseConfig2!: (val: { supported: boolean }) => void;
    let configCall = 0;
    const decodeCalls: Array<{ type: string; timestamp: number }> = [];
    let decoderInit: {
      output: (frame: { close: () => void; displayWidth?: number; displayHeight?: number }) => void;
      error: (err: Error) => void;
    } | null = null;
    class MockVideoDecoder {
      static isConfigSupported = vi.fn().mockImplementation(() => {
        configCall += 1;
        if (configCall === 1) return new Promise((r) => { releaseConfig1 = r; });
        return new Promise((r) => { releaseConfig2 = r; });
      });
      state = 'configured';
      constructor(init: typeof decoderInit) { decoderInit = init; }
      configure() {}
      decode(chunk: { type: string; timestamp: number }) { decodeCalls.push({ type: chunk.type, timestamp: chunk.timestamp }); }
      close() { this.state = 'closed'; }
    }
    class MockEncodedVideoChunk {
      constructor(public init: { type: string; timestamp: number; data: Uint8Array }) {}
      get type() { return this.init.type; }
      get timestamp() { return this.init.timestamp; }
    }
    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = MockVideoDecoder;
    (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = MockEncodedVideoChunk;

    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);

    const sockets: FakeWebSocket[] = [];
    const client = new KvmRemoteDesktopClient({
      serverId: 'srv_kvm_r2_client',
      initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.MSD, KVM_CAPABILITY.ATX],
      initialCodec: KVM_VIDEO_CODEC.H264,
      fetchTicket: async () => `t-${sockets.length}`,
      createSocket: (url) => {
        const s = new FakeWebSocket(url);
        sockets.push(s);
        return s as unknown as WebSocket;
      },
    });
    client.attachCanvas(canvas);
    client.start();
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0]!.triggerOpen();

    // Valid JPEG arrives while requestedCodec === H264 -> MUST present!
    sockets[0]!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.JPEG,
      codec: KVM_VIDEO_CODEC.MJPEG,
      seq: 1,
      width: 640,
      height: 360,
      timestampMs: 100,
      data: toBase64(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
    });
    await waitFor(() => expect(client.current().firstFramePresented).toBe(true));
    expect(drawImage).toHaveBeenCalledTimes(1);

    // Slow JPEG #2 queued, then Gen 1 H.264 IDR starts config, user toggles MJPEG -> H.264, submits ONE sole IDR (no P-frames!)
    sockets[0]!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.JPEG,
      codec: KVM_VIDEO_CODEC.MJPEG,
      seq: 2,
      width: 640,
      height: 360,
      timestampMs: 150,
      data: toBase64(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
    });
    // Start Gen 1 H.264 config
    sockets[0]!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      codec: KVM_VIDEO_CODEC.H264,
      seq: 3,
      width: 640,
      height: 360,
      keyframe: true,
      timestampMs: 200,
      data: toBase64(new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88])),
    });
    await waitFor(() => expect(configCall).toBe(1));
    // Toggle MJPEG -> H264 (bumping playbackGeneration), then send ONE sole IDR
    client.setRequestedCodec(KVM_VIDEO_CODEC.MJPEG);
    client.setRequestedCodec(KVM_VIDEO_CODEC.H264);
    sockets[0]!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      codec: KVM_VIDEO_CODEC.H264,
      seq: 4,
      width: 640,
      height: 360,
      keyframe: true,
      timestampMs: 250,
      data: toBase64(new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88])),
    });
    await waitFor(() => expect(configCall).toBe(2));
    // Resolve stale Gen 1 config first, then Gen 2 config -> sole IDR must decode!
    releaseConfig1({ supported: true });
    releaseConfig2({ supported: true });
    await waitFor(() => expect(decodeCalls).toHaveLength(1));
    expect(decodeCalls[0]?.type).toBe('key');

    // Emit H.264 output, then resolve old slow JPEG #2 -> old JPEG must NOT overwrite newer H.264 frame
    decoderInit!.output({ close: vi.fn(), displayWidth: 640, displayHeight: 360 });
    expect(drawImage).toHaveBeenCalledTimes(2);
    releaseSlowBitmap({ width: 640, height: 360, close: vi.fn() });
    await new Promise((r) => setTimeout(r, 15));
    expect(drawImage).toHaveBeenCalledTimes(2);

    // 2) Manual reconnect rejects pending MSD & ATX RPCs immediately and updates connectionGeneration
    const genBefore = client.connectionGeneration();
    const pendingMsd = client.sendMsdAction({ action: KVM_MSD_ACTION.UPLOAD_URL, url: 'https://example.com/big.iso' });
    const pendingAtx = client.sendAtxAction(KVM_ATX_ACTION.STATUS);
    client.reconnect();
    await expect(pendingMsd).rejects.toThrow(KVM_ERROR.OFFLINE);
    await expect(pendingAtx).rejects.toThrow(KVM_ERROR.OFFLINE);
    await waitFor(() => expect(sockets.length).toBe(2));
    expect(client.connectionGeneration()).toBeGreaterThan(genBefore);
    sockets[1]!.triggerOpen();

    // 3) UNAVAILABLE / kvm_unavailable with MJPEG-only capabilities downgrades requestedCodec to mjpeg for retry
    vi.useFakeTimers();
    try {
      sockets[1]!.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.UNAVAILABLE,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG],
        error: KVM_ERROR.KVM_UNAVAILABLE,
      });
      expect(client.current().requestedCodec).toBe(KVM_VIDEO_CODEC.MJPEG);
      await vi.advanceTimersByTimeAsync(1_100);
      const retryStarts = sockets[1]!.sent.map((r) => JSON.parse(r)).filter((m) => m.type === KVM_MSG.START);
      expect(retryStarts[retryStarts.length - 1]?.codec).toBe(KVM_VIDEO_CODEC.MJPEG);
    } finally {
      vi.useRealTimers();
    }
    client.dispose();
  });

  it('resets stale MSD/ATX busy and error state across manual reconnect in KvmRemoteDesktopView so old rejections never disturb new operations', async () => {
    let rejectOldMsd!: (err: Error) => void;
    let resolveNewMsd!: (res: unknown) => void;
    let msdCall = 0;
    let connGen = 1;
    let snapListener: ((s: KvmSnapshot) => void) | undefined;
    const baseSnap: KvmSnapshot = {
      connectionState: 'connected',
      streamState: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.MSD, KVM_CAPABILITY.ATX],
      hasLiveCapabilities: true,
      backend: KVM_BACKEND.KVMD,
      requestedCodec: KVM_VIDEO_CODEC.MJPEG,
      width: 800,
      height: 600,
      fps: 15,
      measuredFps: 15,
      bitrateBps: 0,
      bytesSent: 0,
      bytesReceived: 0,
      totalBytes: 0,
      droppedFrames: 0,
      rttMs: null,
      connectedAt: Date.now(),
      firstFramePresented: true,
      codecFallbackReason: null,
      error: null,
      message: null,
      reconnectAttempt: 0,
      reconnectCount: 0,
    };

    const mockClient = {
      current: () => baseSnap,
      connectionGeneration: () => connGen,
      start: vi.fn(),
      dispose: vi.fn(),
      attachCanvas: vi.fn(),
      reconnect: vi.fn(() => {
        connGen += 1;
        rejectOldMsd?.(new Error(KVM_ERROR.OFFLINE));
        snapListener?.({ ...baseSnap, connectionState: 'connecting', firstFramePresented: false });
      }),
      setRequestedCodec: vi.fn(),
      sendMouseMoveAbs: vi.fn(),
      sendMouseButton: vi.fn(),
      sendMouseWheel: vi.fn(),
      sendKey: vi.fn(),
      sendKeyCombo: vi.fn(),
      sendTypeText: vi.fn().mockReturnValue(true),
      sendReleaseAll: vi.fn(),
      sendMsdAction: vi.fn().mockImplementation(() => {
        msdCall += 1;
        if (msdCall === 1) {
          return new Promise((_res, rej) => { rejectOldMsd = rej; });
        }
        return new Promise((res) => { resolveNewMsd = res; });
      }),
      sendAtxAction: vi.fn(),
    } as unknown as KvmRemoteDesktopClient;

    const { getByText, queryByText } = render(
      h(KvmRemoteDesktopView, {
        machine: makeKvmMachine({ serverId: 'srv_r2_view_reconn' }),
        standalone: true,
        clientFactory: (deps) => {
          snapListener = deps.onSnapshot;
          deps.onSnapshot?.(baseSnap);
          return mockClient;
        },
      }),
    );

    // Open MSD drawer (call 1 stays pending), then click Reconnect -> old RPC rejects, busy/error must stay clean
    fireEvent.click(getByText('kvm.msd_title'));
    expect(msdCall).toBe(1);
    fireEvent.click(getByText('kvm.reconnect'));
    snapListener?.(baseSnap);
    await new Promise((r) => setTimeout(r, 15));
    expect(queryByText(KVM_ERROR.OFFLINE)).toBeNull();

    // Start new MSD refresh on new connection -> stays busy until resolved, then updates cleanly
    const refreshBtn = getByText('common.refresh') as HTMLButtonElement;
    fireEvent.click(refreshBtn);
    expect(refreshBtn.disabled).toBe(true);
    resolveNewMsd({
      type: KVM_MSG.MSD,
      ok: true,
      result: { storage: { images: ['fresh.iso'] }, drive: { connected: false } },
    });
    await waitFor(() => expect(getByText('fresh.iso')).toBeTruthy());
    expect(refreshBtn.disabled).toBe(false);
  });

  it('drops delayed H.264 output from earlier arrival order once a newer fallback JPEG has been presented in the same playback generation', async () => {
    const drawnSources: Array<'jpeg' | 'h264'> = [];
    const drawImage = vi.fn((drawable: { __kind?: 'jpeg' | 'h264' }) => {
      drawnSources.push(drawable.__kind ?? 'jpeg');
    });
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi.fn().mockResolvedValue({
      __kind: 'jpeg',
      width: 640,
      height: 360,
      close: vi.fn(),
    });

    const decodeTimestamps: number[] = [];
    let decoderInit: {
      output: (frame: { __kind?: 'h264'; timestamp?: number; close: () => void; displayWidth?: number; displayHeight?: number }) => void;
      error: (err: Error) => void;
    } | null = null;
    class MockVideoDecoder {
      static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
      state = 'configured';
      constructor(init: typeof decoderInit) { decoderInit = init; }
      configure() {}
      decode(chunk: { timestamp: number }) { decodeTimestamps.push(chunk.timestamp); }
      close() { this.state = 'closed'; }
    }
    class MockEncodedVideoChunk {
      constructor(public init: { type: string; timestamp: number; data: Uint8Array }) {}
      get type() { return this.init.type; }
      get timestamp() { return this.init.timestamp; }
    }
    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = MockVideoDecoder;
    (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = MockEncodedVideoChunk;

    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);

    const sockets: FakeWebSocket[] = [];
    const client = new KvmRemoteDesktopClient({
      serverId: 'srv_kvm_r3_bidi_order',
      initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      initialCodec: KVM_VIDEO_CODEC.H264,
      fetchTicket: async () => 't-bidi',
      createSocket: (url) => {
        const s = new FakeWebSocket(url);
        sockets.push(s);
        return s as unknown as WebSocket;
      },
    });
    client.attachCanvas(canvas);
    client.start();
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0]!.triggerOpen();

    // Case A: seq=1 H.264 IDR arrives and decodes (no state change yet!), then seq=2 JPEG arrives & renders, THEN delayed seq=1 H.264 output fires
    sockets[0]!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      codec: KVM_VIDEO_CODEC.H264,
      seq: 1,
      width: 640,
      height: 360,
      keyframe: true,
      timestampMs: 100,
      data: toBase64(new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88])),
    });
    await waitFor(() => expect(decodeTimestamps).toHaveLength(1));

    // Sole newer JPEG arrives without trailing frames
    sockets[0]!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.JPEG,
      codec: KVM_VIDEO_CODEC.MJPEG,
      seq: 2,
      width: 800,
      height: 600,
      timestampMs: 150,
      data: toBase64(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
    });
    await waitFor(() => expect(drawImage).toHaveBeenCalledTimes(1));
    expect(client.current().activeCodec).toBe(KVM_VIDEO_CODEC.MJPEG);

    // Delayed H.264 output from seq=1 fires with matching timestamp -> MUST be closed, NOT drawn, and MUST NOT flip activeCodec back to h264
    const staleH264Close = vi.fn();
    decoderInit!.output({ __kind: 'h264', timestamp: decodeTimestamps[0], close: staleH264Close, displayWidth: 640, displayHeight: 360 });
    expect(staleH264Close).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(drawnSources).toEqual(['jpeg']);
    expect(client.current().activeCodec).toBe(KVM_VIDEO_CODEC.MJPEG);

    // Case B: Streaming state announces fallback to mjpeg while an H.264 frame was pending -> next JPEG renders cleanly and old H.264 output cannot draw
    sockets[0]!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      codec: KVM_VIDEO_CODEC.H264,
      seq: 3,
      width: 640,
      height: 360,
      keyframe: true,
      timestampMs: 200,
      data: toBase64(new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88])),
    });
    await waitFor(() => expect(decodeTimestamps).toHaveLength(2));
    sockets[0]!.triggerJson({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      codec: KVM_VIDEO_CODEC.MJPEG,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
    });
    sockets[0]!.triggerJson({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.JPEG,
      codec: KVM_VIDEO_CODEC.MJPEG,
      seq: 4,
      width: 800,
      height: 600,
      timestampMs: 250,
      data: toBase64(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
    });
    await waitFor(() => expect(drawImage).toHaveBeenCalledTimes(2));
    const staleAfterStateClose = vi.fn();
    decoderInit!.output({ __kind: 'h264', timestamp: decodeTimestamps[1], close: staleAfterStateClose, displayWidth: 640, displayHeight: 360 });
    expect(staleAfterStateClose).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(client.current().activeCodec).toBe(KVM_VIDEO_CODEC.MJPEG);

    client.dispose();
  });

  it('renders collapsible diagnostics drawer with backend, tier, encoding path, subsystem states, hints, and old-node fallback', async () => {
    const sockets: FakeWebSocket[] = [];
    const fetchTicket = vi.fn(async () => 'diag-ticket');
    const machine: ControlledMachineRecord = {
      serverId: 'kvm-diag-node',
      displayName: 'Lab KVM',
      platform: 'linux',
      online: true,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
    };

    const { getByTestId, queryByTestId } = render(h(KvmRemoteDesktopView, {
      machine,
      standalone: true,
      onClose: vi.fn(),
      clientFactory: (deps) => new KvmRemoteDesktopClient({
        ...deps,
        fetchTicket,
        createSocket: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
      }),
    }));

    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0]!.triggerOpen();

    // Case 1: older node omitting diagnostics -> graceful fallback hints & unavailable badges
    sockets[0]!.triggerJson({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      backend: KVM_BACKEND.KVMD,
      codec: KVM_VIDEO_CODEC.MJPEG,
      encoder: KVM_ENCODER_BACKEND.MJPEG_PASSTHROUGH,
      performanceTier: KVM_PERFORMANCE_TIER.STANDARD,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
      width: 1280,
      height: 720,
      fps: 15,
    });

    expect(queryByTestId('kvm-diag-panel')).toBeNull();
    fireEvent.click(getByTestId('kvm-diag-toggle'));
    const fallbackPanel = await waitFor(() => getByTestId('kvm-diag-panel'));
    expect(fallbackPanel.textContent).toContain('kvm.backend_kvmd');
    expect(fallbackPanel.textContent).toContain('kvm.tier_standard');
    expect(fallbackPanel.textContent).toContain('kvm.encoder_mjpeg_passthrough');
    expect(fallbackPanel.textContent).toContain('kvm.diag_hint_non_otg_msd');
    expect(fallbackPanel.textContent).toContain('kvm.diag_hint_atx_unavailable');

    // Case 2: structured diagnostics from JetKVM / V4L2+CH9329 node
    sockets[0]!.triggerJson({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      backend: KVM_BACKEND.V4L2_HID,
      codec: KVM_VIDEO_CODEC.MJPEG,
      encoder: KVM_ENCODER_BACKEND.MJPEG_PASSTHROUGH,
      performanceTier: KVM_PERFORMANCE_TIER.CONSTRAINED,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
      diagnostics: {
        video: {
          status: KVM_DIAG_STATUS.WARNING,
          mode: 'v4l2_mjpeg',
          code: KVM_ERROR.NO_SIGNAL,
        },
        hid: {
          status: KVM_DIAG_STATUS.OK,
          mode: 'ch9329',
          detail: '/dev/ttyUSB0',
        },
        msd: {
          status: KVM_DIAG_STATUS.UNAVAILABLE,
          mode: 'non_otg',
          code: KVM_ERROR.MSD_UNAVAILABLE_NON_OTG,
        },
        atx: {
          status: KVM_DIAG_STATUS.UNAVAILABLE,
          code: KVM_ERROR.ATX_UNAVAILABLE,
        },
        backend: {
          status: KVM_DIAG_STATUS.OK,
          mode: KVM_BACKEND.V4L2_HID,
        },
        hints: [
          KVM_DIAG_HINT.NO_SIGNAL_EDID,
          KVM_DIAG_HINT.CH9329_SERIAL_HID,
          KVM_DIAG_HINT.NON_OTG_MSD,
          KVM_DIAG_HINT.CONSTRAINED_ENCODER,
        ],
      },
    });

    await waitFor(() => {
      const panel = getByTestId('kvm-diag-panel');
      expect(panel.textContent).toContain('kvm.backend_v4l2_hid');
      expect(panel.textContent).toContain('kvm.tier_constrained');
      expect(panel.textContent).toContain('ch9329');
      expect(panel.textContent).toContain('/dev/ttyUSB0');
      expect(panel.textContent).toContain('kvm.err_no_signal');
      expect(panel.textContent).toContain('kvm.diag_hint_no_signal_edid');
      expect(panel.textContent).toContain('kvm.diag_hint_ch9329_serial_hid');
      expect(panel.textContent).toContain('kvm.diag_hint_constrained_encoder');
    });

    // Case 2b: same-backend STREAMING update omitting diagnostics (fps step-down / MJPEG fallback) preserves diagnostics
    sockets[0]!.triggerJson({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      backend: KVM_BACKEND.V4L2_HID,
      codec: KVM_VIDEO_CODEC.MJPEG,
      encoder: KVM_ENCODER_BACKEND.MJPEG_PASSTHROUGH,
      performanceTier: KVM_PERFORMANCE_TIER.CONSTRAINED,
      fps: 10,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
      message: 'fps step-down',
    });
    await waitFor(() => {
      const panel = getByTestId('kvm-diag-panel');
      expect(panel.textContent).toContain('ch9329');
      expect(panel.textContent).toContain('/dev/ttyUSB0');
    });

    // Case 2c: same-state STREAMING with a different backend omitting diagnostics clears stale diagnostics
    sockets[0]!.triggerJson({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      backend: KVM_BACKEND.JETKVM,
      codec: KVM_VIDEO_CODEC.MJPEG,
      encoder: KVM_ENCODER_BACKEND.MJPEG_PASSTHROUGH,
      performanceTier: KVM_PERFORMANCE_TIER.STANDARD,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
    });
    await waitFor(() => {
      const panel = getByTestId('kvm-diag-panel');
      expect(panel.textContent).toContain('kvm.backend_jetkvm');
      expect(panel.textContent).not.toContain('/dev/ttyUSB0');
    });

    // Restore v4l2_hid diagnostics before testing UNAVAILABLE clearing
    sockets[0]!.triggerJson({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      backend: KVM_BACKEND.V4L2_HID,
      codec: KVM_VIDEO_CODEC.MJPEG,
      encoder: KVM_ENCODER_BACKEND.MJPEG_PASSTHROUGH,
      performanceTier: KVM_PERFORMANCE_TIER.CONSTRAINED,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
      diagnostics: {
        hid: { status: KVM_DIAG_STATUS.OK, mode: 'ch9329', detail: '/dev/ttyUSB0' },
        hints: [KVM_DIAG_HINT.CH9329_SERIAL_HID],
      },
    });
    await waitFor(() => {
      expect(getByTestId('kvm-diag-panel').textContent).toContain('/dev/ttyUSB0');
    });

    // Case 3: UNAVAILABLE state propagates msg.backend and clears stale diagnostics when omitted
    sockets[0]!.triggerJson({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.UNAVAILABLE,
      backend: KVM_BACKEND.NANOKVM,
      capabilities: [],
      error: KVM_ERROR.KVM_UNAVAILABLE,
      message: 'Backend offline',
    });
    await waitFor(() => {
      const panel = getByTestId('kvm-diag-panel');
      expect(panel.textContent).toContain('kvm.backend_nanokvm');
      expect(panel.textContent).not.toContain('/dev/ttyUSB0');
    });

    // Toggle closes panel
    fireEvent.click(getByTestId('kvm-diag-toggle'));
    expect(queryByTestId('kvm-diag-panel')).toBeNull();
  });

  it('formats bitrate safely and persists/clears per-server codec preferences', () => {
    expect(formatKvmBitrate(0)).toBe('0 bps');
    expect(formatKvmBitrate(-100)).toBe('0 bps');
    expect(formatKvmBitrate(Number.NaN)).toBe('0 bps');
    expect(formatKvmBitrate(Number.POSITIVE_INFINITY)).toBe('0 bps');
    expect(formatKvmBitrate(512.4)).toBe('512 bps');
    expect(formatKvmBitrate(4_500)).toBe('4.5 kbps');
    expect(formatKvmBitrate(420_000)).toBe('420 kbps');
    expect(formatKvmBitrate(2_345_000)).toBe('2.35 Mbps');
    expect(formatKvmBitrate(15_600_000)).toBe('15.6 Mbps');

    localStorage.clear();
    expect(loadKvmCodecPreference('srv_pref')).toBeNull();
    saveKvmCodecPreference('srv_pref', KVM_VIDEO_CODEC.MJPEG);
    expect(loadKvmCodecPreference('srv_pref')).toBe(KVM_VIDEO_CODEC.MJPEG);
    saveKvmCodecPreference('srv_pref', KVM_VIDEO_CODEC.H264);
    expect(loadKvmCodecPreference('srv_pref')).toBe(KVM_VIDEO_CODEC.H264);
    saveKvmCodecPreference('srv_pref', KVM_VIDEO_CODEC.AUTO);
    expect(loadKvmCodecPreference('srv_pref')).toBeNull();
  });

  it('defaults to H.264, falls back safely when H.264 is unavailable, and auto-upgrades when late H.264 capability arrives unless manually locked to MJPEG', async () => {
    const origVD = (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
    const origEVC = (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk;
    class StubVideoDecoder {
      state = 'configured';
      constructor(_init: unknown) {}
      configure() {}
      decode() {}
      flush() { return Promise.resolve(); }
      reset() {}
      close() { this.state = 'closed'; }
    }
    class StubEncodedVideoChunk {
      constructor(_init: unknown) {}
    }
    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = StubVideoDecoder;
    (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = StubEncodedVideoChunk;

    try {
      let sock!: FakeWebSocket;
      const client = new KvmRemoteDesktopClient({
        serverId: 'srv_h264_default',
        initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG],
        fetchTicket: async () => 't-h264',
        createSocket: (url) => {
          sock = new FakeWebSocket(url);
          return sock as unknown as WebSocket;
        },
      });
      client.start();
      await waitFor(() => expect(sock).toBeTruthy());
      sock.triggerOpen();

      // Default START requests H.264 even without explicit initialCodec
      const startMsgs = () => sock.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === KVM_MSG.START);
      expect(startMsgs()).toHaveLength(1);
      expect(startMsgs()[0].codec).toBe(KVM_VIDEO_CODEC.H264);

      // Node reports MJPEG-only caps -> fallback to MJPEG once (no loop)
      sock.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.MJPEG,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
      });
      expect(client.current().requestedCodec).toBe(KVM_VIDEO_CODEC.MJPEG);
      expect(startMsgs()).toHaveLength(2);
      expect(startMsgs()[1].codec).toBe(KVM_VIDEO_CODEC.MJPEG);

      // Repeating MJPEG-only STATE must not spam START
      sock.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.MJPEG,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
      });
      expect(startMsgs()).toHaveLength(2);

      // Late capability update advertises kvm.video.h264.v1 -> auto-upgrade back to H.264
      sock.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.MJPEG,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.HID],
      });
      expect(client.current().requestedCodec).toBe(KVM_VIDEO_CODEC.H264);
      expect(startMsgs()).toHaveLength(3);
      expect(startMsgs()[2].codec).toBe(KVM_VIDEO_CODEC.H264);

      // User manually locks MJPEG -> late H.264 re-appearance must NOT override user choice
      client.setRequestedCodec(KVM_VIDEO_CODEC.MJPEG);
      expect(startMsgs()).toHaveLength(4);
      sock.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.MJPEG,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG],
      });
      sock.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.MJPEG,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      });
      expect(client.current().requestedCodec).toBe(KVM_VIDEO_CODEC.MJPEG);
      expect(startMsgs()).toHaveLength(4);

      client.dispose();
    } finally {
      (globalThis as { VideoDecoder?: unknown }).VideoDecoder = origVD;
      (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = origEVC;
    }
  });

  it('tracks exact decoded bytes, bounded rolling bitrate, dropped frames, reconnectCount, and resets cleanly across MJPEG/H.264 without double-decoding base64', async () => {
    const origAtob = globalThis.atob;
    const atobSpy = vi.spyOn(globalThis, 'atob').mockImplementation((input: string) => origAtob(input));
    const origBitmap = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi.fn().mockResolvedValue({
      width: 640,
      height: 480,
      close: vi.fn(),
    });
    const origVD = (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
    const origEVC = (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk;
    class StubVideoDecoder {
      state = 'configured';
      constructor(_init: unknown) {}
      configure() {}
      decode() {}
      flush() { return Promise.resolve(); }
      reset() {}
      close() { this.state = 'closed'; }
    }
    class StubEncodedVideoChunk {
      constructor(_init: unknown) {}
    }
    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = StubVideoDecoder;
    (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = StubEncodedVideoChunk;

    let nowMs = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    try {
      let sock!: FakeWebSocket;
      const client = new KvmRemoteDesktopClient({
        serverId: 'srv_traffic',
        initialCodec: KVM_VIDEO_CODEC.MJPEG,
        initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.HID],
        fetchTicket: async () => 't-traffic',
        createSocket: (url) => {
          sock = new FakeWebSocket(url);
          return sock as unknown as WebSocket;
        },
      });
      const canvas = document.createElement('canvas');
      (canvas as unknown as { getContext: () => unknown }).getContext = () => ({ drawImage: vi.fn() });
      client.attachCanvas(canvas);
      client.start();
      await waitFor(() => expect(sock).toBeTruthy());
      sock.triggerOpen();

      expect(client.current().connectedAt).toBe(nowMs);
      expect(client.current().rttMs).toBeNull();
      expect(client.current().bytesSent).toBeGreaterThan(0);

      // 300-byte JPEG frame payload -> atob called exactly ONCE
      const jpegBytes = new Uint8Array(300).fill(0x55);
      const jpegB64 = btoa(String.fromCharCode(...jpegBytes));
      atobSpy.mockClear();
      sock.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.JPEG,
        codec: KVM_VIDEO_CODEC.MJPEG,
        seq: 1,
        width: 640,
        height: 480,
        timestampMs: 100,
        data: jpegB64,
      });
      await waitFor(() => expect(client.current().bytesReceived).toBe(300));
      expect(atobSpy).toHaveBeenCalledTimes(1);
      expect(client.current().totalBytes).toBe(client.current().bytesSent + 300);
      expect(client.current().bitrateBps).toBeGreaterThan(0);

      // Switch to H.264 before verifying bounded rolling window (<= 256 samples) with 280 leading H.264 P-frames
      client.setRequestedCodec(KVM_VIDEO_CODEC.H264);
      expect(client.current().bitrateBps).toBe(0);
      expect(client.current().bytesReceived).toBe(300);

      nowMs += 600;
      const pFrameB64 = btoa(String.fromCharCode(...new Uint8Array(10).fill(0x01)));
      atobSpy.mockClear();
      for (let i = 0; i < 279; i += 1) {
        nowMs += 1;
        sock.triggerJson({
          type: KVM_MSG.FRAME,
          mimeType: KVM_FRAME_MIME_TYPE.H264,
          codec: KVM_VIDEO_CODEC.H264,
          seq: 2 + i,
          keyframe: false,
          timestampMs: 200 + i,
          data: pFrameB64,
        });
      }
      // Advance past the 500ms telemetry emit throttle (still within 2s window) and send the 280th frame
      nowMs += 600;
      sock.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.H264,
        codec: KVM_VIDEO_CODEC.H264,
        seq: 281,
        keyframe: false,
        timestampMs: 479,
        data: pFrameB64,
      });
      expect(atobSpy).toHaveBeenCalledTimes(280);
      expect(client.current().bytesReceived).toBe(300 + 280 * 10);
      expect(client.current().droppedFrames).toBe(280);
      const internalSamples = (client as unknown as { bitrateSamples: unknown[] }).bitrateSamples;
      expect(internalSamples.length).toBeLessThanOrEqual(256);

      // Idle past 2s window decays bitrate to 0 bps
      nowMs += 3_000;
      const decayed = (client as unknown as { computeCurrentBitrateBps: (n: number) => number }).computeCurrentBitrateBps(nowMs);
      expect(decayed).toBe(0);

      // Codec switch resets bitrateBps without wiping cumulative bytes
      client.setRequestedCodec(KVM_VIDEO_CODEC.MJPEG);
      expect(client.current().bitrateBps).toBe(0);
      expect(client.current().bytesReceived).toBe(300 + 280 * 10);

      // Explicit reconnect resets traffic counters and increments reconnectCount
      client.reconnect();
      expect(client.current().reconnectCount).toBe(1);
      expect(client.current().bytesReceived).toBe(0);
      expect(client.current().bytesSent).toBe(0);
      expect(client.current().totalBytes).toBe(0);
      expect(client.current().droppedFrames).toBe(0);
      expect(client.current().bitrateBps).toBe(0);
      expect(client.current().connectedAt).toBeNull();

      client.dispose();
    } finally {
      nowSpy.mockRestore();
      atobSpy.mockRestore();
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origBitmap;
      (globalThis as { VideoDecoder?: unknown }).VideoDecoder = origVD;
      (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = origEVC;
    }
  });

  it('clears stale activeCodec across reconnect/UNAVAILABLE so H.264 re-upgrades once when capability returns (P0-1)', async () => {
    const origVD = (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
    const origEVC = (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk;
    const origBitmap = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
    class StubVideoDecoder {
      state = 'configured';
      static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
      constructor(_init: unknown) {}
      configure() {}
      decode() {}
      flush() { return Promise.resolve(); }
      reset() {}
      close() { this.state = 'closed'; }
    }
    class StubEncodedVideoChunk {
      constructor(_init: unknown) {}
    }
    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = StubVideoDecoder;
    (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = StubEncodedVideoChunk;
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi.fn().mockResolvedValue({
      width: 640,
      height: 480,
      close: vi.fn(),
    });

    vi.useFakeTimers();
    try {
      const sockets: FakeWebSocket[] = [];
      const client = new KvmRemoteDesktopClient({
        serverId: 'srv_stale_active_codec',
        initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
        fetchTicket: async () => 't-reupgrade',
        createSocket: (url) => {
          const s = new FakeWebSocket(url);
          sockets.push(s);
          return s as unknown as WebSocket;
        },
      });
      const canvas = document.createElement('canvas');
      (canvas as unknown as { getContext: () => unknown }).getContext = () => ({ drawImage: vi.fn() });
      client.attachCanvas(canvas);
      client.start();
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      const sock = sockets[0]!;
      sock.triggerOpen();

      // Establish H.264 as the previously active codec
      sock.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.H264,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      });
      expect(client.current().activeCodec).toBe(KVM_VIDEO_CODEC.H264);

      // Reconnect -> server temporarily reports UNAVAILABLE with MJPEG only (no codec field)
      client.reconnect();
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      const sock2 = sockets[1]!;
      sock2.triggerOpen();
      const starts2 = () => sock2.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === KVM_MSG.START);
      expect(starts2()).toHaveLength(1);
      expect(starts2()[0].codec).toBe(KVM_VIDEO_CODEC.H264);

      sock2.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.UNAVAILABLE,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG],
        error: KVM_ERROR.KVM_UNAVAILABLE,
      });
      expect(client.current().activeCodec).toBeUndefined();
      expect(client.current().requestedCodec).toBe(KVM_VIDEO_CODEC.MJPEG);

      // Backoff retry sends MJPEG START; server now reports BOTH caps + codec=MJPEG
      await vi.advanceTimersByTimeAsync(1_100);
      expect(starts2()).toHaveLength(2);
      expect(starts2()[1].codec).toBe(KVM_VIDEO_CODEC.MJPEG);

      sock2.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.MJPEG,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      });
      expect(client.current().requestedCodec).toBe(KVM_VIDEO_CODEC.H264);
      expect(starts2()).toHaveLength(3);
      expect(starts2()[2].codec).toBe(KVM_VIDEO_CODEC.H264);

      // Repeated STREAMING(codec=MJPEG, both caps) must NOT loop START
      sock2.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.MJPEG,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      });
      expect(starts2()).toHaveLength(3);

      client.dispose();
    } finally {
      vi.useRealTimers();
      (globalThis as { VideoDecoder?: unknown }).VideoDecoder = origVD;
      (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = origEVC;
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origBitmap;
    }
  });

  it('counts every arriving JPEG/H.264 frame byte including dropped/replaced queued frames without extra base64 decode (P0-2)', async () => {
    const origAtob = globalThis.atob;
    const atobSpy = vi.spyOn(globalThis, 'atob').mockImplementation((input: string) => origAtob(input));
    const pendingBitmaps: Array<(v: { width: number; height: number; close: () => void }) => void> = [];
    const origBitmap = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi.fn().mockImplementation(
      () => new Promise((resolve) => { pendingBitmaps.push(resolve); }),
    );
    const origVD = (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
    const origEVC = (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk;
    let resolveConfig!: (v: { supported: boolean }) => void;
    class StubVideoDecoder {
      state = 'configured';
      static isConfigSupported = vi.fn().mockImplementation(() => new Promise((res) => { resolveConfig = res; }));
      constructor(_init: unknown) {}
      configure() {}
      decode() {}
      flush() { return Promise.resolve(); }
      reset() {}
      close() { this.state = 'closed'; }
    }
    class StubEncodedVideoChunk {
      constructor(_init: unknown) {}
    }
    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = StubVideoDecoder;
    (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = StubEncodedVideoChunk;

    try {
      let sock!: FakeWebSocket;
      const client = new KvmRemoteDesktopClient({
        serverId: 'srv_drop_bytes',
        initialCodec: KVM_VIDEO_CODEC.MJPEG,
        initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
        fetchTicket: async () => 't-drop',
        createSocket: (url) => {
          sock = new FakeWebSocket(url);
          return sock as unknown as WebSocket;
        },
      });
      const canvas = document.createElement('canvas');
      (canvas as unknown as { getContext: () => unknown }).getContext = () => ({ drawImage: vi.fn() });
      client.attachCanvas(canvas);
      client.start();
      await waitFor(() => expect(sock).toBeTruthy());
      sock.triggerOpen();

      // 3 synchronous 65,536-byte JPEGs while createImageBitmap is pending
      const jpegBytes = new Uint8Array(65_536).fill(0x2a);
      let binary = '';
      for (let i = 0; i < jpegBytes.length; i += 0x8000) {
        binary += String.fromCharCode(...jpegBytes.subarray(i, i + 0x8000));
      }
      const jpegB64 = btoa(binary);
      atobSpy.mockClear();
      for (let i = 0; i < 3; i += 1) {
        sock.triggerJson({
          type: KVM_MSG.FRAME,
          mimeType: KVM_FRAME_MIME_TYPE.JPEG,
          codec: KVM_VIDEO_CODEC.MJPEG,
          seq: i + 1,
          width: 1280,
          height: 720,
          timestampMs: 100 + i * 33,
          data: jpegB64,
        });
      }
      // Resolve frame 1, then frame 3 (frame 2 was replaced in pendingJpegFrame)
      await waitFor(() => expect(pendingBitmaps).toHaveLength(1));
      pendingBitmaps[0]!({ width: 1280, height: 720, close: vi.fn() });
      await waitFor(() => expect(pendingBitmaps).toHaveLength(2));
      pendingBitmaps[1]!({ width: 1280, height: 720, close: vi.fn() });
      await waitFor(() => expect(client.current().bytesReceived).toBe(65_536 * 3));
      expect(client.current().droppedFrames).toBe(1);
      // Dropped middle frame was NEVER passed to atob
      expect(atobSpy).toHaveBeenCalledTimes(2);

      // Late H.264 arriving while requestedCodec === MJPEG counts bytes and droppedFrames without decoding
      const h264B64 = btoa(String.fromCharCode(...new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1e, 0, 0, 0, 1, 0x65, 0x88])));
      atobSpy.mockClear();
      sock.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.H264,
        codec: KVM_VIDEO_CODEC.H264,
        seq: 10,
        keyframe: true,
        timestampMs: 300,
        data: h264B64,
      });
      await waitFor(() => expect(client.current().droppedFrames).toBe(2));
      expect(client.current().bytesReceived).toBe(65_536 * 3 + 14);
      expect(atobSpy).toHaveBeenCalledTimes(0);

      // Switch to H.264: new IDR replacing queued IDR + P-frame counts replaced frames in droppedFrames
      client.setRequestedCodec(KVM_VIDEO_CODEC.H264);
      sock.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.H264,
        codec: KVM_VIDEO_CODEC.H264,
        seq: 11,
        keyframe: true,
        timestampMs: 400,
        data: h264B64,
      });
      sock.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.H264,
        codec: KVM_VIDEO_CODEC.H264,
        seq: 12,
        keyframe: false,
        timestampMs: 433,
        data: h264B64,
      });
      sock.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.H264,
        codec: KVM_VIDEO_CODEC.H264,
        seq: 13,
        keyframe: true,
        timestampMs: 466,
        data: h264B64,
      });
      resolveConfig?.({ supported: true });
      await waitFor(() => expect(client.current().droppedFrames).toBe(4));
      expect(client.current().bytesReceived).toBe(65_536 * 3 + 14 * 4);

      client.dispose();
    } finally {
      atobSpy.mockRestore();
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origBitmap;
      (globalThis as { VideoDecoder?: unknown }).VideoDecoder = origVD;
      (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = origEVC;
    }
  });

  it('throttles steady-state snapshots, flushes trailing bytesSent, decays bitrateBps/measuredFps to 0 on idle with no leaked timers, and resets window on auto codec switch (P0-3)', async () => {
    const origBitmap = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi.fn().mockResolvedValue({
      width: 640,
      height: 480,
      close: vi.fn(),
    });
    const origVD = (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
    const origEVC = (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk;
    class StubVideoDecoder {
      state = 'configured';
      constructor(_init: unknown) {}
      configure() {}
      decode() {}
      flush() { return Promise.resolve(); }
      reset() {}
      close() { this.state = 'closed'; }
    }
    class StubEncodedVideoChunk {
      constructor(_init: unknown) {}
    }
    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = StubVideoDecoder;
    (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = StubEncodedVideoChunk;

    vi.useFakeTimers();
    try {
      vi.setSystemTime(5_000_000);
      const snapshots: KvmSnapshot[] = [];
      let sock!: FakeWebSocket;
      const client = new KvmRemoteDesktopClient({
        serverId: 'srv_throttle_decay',
        initialCodec: KVM_VIDEO_CODEC.MJPEG,
        initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG],
        fetchTicket: async () => 't-throttle',
        createSocket: (url) => {
          sock = new FakeWebSocket(url);
          return sock as unknown as WebSocket;
        },
        onSnapshot: (s) => snapshots.push(s),
      });
      const canvas = document.createElement('canvas');
      (canvas as unknown as { getContext: () => unknown }).getContext = () => ({ drawImage: vi.fn() });
      client.attachCanvas(canvas);
      client.start();
      await vi.waitFor(() => expect(sock).toBeTruthy());
      sock.triggerOpen();
      snapshots.length = 0;

      const jpegBytes = new Uint8Array(65_536).fill(0x55);
      let binary = '';
      for (let i = 0; i < jpegBytes.length; i += 0x8000) {
        binary += String.fromCharCode(...jpegBytes.subarray(i, i + 0x8000));
      }
      const jpegB64 = btoa(binary);

      for (let i = 0; i < 30; i += 1) {
        sock.triggerJson({
          type: KVM_MSG.FRAME,
          mimeType: KVM_FRAME_MIME_TYPE.JPEG,
          codec: KVM_VIDEO_CODEC.MJPEG,
          seq: i + 1,
          width: 640,
          height: 480,
          timestampMs: i * 33,
          data: jpegB64,
        });
        await vi.advanceTimersByTimeAsync(33);
      }

      // 30 frames over ~1s must be heavily throttled (not 30 snapshot emissions!)
      expect(snapshots.length).toBeLessThanOrEqual(6);
      expect(client.current().bitrateBps).toBeGreaterThan(0);

      // Send a trailing control message right after frame burst (inside throttle window)
      const beforeSent = client.current().bytesSent;
      client.sendKey('KeyA', KVM_INPUT_STATE.PRESSED);
      await vi.advanceTimersByTimeAsync(600);
      expect(client.current().bytesSent).toBeGreaterThan(beforeSent);
      expect(client.current().bytesReceived).toBe(65_536 * 30);

      // Stop all traffic -> idle decay emits bitrateBps = 0 & measuredFps = 0 via public snapshot and leaves 0 timers
      await vi.advanceTimersByTimeAsync(4_000);
      expect(client.current().bitrateBps).toBe(0);
      expect(client.current().measuredFps).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      // Auto codec upgrade (late H.264 cap) resets bitrateBps immediately and clears active decay timer
      sock.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.JPEG,
        codec: KVM_VIDEO_CODEC.MJPEG,
        seq: 40,
        width: 640,
        height: 480,
        timestampMs: 9_000,
        data: jpegB64,
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(client.current().bitrateBps).toBeGreaterThan(0);

      // Switch preferred codec to AUTO via setRequestedCodec? No, test automatic h264Removed reset!
      // First upgrade via state (wait: initialCodec was MJPEG so test h264Removed on a fresh client)
      client.dispose();
      expect(vi.getTimerCount()).toBe(0);

      const client2 = new KvmRemoteDesktopClient({
        serverId: 'srv_auto_switch_reset',
        initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
        fetchTicket: async () => 't-auto-reset',
        createSocket: (url) => {
          sock = new FakeWebSocket(url);
          return sock as unknown as WebSocket;
        },
      });
      client2.attachCanvas(canvas);
      client2.start();
      await vi.waitFor(() => expect(sock).toBeTruthy());
      sock.triggerOpen();
      sock.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.JPEG,
        codec: KVM_VIDEO_CODEC.MJPEG,
        seq: 1,
        width: 640,
        height: 480,
        timestampMs: 100,
        data: jpegB64,
      });
      await vi.advanceTimersByTimeAsync(600);
      expect(client2.current().bitrateBps).toBeGreaterThan(0);

      // Automatic h264Removed downgrade resets bitrateBps to 0 and clears timers
      sock.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.MJPEG,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG],
      });
      expect(client2.current().bitrateBps).toBe(0);
      expect(client2.current().requestedCodec).toBe(KVM_VIDEO_CODEC.MJPEG);
      expect(vi.getTimerCount()).toBe(0);

      // Automatic shouldUpgradeToH264 resets bitrateBps to 0 and clears timers
      sock.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.JPEG,
        codec: KVM_VIDEO_CODEC.MJPEG,
        seq: 2,
        width: 640,
        height: 480,
        timestampMs: 200,
        data: jpegB64,
      });
      await vi.advanceTimersByTimeAsync(600);
      expect(client2.current().bitrateBps).toBeGreaterThan(0);

      sock.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.MJPEG,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      });
      expect(client2.current().bitrateBps).toBe(0);
      expect(client2.current().requestedCodec).toBe(KVM_VIDEO_CODEC.H264);
      expect(vi.getTimerCount()).toBe(0);

      client2.dispose();
    } finally {
      vi.useRealTimers();
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origBitmap;
      (globalThis as { VideoDecoder?: unknown }).VideoDecoder = origVD;
      (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = origEVC;
    }
  });

  it('publishes consistent trailing cumulative counters atomically on socket close and auto-reconnect inside throttle window (Round 2 P0)', async () => {
    const origBitmap = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi.fn().mockResolvedValue({
      width: 640,
      height: 480,
      close: vi.fn(),
    });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(9_000_000);
      const sockets: FakeWebSocket[] = [];
      const snapshots: KvmSnapshot[] = [];
      const client = new KvmRemoteDesktopClient({
        serverId: 'srv_close_flush',
        initialCodec: KVM_VIDEO_CODEC.MJPEG,
        initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
        fetchTicket: async () => 't-close-flush',
        createSocket: (url) => {
          const s = new FakeWebSocket(url);
          sockets.push(s);
          return s as unknown as WebSocket;
        },
        onSnapshot: (s) => snapshots.push(s),
      });
      const canvas = document.createElement('canvas');
      (canvas as unknown as { getContext: () => unknown }).getContext = () => ({ drawImage: vi.fn() });
      client.attachCanvas(canvas);
      client.start();
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      const sock1 = sockets[0]!;
      sock1.triggerOpen();

      // Advance past initial throttle window so the 2-frame burst triggers a trailing emit timer
      await vi.advanceTimersByTimeAsync(1_000);
      const jpegBytes = new Uint8Array(65_536).fill(0x33);
      let binary = '';
      for (let i = 0; i < jpegBytes.length; i += 0x8000) {
        binary += String.fromCharCode(...jpegBytes.subarray(i, i + 0x8000));
      }
      const jpegB64 = btoa(binary);
      const baselineSent = new TextEncoder().encode(sock1.sent.join('')).byteLength;

      sock1.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.JPEG,
        codec: KVM_VIDEO_CODEC.MJPEG,
        seq: 1,
        width: 640,
        height: 480,
        timestampMs: 100,
        data: jpegB64,
      });
      await vi.advanceTimersByTimeAsync(33);
      sock1.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.JPEG,
        codec: KVM_VIDEO_CODEC.MJPEG,
        seq: 2,
        width: 640,
        height: 480,
        timestampMs: 133,
        data: jpegB64,
      });
      client.sendKey('KeyA', KVM_INPUT_STATE.PRESSED);
      const sentBeforeClose = sock1.sent.reduce((acc, s) => acc + new TextEncoder().encode(s).byteLength, 0);
      expect(sentBeforeClose).toBeGreaterThan(baselineSent);

      // Close 33ms later (inside the 500ms throttle window!)
      await vi.advanceTimersByTimeAsync(33);
      sock1.close();

      // Immediately after close, snapshot must already carry exact final counters and 0 bitrate/fps
      const afterClose = client.current();
      expect(afterClose.bytesReceived).toBe(65_536 * 2);
      expect(afterClose.bytesSent).toBe(sentBeforeClose);
      expect(afterClose.totalBytes).toBe(afterClose.bytesSent + afterClose.bytesReceived);
      expect(afterClose.bitrateBps).toBe(0);
      expect(afterClose.measuredFps).toBe(0);

      // Advance 1_100ms for auto-reconnect backoff (no traffic after open)
      await vi.advanceTimersByTimeAsync(1_100);
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      const sock2 = sockets[1]!;
      sock2.triggerOpen();
      const sentAfterOpen = sentBeforeClose + sock2.sent.reduce((acc, s) => acc + new TextEncoder().encode(s).byteLength, 0);

      const afterReopen = client.current();
      expect(afterReopen.bytesReceived).toBe(65_536 * 2);
      expect(afterReopen.bytesSent).toBe(sentAfterOpen);
      expect(afterReopen.totalBytes).toBe(afterReopen.bytesSent + afterReopen.bytesReceived);
      expect(afterReopen.bitrateBps).toBe(0);
      expect(afterReopen.measuredFps).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      // Every single snapshot emitted throughout the session satisfies totalBytes === bytesSent + bytesReceived
      for (const snap of snapshots) {
        expect(snap.totalBytes).toBe(snap.bytesSent + snap.bytesReceived);
      }

      client.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origBitmap;
    }
  });

  it('renders aligned 14-item remote-desktop-footer, duration timer with cleanup, Nerd diagnostics, MJPEG warning toast, and H.264 unavailable fallback in KvmRemoteDesktopView', async () => {
    vi.useFakeTimers();
    try {
      const startTime = 2_000_000;
      vi.setSystemTime(startTime);
      localStorage.clear();

      let snapListener: ((s: KvmSnapshot) => void) | undefined;
      const liveSnap: KvmSnapshot = {
        connectionState: 'connected',
        streamState: KVM_STREAM_STATE.STREAMING,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.HID],
        hasLiveCapabilities: true,
        backend: KVM_BACKEND.V4L2_HID,
        requestedCodec: KVM_VIDEO_CODEC.H264,
        activeCodec: KVM_VIDEO_CODEC.H264,
        encoder: KVM_ENCODER_BACKEND.FFMPEG_V4L2M2M,
        performanceTier: KVM_PERFORMANCE_TIER.STANDARD,
        width: 1920,
        height: 1080,
        fps: 30,
        measuredFps: 29,
        bitrateBps: 1_500_000,
        bytesSent: 2_048,
        bytesReceived: 1_048_576,
        totalBytes: 1_050_624,
        droppedFrames: 3,
        rttMs: null,
        connectedAt: startTime,
        firstFramePresented: true,
        codecFallbackReason: null,
        error: null,
        message: null,
        reconnectAttempt: 0,
        reconnectCount: 2,
      };

      const setRequestedCodec = vi.fn();
      const mockClient = {
        current: () => liveSnap,
        connectionGeneration: () => 1,
        start: vi.fn(),
        dispose: vi.fn(),
        attachCanvas: vi.fn(),
        reconnect: vi.fn(),
        setRequestedCodec,
        sendMouseMoveAbs: vi.fn(),
        sendMouseButton: vi.fn(),
        sendMouseWheel: vi.fn(),
        sendKey: vi.fn(),
        sendKeyCombo: vi.fn(),
        sendTypeText: vi.fn().mockReturnValue(true),
        sendReleaseAll: vi.fn(),
        sendMsdAction: vi.fn(),
        sendAtxAction: vi.fn(),
      } as unknown as KvmRemoteDesktopClient;

      const { container, getByText, getByTestId, unmount } = render(
        h(KvmRemoteDesktopView, {
          machine: makeKvmMachine({ serverId: 'srv_footer_align', displayName: 'OneKVM Box' }),
          standalone: true,
          clientFactory: (deps) => {
            snapListener = deps.onSnapshot;
            deps.onSnapshot?.(liveSnap);
            return mockClient;
          },
        }),
      );

      // Top telemetry pill includes bitrate and total traffic (from shared formatRemoteDesktopBytes)
      const telemetryText = getByTestId('kvm-telemetry').textContent ?? '';
      expect(telemetryText).toContain('1.50 Mbps');
      expect(telemetryText).toContain('1.0 MiB');

      // Diag panel includes bitrate and traffic
      fireEvent.click(getByTestId('kvm-diag-toggle'));
      const diagPanelText = getByTestId('kvm-diag-panel').textContent ?? '';
      expect(diagPanelText).toContain('kvm.diag_bitrate');
      expect(diagPanelText).toContain('1.50 Mbps');
      expect(diagPanelText).toContain('kvm.diag_traffic');
      expect(diagPanelText).toContain('1.0 MiB');

      // Aligned footer contains all required items
      const footer = container.querySelector('footer.remote-desktop-footer');
      expect(footer).toBeTruthy();
      const footerText = footer!.textContent ?? '';
      expect(footerText).toContain('OneKVM Box');
      expect(footerText).toContain('kvm.state_connected');
      expect(footerText).toContain('remote_desktop.viewers');
      expect(footerText).toContain('remote_desktop.controllers');
      expect(footer!.querySelector('[data-viewer-count="1"]')).toBeTruthy();
      expect(footer!.querySelector('[data-controller-count="1"]')).toBeTruthy();
      expect(footerText).toContain('remote_desktop.route');
      expect(footerText).toContain('1920×1080 · 29 FPS');
      expect(footerText).toContain('1.50 Mbps · —');
      expect(footer!.querySelector('[data-encoder-codec="h264"]')).toBeTruthy();
      expect(footerText).toContain('remote_desktop.quality');
      expect(footerText).toContain('remote_desktop.dropped_frames');
      expect(footerText).toContain('remote_desktop.duration');
      const trafficEl = footer!.querySelector('[data-remote-desktop-traffic]');
      expect(trafficEl?.getAttribute('data-bytes-sent')).toBe('2048');
      expect(trafficEl?.getAttribute('data-bytes-received')).toBe('1048576');
      expect(trafficEl?.getAttribute('title')).toBe('kvm.traffic_definition');

      // Nerd diagnostics drawer shows reconnects, capability, backend, tier, encoding, bitrate, traffic
      const nerdBtn = footer!.querySelector('.remote-desktop-nerd-toggle') as HTMLButtonElement;
      expect(nerdBtn.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(nerdBtn);
      expect(nerdBtn.getAttribute('aria-expanded')).toBe('true');
      const nerdPanel = footer!.querySelector('.remote-desktop-diagnostics');
      expect(nerdPanel?.textContent).toContain('remote_desktop.reconnects');
      expect(nerdPanel?.textContent).toContain('remote_desktop.capability');
      expect(nerdPanel?.textContent).toContain('kvm.diag_backend');
      expect(nerdPanel?.textContent).toContain('kvm.diag_tier');
      expect(nerdPanel?.textContent).toContain('kvm.diag_encoding');
      expect(nerdPanel?.textContent).toContain('1.50 Mbps');
      expect(nerdPanel?.textContent).toContain('1.0 MiB');
      expect(nerdPanel?.textContent).toContain('kvm.diag_sub_video');
      expect(nerdPanel?.textContent).toContain('kvm.diag_sub_hid');
      expect(nerdPanel?.textContent).toContain('kvm.diag_sub_msd');
      expect(nerdPanel?.textContent).toContain('kvm.diag_sub_atx');

      // Duration timer ticks every second and clears on unmount
      let clearIntervalCalls = 0;
      const fakeClearInterval = globalThis.clearInterval;
      globalThis.clearInterval = ((id: Parameters<typeof clearInterval>[0]) => {
        clearIntervalCalls += 1;
        return fakeClearInterval(id);
      }) as typeof clearInterval;
      try {
        await vi.advanceTimersByTimeAsync(3_000);
        expect(footer!.textContent).toContain('remote_desktop.duration');

        // Manual MJPEG switch shows non-blocking high-traffic warning toast and tooltip
        const mjpegBtn = getByText('kvm.codec_mjpeg') as HTMLButtonElement;
        expect(mjpegBtn.getAttribute('title')).toBe('kvm.mjpeg_high_traffic_warning');
        fireEvent.click(mjpegBtn);
        expect(setRequestedCodec).toHaveBeenCalledWith(KVM_VIDEO_CODEC.MJPEG);
        expect(loadKvmCodecPreference('srv_footer_align')).toBe(KVM_VIDEO_CODEC.MJPEG);
        expect(container.querySelector('.remote-desktop-clipboard-toast')?.textContent).toContain('kvm.mjpeg_high_traffic_warning');

        // Default H.264 falling back to MJPEG when node lacks H.264 shows h264_unavailable_node
        fireEvent.click(getByText('kvm.codec_auto'));
        await vi.advanceTimersByTimeAsync(2_300);
        snapListener?.({
          ...liveSnap,
          capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
          requestedCodec: KVM_VIDEO_CODEC.MJPEG,
          activeCodec: KVM_VIDEO_CODEC.MJPEG,
          codecFallbackReason: null,
        });
        await waitFor(() => {
          expect(container.querySelector('.remote-desktop-clipboard-toast')?.textContent).toContain('kvm.h264_unavailable_node');
        });

        unmount();
        expect(clearIntervalCalls).toBeGreaterThan(0);
      } finally {
        globalThis.clearInterval = fakeClearInterval;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses KvmRemoteDesktopView 1s duration timer when document.visibilityState is hidden and resumes when visible', async () => {
    vi.useFakeTimers();
    const originalDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let visibilityState: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    });
    try {
      const startTime = 3_000_000;
      vi.setSystemTime(startTime);
      const liveSnap: KvmSnapshot = {
        connectionState: 'connected',
        streamState: KVM_STREAM_STATE.STREAMING,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.HID],
        hasLiveCapabilities: true,
        backend: KVM_BACKEND.V4L2_HID,
        requestedCodec: KVM_VIDEO_CODEC.H264,
        activeCodec: KVM_VIDEO_CODEC.H264,
        encoder: KVM_ENCODER_BACKEND.FFMPEG_V4L2M2M,
        performanceTier: KVM_PERFORMANCE_TIER.STANDARD,
        width: 1920,
        height: 1080,
        fps: 30,
        measuredFps: 30,
        bitrateBps: 1_000_000,
        bytesSent: 0,
        bytesReceived: 0,
        totalBytes: 0,
        droppedFrames: 0,
        rttMs: null,
        connectedAt: startTime,
        firstFramePresented: true,
        codecFallbackReason: null,
        error: null,
        message: null,
        reconnectAttempt: 0,
        reconnectCount: 0,
      };
      const mockClient = {
        current: () => liveSnap,
        connectionGeneration: () => 1,
        start: vi.fn(),
        dispose: vi.fn(),
        attachCanvas: vi.fn(),
        reconnect: vi.fn(),
        setRequestedCodec: vi.fn(),
        sendMouseMoveAbs: vi.fn(),
        sendMouseButton: vi.fn(),
        sendMouseWheel: vi.fn(),
        sendKey: vi.fn(),
        sendKeyCombo: vi.fn(),
        sendTypeText: vi.fn().mockReturnValue(true),
        sendReleaseAll: vi.fn(),
        sendMsdAction: vi.fn(),
        sendAtxAction: vi.fn(),
      } as unknown as KvmRemoteDesktopClient;

      let setIntervalCalls = 0;
      let clearIntervalCalls = 0;
      let dateNowCalls = 0;
      const fakeSetInterval = globalThis.setInterval;
      const fakeClearInterval = globalThis.clearInterval;
      const fakeDateNow = Date.now;
      globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
        setIntervalCalls += 1;
        return fakeSetInterval(...args);
      }) as typeof setInterval;
      globalThis.clearInterval = ((id: Parameters<typeof clearInterval>[0]) => {
        clearIntervalCalls += 1;
        return fakeClearInterval(id);
      }) as typeof clearInterval;
      Date.now = () => {
        dateNowCalls += 1;
        return fakeDateNow();
      };
      try {
        const { container, unmount } = render(
          h(KvmRemoteDesktopView, {
            machine: makeKvmMachine({ serverId: 'srv_vis_gate', displayName: 'Vis KVM' }),
            standalone: true,
            clientFactory: (deps) => {
              deps.onSnapshot?.(liveSnap);
              return mockClient;
            },
          }),
        );

        expect(container.querySelector('footer.remote-desktop-footer')).toBeTruthy();
        expect(setIntervalCalls).toBe(1);
        const callsBeforeTick = dateNowCalls;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(dateNowCalls).toBeGreaterThanOrEqual(callsBeforeTick + 2);

        // Hide document: timer must be cleared and stop ticking
        visibilityState = 'hidden';
        document.dispatchEvent(new Event('visibilitychange'));
        const clearsAfterHide = clearIntervalCalls;
        expect(clearsAfterHide).toBeGreaterThanOrEqual(1);
        const callsWhileHidden = dateNowCalls;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(dateNowCalls).toBe(callsWhileHidden);
        expect(setIntervalCalls).toBe(1);

        // Show document again: immediately syncs Date.now() and restarts the 1s timer
        visibilityState = 'visible';
        document.dispatchEvent(new Event('visibilitychange'));
        expect(setIntervalCalls).toBe(2);
        expect(dateNowCalls).toBeGreaterThan(callsWhileHidden);
        const callsAfterResume = dateNowCalls;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(dateNowCalls).toBeGreaterThanOrEqual(callsAfterResume + 2);

        unmount();
      } finally {
        globalThis.setInterval = fakeSetInterval;
        globalThis.clearInterval = fakeClearInterval;
        Date.now = fakeDateNow;
      }
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(document, 'visibilityState', originalDescriptor);
      } else {
        delete (document as { visibilityState?: unknown }).visibilityState;
      }
      vi.useRealTimers();
    }
  });

  it('resets H.264 decoder, drops stale async JPEG, ignores duplicate H.264 state, and renders fresh IDR on auto-recovery', async () => {
    const origVD = (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
    const origEVC = (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk;
    const origBitmap = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
    const closeMock = vi.fn();
    const configureMock = vi.fn();
    const decodeMock = vi.fn();
    let decoderInit: {
      output: (frame: { close: () => void; displayWidth?: number; displayHeight?: number }) => void;
      error: (err: Error) => void;
    } | null = null;

    let resolveStaleBitmap!: (bmp: { width: number; height: number; close: () => void }) => void;
    const staleBitmapClose = vi.fn();
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi.fn().mockImplementation(
      () => new Promise<{ width: number; height: number; close: () => void }>((resolve) => {
        resolveStaleBitmap = resolve;
      }),
    );

    class MockVideoDecoder {
      static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
      state = 'configured';
      constructor(init: typeof decoderInit) {
        decoderInit = init;
      }
      configure(cfg: unknown) { configureMock(cfg); }
      decode(chunk: unknown) { decodeMock(chunk); }
      reset() {}
      close() { this.state = 'closed'; closeMock(); }
    }
    class MockEncodedVideoChunk {
      constructor(public init: { type: string; timestamp: number; data: Uint8Array }) {}
    }

    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = MockVideoDecoder;
    (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = MockEncodedVideoChunk;

    try {
      const canvas = document.createElement('canvas');
      const drawImage = vi.fn();
      vi.spyOn(canvas, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);

      let sock: FakeWebSocket | null = null;
      const client = new KvmRemoteDesktopClient({
        serverId: 'srv_auto_recover_h264',
        initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
        fetchTicket: async () => 'ticket-ar',
        createSocket: (url) => {
          sock = new FakeWebSocket(url);
          return sock as unknown as WebSocket;
        },
      });
      client.attachCanvas(canvas);
      client.start();
      await waitFor(() => expect(sock).not.toBeNull());
      sock!.triggerOpen();

      const starts = () => sock!.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === KVM_MSG.START);
      expect(starts()).toHaveLength(1);

      // Server starts H.264 and decodes one IDR frame so decoder is active.
      sock!.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.H264,
        encoder: 'native_v4l2m2m',
        fps: 10,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      });
      sock!.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.H264,
        codec: KVM_VIDEO_CODEC.H264,
        seq: 1,
        width: 1280,
        height: 720,
        keyframe: true,
        timestampMs: 1000,
        data: toBase64(new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88])),
      });
      await waitFor(() => expect(decodeMock).toHaveBeenCalledTimes(1));

      // Server temporarily trips to MJPEG fallback and starts decoding an MJPEG frame that hangs.
      sock!.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.MJPEG,
        encoder: 'mjpeg_passthrough',
        fps: 10,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      });
      expect(client.current().activeCodec).toBe(KVM_VIDEO_CODEC.MJPEG);
      expect(closeMock).toHaveBeenCalledTimes(1);

      sock!.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.JPEG,
        codec: KVM_VIDEO_CODEC.MJPEG,
        seq: 2,
        width: 1280,
        height: 720,
        timestampMs: 1050,
        data: toBase64(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
      });
      await waitFor(() => expect(resolveStaleBitmap).toBeTypeOf('function'));

      // Server automatically recovers back to H.264 without client resubscribe.
      const closeBeforeRecover = closeMock.mock.calls.length;
      const decodeBeforeRecover = decodeMock.mock.calls.length;
      sock!.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.H264,
        encoder: 'native_v4l2m2m',
        fps: 10,
        message: 'Automatically recovering H.264 stream',
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      });
      expect(client.current().activeCodec).toBe(KVM_VIDEO_CODEC.H264);
      expect(client.current().encoder).toBe('native_v4l2m2m');
      expect(client.current().fps).toBe(10);
      expect(starts()).toHaveLength(1);
      expect(closeMock.mock.calls.length).toBe(closeBeforeRecover);

      // Leading P-frame after recovery MUST be dropped while awaitingKeyframe=true.
      sock!.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.H264,
        codec: KVM_VIDEO_CODEC.H264,
        seq: 3,
        width: 1280,
        height: 720,
        keyframe: false,
        timestampMs: 1100,
        data: toBase64(new Uint8Array([0, 0, 0, 1, 0x41, 0x9a])),
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(decodeMock.mock.calls.length).toBe(decodeBeforeRecover);

      // Fresh IDR frame after recovery configures and begins decoding.
      sock!.triggerJson({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.H264,
        codec: KVM_VIDEO_CODEC.H264,
        seq: 4,
        width: 1280,
        height: 720,
        keyframe: true,
        timestampMs: 1200,
        data: toBase64(new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88])),
      });
      await waitFor(() => expect(decodeMock.mock.calls.length).toBe(decodeBeforeRecover + 1));

      // Resolving the stale MJPEG bitmap MUST NOT overwrite activeCodec or draw to canvas.
      resolveStaleBitmap({ width: 1280, height: 720, close: staleBitmapClose });
      await new Promise((r) => setTimeout(r, 10));
      expect(staleBitmapClose).toHaveBeenCalledTimes(1);
      expect(drawImage).toHaveBeenCalledTimes(0);
      expect(client.current().activeCodec).toBe(KVM_VIDEO_CODEC.H264);

      // Duplicate STREAMING(codec=h264) state refresh MUST NOT close the new H.264 decoder.
      sock!.triggerJson({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.STREAMING,
        codec: KVM_VIDEO_CODEC.H264,
        encoder: 'native_v4l2m2m',
        fps: 10,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      });
      expect(closeMock.mock.calls.length).toBe(closeBeforeRecover);

      // Fresh IDR output now renders cleanly onto the canvas.
      const frameClose = vi.fn();
      decoderInit!.output({ close: frameClose, displayWidth: 1280, displayHeight: 720 });
      expect(drawImage).toHaveBeenCalledTimes(1);
      expect(frameClose).toHaveBeenCalledTimes(1);
      expect(client.current().activeCodec).toBe(KVM_VIDEO_CODEC.H264);

      client.dispose();
    } finally {
      (globalThis as { VideoDecoder?: unknown }).VideoDecoder = origVD;
      (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = origEVC;
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origBitmap;
    }
  });
});

describe('AIKVM target OS detection and system-aligned keyboard mapping', () => {
  it('validates targetOs in shared protocol, propagates from kvm.state, persists across partial updates, and resets on close', async () => {
    expect(validateKvmOutboundMessage({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.IDLE,
      capabilities: [KVM_CAPABILITY.AIKVM],
      targetOs: KVM_TARGET_OS.MACOS,
    }).ok).toBe(true);
    expect(validateKvmOutboundMessage({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.IDLE,
      capabilities: [KVM_CAPABILITY.AIKVM],
      targetOs: 'plan9',
    }).ok).toBe(false);

    let sock: FakeWebSocket | null = null;
    const client = new KvmRemoteDesktopClient({
      serverId: 'srv-kvm-os',
      fetchTicket: async () => 'tok',
      createSocket: (url) => {
        sock = new FakeWebSocket(url);
        return sock as unknown as WebSocket;
      },
    });
    expect(client.current().targetOs).toBeNull();
    client.start();
    await waitFor(() => expect(sock).not.toBeNull());
    sock!.triggerOpen();

    sock!.triggerJson({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.IDLE,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.HID],
      targetOs: KVM_TARGET_OS.WINDOWS,
    });
    expect(client.current().targetOs).toBe(KVM_TARGET_OS.WINDOWS);

    // Partial update omitting targetOs preserves the last known good value.
    sock!.triggerJson({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.HID],
      fps: 15,
    });
    expect(client.current().targetOs).toBe(KVM_TARGET_OS.WINDOWS);

    // Disconnect clears stale targetOs.
    sock!.close();
    expect(client.current().targetOs).toBeNull();
    client.dispose();
  });

  it('maps macOS controller shortcuts to Windows target by default, keeps Command on macOS target, and releases modifiers cleanly', async () => {
    const origPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    localStorage.clear();

    try {
      const makeSnapshot = (targetOs: 'windows' | 'macos' | 'linux' | null): KvmSnapshot => ({
        connectionState: 'connected',
        streamState: KVM_STREAM_STATE.STREAMING,
        backend: KVM_BACKEND.V4L2_HID,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
        hasLiveCapabilities: true,
        requestedCodec: KVM_VIDEO_CODEC.MJPEG,
        activeCodec: KVM_VIDEO_CODEC.MJPEG,
        targetOs,
        width: 1280,
        height: 720,
        fps: 15,
        measuredFps: 15,
        bitrateBps: 500_000,
        bytesSent: 0,
        bytesReceived: 1_000,
        totalBytes: 1_000,
        droppedFrames: 0,
        rttMs: 10,
        connectedAt: Date.now(),
        firstFramePresented: true,
        codecFallbackReason: null,
        error: null,
        message: null,
        reconnectAttempt: 0,
        reconnectCount: 0,
      });

      let currentSnap = makeSnapshot(KVM_TARGET_OS.WINDOWS);
      const sendKey = vi.fn().mockReturnValue(true);
      const sendKeyCombo = vi.fn().mockReturnValue(true);
      const sendTypeText = vi.fn().mockReturnValue(true);
      const sendReleaseAll = vi.fn().mockReturnValue(true);
      const tapChords = vi.fn((chords: readonly (readonly { code: string; key: string }[])[]) => {
        for (const chord of chords) {
          const codes = chord.map((k) => k.code);
          if (codes.length === 1) sendKey(codes[0], KVM_INPUT_STATE.CLICK);
          else sendKeyCombo(codes);
        }
        return true;
      });
      const mockClient = {
        current: () => currentSnap,
        start: vi.fn(),
        dispose: vi.fn(),
        attachCanvas: vi.fn(),
        reconnect: vi.fn(),
        setRequestedCodec: vi.fn(),
        sendMouseMoveAbs: vi.fn(),
        sendMouseButton: vi.fn(),
        sendMouseWheel: vi.fn(),
        sendKey,
        sendKeyCombo,
        tapChords,
        sendTypeText,
        sendReleaseAll,
        sendMsdAction: vi.fn(),
        sendAtxAction: vi.fn(),
      } as unknown as KvmRemoteDesktopClient;

      let emitSnapshot: ((snap: KvmSnapshot) => void) | undefined;
      const { getByTestId, unmount } = render(
        h(KvmRemoteDesktopView, {
          machine: makeKvmMachine({ serverId: 'srv-kvm-keys' }),
          standalone: true,
          clientFactory: (deps) => {
            emitSnapshot = deps.onSnapshot;
            deps.onSnapshot?.(currentSnap);
            return mockClient;
          },
        }),
      );

      const stage = document.querySelector('.remote-desktop-stage') as HTMLElement;
      expect(stage.getAttribute('data-target-platform')).toBe(KVM_TARGET_OS.WINDOWS);

      // Detected targetOs suppresses the undetected prompt and labels Auto with detected OS.
      expect(document.querySelector('[data-testid="kvm-target-os-prompt"]')).toBeNull();
      expect(getByTestId('kvm-target-os-selector').textContent).toContain('kvm.target_os_auto_detected');

      // Cmd+C on Windows target translates MetaLeft -> ControlLeft and releases cleanly.
      fireEvent.keyDown(stage, { code: 'MetaLeft', key: 'Meta', metaKey: true });
      fireEvent.keyDown(stage, { code: 'KeyC', key: 'c', metaKey: true });
      fireEvent.keyUp(stage, { code: 'KeyC', key: 'c', metaKey: true });
      fireEvent.keyUp(stage, { code: 'MetaLeft', key: 'Meta', metaKey: false });
      expect(sendKey).toHaveBeenCalledWith('ControlLeft', KVM_INPUT_STATE.PRESSED);
      expect(sendKey).toHaveBeenCalledWith('KeyC', KVM_INPUT_STATE.PRESSED);
      expect(sendKey).toHaveBeenCalledWith('KeyC', KVM_INPUT_STATE.RELEASED);
      expect(sendKey).toHaveBeenCalledWith('ControlLeft', KVM_INPUT_STATE.RELEASED);

      // Cmd+Left releases held ControlLeft before tapping Home.
      sendKey.mockClear();
      sendKeyCombo.mockClear();
      tapChords.mockClear();
      fireEvent.keyDown(stage, { code: 'MetaLeft', key: 'Meta', metaKey: true });
      fireEvent.keyDown(stage, { code: 'ArrowLeft', key: 'ArrowLeft', metaKey: true });
      fireEvent.keyUp(stage, { code: 'ArrowLeft', key: 'ArrowLeft', metaKey: true });
      fireEvent.keyUp(stage, { code: 'MetaLeft', key: 'Meta', metaKey: false });
      expect(sendKey).toHaveBeenCalledWith('ControlLeft', KVM_INPUT_STATE.PRESSED);
      expect(sendKey).toHaveBeenCalledWith('ControlLeft', KVM_INPUT_STATE.RELEASED);
      expect(tapChords).toHaveBeenCalledWith([[{ code: 'Home', key: 'Home' }]]);

      // Cmd+Shift+Z on Windows target releases held modifiers and taps Ctrl+Y.
      sendKey.mockClear();
      sendKeyCombo.mockClear();
      tapChords.mockClear();
      fireEvent.keyDown(stage, { code: 'MetaLeft', key: 'Meta', metaKey: true });
      fireEvent.keyDown(stage, { code: 'ShiftLeft', key: 'Shift', metaKey: true, shiftKey: true });
      fireEvent.keyDown(stage, { code: 'KeyZ', key: 'z', metaKey: true, shiftKey: true });
      expect(sendKey).toHaveBeenCalledWith('ControlLeft', KVM_INPUT_STATE.RELEASED);
      expect(sendKey).toHaveBeenCalledWith('ShiftLeft', KVM_INPUT_STATE.RELEASED);
      expect(sendKeyCombo).toHaveBeenCalledWith(['ControlLeft', 'KeyY']);

      // Direct KeyC with metaKey=true synthesizes ControlLeft; blur releases all to prevent stuck Ctrl.
      sendKey.mockClear();
      sendReleaseAll.mockClear();
      stage.focus();
      fireEvent.keyDown(stage, { code: 'KeyC', key: 'c', metaKey: true });
      expect(sendKey).toHaveBeenCalledWith('ControlLeft', KVM_INPUT_STATE.PRESSED);
      expect(sendKey).toHaveBeenCalledWith('KeyC', KVM_INPUT_STATE.PRESSED);
      stage.blur();
      expect(sendReleaseAll).toHaveBeenCalled();

      // Window blur also releases any held synthetic modifier.
      sendKey.mockClear();
      sendReleaseAll.mockClear();
      fireEvent.keyDown(stage, { code: 'KeyA', key: 'a', metaKey: true });
      expect(sendKey).toHaveBeenCalledWith('ControlLeft', KVM_INPUT_STATE.PRESSED);
      window.dispatchEvent(new Event('blur'));
      expect(sendReleaseAll).toHaveBeenCalled();

      // Cmd+V releases synthetic modifier and lets browser onPaste deliver clipboard without double-pasting.
      sendKey.mockClear();
      sendTypeText.mockClear();
      fireEvent.keyDown(stage, { code: 'MetaLeft', key: 'Meta', metaKey: true });
      fireEvent.keyDown(stage, { code: 'KeyV', key: 'v', metaKey: true });
      fireEvent.keyUp(stage, { code: 'KeyV', key: 'v', metaKey: true });
      fireEvent.paste(stage, { clipboardData: { getData: () => 'hello kvm' } });
      expect(sendKey).not.toHaveBeenCalledWith('KeyV', KVM_INPUT_STATE.PRESSED);
      expect(sendKey).not.toHaveBeenCalledWith('KeyV', KVM_INPUT_STATE.RELEASED);
      expect(sendKey).toHaveBeenCalledWith('ControlLeft', KVM_INPUT_STATE.RELEASED);
      expect(sendTypeText).toHaveBeenCalledWith('hello kvm', KVM_TARGET_OS.WINDOWS);

      // Manual override to macOS keeps MetaLeft as MetaLeft and skips Windows ArrowLeft translation.
      const selectorButtons = getByTestId('kvm-target-os-selector').querySelectorAll('button');
      fireEvent.click(selectorButtons[2]!); // macOS button
      expect(stage.getAttribute('data-target-platform')).toBe(KVM_TARGET_OS.MACOS);
      expect(localStorage.getItem('imcodes:kvm-target-os:srv-kvm-keys')).toBe(KVM_TARGET_OS.MACOS);

      sendTypeText.mockClear();
      fireEvent.paste(stage, { clipboardData: { getData: () => '你好 macOS' } });
      expect(sendTypeText).toHaveBeenCalledWith('你好 macOS', KVM_TARGET_OS.MACOS);

      sendKey.mockClear();
      tapChords.mockClear();
      fireEvent.keyDown(stage, { code: 'MetaLeft', key: 'Meta', metaKey: true });
      fireEvent.keyDown(stage, { code: 'ArrowLeft', key: 'ArrowLeft', metaKey: true });
      expect(sendKey).toHaveBeenCalledWith('MetaLeft', KVM_INPUT_STATE.PRESSED);
      expect(sendKey).toHaveBeenCalledWith('ArrowLeft', KVM_INPUT_STATE.PRESSED);
      expect(tapChords).not.toHaveBeenCalled();

      // MobileComputerKeyboard reflects effectiveTargetPlatform (macOS uses Option / ⌘ modifier caps).
      const kbTrigger = document.querySelector('.remote-desktop-keyboard-trigger') as HTMLButtonElement;
      fireEvent.click(kbTrigger);
      await waitFor(() => expect(document.querySelector('.remote-desktop-mobile-keyboard')).toBeTruthy());
      const keysTab = Array.from(document.querySelectorAll('.remote-desktop-mobile-keyboard button'))
        .find((b) => b.getAttribute('aria-pressed') !== null || b.textContent?.includes('keys'));
      if (keysTab) fireEvent.click(keysTab);
      expect(document.querySelector('.remote-desktop-mobile-keyboard')?.textContent).toContain('⌘');

      // Even if bridge reports linux while manual override is macOS, explicit override wins.
      currentSnap = makeSnapshot(KVM_TARGET_OS.LINUX);
      emitSnapshot?.(currentSnap);
      await waitFor(() => expect(stage.getAttribute('data-target-platform')).toBe(KVM_TARGET_OS.MACOS));
      unmount();
    } finally {
      if (origPlatform) Object.defineProperty(navigator, 'platform', origPlatform);
      localStorage.clear();
    }
  });

  it('prompts for target OS when undetected and unset, persists choice in localStorage, and does not re-prompt on remount', async () => {
    localStorage.clear();
    const undetectedSnap: KvmSnapshot = {
      connectionState: 'connected',
      streamState: KVM_STREAM_STATE.STREAMING,
      backend: KVM_BACKEND.V4L2_HID,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
      hasLiveCapabilities: true,
      requestedCodec: KVM_VIDEO_CODEC.MJPEG,
      activeCodec: KVM_VIDEO_CODEC.MJPEG,
      targetOs: null,
      width: 1280,
      height: 720,
      fps: 15,
      measuredFps: 15,
      bitrateBps: 500_000,
      bytesSent: 0,
      bytesReceived: 1_000,
      totalBytes: 1_000,
      droppedFrames: 0,
      rttMs: 10,
      connectedAt: Date.now(),
      firstFramePresented: true,
      codecFallbackReason: null,
      error: null,
      message: null,
      reconnectAttempt: 0,
      reconnectCount: 0,
    };
    const mockClient = {
      current: () => undetectedSnap,
      start: vi.fn(),
      dispose: vi.fn(),
      attachCanvas: vi.fn(),
      reconnect: vi.fn(),
      setRequestedCodec: vi.fn(),
      sendMouseMoveAbs: vi.fn(),
      sendMouseButton: vi.fn(),
      sendMouseWheel: vi.fn(),
      sendKey: vi.fn().mockReturnValue(true),
      sendKeyCombo: vi.fn().mockReturnValue(true),
      sendTypeText: vi.fn().mockReturnValue(true),
      sendReleaseAll: vi.fn().mockReturnValue(true),
      sendMsdAction: vi.fn(),
      sendAtxAction: vi.fn(),
    } as unknown as KvmRemoteDesktopClient;

    const first = render(
      h(KvmRemoteDesktopView, {
        machine: makeKvmMachine({ serverId: 'srv-kvm-prompt' }),
        standalone: true,
        clientFactory: (deps) => {
          deps.onSnapshot?.(undetectedSnap);
          return mockClient;
        },
      }),
    );

    const prompt = first.getByTestId('kvm-target-os-prompt');
    expect(prompt.style.position).toBe('absolute');
    // Defaults to PC-compatible windows before user selects.
    const stage1 = first.container.querySelector('.remote-desktop-stage') as HTMLElement;
    expect(stage1.getAttribute('data-target-platform')).toBe(KVM_TARGET_OS.WINDOWS);

    // Choose Linux in the lightweight floating prompt -> persists & dismisses.
    const linuxBtn = prompt.querySelectorAll('button')[2]!;
    fireEvent.click(linuxBtn);
    expect(localStorage.getItem('imcodes:kvm-target-os:srv-kvm-prompt')).toBe(KVM_TARGET_OS.LINUX);
    expect(first.queryByTestId('kvm-target-os-prompt')).toBeNull();
    expect(stage1.getAttribute('data-target-platform')).toBe(KVM_TARGET_OS.LINUX);
    first.unmount();

    // Remount reads persisted localStorage value and does NOT prompt again.
    const second = render(
      h(KvmRemoteDesktopView, {
        machine: makeKvmMachine({ serverId: 'srv-kvm-prompt' }),
        standalone: true,
        clientFactory: (deps) => {
          deps.onSnapshot?.(undetectedSnap);
          return mockClient;
        },
      }),
    );
    expect(second.queryByTestId('kvm-target-os-prompt')).toBeNull();
    const stage2 = second.container.querySelector('.remote-desktop-stage') as HTMLElement;
    expect(stage2.getAttribute('data-target-platform')).toBe(KVM_TARGET_OS.LINUX);
    second.unmount();
    localStorage.clear();
  });

  it('requests 30 FPS by default for H.264 and keeps 15 FPS for MJPEG', async () => {
    expect(KVM_LIMITS.H264_DEFAULT_FPS).toBe(30);
    expect(KVM_LIMITS.ACTIVE_DEFAULT_FPS).toBe(15);

    const h264Caps = [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264];
    const mjpegOnlyCaps = [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG];
    expect(resolveDefaultStartFps(KVM_VIDEO_CODEC.H264, h264Caps)).toBe(30);
    expect(resolveDefaultStartFps(KVM_VIDEO_CODEC.H264, mjpegOnlyCaps)).toBe(30);
    expect(resolveDefaultStartFps(KVM_VIDEO_CODEC.AUTO, h264Caps)).toBe(30);
    expect(resolveDefaultStartFps(KVM_VIDEO_CODEC.AUTO, mjpegOnlyCaps)).toBe(15);
    expect(resolveDefaultStartFps(KVM_VIDEO_CODEC.MJPEG, h264Caps)).toBe(15);

    const origVideoDecoder = (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
    const origChunk = (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk;
    try {
      (globalThis as { VideoDecoder?: unknown }).VideoDecoder = class {
        static isConfigSupported = vi.fn().mockResolvedValue({ supported: true });
      };
      (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = class {};

      const captureStartFps = async (
        initialCapabilities: (typeof h264Caps)[number][],
        initialCodec?: typeof KVM_VIDEO_CODEC[keyof typeof KVM_VIDEO_CODEC],
      ) => {
        let sock: FakeWebSocket | null = null;
        const client = new KvmRemoteDesktopClient({
          serverId: 'srv_kvm_fps',
          initialCapabilities,
          initialCodec,
          fetchTicket: async () => 'ticket-fps',
          createSocket: (url) => {
            sock = new FakeWebSocket(url);
            return sock as unknown as WebSocket;
          },
        });
        client.start();
        await waitFor(() => expect(sock).not.toBeNull());
        sock!.triggerOpen();
        const start = sock!.sent.map((raw) => JSON.parse(raw)).find((m) => m.type === KVM_MSG.START);
        client.dispose();
        return start;
      };

      const h264Start = await captureStartFps(h264Caps, KVM_VIDEO_CODEC.H264);
      expect(h264Start?.codec).toBe(KVM_VIDEO_CODEC.H264);
      expect(h264Start?.fps).toBe(30);

      const defaultH264Start = await captureStartFps(h264Caps);
      expect(defaultH264Start?.codec).toBe(KVM_VIDEO_CODEC.H264);
      expect(defaultH264Start?.fps).toBe(30);

      const autoH264Start = await captureStartFps(h264Caps, KVM_VIDEO_CODEC.AUTO);
      expect(autoH264Start?.codec).toBe(KVM_VIDEO_CODEC.AUTO);
      expect(autoH264Start?.fps).toBe(30);

      const mjpegStart = await captureStartFps(h264Caps, KVM_VIDEO_CODEC.MJPEG);
      expect(mjpegStart?.codec).toBe(KVM_VIDEO_CODEC.MJPEG);
      expect(mjpegStart?.fps).toBe(15);

      const autoMjpegOnlyStart = await captureStartFps(mjpegOnlyCaps, KVM_VIDEO_CODEC.AUTO);
      expect(autoMjpegOnlyStart?.codec).toBe(KVM_VIDEO_CODEC.AUTO);
      expect(autoMjpegOnlyStart?.fps).toBe(15);
    } finally {
      (globalThis as { VideoDecoder?: unknown }).VideoDecoder = origVideoDecoder;
      (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = origChunk;
    }
  });

  it('parses ATX wired flags, disables unwired popover buttons, and preserves concrete ATX_UNAVAILABLE details', () => {
    // 1. parseKvmAtxState parses wired flags and defaults omitted fields to true (older edge/kvmd compat).
    expect(parseKvmAtxState({ enabled: true, wired: { power: true, reset: false }, leds: { power: true, hdd: false } })).toEqual({
      enabled: true,
      powerLed: true,
      hddLed: false,
      powerWired: true,
      resetWired: false,
    });
    expect(parseKvmAtxState({ result: { enabled: true, leds: { power: null, hdd: null } } })).toEqual({
      enabled: true,
      powerLed: null,
      hddLed: null,
      powerWired: true,
      resetWired: true,
    });
    expect(parseKvmAtxState(null)).toEqual({
      enabled: true,
      powerLed: null,
      hddLed: null,
      powerWired: true,
      resetWired: true,
    });

    // 2. formatKvmErrorMessage preserves specific backend detail for ATX_UNAVAILABLE and falls back when blank or bare code.
    const t = (key: string) => key;
    expect(formatKvmErrorMessage(KVM_ERROR.ATX_UNAVAILABLE, 'ATX reset GPIO not configured', 'kvm.atx_failed', t))
      .toBe('ATX reset GPIO not configured');
    expect(formatKvmErrorMessage(KVM_ERROR.ATX_UNAVAILABLE, 'GPIO /dev/gpiochip1 line 7 is busy', 'kvm.atx_failed', t))
      .toBe('GPIO /dev/gpiochip1 line 7 is busy');
    expect(formatKvmErrorMessage(KVM_ERROR.ATX_UNAVAILABLE, '   ', 'kvm.atx_failed', t))
      .toBe('kvm.atx_unavailable_hint');
    expect(formatKvmErrorMessage(KVM_ERROR.ATX_UNAVAILABLE, undefined, 'kvm.atx_failed', t))
      .toBe('kvm.atx_unavailable_hint');
    expect(formatKvmErrorMessage(KVM_ERROR.ATX_UNAVAILABLE, KVM_ERROR.ATX_UNAVAILABLE, 'kvm.atx_failed', t))
      .toBe('kvm.atx_unavailable_hint');

    // 3. KvmAtxPopover disables Reset when resetWired=false while keeping Power & Force Off enabled.
    const triggerRef = { current: null };
    const { getByText } = render(
      h(KvmAtxPopover, {
        open: true,
        atxAllowedByDevice: true,
        surfaceOperable: true,
        atxTriggerRef: triggerRef,
        atxState: {
          enabled: true,
          powerLed: true,
          hddLed: null,
          powerWired: true,
          resetWired: false,
        },
        atxBusy: false,
        atxError: null,
        atxConfirmAction: null,
        setAtxConfirmAction: vi.fn(),
        onClose: vi.fn(),
        onRefresh: vi.fn(),
        onRunAction: vi.fn(),
      }),
    );
    expect((getByText('kvm.atx_action_power') as HTMLButtonElement).disabled).toBe(false);
    expect((getByText('kvm.atx_action_power_long') as HTMLButtonElement).disabled).toBe(false);
    expect((getByText('kvm.atx_action_reset') as HTMLButtonElement).disabled).toBe(true);
    cleanup();

    // 4. KvmAtxPopover disables Power & Force Off when powerWired=false while keeping Reset enabled.
    const view2 = render(
      h(KvmAtxPopover, {
        open: true,
        atxAllowedByDevice: true,
        surfaceOperable: true,
        atxTriggerRef: triggerRef,
        atxState: {
          enabled: true,
          powerLed: null,
          hddLed: null,
          powerWired: false,
          resetWired: true,
        },
        atxBusy: false,
        atxError: null,
        atxConfirmAction: null,
        setAtxConfirmAction: vi.fn(),
        onClose: vi.fn(),
        onRefresh: vi.fn(),
        onRunAction: vi.fn(),
      }),
    );
    expect((view2.getByText('kvm.atx_action_power') as HTMLButtonElement).disabled).toBe(true);
    expect((view2.getByText('kvm.atx_action_power_long') as HTMLButtonElement).disabled).toBe(true);
    expect((view2.getByText('kvm.atx_action_reset') as HTMLButtonElement).disabled).toBe(false);
    cleanup();
  });

  it('anchors KvmAtxPopover directly below and aligned to atxTriggerRef with viewport clamping', () => {
    const origW = window.innerWidth;
    const origH = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 720 });
    try {
      // Pure helper checks: aligned under button right edge, clamped on narrow viewports.
      const normalPos = computeKvmAtxPopoverPosition(
        { left: 500, right: 560, top: 12, bottom: 42 },
        300,
        160,
        1280,
        720,
      );
      expect(normalPos).toEqual({ top: 48, left: 260 });

      const leftClamp = computeKvmAtxPopoverPosition(
        { left: 10, right: 60, top: 12, bottom: 42 },
        340,
        160,
        1280,
        720,
      );
      expect(leftClamp).toEqual({ top: 48, left: 8 });

      const narrowClamp = computeKvmAtxPopoverPosition(
        { left: 220, right: 280, top: 10, bottom: 40 },
        300,
        160,
        320,
        240,
      );
      expect(narrowClamp).toEqual({ top: 46, left: 8 });

      const rightClamp = computeKvmAtxPopoverPosition(
        { left: 270, right: 330, top: 10, bottom: 40 },
        300,
        160,
        320,
        240,
      );
      expect(rightClamp).toEqual({ top: 46, left: 12 });

      const trigger = document.createElement('button');
      trigger.getBoundingClientRect = () => ({
        left: 600,
        right: 680,
        top: 10,
        bottom: 44,
        width: 80,
        height: 34,
        x: 600,
        y: 10,
        toJSON: () => ({}),
      });
      const triggerRef = { current: trigger };
      render(
        h(KvmAtxPopover, {
          open: true,
          atxAllowedByDevice: true,
          surfaceOperable: true,
          atxTriggerRef: triggerRef,
          atxState: null,
          atxBusy: false,
          atxError: null,
          atxConfirmAction: null,
          setAtxConfirmAction: vi.fn(),
          onClose: vi.fn(),
          onRefresh: vi.fn(),
          onRunAction: vi.fn(),
        }),
      );
      const popover = document.querySelector('.kvm-atx-popover') as HTMLElement | null;
      expect(popover).not.toBeNull();
      expect(popover!.style.right).toBe('auto');
      expect(popover!.style.top).toBe('50px');
      // 680 - defaultWidth(340) = 340
      expect(popover!.style.left).toBe('340px');
      cleanup();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origW });
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: origH });
    }
  });

  it('keeps Unlock/Enter Password always visible for auto-unlock AIDesk and AIKVM nodes with dynamic label', () => {
    const makePanel = (
      capabilities: string[],
      snapshotOverrides: Record<string, unknown>,
    ) => {
      const requestUnlock = vi.fn(() => true);
      const snap = {
        state: 'direct',
        connectionState: 'direct',
        route: 'direct',
        mode: 'control',
        inputEnabled: true,
        unlockEnabled: true,
        unlockAvailable: true,
        signInScreen: false,
        videoWidth: 1280,
        videoHeight: 720,
        latencyMs: 12,
        bitrateBps: 2_000_000,
        fps: 60,
        reconnectAttempt: 0,
        displays: [{ id: 'd1', label: 'Main', width: 1280, height: 720, primary: true }],
        activeDisplayId: 'd1',
        clipboardSupported: false,
        audioSupported: false,
        audioEnabled: false,
        audioMuted: false,
        audioVolume: 1,
        audioAutoplayBlocked: false,
        lastError: null,
        errorCode: null,
        controlRejectedReason: null,
        ...snapshotOverrides,
      };
      const presentation = vi.fn(() => ({
        current: () => snap,
        subscribe: (_id: unknown, onSnapshot: (s: unknown) => void) => {
          onSnapshot(snap);
          return () => {};
        },
        attachVideo: vi.fn(),
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn(),
        setQualityPreference: vi.fn(),
        requestUnlock,
      }));
      render(
        h(RemoteDesktopPanel, {
          machine: {
            serverId: 'srv_auto_unlock_test',
            displayName: 'UnlockHost',
            online: true,
            execEnabled: true,
            platform: 'linux',
            capabilities,
            accessRole: 'owner',
          },
          standalone: true,
          connectionManager: { presentation } as unknown as RemoteDesktopConnectionManager,
        }),
      );
      return {
        requestUnlock,
        btn: document.querySelector('.remote-desktop-unlock-trigger') as HTMLButtonElement | null,
      };
    };

    const aIdeskCaps = [
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.LINUX_X11,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_INPUT_CAPABILITY,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
      CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY,
    ];

    // 1. Ordinary AIDesk node with signInScreen=false -> visible, labeled Enter Password, invokes requestUnlock.
    const r1 = makePanel(aIdeskCaps, { signInScreen: false, unlockAvailable: true });
    expect(r1.btn).not.toBeNull();
    expect(r1.btn!.textContent).toBe('remote_desktop.enter_password');
    expect(r1.btn!.title).toBe('remote_desktop.enter_password_hint');
    expect(r1.btn!.disabled).toBe(false);
    fireEvent.click(r1.btn!);
    expect(r1.requestUnlock).toHaveBeenCalledTimes(1);
    cleanup();

    // 2. signInScreen=true -> labeled Unlock with unlock_hint.
    const r2 = makePanel(aIdeskCaps, { signInScreen: true, unlockAvailable: true });
    expect(r2.btn).not.toBeNull();
    expect(r2.btn!.textContent).toBe('remote_desktop.unlock');
    expect(r2.btn!.title).toBe('remote_desktop.unlock_hint');
    expect(r2.btn!.disabled).toBe(false);
    cleanup();

    // 3. AIKVM WebRTC mode with signInScreen absent/false -> always visible, Enter Password,
    //    disabled with unlock_unconfigured when unlockAvailable=false.
    const aikvmCaps = [
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.KVM,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_INPUT_CAPABILITY,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
      CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY,
    ];
    const r3 = makePanel(aikvmCaps, { signInScreen: undefined, unlockAvailable: false });
    expect(r3.btn).not.toBeNull();
    expect(r3.btn!.textContent).toBe('remote_desktop.enter_password');
    expect(r3.btn!.title).toBe('remote_desktop.unlock_unconfigured');
    expect(r3.btn!.disabled).toBe(true);
    cleanup();

    const r4 = makePanel(aikvmCaps, { signInScreen: false, unlockAvailable: true });
    expect(r4.btn).not.toBeNull();
    expect(r4.btn!.textContent).toBe('remote_desktop.enter_password');
    expect(r4.btn!.disabled).toBe(false);
    fireEvent.click(r4.btn!);
    expect(r4.requestUnlock).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it('parses MSD storagePath and supports local image upload, drag-drop isolation, progress, cancel, refresh, and error handling', async () => {
    // 1. parseKvmMsdState extracts storagePath alongside free/size bytes.
    const parsedWithPath = parseKvmMsdState({
      enabled: true,
      drive: { connected: false, cdrom: true },
      storage: {
        path: '  /var/lib/imcodes/kvm-msd  ',
        free: 4_000_000_000,
        size: 8_000_000_000,
        images: [{ name: 'boot.iso', size: 1024, complete: true }],
      },
    });
    expect(parsedWithPath.storagePath).toBe('/var/lib/imcodes/kvm-msd');
    expect(parsedWithPath.storageFreeBytes).toBe(4_000_000_000);
    expect(parsedWithPath.storageSizeBytes).toBe(8_000_000_000);

    const parsedWithoutPath = parseKvmMsdState({
      enabled: true,
      storage: { path: '   ', free: 100 },
    });
    expect(parsedWithoutPath.storagePath).toBeUndefined();
    expect(parsedWithoutPath.storageFreeBytes).toBe(100);

    // 2. KvmMsdDrawer disables upload when storagePath is missing or surfaceOperable=false.
    const onUploadSpy = vi.fn();
    const viewNoPath = render(
      h(KvmMsdDrawer, {
        open: true,
        isSurfaceVisible: true,
        inputActive: true,
        mobileDevice: false,
        displayName: 'AIKVM',
        msdAllowedByDevice: true,
        surfaceOperable: true,
        msdState: { enabled: true, connected: false, activeImage: null, mode: KVM_MSD_DRIVE_MODE.CDROM, images: [] },
        msdBusy: false,
        msdError: null,
        msdErrorCode: null,
        msdUrlInput: '',
        setMsdUrlInput: vi.fn(),
        msdImageNameInput: '',
        setMsdImageNameInput: vi.fn(),
        setMsdError: vi.fn(),
        onUploadLocalFile: onUploadSpy,
        onCancelLocalUpload: vi.fn(),
        onRefresh: vi.fn(),
        onClose: vi.fn(),
        onRunAction: vi.fn(),
      }),
    );
    expect((viewNoPath.getByTestId('kvm-msd-file-input') as HTMLInputElement).disabled).toBe(true);
    expect((viewNoPath.getByText('kvm.msd_local_upload_button') as HTMLButtonElement).disabled).toBe(true);
    expect(viewNoPath.getByText('kvm.msd_local_upload_unavailable')).toBeTruthy();
    cleanup();

    const viewInoperable = render(
      h(KvmMsdDrawer, {
        open: true,
        isSurfaceVisible: true,
        inputActive: true,
        mobileDevice: false,
        displayName: 'AIKVM',
        msdAllowedByDevice: true,
        surfaceOperable: false,
        msdState: parsedWithPath,
        msdBusy: false,
        msdError: null,
        msdErrorCode: null,
        msdUrlInput: '',
        setMsdUrlInput: vi.fn(),
        msdImageNameInput: '',
        setMsdImageNameInput: vi.fn(),
        setMsdError: vi.fn(),
        onUploadLocalFile: onUploadSpy,
        onCancelLocalUpload: vi.fn(),
        onRefresh: vi.fn(),
        onClose: vi.fn(),
        onRunAction: vi.fn(),
      }),
    );
    expect((viewInoperable.getByTestId('kvm-msd-file-input') as HTMLInputElement).disabled).toBe(true);
    cleanup();

    // 3. Drag-and-drop does not bubble to outer panel drop handler.
    const outerDrop = vi.fn();
    const dropFile = new File(['iso-bytes'], 'alpine.iso', { type: 'application/octet-stream' });
    const viewDrop = render(
      h('div', { onDrop: outerDrop },
        h(KvmMsdDrawer, {
          open: true,
          isSurfaceVisible: true,
          inputActive: true,
          mobileDevice: false,
          displayName: 'AIKVM',
          msdAllowedByDevice: true,
          surfaceOperable: true,
          msdState: parsedWithPath,
          msdBusy: false,
          msdError: null,
          msdErrorCode: null,
          msdUrlInput: '',
          setMsdUrlInput: vi.fn(),
          msdImageNameInput: '',
          setMsdImageNameInput: vi.fn(),
          setMsdError: vi.fn(),
          onUploadLocalFile: onUploadSpy,
          onCancelLocalUpload: vi.fn(),
          onRefresh: vi.fn(),
          onClose: vi.fn(),
          onRunAction: vi.fn(),
        }),
      ),
    );
    const input = viewDrop.getByTestId('kvm-msd-file-input') as HTMLInputElement;
    expect(input.accept).toBe('.iso,.img,.bin,.ima,.vhd,.vhdx,.raw');
    const dropzone = viewDrop.getByTestId('kvm-msd-local-upload');
    fireEvent.dragOver(dropzone, { dataTransfer: { files: [dropFile] } });
    expect(dropzone.className).toContain('is-drag-over');
    fireEvent.drop(dropzone, { dataTransfer: { files: [dropFile] } });
    expect(onUploadSpy).toHaveBeenCalledWith(dropFile);
    expect(outerDrop).not.toHaveBeenCalled();
    cleanup();

    // 4. End-to-end hook flow via useKvmDeviceControls + KvmMsdDrawer:
    //    uploads to storagePath, shows progress + transport badge, refreshes MSD list on completion,
    //    handles cancel without error, handles HTTP relay disabled & generic errors,
    //    and aborts in-flight upload on serverId change / unmount.
    let resolveUpload!: (v: unknown) => void;
    let rejectUpload!: (e: unknown) => void;
    let capturedOpts: {
      serverId: string;
      destinationDirectory?: string;
      signal?: AbortSignal;
      onProgress?: (pct: number) => void;
      onMode?: (mode: string) => void;
    } | null = null;
    uploadFileMock.mockReset();
    uploadFileMock.mockImplementation((opts) => {
      capturedOpts = opts;
      return new Promise((resolve, reject) => {
        resolveUpload = resolve;
        rejectUpload = reject;
      });
    });

    const sendMsdAction = vi.fn().mockResolvedValue({
      type: KVM_MSG.MSD_RESPONSE,
      requestId: 'r1',
      ok: true,
      result: {
        enabled: true,
        drive: { connected: false, cdrom: true },
        storage: { path: '/var/lib/imcodes/kvm-msd', free: 5_000_000_000, images: [{ name: 'boot.iso', size: 1024 }] },
      },
    });
    const onToast = vi.fn();
    function Harness({ serverId }: { serverId: string }) {
      const c = useKvmDeviceControls({
        serverId,
        ws: null,
        msdAllowedByDevice: true,
        atxAllowedByDevice: false,
        surfaceOperable: true,
        connected: true,
        connectionGeneration: 1,
        sendMsdAction,
        sendAtxAction: vi.fn(),
        onToast,
      });
      return h('div', null,
        h('button', { type: 'button', 'data-testid': 'open-msd', onClick: () => c.toggleMsdDrawer() }, 'open'),
        h(KvmMsdDrawer, {
          open: c.msdDrawerOpen,
          isSurfaceVisible: true,
          inputActive: true,
          mobileDevice: false,
          displayName: 'AIKVM',
          msdAllowedByDevice: true,
          surfaceOperable: true,
          msdState: c.msdState,
          msdBusy: c.msdBusy,
          msdError: c.msdError,
          msdErrorCode: c.msdErrorCode,
          msdUrlInput: c.msdUrlInput,
          setMsdUrlInput: c.setMsdUrlInput,
          msdImageNameInput: c.msdImageNameInput,
          setMsdImageNameInput: c.setMsdImageNameInput,
          setMsdError: c.setMsdError,
          localUpload: c.localUpload,
          onUploadLocalFile: (f) => { void c.startLocalMsdUpload(f); },
          onCancelLocalUpload: c.cancelLocalMsdUpload,
          onRefresh: () => { void c.refreshMsd(); },
          onClose: () => c.setMsdDrawerOpen(false),
          onRunAction: (p) => { void c.runMsdAction(p); },
        }),
      );
    }

    const harness = render(h(Harness, { serverId: 'srv_msd_1' }));
    fireEvent.click(harness.getByTestId('open-msd'));
    await waitFor(() => expect(sendMsdAction).toHaveBeenCalledTimes(1));

    const file1 = new File(['abc'], 'debian.iso', { type: 'application/octet-stream' });
    const fileInput = harness.getByTestId('kvm-msd-file-input') as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [file1] });
    fireEvent(fileInput, new Event('change', { bubbles: true }));

    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));
    expect(capturedOpts!.serverId).toBe('srv_msd_1');
    expect(capturedOpts!.destinationDirectory).toBe('/var/lib/imcodes/kvm-msd');

    capturedOpts!.onMode?.(FILE_UPLOAD_TRANSPORT_MODE.DIRECT);
    capturedOpts!.onProgress?.(64);
    await waitFor(() => {
      expect(harness.getByTestId('kvm-msd-upload-status').textContent).toContain('64%');
      expect(harness.getByTestId('kvm-msd-upload-status').textContent).toContain('kvm.msd_local_upload_mode_direct');
    });

    resolveUpload({ ok: true, attachment: {} });
    await waitFor(() => expect(sendMsdAction).toHaveBeenCalledTimes(2));
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining('kvm.msd_local_upload_done'));

    // Cancel flow clears status without error.
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [file1] });
    fireEvent(fileInput, new Event('change', { bubbles: true }));
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(2));
    const cancelSignal = capturedOpts!.signal!;
    fireEvent.click(harness.getByText('common.cancel'));
    expect(cancelSignal.aborted).toBe(true);
    await waitFor(() => expect(harness.queryByTestId('kvm-msd-upload-status')).toBeNull());
    expect(harness.queryByRole('alert')).toBeNull();

    // Error flow shows localized failure message.
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [file1] });
    fireEvent(fileInput, new Event('change', { bubbles: true }));
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(3));
    rejectUpload(new Error('network boom'));
    await waitFor(() => expect(harness.getByRole('alert').textContent).toBe('kvm.msd_local_upload_failed'));

    // Switching serverId aborts in-flight upload.
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [file1] });
    fireEvent(fileInput, new Event('change', { bubbles: true }));
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(4));
    const switchSignal = capturedOpts!.signal!;
    harness.rerender(h(Harness, { serverId: 'srv_msd_2' }));
    expect(switchSignal.aborted).toBe(true);
    cleanup();
  });

  it('mounts RemoteDesktopMacSpaceSwitcher in mobile stage overlay only for macOS presented controllable sessions and dispatches Ctrl+Left/Right chords', async () => {
    const prevUa = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    });
    const baseSnapshot: KvmSnapshot = {
      connectionState: 'connected',
      streamState: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.HID],
      hasLiveCapabilities: true,
      backend: KVM_BACKEND.KVMD,
      requestedCodec: KVM_VIDEO_CODEC.AUTO,
      activeCodec: KVM_VIDEO_CODEC.H264,
      encoder: KVM_ENCODER_BACKEND.FFMPEG_V4L2M2M,
      performanceTier: KVM_PERFORMANCE_TIER.CONSTRAINED,
      width: 1280,
      height: 720,
      fps: 30,
      measuredFps: 30,
      bitrateBps: 500_000,
      bytesSent: 0,
      bytesReceived: 1024,
      totalBytes: 1024,
      droppedFrames: 0,
      rttMs: 12,
      connectedAt: Date.now() - 1000,
      firstFramePresented: true,
      codecFallbackReason: null,
      error: null,
      message: null,
      reconnectAttempt: 0,
      reconnectCount: 0,
      targetOs: 'macos',
    };

    let currentSnap: KvmSnapshot = { ...baseSnapshot };
    let onSnapshotCb: ((snap: KvmSnapshot) => void) | undefined;
    const tapChords = vi.fn().mockReturnValue(true);
    const sendKey = vi.fn();
    const sendMouseMoveAbs = vi.fn();
    const mockClient = {
      current: () => currentSnap,
      start: vi.fn(),
      dispose: vi.fn(),
      attachCanvas: vi.fn(),
      reconnect: vi.fn(),
      setRequestedCodec: vi.fn(),
      sendMouseMoveAbs,
      sendMouseButton: vi.fn(),
      sendMouseWheel: vi.fn(),
      sendKey,
      sendKeyCombo: vi.fn(),
      tapChords,
      sendTypeText: vi.fn().mockReturnValue(true),
      sendReleaseAll: vi.fn(),
      sendMsdAction: vi.fn(),
      sendAtxAction: vi.fn(),
    } as unknown as KvmRemoteDesktopClient;

    const pushSnap = (patch: Partial<KvmSnapshot>) => {
      currentSnap = { ...baseSnapshot, ...patch };
      act(() => {
        onSnapshotCb?.(currentSnap);
      });
    };

    localStorage.clear();
    const rendered = render(
      h(KvmRemoteDesktopView, {
        machine: { ...makeKvmMachine(), serverId: 'srv_kvm_space_switcher' },
        standalone: true,
        clientFactory: (deps) => {
          onSnapshotCb = deps.onSnapshot;
          deps.onSnapshot?.(currentSnap);
          return mockClient;
        },
      }),
    );

    try {
      await waitFor(() => expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeTruthy());
      const switcher = rendered.getByTestId('remote-desktop-macos-space-switcher');
      expect(switcher.getAttribute('data-placement')).toBe('overlay');
      expect(switcher.classList.contains('is-toolbar')).toBe(false);
      expect(switcher.classList.contains('is-elevated')).toBe(false);
      expect(switcher.closest('.remote-desktop-stage')).toBeTruthy();
      expect(switcher.closest('.remote-desktop-toolbar')).toBeNull();

      const prevBtn = switcher.querySelector('[data-space-direction="prev"]') as HTMLButtonElement;
      const nextBtn = switcher.querySelector('[data-space-direction="next"]') as HTMLButtonElement;
      const lostCaptureName = 'onlostpointercapture' in prevBtn ? 'lostpointercapture' : 'LostPointerCapture';
      tapChords.mockClear();
      sendKey.mockClear();
      (mockClient.sendMouseButton as ReturnType<typeof vi.fn>).mockClear();
      (mockClient.sendReleaseAll as ReturnType<typeof vi.fn>).mockClear();
      fireEvent.pointerDown(prevBtn);
      prevBtn.dispatchEvent(new Event(lostCaptureName, { bubbles: true }));
      switcher.dispatchEvent(new Event(lostCaptureName, { bubbles: true }));
      fireEvent.click(switcher);
      expect(tapChords).not.toHaveBeenCalled();
      fireEvent.click(prevBtn);
      expect(tapChords).toHaveBeenCalledTimes(1);
      expect(tapChords).toHaveBeenLastCalledWith([[
        { code: 'ControlLeft', key: 'Control' },
        { code: 'ArrowLeft', key: 'ArrowLeft' },
      ]]);
      fireEvent.click(nextBtn);
      expect(tapChords).toHaveBeenLastCalledWith([[
        { code: 'ControlLeft', key: 'Control' },
        { code: 'ArrowRight', key: 'ArrowRight' },
      ]]);
      expect(sendKey).not.toHaveBeenCalled();
      expect(mockClient.sendMouseButton).not.toHaveBeenCalled();
      expect(mockClient.sendReleaseAll).not.toHaveBeenCalled();

      // Virtual mouse mode elevates the switcher above RemoteDesktopVirtualMouseBar
      fireEvent.click(rendered.getByRole('button', { name: 'remote_desktop.mouse_mode' }));
      expect(rendered.getByTestId('remote-desktop-macos-space-switcher').classList.contains('is-elevated')).toBe(true);

      // Opening mobile keyboard hides the switcher
      fireEvent.click(rendered.getByRole('button', { name: 'remote_desktop.mobile_keyboard' }));
      expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeNull();
      fireEvent.click(rendered.getByRole('button', { name: 'remote_desktop.close_mobile_keyboard' }));
      await waitFor(() => expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeTruthy());

      // Hidden for windows / linux / unpresented / view-only / disconnected (input disabled)
      pushSnap({ targetOs: 'windows' });
      expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeNull();

      pushSnap({ targetOs: 'linux' });
      expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeNull();

      pushSnap({ targetOs: 'macos', firstFramePresented: false });
      expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeNull();

      pushSnap({ targetOs: 'macos', firstFramePresented: true, connectionState: 'reconnecting' });
      expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeNull();

      pushSnap({ targetOs: 'macos', firstFramePresented: true, connectionState: 'connected' });
      await waitFor(() => expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeTruthy());
      fireEvent.click(rendered.getByRole('button', { name: 'remote_desktop.view_mode' }));
      expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeNull();

      // Back to control mode on presented connected macOS restores it
      fireEvent.click(rendered.getByRole('button', { name: 'remote_desktop.control_mode' }));
      await waitFor(() => expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeTruthy());
    } finally {
      rendered.unmount();
      if (prevUa) Object.defineProperty(navigator, 'userAgent', prevUa);
      else delete (navigator as unknown as Record<string, unknown>).userAgent;
    }
  });

  it('mounts RemoteDesktopMacSpaceSwitcher in desktop primary toolbar after target OS switch and never in stage or secondary', async () => {
    const prevUa = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
    });
    const baseSnapshot: KvmSnapshot = {
      connectionState: 'connected',
      streamState: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.HID],
      hasLiveCapabilities: true,
      backend: KVM_BACKEND.KVMD,
      requestedCodec: KVM_VIDEO_CODEC.AUTO,
      activeCodec: KVM_VIDEO_CODEC.H264,
      encoder: KVM_ENCODER_BACKEND.FFMPEG_V4L2M2M,
      performanceTier: KVM_PERFORMANCE_TIER.CONSTRAINED,
      width: 1280,
      height: 720,
      fps: 30,
      measuredFps: 30,
      bitrateBps: 500_000,
      bytesSent: 0,
      bytesReceived: 1024,
      totalBytes: 1024,
      droppedFrames: 0,
      rttMs: 12,
      connectedAt: Date.now() - 1000,
      firstFramePresented: true,
      codecFallbackReason: null,
      error: null,
      message: null,
      reconnectAttempt: 0,
      reconnectCount: 0,
      targetOs: 'macos',
    };

    let currentSnap: KvmSnapshot = { ...baseSnapshot };
    let onSnapshotCb: ((snap: KvmSnapshot) => void) | undefined;
    const tapChords = vi.fn().mockReturnValue(true);
    const mockClient = {
      current: () => currentSnap,
      start: vi.fn(),
      dispose: vi.fn(),
      attachCanvas: vi.fn(),
      reconnect: vi.fn(),
      setRequestedCodec: vi.fn(),
      sendMouseMoveAbs: vi.fn(),
      sendMouseButton: vi.fn(),
      sendMouseWheel: vi.fn(),
      sendKey: vi.fn(),
      sendKeyCombo: vi.fn(),
      tapChords,
      sendTypeText: vi.fn().mockReturnValue(true),
      sendReleaseAll: vi.fn(),
      sendMsdAction: vi.fn(),
      sendAtxAction: vi.fn(),
    } as unknown as KvmRemoteDesktopClient;

    const pushSnap = (patch: Partial<KvmSnapshot>) => {
      currentSnap = { ...baseSnapshot, ...patch };
      act(() => {
        onSnapshotCb?.(currentSnap);
      });
    };

    localStorage.clear();
    const rendered = render(
      h(KvmRemoteDesktopView, {
        machine: { ...makeKvmMachine(), serverId: 'srv_kvm_space_switcher_desktop' },
        standalone: true,
        clientFactory: (deps) => {
          onSnapshotCb = deps.onSnapshot;
          deps.onSnapshot?.(currentSnap);
          return mockClient;
        },
      }),
    );

    try {
      await waitFor(() => expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeTruthy());
      const switchers = rendered.getAllByTestId('remote-desktop-macos-space-switcher');
      expect(switchers).toHaveLength(1);
      const switcher = switchers[0]!;
      expect(switcher.getAttribute('data-placement')).toBe('toolbar');
      expect(switcher.classList.contains('is-toolbar')).toBe(true);
      expect(switcher.classList.contains('is-elevated')).toBe(false);
      expect(switcher.closest('.remote-desktop-toolbar-primary')).toBeTruthy();
      expect(switcher.closest('.remote-desktop-toolbar-secondary')).toBeNull();
      expect(switcher.closest('.remote-desktop-stage')).toBeNull();
      const targetOsSwitch = rendered.getByTestId('kvm-target-os-selector');
      expect(targetOsSwitch.nextElementSibling).toBe(switcher);

      const prevBtn = switcher.querySelector('[data-space-direction="prev"]') as HTMLButtonElement;
      const nextBtn = switcher.querySelector('[data-space-direction="next"]') as HTMLButtonElement;
      tapChords.mockClear();
      fireEvent.click(prevBtn);
      expect(tapChords).toHaveBeenLastCalledWith([[
        { code: 'ControlLeft', key: 'Control' },
        { code: 'ArrowLeft', key: 'ArrowLeft' },
      ]]);
      fireEvent.click(nextBtn);
      expect(tapChords).toHaveBeenLastCalledWith([[
        { code: 'ControlLeft', key: 'Control' },
        { code: 'ArrowRight', key: 'ArrowRight' },
      ]]);

      // Hidden for windows / linux / unpresented / reconnecting / view-only
      pushSnap({ targetOs: 'windows' });
      expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeNull();

      pushSnap({ targetOs: 'linux' });
      expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeNull();

      pushSnap({ targetOs: 'macos', firstFramePresented: false });
      expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeNull();

      pushSnap({ targetOs: 'macos', firstFramePresented: true, connectionState: 'reconnecting' });
      expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeNull();

      pushSnap({ targetOs: 'macos', firstFramePresented: true, connectionState: 'connected' });
      await waitFor(() => expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeTruthy());
      fireEvent.click(rendered.getByRole('button', { name: 'remote_desktop.view_mode' }));
      expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeNull();

      fireEvent.click(rendered.getByRole('button', { name: 'remote_desktop.control_mode' }));
      await waitFor(() => expect(rendered.queryByTestId('remote-desktop-macos-space-switcher')).toBeTruthy());
    } finally {
      rendered.unmount();
      if (prevUa) Object.defineProperty(navigator, 'userAgent', prevUa);
      else delete (navigator as unknown as Record<string, unknown>).userAgent;
    }
  });

  it('drops corrupted base64 H.264 frame without throwing an unhandled rejection (RD-P2-5)', async () => {
    const prevDecoder = (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
    const prevChunk = (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk;
    try {
      (globalThis as { VideoDecoder?: unknown }).VideoDecoder = class {
        static isConfigSupported = vi.fn(async () => ({ supported: true }));
        state = 'configured';
        configure() {}
        decode() {}
        flush() { return Promise.resolve(); }
        reset() {}
        close() {}
      };
      (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = class {};

      const sockets: FakeWebSocket[] = [];
      let latestSnap: KvmSnapshot | null = null;
      const client = new KvmRemoteDesktopClient({
        serverId: 'srv_kvm_bad_b64',
        initialCapabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_H264],
        initialCodec: KVM_VIDEO_CODEC.H264,
        fetchTicket: async () => 't-bad-b64',
        onSnapshot: (snap) => { latestSnap = snap; },
        createSocket: (url) => {
          const s = new FakeWebSocket(url);
          sockets.push(s);
          return s as unknown as WebSocket;
        },
      });
      client.start();
      await waitFor(() => expect(sockets.length).toBe(1));
      sockets[0]!.triggerOpen();
      // Invoke handleH264Frame directly with invalid base64 so we test the
      // RD-P2-5 try/catch guard inside handleH264Frame (wire validator is a separate layer).
      await (client as unknown as {
        handleH264Frame(msg: Record<string, unknown>): Promise<void>;
      }).handleH264Frame({
        type: KVM_MSG.FRAME,
        mimeType: KVM_FRAME_MIME_TYPE.H264,
        codec: KVM_VIDEO_CODEC.H264,
        seq: 1,
        width: 640,
        height: 360,
        keyframe: true,
        timestampMs: 100,
        data: '!!!not-valid-base64!!!',
      });
      await waitFor(() => expect(latestSnap?.droppedFrames).toBeGreaterThanOrEqual(1));
      client.dispose();
    } finally {
      (globalThis as { VideoDecoder?: unknown }).VideoDecoder = prevDecoder;
      (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = prevChunk;
    }
  });

  it('recreates client on accountUserId change, reloads zoom without overwriting new host, and clears touch-ring timer on unmount (RD-P2-2/3/4)', async () => {
    const created: Array<{ serverId: string; accountUserId?: string | null; dispose: ReturnType<typeof vi.fn>; sendMouseButton: ReturnType<typeof vi.fn>; sendReleaseAll: ReturnType<typeof vi.fn> }> = [];
    const makeFactory = (deps: { serverId: string; accountUserId?: string | null; onSnapshot?: (snap: KvmSnapshot) => void }) => {
      const rec = {
        serverId: deps.serverId,
        accountUserId: deps.accountUserId,
        dispose: vi.fn(),
        sendMouseButton: vi.fn(),
        sendReleaseAll: vi.fn(),
      };
      created.push(rec);
      return {
        attachCanvas: vi.fn(),
        start: () => {
          deps.onSnapshot?.({
            connectionState: 'connected',
            streamState: KVM_STREAM_STATE.STREAMING,
            capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.HID, KVM_CAPABILITY.VIDEO_MJPEG],
            hasLiveCapabilities: true,
            requestedCodec: KVM_VIDEO_CODEC.MJPEG,
            targetOs: 'windows',
            width: 1280,
            height: 720,
            fps: 30,
            measuredFps: 30,
            bitrateBps: 0,
            bytesSent: 0,
            bytesReceived: 0,
            totalBytes: 0,
            droppedFrames: 0,
            rttMs: null,
            connectedAt: Date.now(),
            firstFramePresented: true,
            codecFallbackReason: null,
            error: null,
            message: null,
            reconnectAttempt: 0,
            reconnectCount: 0,
          });
        },
        dispose: rec.dispose,
        sendKey: vi.fn(),
        sendText: vi.fn(),
        sendMouseMoveAbs: vi.fn(),
        sendMouseButton: rec.sendMouseButton,
        sendMouseWheel: vi.fn(),
        sendReleaseAll: rec.sendReleaseAll,
        setCodec: vi.fn(),
        requestReconnect: vi.fn(),
        sendMsdAction: vi.fn(async () => ({ type: KVM_MSG.MSD, ok: true })),
        sendAtxAction: vi.fn(async () => ({ type: KVM_MSG.ATX, ok: true })),
        connectionGeneration: () => 1,
      } as unknown as KvmRemoteDesktopClient;
    };

    const machineA = {
      serverId: 'kvm-host-a',
      refName: 'kvm-a',
      displayName: 'KVM A',
      os: 'linux',
      online: true,
      execEnabled: true,
      accessRole: 'owner' as const,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.HID, KVM_CAPABILITY.VIDEO_MJPEG],
      accountUserId: 'usr-a',
    };
    const rendered = render(
      <KvmRemoteDesktopView
        machine={machineA}
        onClose={vi.fn()}
        clientFactory={makeFactory}
      />,
    );
    expect(created).toHaveLength(1);
    expect(created[0]!.accountUserId).toBe('usr-a');

    // Changing accountUserId on same serverId must recreate the client with the new account scope.
    rendered.rerender(
      <KvmRemoteDesktopView
        machine={{ ...machineA, accountUserId: 'usr-b' }}
        onClose={vi.fn()}
        clientFactory={makeFactory}
      />,
    );
    expect(created[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(2);
    expect(created[1]!.accountUserId).toBe('usr-b');

    // Switching serverId with distinct saved zoom must NOT overwrite host-b's saved zoom with host-a's zoom.
    localStorage.setItem('imcodes.web.remote-desktop.zoom.v1.kvm-host-b', JSON.stringify({ version: 1, viewScale: 'actual', scale: 1.5 }));
    rendered.rerender(
      <KvmRemoteDesktopView
        machine={{ ...machineA, serverId: 'kvm-host-b', accountUserId: 'usr-b' }}
        onClose={vi.fn()}
        clientFactory={makeFactory}
      />,
    );
    await waitFor(() => expect(created).toHaveLength(3));
    const savedB = JSON.parse(localStorage.getItem('imcodes.web.remote-desktop.zoom.v1.kvm-host-b') || '{}');
    expect(savedB.scale).toBe(1.5);
    expect(savedB.viewScale).toBe('actual');

    rendered.unmount();
  });

  it('marks multi-chunk sendTypeText (>4096 bytes) with allowClipboard: false and preserves CRLF across splitUtf8Chunks', async () => {
    const { KvmRemoteDesktopClient, splitUtf8Chunks } = await import('../src/kvm-remote-desktop-client.js');
    // CRLF right at maxBytes boundary must stay together in the next chunk.
    const crlfBoundary = splitUtf8Chunks('abc\r\ndef', 4);
    expect(crlfBoundary).toEqual(['abc', '\r\nde', 'f']);

    const sent: Array<Record<string, unknown>> = [];
    const fakeWs = {
      readyState: WebSocket.OPEN,
      binaryType: 'arraybuffer',
      send: (raw: string) => { sent.push(JSON.parse(raw) as Record<string, unknown>); },
      close: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as WebSocket;

    const client = new KvmRemoteDesktopClient({
      serverId: 'srv-kvm-long-paste',
      fetchTicket: async () => 'tkt',
      createSocket: () => fakeWs,
      onSnapshot: () => {},
    });
    (client as unknown as { socket: WebSocket }).socket = fakeWs;

    // Single chunk explicitly sends allowClipboard: true to keep the fast Ctrl+V path.
    expect(client.sendTypeText('你好', KVM_TARGET_OS.WINDOWS)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.TYPE_TEXT,
      text: '你好',
      targetOs: KVM_TARGET_OS.WINDOWS,
      allowClipboard: true,
    });

    // Multi-chunk (>4096 bytes) sets allowClipboard: false on every chunk.
    sent.length = 0;
    const longText = `${'中'.repeat(1500)}\r\n${'a'.repeat(500)}`; // > 4900 UTF-8 bytes
    expect(client.sendTypeText(longText, KVM_TARGET_OS.WINDOWS)).toBe(true);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    for (const msg of sent) {
      expect(msg.allowClipboard).toBe(false);
      expect(msg.targetOs).toBe(KVM_TARGET_OS.WINDOWS);
    }
    expect(sent.map((m) => m.text).join('')).toBe(longText);
    client.dispose();
  });
});
