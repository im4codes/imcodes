// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { h } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import {
  KVM_ATX_ACTION,
  KVM_BACKEND,
  KVM_CAPABILITY,
  KVM_ENCODER_BACKEND,
  KVM_ERROR,
  KVM_FRAME_MIME_TYPE,
  KVM_HID_EVENT,
  KVM_INPUT_STATE,
  KVM_MSD_ACTION,
  KVM_MSG,
  KVM_PERFORMANCE_TIER,
  KVM_STREAM_STATE,
  KVM_VIDEO_CODEC,
} from '@shared/kvm.js';
import {
  KvmRemoteDesktopClient,
  isWebCodecsH264Supported,
  parseH264AvcCodecString,
  splitUtf8Chunks,
  type KvmClientDeps,
  type KvmSnapshot,
} from '../src/kvm-remote-desktop-client.js';
import { KvmRemoteDesktopView } from '../src/components/KvmRemoteDesktopView.js';
import { RemoteDesktopPanel } from '../src/components/RemoteDesktopPanel.js';
import type { ControlledMachineRecord } from '../src/controlled-node-remote-desktop.js';
import type { RemoteDesktopConnectionManager } from '../src/remote-desktop-connection-manager.js';

const i18nMock = vi.hoisted(() => ({
  t: (key: string, opts?: Record<string, unknown>) => {
    if (!opts) return key;
    if ('defaultValue' in opts && opts.defaultValue !== undefined) {
      return `${key}:${String(opts.defaultValue)}`;
    }
    return `${key}(${JSON.stringify(opts)})`;
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: i18nMock.t }),
}));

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
    expect(initialStart?.codec).toBe(KVM_VIDEO_CODEC.AUTO);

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
      backend: KVM_BACKEND.KVMD,
      requestedCodec: KVM_VIDEO_CODEC.AUTO,
      activeCodec: KVM_VIDEO_CODEC.H264,
      encoder: KVM_ENCODER_BACKEND.FFMPEG_V4L2M2M,
      performanceTier: KVM_PERFORMANCE_TIER.CONSTRAINED,
      width: 1280,
      height: 720,
      fps: 15,
      measuredFps: 15,
      firstFramePresented: true,
      codecFallbackReason: null,
      error: null,
      message: null,
      reconnectAttempt: 0,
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
  });

  it('has complete 7-locale key coverage for every kvm.* key used in KvmRemoteDesktopView', () => {
    const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const locales = ['en', 'es', 'ja', 'ko', 'ru', 'zh-CN', 'zh-TW'] as const;
    const src = readFileSync(resolve(webRoot, 'src/components/KvmRemoteDesktopView.tsx'), 'utf8');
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
});
