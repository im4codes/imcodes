import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  KVM_ATX_ACTION,
  KVM_BACKEND,
  KVM_BACKENDS,
  KVM_CAPABILITIES,
  KVM_CAPABILITY,
  KVM_DIAG_HINT,
  KVM_DIAG_LIMITS,
  KVM_DIAG_STATUS,
  KVM_ENCODER_BACKEND,
  KVM_ENCODER_BACKENDS,
  KVM_ERROR,
  KVM_FRAME_MIME_TYPE,
  KVM_FRAME_MIME_TYPES,
  KVM_HID_EVENT,
  KVM_INBOUND_MESSAGE_TYPES,
  KVM_INPUT_STATE,
  KVM_LIMITS,
  KVM_MOUSE_BUTTON,
  KVM_MSD_ACTION,
  KVM_MSD_ALLOWED_URL_SCHEMES,
  KVM_MSD_DRIVE_MODE,
  KVM_MSG,
  KVM_OCU_TOOL,
  KVM_OCU_TOOLS,
  KVM_OUTBOUND_MESSAGE_TYPES,
  KVM_PERFORMANCE_TIER,
  KVM_PERFORMANCE_TIERS,
  KVM_STREAM_STATE,
  KVM_TARGET_OS,
  KVM_VIDEO_CODEC,
  KVM_VIDEO_CODECS,
  isKvmBackend,
  isKvmCapability,
  isKvmEncoderBackend,
  isKvmFrameMimeType,
  isKvmPerformanceTier,
  isKvmVideoCodec,
  isValidKvmMsdImageName,
  isValidKvmMsdImageUrl,
  normalizeHidCoordinateToAbs,
  validateKvmDiagnostics,
  validateKvmInboundMessage,
  validateKvmOutboundMessage,
} from '../../shared/kvm.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

describe('shared/kvm protocol contract', () => {
  it('exposes vendor-neutral AIKVM capability, backend, message, HID, MSD, ATX, and error constants', () => {
    expect(KVM_CAPABILITIES).toEqual([
      'kvm.aikvm.v1',
      'kvm.video.mjpeg.v1',
      'kvm.video.h264.v1',
      'kvm.hid.v1',
      'kvm.msd.v1',
      'kvm.atx.v1',
    ]);
    expect(KVM_CAPABILITY.AIKVM).toBe('kvm.aikvm.v1');
    expect(KVM_BACKENDS).toEqual([
      'auto',
      'kvmd',
      'onekvm',
      'pikvm',
      'blikvm',
      'jetkvm',
      'nanokvm',
      'v4l2_hid',
      'custom',
    ]);
    expect(Object.values(KVM_MSG)).toEqual([
      'kvm.start',
      'kvm.stop',
      'kvm.state',
      'kvm.frame',
      'kvm.hid',
      'kvm.msd',
      'kvm.atx',
    ]);
    expect(KVM_ERROR.MSD_UNAVAILABLE_NON_OTG).toBe('msd_unavailable_non_otg');
    expect(KVM_ERROR.DRIVER_NOT_IMPLEMENTED).toBe('driver_not_implemented');
    expect(KVM_MSD_DRIVE_MODE.CDROM).toBe('cdrom');
    expect(KVM_MSD_DRIVE_MODE.FLASH).toBe('flash');
    expect(Object.values(KVM_ATX_ACTION)).toEqual(['status', 'power', 'power_long', 'reset']);
    expect(KVM_INBOUND_MESSAGE_TYPES.has(KVM_MSG.START)).toBe(true);
    expect(KVM_OUTBOUND_MESSAGE_TYPES.has(KVM_MSG.FRAME)).toBe(true);
    expect(isKvmCapability(KVM_CAPABILITY.AIKVM)).toBe(true);
    expect(isKvmCapability('kvm.onekvm.v1')).toBe(false);
    expect(isKvmBackend(KVM_BACKEND.KVMD)).toBe(true);
    expect(isKvmBackend('unknown_vendor')).toBe(false);
    expect(KVM_OCU_TOOLS).toContain(KVM_OCU_TOOL.SCREENSHOT);
    expect(KVM_OCU_TOOLS).toContain(KVM_OCU_TOOL.KVM_MSD);
    expect(KVM_OCU_TOOLS).toContain(KVM_OCU_TOOL.KVM_ATX);
  });

  it('normalizes [0..1] screen coordinates into USB HID [-32768..32767]', () => {
    expect(normalizeHidCoordinateToAbs(0)).toBe(-32768);
    expect(normalizeHidCoordinateToAbs(1)).toBe(32767);
    expect(normalizeHidCoordinateToAbs(0.5)).toBe(0);
    expect(normalizeHidCoordinateToAbs(-0.5)).toBe(-32768);
    expect(normalizeHidCoordinateToAbs(2.5)).toBe(32767);
    expect(normalizeHidCoordinateToAbs(Number.NaN)).toBe(0);
  });

  it('validates MSD image names and URLs strictly against traversal and unsafe schemes', () => {
    expect(isValidKvmMsdImageName('ubuntu-24.04.iso')).toBe(true);
    expect(isValidKvmMsdImageName('../secret.iso')).toBe(false);
    expect(isValidKvmMsdImageName('dir/file.iso')).toBe(false);
    expect(isValidKvmMsdImageName('dir\\file.iso')).toBe(false);
    expect(isValidKvmMsdImageName('bad\r\n.iso')).toBe(false);

    for (const scheme of KVM_MSD_ALLOWED_URL_SCHEMES) {
      expect(isValidKvmMsdImageUrl(`${scheme}://files.example.com/os.iso`), scheme).toBe(true);
    }
    expect(isValidKvmMsdImageUrl('file:///etc/passwd')).toBe(false);
    expect(isValidKvmMsdImageUrl('javascript:alert(1)')).toBe(false);
    expect(isValidKvmMsdImageUrl('http://files.example.com/os.iso\n--flag')).toBe(false);
    expect(isValidKvmMsdImageUrl('https://')).toBe(false);
  });

  it('validates inbound kvm.start/stop/hid/msd/atx messages and rejects boundary violations', () => {
    expect(KVM_LIMITS.MAX_FPS).toBe(240);
    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      viewerId: 'viewer-1',
      fps: KVM_LIMITS.ACTIVE_DEFAULT_FPS,
      idleFps: KVM_LIMITS.IDLE_MIN_FPS,
    })).toMatchObject({ ok: true });

    for (const fps of [60, 120, 240]) {
      expect(validateKvmInboundMessage({
        type: KVM_MSG.START,
        viewerId: 'viewer-1',
        fps,
      })).toMatchObject({ ok: true });
    }

    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      viewerId: 'viewer-1',
      fps: KVM_LIMITS.MAX_FPS + 1,
    })).toMatchObject({ ok: false, error: 'invalid_fps' });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      viewerId: 'viewer-1',
      idleFps: KVM_LIMITS.IDLE_MAX_FPS + 1,
    })).toMatchObject({ ok: false, error: 'invalid_idleFps' });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.MOUSE_MOVE_ABS,
      x: 0.25,
      y: 0.75,
    })).toMatchObject({ ok: true });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.MOUSE_MOVE_ABS,
      x: 1.5,
      y: 0.5,
    })).toMatchObject({ ok: false, error: 'coordinates_out_of_range' });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.MOUSE_BUTTON,
      button: KVM_MOUSE_BUTTON.LEFT,
      state: KVM_INPUT_STATE.CLICK,
    })).toMatchObject({ ok: true });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.KEY_COMBO,
      keys: ['ControlLeft', 'AltLeft', 'Delete'],
    })).toMatchObject({ ok: true });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.TYPE_TEXT,
      text: '你好',
      targetOs: KVM_TARGET_OS.WINDOWS,
      allowClipboard: false,
    })).toMatchObject({ ok: true, value: { event: KVM_HID_EVENT.TYPE_TEXT, text: '你好', targetOs: KVM_TARGET_OS.WINDOWS, allowClipboard: false } });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.TYPE_TEXT,
      text: '你好',
      allowClipboard: 'no',
    })).toMatchObject({ ok: false, error: 'invalid_allowClipboard' });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.MSD,
      action: KVM_MSD_ACTION.UPLOAD_URL,
      url: 'https://mirror.example.com/debian.iso',
      image: 'debian.iso',
      mode: KVM_MSD_DRIVE_MODE.CDROM,
    })).toMatchObject({ ok: true });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.MSD,
      action: KVM_MSD_ACTION.UPLOAD_URL,
      url: 'file:///etc/shadow',
    })).toMatchObject({ ok: false, error: 'invalid_msd_url' });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.ATX,
      action: KVM_ATX_ACTION.POWER_LONG,
    })).toMatchObject({ ok: true });
  });

  it('validates outbound kvm.state (including backend), kvm.frame, and error responses', () => {
    expect(validateKvmOutboundMessage({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.HID],
      backend: KVM_BACKEND.KVMD,
      viewerCount: 1,
      width: 1280,
      height: 720,
      fps: 15,
    })).toMatchObject({ ok: true, value: { backend: KVM_BACKEND.KVMD } });

    expect(validateKvmOutboundMessage({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM],
      backend: 'invalid_backend',
    })).toMatchObject({ ok: false, error: 'invalid_backend' });

    expect(validateKvmOutboundMessage({
      type: KVM_MSG.FRAME,
      mimeType: 'image/jpeg',
      data: Buffer.from('jpeg-bytes').toString('base64'),
      seq: 1,
      timestampMs: 1_700_000_000_000,
      width: 1280,
      height: 720,
    })).toMatchObject({ ok: true });

    expect(validateKvmOutboundMessage({
      type: KVM_MSG.FRAME,
      mimeType: 'image/jpeg',
      data: 'A'.repeat(KVM_LIMITS.MAX_FRAME_BASE64_CHARS + 4),
      seq: 1,
      timestampMs: 1_700_000_000_000,
    })).toMatchObject({ ok: false, error: 'invalid_frame_data' });

    expect(validateKvmOutboundMessage({
      type: KVM_MSG.MSD,
      action: KVM_MSD_ACTION.MOUNT,
      ok: false,
      error: KVM_ERROR.MSD_UNAVAILABLE_NON_OTG,
    })).toMatchObject({ ok: true });

    // Rust Edge acks omit inbound url/image/text and omit requestId when None
    for (const ack of [
      { type: KVM_MSG.MSD, action: KVM_MSD_ACTION.BIND, ok: true, result: { written: true }, requestId: 'm1' },
      { type: KVM_MSG.MSD, action: KVM_MSD_ACTION.UPLOAD_URL, ok: true, result: { written: true } },
      { type: KVM_MSG.MSD, action: KVM_MSD_ACTION.REMOVE, ok: true, result: { removed: true }, requestId: 'm2' },
      { type: KVM_MSG.HID, event: KVM_HID_EVENT.KEY, ok: true, requestId: 'h1' },
      { type: KVM_MSG.HID, event: KVM_HID_EVENT.TYPE_TEXT, ok: true },
      { type: KVM_MSG.HID, event: KVM_HID_EVENT.KEY, ok: false, error: KVM_ERROR.HID_UNAVAILABLE, message: 'HID unavailable' },
      { type: KVM_MSG.ATX, action: KVM_ATX_ACTION.POWER, ok: true, result: { clicked: true } },
      { type: KVM_MSG.ATX, action: KVM_ATX_ACTION.RESET, ok: false, error: KVM_ERROR.ATX_UNAVAILABLE, message: 'ATX disabled' },
      { type: KVM_MSG.STATE, state: 'unavailable', capabilities: [], backend: KVM_BACKEND.JETKVM, error: KVM_ERROR.DRIVER_NOT_IMPLEMENTED, message: 'not implemented' },
    ]) {
      expect(validateKvmOutboundMessage(ack), JSON.stringify(ack)).toMatchObject({ ok: true });
    }

    // Reject null requestId and boundary violations on frame / state
    expect(validateKvmOutboundMessage({
      type: KVM_MSG.ATX,
      action: KVM_ATX_ACTION.POWER,
      ok: true,
      requestId: null,
    })).toMatchObject({ ok: false, error: 'invalid_requestId' });

    // Exact 4 MiB padded base64 (5,592,408 chars ending with == -> 4,194,304 bytes) passes
    const exactMaxB64 = `${'A'.repeat(KVM_LIMITS.MAX_FRAME_BASE64_CHARS - 2)}==`;
    expect(validateKvmOutboundMessage({
      type: KVM_MSG.FRAME,
      mimeType: 'image/jpeg',
      data: exactMaxB64,
      seq: 1,
      timestampMs: 1_700_000_000_000,
      width: KVM_LIMITS.MAX_IMAGE_DIMENSION,
      height: KVM_LIMITS.MAX_IMAGE_DIMENSION,
      viewerId: 'viewer-1',
    })).toMatchObject({ ok: true });

    // 5,592,408 unpadded base64 chars decode to 4,194,306 bytes (> 4 MiB) -> rejected
    expect(validateKvmOutboundMessage({
      type: KVM_MSG.FRAME,
      mimeType: 'image/jpeg',
      data: 'A'.repeat(KVM_LIMITS.MAX_FRAME_BASE64_CHARS),
      seq: 1,
      timestampMs: 1_700_000_000_000,
    })).toMatchObject({ ok: false, error: 'invalid_frame_data' });

    expect(validateKvmOutboundMessage({
      type: KVM_MSG.FRAME,
      mimeType: 'image/jpeg',
      data: Buffer.from('jpeg-bytes').toString('base64'),
      seq: 1,
      timestampMs: 1_700_000_000_000,
      width: KVM_LIMITS.MAX_IMAGE_DIMENSION + 1,
      height: 720,
    })).toMatchObject({ ok: false, error: 'invalid_dimensions' });

    expect(validateKvmOutboundMessage({
      type: KVM_MSG.FRAME,
      mimeType: 'image/jpeg',
      data: Buffer.from('jpeg-bytes').toString('base64'),
      seq: 1,
      timestampMs: 1_700_000_000_000,
      viewerId: '',
    })).toMatchObject({ ok: false, error: 'invalid_viewerId' });

    expect(validateKvmOutboundMessage({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM],
      fps: KVM_LIMITS.MAX_FPS + 1,
    })).toMatchObject({ ok: false, error: 'invalid_fps' });
  });

  it('works in browser environments without Node Buffer global', () => {
    const savedBuffer = globalThis.Buffer;
    const sampleB64 = savedBuffer.from('jpeg-bytes').toString('base64');
    // Simulate pure browser runtime where globalThis.Buffer is absent
    // @ts-expect-error intentionally testing absent Node Buffer global
    delete globalThis.Buffer;
    try {
      expect(validateKvmInboundMessage({
        type: KVM_MSG.HID,
        event: KVM_HID_EVENT.TYPE_TEXT,
        text: '你好世界 AIKVM',
      })).toMatchObject({ ok: true });
      expect(validateKvmInboundMessage({
        type: KVM_MSG.HID,
        event: KVM_HID_EVENT.TYPE_TEXT,
        text: '你好世界',
        targetOs: 'linux',
      })).toEqual({
        ok: true,
        value: {
          type: KVM_MSG.HID,
          event: KVM_HID_EVENT.TYPE_TEXT,
          text: '你好世界',
          targetOs: 'linux',
        },
      });
      expect(validateKvmInboundMessage({
        type: KVM_MSG.HID,
        event: KVM_HID_EVENT.TYPE_TEXT,
        text: '你好世界',
        targetOs: 'solaris',
      })).toEqual({ ok: false, error: 'invalid_targetOs' });
      expect(isValidKvmMsdImageUrl('https://mirror.example.com/系统.iso')).toBe(true);
      expect(validateKvmOutboundMessage({
        type: KVM_MSG.FRAME,
        mimeType: 'image/jpeg',
        data: sampleB64,
        seq: 1,
        timestampMs: 1_700_000_000_000,
      })).toMatchObject({ ok: true });
    } finally {
      globalThis.Buffer = savedBuffer;
    }
  });

  it('keeps Rust crates/imcodes-edge/src/kvm/mod.rs constants aligned with shared/kvm.ts', () => {
    const modPath = join(REPO_ROOT, 'crates/imcodes-edge/src/kvm/mod.rs');
    const modRs = readFileSync(modPath, 'utf8');
    const strConsts = new Map<string, string>();
    for (const m of modRs.matchAll(/pub\s+const\s+([A-Z0-9_]+)\s*:\s*&str\s*=\s*"([^"]+)"\s*;/g)) {
      strConsts.set(m[1]!, m[2]!);
    }
    const intConsts = new Map<string, number>();
    for (const m of modRs.matchAll(/pub\s+const\s+([A-Z0-9_]+)\s*:\s*(?:usize|u32|u64|i32|i64)\s*=\s*([0-9_*-]+)\s*;/g)) {
      const raw = m[2]!.replaceAll('_', '');
      if (/^-?\d+$/.test(raw)) intConsts.set(m[1]!, Number(raw));
    }

    expect(strConsts.get('KVM_CAPABILITY_AIKVM')).toBe(KVM_CAPABILITY.AIKVM);
    expect(strConsts.get('KVM_CAPABILITY_VIDEO_MJPEG')).toBe(KVM_CAPABILITY.VIDEO_MJPEG);
    expect(strConsts.get('KVM_CAPABILITY_VIDEO_H264')).toBe(KVM_CAPABILITY.VIDEO_H264);
    expect(strConsts.get('KVM_CAPABILITY_HID')).toBe(KVM_CAPABILITY.HID);
    expect(strConsts.get('KVM_CAPABILITY_MSD')).toBe(KVM_CAPABILITY.MSD);
    expect(strConsts.get('KVM_CAPABILITY_ATX')).toBe(KVM_CAPABILITY.ATX);

    expect(strConsts.get('KVM_BACKEND_AUTO')).toBe(KVM_BACKEND.AUTO);
    expect(strConsts.get('KVM_BACKEND_KVMD')).toBe(KVM_BACKEND.KVMD);
    expect(strConsts.get('KVM_BACKEND_ONEKVM')).toBe(KVM_BACKEND.ONEKVM);
    expect(strConsts.get('KVM_BACKEND_PIKVM')).toBe(KVM_BACKEND.PIKVM);
    expect(strConsts.get('KVM_BACKEND_BLIKVM')).toBe(KVM_BACKEND.BLIKVM);
    expect(strConsts.get('KVM_BACKEND_JETKVM')).toBe(KVM_BACKEND.JETKVM);
    expect(strConsts.get('KVM_BACKEND_NANOKVM')).toBe(KVM_BACKEND.NANOKVM);
    expect(strConsts.get('KVM_BACKEND_V4L2_HID')).toBe(KVM_BACKEND.V4L2_HID);
    expect(strConsts.get('KVM_BACKEND_CUSTOM')).toBe(KVM_BACKEND.CUSTOM);

    expect(strConsts.get('KVM_MSG_START')).toBe(KVM_MSG.START);
    expect(strConsts.get('KVM_MSG_STOP')).toBe(KVM_MSG.STOP);
    expect(strConsts.get('KVM_MSG_STATE')).toBe(KVM_MSG.STATE);
    expect(strConsts.get('KVM_MSG_FRAME')).toBe(KVM_MSG.FRAME);
    expect(strConsts.get('KVM_MSG_HID')).toBe(KVM_MSG.HID);
    expect(strConsts.get('KVM_MSG_MSD')).toBe(KVM_MSG.MSD);
    expect(strConsts.get('KVM_MSG_ATX')).toBe(KVM_MSG.ATX);

    expect(strConsts.get('KVM_ERROR_MSD_UNAVAILABLE_NON_OTG')).toBe(KVM_ERROR.MSD_UNAVAILABLE_NON_OTG);
    expect(strConsts.get('KVM_ERROR_DRIVER_NOT_IMPLEMENTED')).toBe(KVM_ERROR.DRIVER_NOT_IMPLEMENTED);
    expect(intConsts.get('KVM_LIMIT_HID_ABS_MIN')).toBe(KVM_LIMITS.HID_ABS_MIN);
    expect(intConsts.get('KVM_LIMIT_HID_ABS_MAX')).toBe(KVM_LIMITS.HID_ABS_MAX);
    expect(intConsts.get('KVM_LIMIT_MAX_REQUEST_ID_CHARS')).toBe(KVM_LIMITS.MAX_REQUEST_ID_CHARS);
    expect(intConsts.get('KVM_LIMIT_MAX_VIEWER_SESSION_ID_CHARS')).toBe(KVM_LIMITS.MAX_VIEWER_SESSION_ID_CHARS);
    expect(intConsts.get('KVM_LIMIT_MAX_IMAGE_DIMENSION')).toBe(KVM_LIMITS.MAX_IMAGE_DIMENSION);
    expect(intConsts.get('KVM_LIMIT_MIN_STREAM_DIMENSION')).toBe(KVM_LIMITS.MIN_STREAM_DIMENSION);
    expect(intConsts.get('KVM_LIMIT_MIN_BITRATE_KBPS')).toBe(KVM_LIMITS.MIN_BITRATE_KBPS);
    expect(intConsts.get('KVM_LIMIT_MAX_BITRATE_KBPS')).toBe(KVM_LIMITS.MAX_BITRATE_KBPS);

    expect(strConsts.get('KVM_VIDEO_CODEC_AUTO')).toBe(KVM_VIDEO_CODEC.AUTO);
    expect(strConsts.get('KVM_VIDEO_CODEC_MJPEG')).toBe(KVM_VIDEO_CODEC.MJPEG);
    expect(strConsts.get('KVM_VIDEO_CODEC_H264')).toBe(KVM_VIDEO_CODEC.H264);
    expect(strConsts.get('KVM_FRAME_MIME_JPEG')).toBe(KVM_FRAME_MIME_TYPE.JPEG);
    expect(strConsts.get('KVM_FRAME_MIME_H264')).toBe(KVM_FRAME_MIME_TYPE.H264);
    expect(strConsts.get('KVM_ENCODER_BACKEND_MJPEG_PASSTHROUGH')).toBe(KVM_ENCODER_BACKEND.MJPEG_PASSTHROUGH);
    expect(strConsts.get('KVM_ENCODER_BACKEND_NATIVE_V4L2M2M')).toBe(KVM_ENCODER_BACKEND.NATIVE_V4L2M2M);
    expect(strConsts.get('KVM_ENCODER_BACKEND_FFMPEG_V4L2M2M')).toBe(KVM_ENCODER_BACKEND.FFMPEG_V4L2M2M);
    expect(strConsts.get('KVM_ENCODER_BACKEND_FFMPEG_VAAPI')).toBe(KVM_ENCODER_BACKEND.FFMPEG_VAAPI);
    expect(strConsts.get('KVM_ENCODER_BACKEND_FFMPEG_QSV')).toBe(KVM_ENCODER_BACKEND.FFMPEG_QSV);
    expect(strConsts.get('KVM_ENCODER_BACKEND_FFMPEG_VIDEOTOOLBOX')).toBe(KVM_ENCODER_BACKEND.FFMPEG_VIDEOTOOLBOX);
    expect(strConsts.get('KVM_ENCODER_BACKEND_FFMPEG_LIBX264')).toBe(KVM_ENCODER_BACKEND.FFMPEG_LIBX264);
    expect(strConsts.get('KVM_ENCODER_BACKEND_FFMPEG_OPENH264')).toBe(KVM_ENCODER_BACKEND.FFMPEG_OPENH264);
    expect(strConsts.get('KVM_PERFORMANCE_TIER_CONSTRAINED')).toBe(KVM_PERFORMANCE_TIER.CONSTRAINED);
    expect(strConsts.get('KVM_PERFORMANCE_TIER_STANDARD')).toBe(KVM_PERFORMANCE_TIER.STANDARD);
  });

  it('validates H.264 codec, encoder backend, performance tier, and preserves legacy MJPEG defaults', () => {
    expect(KVM_VIDEO_CODECS).toEqual(['auto', 'mjpeg', 'h264']);
    expect(KVM_FRAME_MIME_TYPES).toEqual(['image/jpeg', 'video/h264']);
    expect(KVM_ENCODER_BACKENDS).toEqual([
      'mjpeg_passthrough',
      'native_v4l2m2m',
      'ffmpeg_v4l2m2m',
      'ffmpeg_vaapi',
      'ffmpeg_qsv',
      'ffmpeg_videotoolbox',
      'ffmpeg_libx264',
      'ffmpeg_openh264',
    ]);
    expect(KVM_PERFORMANCE_TIERS).toEqual(['constrained', 'standard']);
    expect(isKvmVideoCodec(KVM_VIDEO_CODEC.H264)).toBe(true);
    expect(isKvmVideoCodec('vp9')).toBe(false);
    expect(isKvmFrameMimeType(KVM_FRAME_MIME_TYPE.H264)).toBe(true);
    expect(isKvmFrameMimeType('image/png')).toBe(false);
    expect(isKvmEncoderBackend(KVM_ENCODER_BACKEND.NATIVE_V4L2M2M)).toBe(true);
    expect(isKvmEncoderBackend(KVM_ENCODER_BACKEND.FFMPEG_LIBX264)).toBe(true);
    expect(isKvmEncoderBackend('x265')).toBe(false);
    expect(isKvmPerformanceTier(KVM_PERFORMANCE_TIER.CONSTRAINED)).toBe(true);
    expect(isKvmPerformanceTier('ultra')).toBe(false);

    // Legacy start without codec/maxWidth/maxHeight/maxBitrateKbps remains valid
    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      viewerId: 'legacy-viewer',
    })).toEqual({
      ok: true,
      value: { type: KVM_MSG.START, viewerId: 'legacy-viewer' },
    });

    // Extended start with H.264 caps
    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      viewerId: 'h264-viewer',
      codec: KVM_VIDEO_CODEC.H264,
      maxWidth: 1280,
      maxHeight: 720,
      maxBitrateKbps: 400,
    })).toEqual({
      ok: true,
      value: {
        type: KVM_MSG.START,
        viewerId: 'h264-viewer',
        codec: KVM_VIDEO_CODEC.H264,
        maxWidth: 1280,
        maxHeight: 720,
        maxBitrateKbps: 400,
      },
    });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      viewerId: 'bad-codec',
      codec: 'hevc',
    })).toMatchObject({ ok: false, error: 'invalid_codec' });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      viewerId: 'bad-width',
      maxWidth: 0,
    })).toMatchObject({ ok: false, error: 'invalid_maxWidth' });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      viewerId: 'too-small-width',
      maxWidth: KVM_LIMITS.MIN_STREAM_DIMENSION - 1,
    })).toMatchObject({ ok: false, error: 'invalid_maxWidth' });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      viewerId: 'too-small-height',
      maxHeight: KVM_LIMITS.MIN_STREAM_DIMENSION - 1,
    })).toMatchObject({ ok: false, error: 'invalid_maxHeight' });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      viewerId: 'min-valid-dims',
      maxWidth: KVM_LIMITS.MIN_STREAM_DIMENSION,
      maxHeight: KVM_LIMITS.MIN_STREAM_DIMENSION,
    })).toMatchObject({ ok: true });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      viewerId: 'bad-height',
      maxHeight: KVM_LIMITS.MAX_IMAGE_DIMENSION + 1,
    })).toMatchObject({ ok: false, error: 'invalid_maxHeight' });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      viewerId: 'bad-bitrate',
      maxBitrateKbps: KVM_LIMITS.MIN_BITRATE_KBPS - 1,
    })).toMatchObject({ ok: false, error: 'invalid_maxBitrateKbps' });

    // Outbound kvm.state with codec/encoder/performanceTier
    expect(validateKvmOutboundMessage({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG, KVM_CAPABILITY.VIDEO_H264],
      backend: KVM_BACKEND.ONEKVM,
      codec: KVM_VIDEO_CODEC.H264,
      encoder: KVM_ENCODER_BACKEND.FFMPEG_LIBX264,
      performanceTier: KVM_PERFORMANCE_TIER.CONSTRAINED,
      width: 1280,
      height: 720,
      fps: 5,
    })).toMatchObject({
      ok: true,
      value: {
        codec: KVM_VIDEO_CODEC.H264,
        encoder: KVM_ENCODER_BACKEND.FFMPEG_LIBX264,
        performanceTier: KVM_PERFORMANCE_TIER.CONSTRAINED,
      },
    });

    expect(validateKvmOutboundMessage({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM],
      encoder: 'bad_encoder',
    })).toMatchObject({ ok: false, error: 'invalid_encoder' });

    expect(validateKvmOutboundMessage({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.STREAMING,
      capabilities: [KVM_CAPABILITY.AIKVM],
      performanceTier: 'bad_tier',
    })).toMatchObject({ ok: false, error: 'invalid_performanceTier' });

    // Outbound kvm.frame with video/h264 + keyframe + codec
    expect(validateKvmOutboundMessage({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      data: Buffer.from('\x00\x00\x00\x01\x65idr').toString('base64'),
      seq: 2,
      timestampMs: 1_700_000_000_500,
      width: 1280,
      height: 720,
      keyframe: true,
      codec: KVM_VIDEO_CODEC.H264,
    })).toMatchObject({
      ok: true,
      value: {
        mimeType: 'video/h264',
        keyframe: true,
        codec: 'h264',
      },
    });

    expect(validateKvmOutboundMessage({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      data: Buffer.from('nal').toString('base64'),
      seq: 3,
      timestampMs: 1_700_000_000_600,
      keyframe: 'yes',
    })).toMatchObject({ ok: false, error: 'invalid_keyframe' });

    expect(validateKvmOutboundMessage({
      type: KVM_MSG.FRAME,
      mimeType: KVM_FRAME_MIME_TYPE.H264,
      data: Buffer.from('nal').toString('base64'),
      seq: 4,
      timestampMs: 1_700_000_000_700,
      codec: KVM_VIDEO_CODEC.MJPEG,
    })).toMatchObject({ ok: false, error: 'invalid_codec' });
  });

  it('counts multi-byte CJK and surrogate-pair emoji by UTF-16 code units across CHARS fields', () => {
    const exactCjkReqId = '字'.repeat(KVM_LIMITS.MAX_REQUEST_ID_CHARS);
    const exactCjkViewerId = '端'.repeat(KVM_LIMITS.MAX_VIEWER_SESSION_ID_CHARS);
    const exactCjkKey = '键'.repeat(KVM_LIMITS.HID_MAX_KEY_NAME_CHARS);
    const exactCjkImage = `${'镜'.repeat(KVM_LIMITS.MSD_MAX_IMAGE_NAME_CHARS - 4)}.iso`;

    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      requestId: exactCjkReqId,
      viewerId: exactCjkViewerId,
    })).toMatchObject({ ok: true });
    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      requestId: `${exactCjkReqId}x`,
      viewerId: exactCjkViewerId,
    })).toMatchObject({ ok: false, error: 'invalid_requestId' });
    expect(validateKvmInboundMessage({
      type: KVM_MSG.START,
      requestId: exactCjkReqId,
      viewerId: `${exactCjkViewerId}x`,
    })).toMatchObject({ ok: false, error: 'invalid_viewerId' });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.KEY,
      key: exactCjkKey,
      state: 'click',
    })).toMatchObject({ ok: true });
    expect(validateKvmInboundMessage({
      type: KVM_MSG.HID,
      event: KVM_HID_EVENT.KEY,
      key: `${exactCjkKey}x`,
      state: 'click',
    })).toMatchObject({ ok: false, error: 'invalid_key' });

    expect(validateKvmInboundMessage({
      type: KVM_MSG.MSD,
      action: KVM_MSD_ACTION.MOUNT,
      image: exactCjkImage,
    })).toMatchObject({ ok: true });

    // Non-BMP emoji counts as 2 UTF-16 code units: 64 emojis = 128 UTF-16 units
    const exactEmojiId = '😀'.repeat(KVM_LIMITS.MAX_REQUEST_ID_CHARS / 2);
    expect(validateKvmInboundMessage({
      type: KVM_MSG.STOP,
      requestId: exactEmojiId,
      viewerId: exactEmojiId,
    })).toMatchObject({ ok: true });
    expect(validateKvmInboundMessage({
      type: KVM_MSG.STOP,
      requestId: `${exactEmojiId}a`,
      viewerId: exactEmojiId,
    })).toMatchObject({ ok: false, error: 'invalid_requestId' });
  });

  it('validates structured kvm.state diagnostics and keeps backward compatibility when omitted', () => {
    expect(KVM_ERROR.NO_SIGNAL).toBe('no_signal');
    expect(KVM_ERROR.CAPTURE_DEVICE_NOT_FOUND).toBe('capture_device_not_found');
    expect(KVM_ERROR.BACKEND_UNREACHABLE).toBe('backend_unreachable');
    expect(KVM_ERROR.WEBRTC_SESSION_REQUIRED).toBe('webrtc_session_required');

    // Older nodes omitting diagnostics remain valid
    expect(validateKvmOutboundMessage({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.IDLE,
      capabilities: [KVM_CAPABILITY.AIKVM],
      backend: KVM_BACKEND.KVMD,
    })).toMatchObject({ ok: true });

    // Valid structured diagnostics pass
    const diag = {
      video: {
        status: KVM_DIAG_STATUS.WARNING,
        mode: 'webrtc_only',
        code: KVM_ERROR.WEBRTC_SESSION_REQUIRED,
        detail: 'JetKVM requires WebRTC',
      },
      hid: { status: KVM_DIAG_STATUS.OK, mode: 'ch9329', detail: '/dev/ttyUSB0' },
      msd: {
        status: KVM_DIAG_STATUS.UNAVAILABLE,
        mode: 'non_otg',
        code: KVM_ERROR.MSD_UNAVAILABLE_NON_OTG,
      },
      atx: { status: KVM_DIAG_STATUS.UNAVAILABLE, code: KVM_ERROR.ATX_UNAVAILABLE },
      backend: { status: KVM_DIAG_STATUS.OK, mode: KVM_BACKEND.V4L2_HID },
      hints: [
        KVM_DIAG_HINT.CH9329_SERIAL_HID,
        KVM_DIAG_HINT.NON_OTG_MSD,
        KVM_DIAG_HINT.WEBRTC_SESSION_REQUIRED,
      ],
    };
    expect(validateKvmDiagnostics(diag)).toMatchObject({ ok: true });
    expect(validateKvmOutboundMessage({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.IDLE,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.HID],
      backend: KVM_BACKEND.V4L2_HID,
      diagnostics: diag,
    })).toMatchObject({ ok: true, value: { diagnostics: diag } });

    // Rejects invalid status, unknown hint, oversized detail/mode, and too many hints
    expect(validateKvmDiagnostics({ video: { status: 'bogus' } })).toMatchObject({ ok: false });
    expect(validateKvmDiagnostics({ hints: ['not_a_real_hint'] })).toMatchObject({ ok: false });
    expect(validateKvmDiagnostics({
      video: { status: KVM_DIAG_STATUS.OK, mode: 'm'.repeat(KVM_DIAG_LIMITS.MAX_MODE_CHARS + 1) },
    })).toMatchObject({ ok: false });
    expect(validateKvmDiagnostics({
      video: { status: KVM_DIAG_STATUS.OK, detail: 'd'.repeat(KVM_DIAG_LIMITS.MAX_DETAIL_CHARS + 1) },
    })).toMatchObject({ ok: false });
    expect(validateKvmDiagnostics({
      hints: Array.from({ length: KVM_DIAG_LIMITS.MAX_HINTS + 1 }, () => KVM_DIAG_HINT.NO_SIGNAL_EDID),
    })).toMatchObject({ ok: false });
    expect(validateKvmOutboundMessage({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.IDLE,
      capabilities: [KVM_CAPABILITY.AIKVM],
      diagnostics: { video: { status: 'invalid' } },
    })).toMatchObject({ ok: false, error: 'invalid_diagnostics' });
  });
});
