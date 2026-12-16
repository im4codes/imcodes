import { describe, expect, it } from 'vitest';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_CHANNEL,
  REMOTE_DESKTOP_COMMON_DISPLAY_MODES,
  REMOTE_DESKTOP_CONTROL_KIND,
  REMOTE_DESKTOP_CONTROL_REJECTION,
  REMOTE_DESKTOP_DISPLAY_MODE_LIMITS,
  REMOTE_DESKTOP_DATA_MSG,
  REMOTE_DESKTOP_ENCODER_CODEC,
  REMOTE_DESKTOP_ENCODER_NAME_BYTES,
  REMOTE_DESKTOP_ENCODER_RAW_CODECS,
  REMOTE_DESKTOP_DPI_SCALE_PERCENTS,
  REMOTE_DESKTOP_DISPLAY_ROTATION,
  REMOTE_DESKTOP_ENCODER_CLASS,
  REMOTE_DESKTOP_ERROR,
  REMOTE_DESKTOP_INPUT_BLOCKED,
  REMOTE_DESKTOP_LIMITS,
  REMOTE_DESKTOP_MSG,
  REMOTE_DESKTOP_MODE_REASON,
  REMOTE_DESKTOP_POINTER_KIND,
  REMOTE_DESKTOP_PROTOCOL_VERSION,
  REMOTE_DESKTOP_QUALITY_BITRATE_CAP,
  REMOTE_DESKTOP_QUALITY_MAX_FPS,
  REMOTE_DESKTOP_QUALITY_MODE,
  REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES,
  REMOTE_DESKTOP_QUALITY_PRESET,
  REMOTE_DESKTOP_STATE,
  REMOTE_DESKTOP_STOP_ORIGIN,
  REMOTE_DESKTOP_TERMINAL_REASON,
  adaptRemoteDesktopQualityPreference,
  isRemoteDesktopSequenceAccepted,
  hasRemoteDesktopIndependentRouteGeneration,
  isRemoteDesktopQualityPreference,
  normalizeRemoteDesktopQualityPreference,
  isRemoteDesktopDaemonMessageType,
  isRemoteDesktopPresentedFrameCompatible,
  mapRemoteDesktopPointToPhysicalPixels,
  mapRemoteDesktopVideoPoint,
  validateRemoteDesktopAuthorized,
  validateRemoteDesktopBrowserMessage,
  validateRemoteDesktopDaemonCommand,
  validateRemoteDesktopDaemonMessage,
  validateRemoteDesktopDataMessage,
  validateRemoteDesktopIceServersUpdate,
  validateRemoteDesktopServerMessage,
} from '../../shared/remote-desktop.js';
import { WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN } from '../../shared/remote-desktop-qualification.js';
import { isRemoteDesktopFeatureEnabled } from '../../shared/remote-desktop-feature.js';
import {
  PINNED_DEPOT_TOOLS_REVISION,
  PINNED_LIBWEBRTC_REVISION,
} from '../../shared/remote-desktop-native-pins.js';

const requestId = 'request_12345678';
const sessionId = 'session_12345678';
const capability = 'a'.repeat(43);

const authority = {
  requestId,
  sessionId,
  capability,
  expiresAt: 100_000,
  leaseExpiresAt: 90_000,
  daemonGeneration: 7,
  mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
  inputEpoch: 0,
  iceServers: [
    'stun:stun.example.test:3478',
    { urls: ['turn:turn.example.test:3478?transport=udp'], username: 'user', credential: 'secret' },
  ],
};

const inputBase = {
  protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
  sessionId,
  sequence: 0,
  layoutRevision: 1,
  inputEpoch: 1,
};

describe('remote desktop production contract', () => {
  it('accepts the end-of-candidates marker but still bounds a real candidate', () => {
    // JSEP ends gathering with an EMPTY candidate line; Firefox sends that
    // event, Chromium does not. Refusing it made the server stop every
    // Firefox session with invalid_request.
    const correlation = {
      requestId: 'a'.repeat(32),
      sessionId: 's'.repeat(43),
      capability: 'c'.repeat(43),
    };
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.ICE, ...correlation, candidate: '', mid: '0',
    }).ok).toBe(true);
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.ICE, ...correlation, candidate: 'candidate:1 1 UDP 1 10.0.0.1 1 typ host', mid: '0',
    }).ok).toBe(true);
    // An empty mid is still malformed, and so is an oversized candidate.
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.ICE, ...correlation, candidate: '', mid: '',
    }).ok).toBe(false);
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.ICE,
      ...correlation,
      candidate: 'c'.repeat(REMOTE_DESKTOP_LIMITS.ICE_CANDIDATE_BYTES + 1),
      mid: '0',
    }).ok).toBe(false);
  });

  it('keeps the cold startup negotiation bound at 120s while preserving attended link consent bound', () => {
    expect(REMOTE_DESKTOP_LIMITS.NEGOTIATION_TIMEOUT_MS).toBe(120_000);
  });

  it('enables production by default and preserves an explicit kill switch', () => {
    expect(isRemoteDesktopFeatureEnabled(undefined, 'production')).toBe(true);
    expect(isRemoteDesktopFeatureEnabled('1', 'production')).toBe(true);
    expect(isRemoteDesktopFeatureEnabled('unexpected', 'production')).toBe(false);
    expect(isRemoteDesktopFeatureEnabled('0', 'development')).toBe(false);
    expect(isRemoteDesktopFeatureEnabled('0', 'production')).toBe(false);
  });
  it('keeps capability advertisement distinct from media-stack qualification', () => {
    expect(REMOTE_DESKTOP_CAPABILITY).toBe('remote.desktop.windows.h264.v2');
    expect(REMOTE_DESKTOP_PROTOCOL_VERSION).toBe(2);
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.version).toBe(4);
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.supportedWindows).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'windows_10', minimumBuild: 19045, architecture: 'x64' }),
      expect.objectContaining({ family: 'windows_11', architecture: 'x64' }),
    ]));
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.supportedBrowsers.map((row) => row.family)).toEqual(['chrome', 'edge']);
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.supportedBrowsers).toEqual([
      expect.objectContaining({ family: 'chrome', mediaQualified: true, physicalInputQualified: false }),
      expect.objectContaining({ family: 'edge', mediaQualified: true, physicalInputQualified: true }),
    ]);
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.encoderMatrix).toEqual(expect.arrayContaining([
      expect.objectContaining({
        vendor: 'intel', deviceClass: 'integrated_or_discrete', mode: 'hardware',
        qualificationEvidence: 'observed',
      }),
      expect.objectContaining({
        vendor: 'amd', deviceClass: 'integrated_or_discrete', mode: 'hardware',
        qualificationEvidence: 'pending_additional_matrix',
      }),
      expect.objectContaining({
        vendor: 'nvidia', deviceClass: 'discrete', mode: 'hardware',
        qualificationEvidence: 'pending_additional_matrix',
      }),
      expect.objectContaining({
        vendor: 'platform_software', deviceClass: 'cpu', mode: 'software',
        qualificationEvidence: 'observed',
      }),
    ]));
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.encoderPolicy).toEqual({
      vendorLocked: false,
      discreteGpuRequired: false,
      hardwareEncodingPreferred: true,
      softwareFallbackRequired: true,
    });
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.transportPolicy).toEqual({
      directIcePreferred: true,
      turnFallbackOnly: true,
      serverMediaRelayForbidden: true,
      serverInputRelayForbidden: true,
      httpPerInputEventForbidden: true,
    });
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.mediaStackDecision).toEqual({
      remoteDesktopMediaStack: 'upstream_libwebrtc',
      libwebrtcRevision: PINNED_LIBWEBRTC_REVISION,
      depotToolsRevision: PINNED_DEPOT_TOOLS_REVISION,
      chromiumCompatibilityTag: '151.0.7922.110',
      nodeDatachannelPackageVersionEvaluated: '0.32.3',
      libdatachannelVersionEvaluated: '0.24.2',
      reuseNodeDatachannelForRemoteDesktopMedia: false,
      keepExistingNodeDatachannelConnectivityConsumers: true,
      noGoReasons: [
        'no_sender_target_bitrate_callback',
        'no_sender_keyframe_request_callback',
      ],
    });
    expect(REMOTE_DESKTOP_CHANNEL).toEqual({
      CONTROL: 'imcodes-rd-control',
      KEYBOARD: 'imcodes-rd-keyboard',
      POINTER: 'imcodes-rd-pointer',
    });
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.qualityLadder).toHaveLength(25);
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.qualityLadder[0]).toMatchObject({
      id: '2160p240', width: 3840, height: 2160, fps: 240,
    });
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.qualityLadder).toContainEqual(
      expect.objectContaining({ id: '1440p240', width: 2560, height: 1440, fps: 240, targetBitrateBps: 40_000_000 }),
    );
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.qualityLadder).toContainEqual(
      expect.objectContaining({ id: '2160p30', width: 3840, height: 2160, fps: 30 }),
    );
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.scenarios).toContain('native_2160p15');
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.scenarios).toContain('five_minute_stability');
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.sessionLimits.reconnectStabilityResetMs)
      .toBe(REMOTE_DESKTOP_LIMITS.RECONNECT_STABILITY_RESET_MS);
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.scenarios).not.toContain('sixty_minute_stability');
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.thresholds.legacyMinimumDecodedFps).toBe(8);
    expect(WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.prohibitedProductionMediaPaths).toEqual(expect.arrayContaining([
      'computer_use_screenshot_polling',
      'jpeg_frame_stream',
      'webp_frame_stream',
      'custom_video_codec',
      'custom_rtp_or_congestion_control',
    ]));
  });

  it('strictly validates start and authority envelopes', () => {
    expect(REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_GRACE_MS).toBe(5 * 60_000);
    expect(REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_MAX_BACKOFF_MS).toBe(5_000);
    expect(Array.from(
      { length: REMOTE_DESKTOP_LIMITS.MAX_RECONNECT_ATTEMPTS },
      (_, attempt) => REMOTE_DESKTOP_LIMITS.RECONNECT_BACKOFF_BASE_MS * (2 ** attempt),
    )).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(REMOTE_DESKTOP_LIMITS.MAX_ICE_RESTARTS).toBe(8);
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.START,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId,
      reconnectAttempt: 2,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.START,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId,
      reconnectAttempt: REMOTE_DESKTOP_LIMITS.MAX_RECONNECT_ATTEMPTS + 1,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.RESUME,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId,
      sessionId,
      capability,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.RESUME,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId,
      sessionId,
      capability,
      reconnectAttempt: 1,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.STOP,
      requestId,
      sessionId,
      capability,
      stopOrigin: REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE,
      aggregateBytesReceived: 12_345,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.STOP,
      requestId,
      sessionId,
      capability,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.START,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId,
      serverId: 'must-be-query-scoped',
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopAuthorized({ type: REMOTE_DESKTOP_MSG.AUTHORIZED, ...authority })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopServerMessage({
      type: REMOTE_DESKTOP_MSG.RESUMED,
      ...authority,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopAuthorized({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      routeGeneration: 1,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    // The v2 base protocol keeps legacy authenticated nodes usable. Such a
    // route can never qualify for controlled-host privacy management because
    // it has no independent route-incarnation fence.
    expect(validateRemoteDesktopDaemonCommand({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      ...authority,
    })).toMatchObject({ ok: true });
    // The native Windows worker admits a viewer only with an empty input
    // authority.  A view+1 PREPARE is a server/worker contract mismatch, not
    // a valid shared session that should be allowed to reach the worker.
    expect(validateRemoteDesktopDaemonCommand({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      ...authority,
      inputEpoch: 1,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDaemonCommand({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      ...authority,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 2,
    })).toMatchObject({ ok: true });
    expect(hasRemoteDesktopIndependentRouteGeneration({})).toBe(false);
    expect(hasRemoteDesktopIndependentRouteGeneration({ routeGeneration: 0 })).toBe(true);
    expect(validateRemoteDesktopDaemonCommand({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      ...authority,
      routeGeneration: 0,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDaemonCommand({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      ...authority,
      routeGeneration: 1,
      reconnectAttempt: REMOTE_DESKTOP_LIMITS.MAX_RECONNECT_ATTEMPTS,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDaemonCommand({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      ...authority,
      routeGeneration: 1,
      reconnectAttempt: REMOTE_DESKTOP_LIMITS.MAX_RECONNECT_ATTEMPTS + 1,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDaemonCommand({
      type: REMOTE_DESKTOP_MSG.PREPARE,
      ...authority,
      routeGeneration: 1,
      leaseExpiresAt: authority.expiresAt + 1,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopAuthorized({
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      ...authority,
      iceServers: [{ urls: ['turn:turn.example.test:3478'] }],
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.CANCEL,
      requestId,
      sessionId,
      capability,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopServerMessage({
      type: REMOTE_DESKTOP_MSG.ERROR,
      requestId,
      error: REMOTE_DESKTOP_ERROR.SESSION_LIMIT,
      retryable: true,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopServerMessage({
      type: REMOTE_DESKTOP_MSG.ERROR,
      requestId,
      error: 'future_error',
      retryable: false,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
  });

  it('bounds SDP, ICE, generations, and terminal details', () => {
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.OFFER,
      requestId,
      sessionId,
      capability,
      sdp: 'v=0',
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.OFFER,
      requestId,
      sessionId,
      capability,
      sdp: 'x'.repeat(REMOTE_DESKTOP_LIMITS.SDP_BYTES + 1),
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDaemonMessage({
      type: REMOTE_DESKTOP_MSG.TERMINAL,
      requestId,
      sessionId,
      capability,
      reason: REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED,
      detail: 'share revoked',
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDaemonCommand({
      type: REMOTE_DESKTOP_MSG.LEASE,
      requestId,
      sessionId,
      capability,
      leaseExpiresAt: 90_000,
      daemonGeneration: 0,
      routeGeneration: 0,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDaemonCommand({
      type: REMOTE_DESKTOP_MSG.LEASE,
      requestId,
      sessionId,
      capability,
      leaseExpiresAt: 90_000,
      daemonGeneration: 7,
      routeGeneration: -1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
  });

  it('uses independent acknowledged view/control modes with monotonic input epochs', () => {
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.MODE_SET,
      requestId,
      sessionId,
      capability,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopBrowserMessage({
      type: REMOTE_DESKTOP_MSG.MODE_SET,
      requestId,
      sessionId,
      capability,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      takeover: true,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });

    const controlState = {
      type: REMOTE_DESKTOP_MSG.MODE_STATE,
      requestId,
      sessionId,
      capability,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      reason: REMOTE_DESKTOP_MODE_REASON.USER_SELECTED,
    };
    expect(validateRemoteDesktopDaemonCommand(controlState)).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDaemonMessage(controlState)).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDaemonCommand({ ...controlState, inputEpoch: 0 }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
  });

  it('validates multi-monitor topology by opaque id and rejects ambiguous tabs', () => {
    const topology = {
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId,
      sequence: 0,
      layoutRevision: 1,
      displays: [
        { id: 'display-primary', label: 'Display 1', primary: true, available: true, width: 1920, height: 1080, dpiScale: 1.5, rotation: REMOTE_DESKTOP_DISPLAY_ROTATION.ROTATE_0 },
        { id: 'display-second', label: 'Display 2', primary: false, available: true, width: 1080, height: 1920, dpiScale: 1, rotation: REMOTE_DESKTOP_DISPLAY_ROTATION.ROTATE_90 },
      ],
      selectedDisplayId: 'display-primary',
    };
    expect(validateRemoteDesktopDataMessage(topology)).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      ...topology,
      displays: [topology.displays[0], { ...topology.displays[1], id: 'display-primary' }],
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({ ...topology, selectedDisplayId: 'missing-display' }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({ ...topology, unexpected: true }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
  });

  it('separates encoded pixels from logical input geometry for common profiles', () => {
    const topology = {
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId,
      sequence: 1,
      layoutRevision: 2,
      displays: [{
        id: 'mac-display-generation-2-main',
        label: 'Built-in Retina Display',
        primary: true,
        available: true,
        // ScreenCaptureKit pixels differ from Quartz input points.
        width: 3024,
        height: 1964,
        dpiScale: 2,
        rotation: REMOTE_DESKTOP_DISPLAY_ROTATION.ROTATE_0,
        inputBounds: { x: 0, y: 0, width: 1512, height: 982 },
        operations: { setMode: false, setScale: false },
      }],
      selectedDisplayId: 'mac-display-generation-2-main',
    };
    expect(validateRemoteDesktopDataMessage(topology)).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      ...topology,
      displays: [{ ...topology.displays[0], inputBounds: { x: 0, y: 0, width: 0, height: 982 } }],
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({
      ...topology,
      displays: [{ ...topology.displays[0], operations: { setMode: false, setScale: false, capture: true } }],
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
  });

  it('carries the driver-reported resolutions on a display, bounded and unique', () => {
    const base = {
      type: REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId,
      sequence: 3,
      layoutRevision: 1,
      displays: [{
        id: 'display-primary',
        label: 'Display 1',
        primary: true,
        available: true,
        width: 1024,
        height: 768,
        dpiScale: 1,
        rotation: REMOTE_DESKTOP_DISPLAY_ROTATION.ROTATE_0,
        modes: [{ width: 1024, height: 768 }, { width: 800, height: 600 }],
      }],
      selectedDisplayId: 'display-primary',
    };
    expect(validateRemoteDesktopDataMessage(base)).toMatchObject({ ok: true });
    // A node that reports nothing stays valid: that is what the common list is
    // still there for.
    const { modes: _modes, ...withoutModes } = base.displays[0]!;
    expect(validateRemoteDesktopDataMessage({ ...base, displays: [withoutModes] }))
      .toMatchObject({ ok: true });
    const withModes = (modes: unknown) => ({
      ...base,
      displays: [{ ...base.displays[0], modes }],
    });
    expect(validateRemoteDesktopDataMessage(withModes([])))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage(withModes([
      { width: 1024, height: 768 }, { width: 1024, height: 768 },
    ]))).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage(withModes([{ width: 320, height: 240 }])))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage(withModes(
      Array.from({ length: REMOTE_DESKTOP_DISPLAY_MODE_LIMITS.MAX_MODES + 1 }, (_value, index) => (
        { width: 1024 + index, height: 768 }
      )),
    ))).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
  });

  it('accepts a viewer quality preference only as a bounded, bare control command', () => {
    const request = {
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      sequence: 32,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_QUALITY_PREFERENCE,
      maxHeight: 1080,
      maxFps: 60,
      maxBitrateBps: 0,
      priority: 'framerate',
    };
    expect(validateRemoteDesktopDataMessage(request)).toMatchObject({ ok: true });
    // Ultra: 4K and a ceiling raised above the default 15 Mbps.
    expect(validateRemoteDesktopDataMessage({ ...request, maxHeight: 2160, maxBitrateBps: 30_000_000 }))
      .toMatchObject({ ok: true });
    // Unlimited / high-FPS options (0 = unlimited, 120/240 fps; 80 Mbps viewer ceiling,
    // with 200 Mbps wire acceptance for older peers normalized down to 80 Mbps).
    expect(REMOTE_DESKTOP_QUALITY_BITRATE_CAP.MAX_VIEWER_BPS).toBe(80_000_000);
    expect(REMOTE_DESKTOP_LIMITS.MAX_VIDEO_BITRATE_BPS).toBe(200_000_000);
    expect(normalizeRemoteDesktopQualityPreference({
      maxHeight: 2160, maxFps: 120, maxBitrateBps: 200_000_000, priority: 'framerate',
    })).toEqual({
      maxHeight: 2160, maxFps: 120, maxBitrateBps: 80_000_000, priority: 'framerate',
    });
    expect(normalizeRemoteDesktopQualityPreference({
      maxHeight: 0, maxFps: 0, maxBitrateBps: 0, priority: 'balanced',
    })).toEqual({
      maxHeight: 0, maxFps: 0, maxBitrateBps: 0, priority: 'balanced',
    });
    expect(REMOTE_DESKTOP_QUALITY_MAX_FPS).toEqual([0, 15, 30, 60, 120, 240]);
    for (const valid of [
      { maxHeight: 0, maxFps: 0, maxBitrateBps: 0, priority: 'balanced' as const },
      { maxHeight: 2160, maxFps: 120, maxBitrateBps: 80_000_000, priority: 'framerate' as const },
      { maxHeight: 2160, maxFps: 120, maxBitrateBps: 200_000_000, priority: 'framerate' as const },
      { maxHeight: 1080, maxFps: 240, maxBitrateBps: 0, priority: 'resolution' as const },
    ]) {
      expect(validateRemoteDesktopDataMessage({ ...request, ...valid }))
        .toMatchObject({ ok: true });
    }
    // Existing preset limits remain intact alongside the standalone unlimited mode.
    expect(REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES.balanced).toEqual({
      maxHeight: 1440, maxFps: 30, maxBitrateBps: 10_000_000, priority: 'balanced',
    });
    expect(REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES.unlimited).toEqual({
      maxHeight: 0, maxFps: 0, maxBitrateBps: 0, priority: 'balanced',
    });
    expect(adaptRemoteDesktopQualityPreference(REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES.unlimited, {
      qualityUltra: true, qualityFpsUncapped: false,
    })).toEqual({ maxHeight: 0, maxFps: 60, maxBitrateBps: 0, priority: 'balanced' });
    // Non-ultra legacy nodes keep MAX_BPS = 15_000_000 even as relay caps scale to 80_000_000.
    expect(adaptRemoteDesktopQualityPreference(
      { maxHeight: 1080, maxFps: 30, maxBitrateBps: 15_000_000, priority: 'balanced' },
      { qualityUltra: false, qualityFpsUncapped: false },
    ).maxBitrateBps).toBe(15_000_000);
    expect(adaptRemoteDesktopQualityPreference(
      { maxHeight: 1080, maxFps: 30, maxBitrateBps: 15_000_001, priority: 'balanced' },
      { qualityUltra: false, qualityFpsUncapped: false },
    ).maxBitrateBps).toBe(0);
    for (const bad of [
      { maxHeight: 900 },
      { maxFps: 45 },
      { maxBitrateBps: 100_000 },
      { maxBitrateBps: 201_000_000 },
      { maxHeight: 2880 },
      { priority: 'fastest' },
      { displayId: 'display-primary' },
    ]) {
      expect(validateRemoteDesktopDataMessage({ ...request, ...bad }))
        .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    }
    const { maxFps: _omitted, ...missingFps } = request;
    expect(validateRemoteDesktopDataMessage(missingFps))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    // Quality fields never ride along on another command.
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      sequence: 33,
      kind: REMOTE_DESKTOP_CONTROL_KIND.UNLOCK,
      maxFps: 30,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    // Every quick mode is itself a valid preference.
    for (const mode of Object.values(REMOTE_DESKTOP_QUALITY_MODE)) {
      if (mode === REMOTE_DESKTOP_QUALITY_MODE.CUSTOM) continue;
      expect(isRemoteDesktopQualityPreference(REMOTE_DESKTOP_QUALITY_MODE_PREFERENCES[mode])).toBe(true);
    }
  });

  it('carries a relay bitrate cap on authority only within the ladder bounds', () => {
    const authorized = {
      type: REMOTE_DESKTOP_MSG.AUTHORIZED,
      requestId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'session_12345678',
      capability: 'a'.repeat(43),
      expiresAt: 60_000,
      leaseExpiresAt: 15_000,
      daemonGeneration: 1,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      iceServers: ['stun:stun.example.test:3478'],
    };
    expect(validateRemoteDesktopAuthorized(authorized)).toMatchObject({ ok: true });
    for (const validCap of [
      REMOTE_DESKTOP_QUALITY_BITRATE_CAP.MIN_BPS,
      15_000_000,
      30_000_000,
      REMOTE_DESKTOP_QUALITY_BITRATE_CAP.MAX_VIEWER_BPS,
    ]) {
      expect(validateRemoteDesktopAuthorized({ ...authorized, relayBitrateCapBps: validCap }))
        .toMatchObject({ ok: true });
    }
    expect(validateRemoteDesktopAuthorized({
      ...authorized,
      relayBitrateCapBps: REMOTE_DESKTOP_QUALITY_BITRATE_CAP.MIN_BPS - 1,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopAuthorized({
      ...authorized,
      relayBitrateCapBps: REMOTE_DESKTOP_QUALITY_BITRATE_CAP.MAX_VIEWER_BPS + 1,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopAuthorized({ ...authorized, relayBitrateCapBps: 1.5 }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });

    const prepare = {
      ...authorized,
      type: REMOTE_DESKTOP_MSG.PREPARE,
    };
    for (const validCap of [
      REMOTE_DESKTOP_QUALITY_BITRATE_CAP.MIN_BPS,
      15_000_000,
      30_000_000,
      REMOTE_DESKTOP_QUALITY_BITRATE_CAP.MAX_VIEWER_BPS,
    ]) {
      expect(validateRemoteDesktopDaemonCommand({ ...prepare, relayBitrateCapBps: validCap }))
        .toMatchObject({ ok: true });
    }
    for (const badCap of [
      REMOTE_DESKTOP_QUALITY_BITRATE_CAP.MIN_BPS - 1,
      REMOTE_DESKTOP_QUALITY_BITRATE_CAP.MAX_VIEWER_BPS + 1,
    ]) {
      expect(validateRemoteDesktopDaemonCommand({ ...prepare, relayBitrateCapBps: badCap }))
        .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    }
  });

  it('accepts any bounded resolution request, since the node owns the list', () => {
    const request = {
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      sequence: 31,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_MODE,
      displayId: 'display-primary',
      width: 1176,
      height: 664,
    };
    // Not one of the common sizes, and still valid: only the node knows which
    // resolutions its driver has.
    expect(validateRemoteDesktopDataMessage(request)).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({ ...request, width: 320 }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({ ...request, height: 20_000 }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
  });

  it('validates bounded quality diagnostics', () => {
    const quality = {
      type: REMOTE_DESKTOP_DATA_MSG.QUALITY,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId,
      sequence: 4,
      preset: REMOTE_DESKTOP_QUALITY_PRESET.P1080_30,
      encoderClass: REMOTE_DESKTOP_ENCODER_CLASS.HARDWARE,
      width: 1920,
      height: 1080,
      fps: 29.97,
      bitrateBps: 5_000_000,
      droppedFrames: 2,
      rttMs: 42,
    };
    expect(validateRemoteDesktopDataMessage(quality)).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({ ...quality, bitrateBps: REMOTE_DESKTOP_LIMITS.MAX_VIDEO_BITRATE_BPS + 1 }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
  });

  it('carries the sign-in screen and unlock availability on status, or neither', () => {
    const status = {
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId,
      sessionId,
      capability,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: true,
      signInScreen: true,
      unlockAvailable: true,
      atomicButtonClick: true,
      qualityPreference: true,
      qualityUltra: true,
      qualityFpsUncapped: true,
    };
    expect(validateRemoteDesktopServerMessage(status)).toMatchObject({ ok: true });
    expect(validateRemoteDesktopServerMessage({ ...status, qualityFpsUncapped: 'yes' }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    // Both are optional: an older node reports neither and stays valid.
    const {
      signInScreen: _signIn,
      unlockAvailable: _unlock,
      atomicButtonClick: _atomicButtonClick,
      ...bare
    } = status;
    expect(validateRemoteDesktopServerMessage(bare)).toMatchObject({ ok: true });
    expect(validateRemoteDesktopServerMessage({ ...status, signInScreen: 'yes' }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopServerMessage({ ...status, unlockAvailable: 1 }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopServerMessage({ ...status, atomicButtonClick: 'yes' }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
  });

  it('names what input is waiting on, and only while it is off', () => {
    const status = {
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId,
      sessionId,
      capability,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: false,
      inputBlocked: REMOTE_DESKTOP_INPUT_BLOCKED.AWAITING_FRAME,
    };
    expect(validateRemoteDesktopServerMessage(status)).toMatchObject({ ok: true });
    // Enabled input has nothing to be waiting on: the pair is contradictory.
    expect(validateRemoteDesktopServerMessage({ ...status, inputEnabled: true }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopServerMessage({ ...status, inputBlocked: 'because' }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    const { inputBlocked: _blocked, ...silent } = status;
    expect(validateRemoteDesktopServerMessage(silent)).toMatchObject({ ok: true });
  });

  it('accepts an unlock request only as a bare control command', () => {
    const unlock = {
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      sequence: 21,
      kind: REMOTE_DESKTOP_CONTROL_KIND.UNLOCK,
    };
    expect(validateRemoteDesktopDataMessage(unlock)).toMatchObject({ ok: true });
    // It names nothing: a secret, a display or a request id has no meaning here.
    expect(validateRemoteDesktopDataMessage({ ...unlock, displayId: 'display-primary' }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({ ...unlock, requestId: 'req_12345678' }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
  });

  it('validates a control rejection and refuses unknown reasons or padding', () => {
    const rejection = {
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL_REJECTED,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId,
      sequence: 6,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_MODE,
      reason: REMOTE_DESKTOP_CONTROL_REJECTION.MODE_UNSUPPORTED,
      displayId: 'display-primary',
    };
    expect(validateRemoteDesktopDataMessage(rejection)).toMatchObject({ ok: true });
    // displayId is optional: refusals that name no display still arrive.
    const { displayId: _displayId, ...withoutDisplay } = rejection;
    expect(validateRemoteDesktopDataMessage(withoutDisplay)).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({ ...rejection, reason: 'because' }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({ ...rejection, kind: 'set_display_colour' }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({ ...rejection, unexpected: true }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
  });

  it('accepts normalized pointer input and rejects padding or mismatched shapes', () => {
    const move = {
      type: REMOTE_DESKTOP_DATA_MSG.POINTER,
      ...inputBase,
      sequence: 9,
      kind: REMOTE_DESKTOP_POINTER_KIND.MOVE,
      x: 0.25,
      y: 1,
    };
    expect(validateRemoteDesktopDataMessage(move)).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      ...move,
      sequence: 10,
      kind: REMOTE_DESKTOP_POINTER_KIND.BUTTON_CLICK,
      button: 'left',
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      ...move,
      sequence: 11,
      kind: REMOTE_DESKTOP_POINTER_KIND.BUTTON_CLICK,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({ ...move, x: -0.01 })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({ ...move, button: 'left' })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({ ...move, sequence: Number.MAX_SAFE_INTEGER + 1 })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({ ...move, layoutRevision: 0 })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(isRemoteDesktopSequenceAccepted(move, { sessionId, layoutRevision: 1, inputEpoch: 1, lastSequence: 8 })).toBe(true);
    expect(isRemoteDesktopSequenceAccepted(move, { sessionId, layoutRevision: 1, inputEpoch: 1, lastSequence: 9 })).toBe(false);
    expect(isRemoteDesktopSequenceAccepted(move, { sessionId, layoutRevision: 2, inputEpoch: 1, lastSequence: 0 })).toBe(false);
    expect(isRemoteDesktopSequenceAccepted(move, { sessionId, layoutRevision: 1, inputEpoch: 2, lastSequence: 0 })).toBe(false);
    expect(validateRemoteDesktopDataMessage({ ...move, inputEpoch: 0 }))
      .toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
  });

  it('rejects letterbox padding and maps video content to normalized coordinates', () => {
    const mapping = {
      viewportLeft: 100,
      viewportTop: 50,
      viewportWidth: 1_000,
      viewportHeight: 1_000,
      videoWidth: 1_920,
      videoHeight: 1_080,
    };
    expect(mapRemoteDesktopVideoPoint({ ...mapping, clientX: 600, clientY: 550 })).toEqual({ x: 0.5, y: 0.5 });
    expect(mapRemoteDesktopVideoPoint({ ...mapping, clientX: 600, clientY: 100 })).toBeNull();
    expect(mapRemoteDesktopVideoPoint({ ...mapping, clientX: 99, clientY: 550 })).toBeNull();
  });

  it.each([1, 1.25, 1.5, 1.75, 2, 2.25, 2.5])(
    'maps normalized input to the same physical pixels at %sx DPI',
    (dpiScale) => {
      const display = {
        available: true,
        width: 3_840,
        height: 2_160,
        dpiScale,
        rotation: REMOTE_DESKTOP_DISPLAY_ROTATION.ROTATE_0,
      };
      expect(mapRemoteDesktopPointToPhysicalPixels({ x: 0.5, y: 0.25 }, display, 9, 9))
        .toEqual({ x: 1_920, y: 540 });
      expect(mapRemoteDesktopPointToPhysicalPixels({ x: 1, y: 1 }, display, 9, 9))
        .toEqual({ x: 3_839, y: 2_159 });
    },
  );

  it('drops stale-layout and unavailable-display input before physical mapping', () => {
    const display = {
      available: true,
      width: 1_080,
      height: 1_920,
      dpiScale: 2.25,
      rotation: REMOTE_DESKTOP_DISPLAY_ROTATION.ROTATE_90,
    };
    expect(mapRemoteDesktopPointToPhysicalPixels({ x: 0.25, y: 0.75 }, display, 10, 11)).toBeNull();
    expect(mapRemoteDesktopPointToPhysicalPixels(
      { x: 0.25, y: 0.75 },
      { ...display, available: false },
      11,
      11,
    )).toBeNull();
    expect(mapRemoteDesktopPointToPhysicalPixels(
      { x: 0.25, y: 0.75 },
      display,
      11,
      11,
    )).toEqual({ x: 270, y: 1_440 });
  });

  it('separates monitor selection, keyboard input, and release-all shapes', () => {
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.FRAME_PRESENTED,
      displayId: 'display-second',
      frameWidth: 1920,
      frameHeight: 1080,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.FRAME_PRESENTED,
      displayId: 'display-second',
      frameWidth: 0,
      frameHeight: 1080,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.KEEPALIVE,
      frameWidth: 1920,
      frameHeight: 1080,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(isRemoteDesktopPresentedFrameCompatible(1920, 1080, 3840, 2160)).toBe(true);
    expect(isRemoteDesktopPresentedFrameCompatible(1080, 1920, 3840, 2160)).toBe(false);
    expect(isRemoteDesktopPresentedFrameCompatible(0, 1080, 1920, 1080)).toBe(false);
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SELECT_DISPLAY,
      displayId: 'display-second',
    })).toMatchObject({ ok: true });
    expect(REMOTE_DESKTOP_COMMON_DISPLAY_MODES.map(({ width, height }) => (
      `${width}x${height}`
    ))).toEqual(['1280x720', '1920x1080', '2560x1440', '3840x2160']);
    expect(REMOTE_DESKTOP_COMMON_DISPLAY_MODES.map((mode) => (
      mode.recommendedDpiScalePercent
    ))).toEqual([125, 150, 175, 225]);
    expect(REMOTE_DESKTOP_DPI_SCALE_PERCENTS).toEqual([
      100, 125, 150, 175, 200, 225, 250, 300,
    ]);
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_MODE,
      displayId: 'display-second',
      width: 3840,
      height: 2160,
    })).toMatchObject({ ok: true });
    // 1024x768 is what a monitor-less GPU usually offers, and it is a valid
    // request: the node's own driver list decides, not this contract.
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_MODE,
      displayId: 'display-second',
      width: 1024,
      height: 768,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_MODE,
      displayId: 'display-second',
      width: 320,
      height: 240,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_SCALE,
      displayId: 'display-second',
      dpiScalePercent: 150,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_SCALE,
      displayId: 'display-second',
      dpiScalePercent: 110,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.COPY_SELECTION,
      requestId: 'clipboard-request-12345678',
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId,
      sequence: 2,
      requestId: 'clipboard-request-12345678',
      available: true,
      text: 'remote selection',
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId,
      sequence: 2,
      requestId: 'clipboard-request-12345678',
      available: false,
      text: 'stale clipboard',
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD_UPDATE,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId,
      sequence: 3,
      inputEpoch: 2,
      text: 'remote copied text',
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD_UPDATE,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId,
      sequence: 3,
      text: 'missing inputEpoch',
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    for (const badEpoch of [0, -1, 1.5, '2']) {
      expect(validateRemoteDesktopDataMessage({
        type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD_UPDATE,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId,
        sequence: 3,
        text: 'remote copied text',
        inputEpoch: badEpoch,
      })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    }
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD_UPDATE,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId,
      sequence: 3,
      inputEpoch: 1,
      text: `${'😀'.repeat(100)}中文${'a'.repeat(REMOTE_DESKTOP_LIMITS.CLIPBOARD_TEXT_BYTES - 406)}`,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD_UPDATE,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId,
      sequence: 3,
      inputEpoch: 1,
      text: 'a'.repeat(REMOTE_DESKTOP_LIMITS.CLIPBOARD_TEXT_BYTES + 1),
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    for (const badText of ['', '\uD800', '\uDC00', 'ok\uD800', '\uDC00\uD800']) {
      expect(validateRemoteDesktopDataMessage({
        type: REMOTE_DESKTOP_DATA_MSG.CLIPBOARD_UPDATE,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        sessionId,
        sequence: 3,
        inputEpoch: 1,
        text: badText,
      })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    }
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_CLIPBOARD_SYNC,
      enabled: true,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_CLIPBOARD_SYNC,
      enabled: 'yes',
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_AUDIO,
      enabled: true,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_AUDIO,
      enabled: false,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_AUDIO,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_AUDIO,
      enabled: 'yes',
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_AUDIO,
      enabled: true,
      text: 'extra',
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.UNLOCK,
      enabled: true,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...inputBase,
      kind: REMOTE_DESKTOP_CONTROL_KIND.SELECT_DISPLAY,
      displayId: 'display-second',
      width: 1920,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.KEYBOARD,
      ...inputBase,
      kind: 'key_down',
      code: 'KeyA',
      key: 'a',
      repeat: false,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.KEYBOARD,
      ...inputBase,
      kind: 'text',
      text: '输入',
      code: 'KeyA',
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.RELEASE_ALL,
      ...inputBase,
    })).toMatchObject({ ok: true });
  });

  it('validates the held-input declaration exactly: bounded, deduplicated, known buttons, no extras', () => {
    const held = (patch: Record<string, unknown>) => validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.HELD_INPUT,
      ...inputBase,
      keys: '',
      buttons: '',
      ...patch,
    });
    const rejected = { ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST };
    expect(held({})).toMatchObject({ ok: true });
    expect(held({ keys: 'MetaLeft,ShiftLeft', buttons: 'left,right' })).toMatchObject({ ok: true });
    expect(held({ keys: 'A,A' })).toEqual(rejected);
    expect(held({ keys: 'A,,B' })).toEqual(rejected);
    expect(held({ keys: ',A' })).toEqual(rejected);
    expect(held({ keys: 'A,' })).toEqual(rejected);
    expect(held({ keys: 'Key A' })).toEqual(rejected);
    expect(held({ keys: 7 })).toEqual(rejected);
    expect(held({ buttons: 'primary' })).toEqual(rejected);
    expect(held({ buttons: 'left,left' })).toEqual(rejected);
    expect(held({ extra: true })).toEqual(rejected);
    const keys = (count: number) => Array.from({ length: count }, (_, index) => `K${index}`).join(',');
    expect(held({ keys: keys(REMOTE_DESKTOP_LIMITS.HELD_INPUT_KEYS) })).toMatchObject({ ok: true });
    expect(held({ keys: keys(REMOTE_DESKTOP_LIMITS.HELD_INPUT_KEYS + 1) })).toEqual(rejected);
    expect(held({ keys: 'a'.repeat(REMOTE_DESKTOP_LIMITS.HELD_INPUT_LIST_BYTES + 1) })).toEqual(rejected);
    expect(held({ keys: 'a'.repeat(REMOTE_DESKTOP_LIMITS.KEY_CODE_BYTES + 1) })).toEqual(rejected);
    expect(held({ inputEpoch: 0 })).toEqual(rejected);
    // Neighbouring messages are unaffected by the new type.
    expect(validateRemoteDesktopDataMessage({
      type: REMOTE_DESKTOP_DATA_MSG.RELEASE_ALL,
      ...inputBase,
      keys: '',
    })).toEqual(rejected);
  });

  it('recognizes only daemon-to-server message types', () => {
    expect(isRemoteDesktopDaemonMessageType(REMOTE_DESKTOP_MSG.ANSWER)).toBe(true);
    expect(isRemoteDesktopDaemonMessageType(REMOTE_DESKTOP_MSG.MODE_STATE)).toBe(true);
    expect(isRemoteDesktopDaemonMessageType(REMOTE_DESKTOP_MSG.STATUS)).toBe(true);
    expect(isRemoteDesktopDaemonMessageType(REMOTE_DESKTOP_MSG.START)).toBe(false);
    expect(validateRemoteDesktopDaemonMessage({
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId,
      sessionId,
      capability,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      state: REMOTE_DESKTOP_STATE.RELAYED,
      route: 'relay',
      inputEnabled: false,
      selectedDisplayId: 'display-primary',
      layoutRevision: 1,
    })).toMatchObject({ ok: true });
    expect(validateRemoteDesktopDaemonMessage({
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId,
      sessionId,
      capability,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: false,
      selectedDisplayId: 'display-primary',
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
    expect(validateRemoteDesktopDaemonMessage({
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId,
      sessionId,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      inputEpoch: 0,
      state: REMOTE_DESKTOP_STATE.DIRECT,
    })).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
  });

  describe('encoder message (which codec and encoder are really in use)', () => {
    const encoder = {
      type: REMOTE_DESKTOP_DATA_MSG.ENCODER,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId,
      sequence: 7,
      codec: REMOTE_DESKTOP_ENCODER_CODEC.VP9,
      implementation: REMOTE_DESKTOP_ENCODER_CLASS.SOFTWARE,
      name: 'libvpx',
      threads: 12,
      rawCodecs: REMOTE_DESKTOP_ENCODER_RAW_CODECS.ALLOWED,
    };

    it('validates every codec, implementation and raw-codec reason', () => {
      expect(validateRemoteDesktopDataMessage(encoder)).toMatchObject({ ok: true });
      for (const codec of Object.values(REMOTE_DESKTOP_ENCODER_CODEC)) {
        for (const implementation of Object.values(REMOTE_DESKTOP_ENCODER_CLASS)) {
          for (const rawCodecs of Object.values(REMOTE_DESKTOP_ENCODER_RAW_CODECS)) {
            expect(validateRemoteDesktopDataMessage({ ...encoder, codec, implementation, rawCodecs }).ok).toBe(true);
          }
        }
      }
    });

    it('rejects unknown tokens, bad bounds and any extra or missing key', () => {
      for (const bad of [
        { ...encoder, codec: 'av1' },
        { ...encoder, implementation: 'gpu' },
        { ...encoder, rawCodecs: 'maybe' },
        { ...encoder, name: '' },
        { ...encoder, name: 'x'.repeat(REMOTE_DESKTOP_ENCODER_NAME_BYTES + 1) },
        { ...encoder, threads: -1 },
        { ...encoder, threads: 257 },
        { ...encoder, threads: 1.5 },
        { ...encoder, sequence: -1 },
        { ...encoder, sessionId: 'bad id' },
        { ...encoder, protocolVersion: 99 },
        { ...encoder, extra: true },
      ]) {
        expect(validateRemoteDesktopDataMessage(bad as unknown)).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
      }
      const { name: _name, ...missing } = encoder;
      expect(validateRemoteDesktopDataMessage(missing)).toEqual({ ok: false, error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST });
      // exactly the bound is fine
      expect(validateRemoteDesktopDataMessage({ ...encoder, name: 'x'.repeat(REMOTE_DESKTOP_ENCODER_NAME_BYTES) }).ok).toBe(true);
    });

    // Skew, node newer than web: every web validates the quality message with an
    // exact key set and drops the WHOLE message on an unknown key, which blanks its
    // status bar. So the encoder facts are a message of their own, and the quality
    // message must not grow.
    it('keeps the quality message exactly as older viewers validate it', () => {
      const quality = {
        type: REMOTE_DESKTOP_DATA_MSG.QUALITY, protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION, sessionId, sequence: 4,
        preset: REMOTE_DESKTOP_QUALITY_PRESET.P1080_30, encoderClass: REMOTE_DESKTOP_ENCODER_CLASS.SOFTWARE,
        width: 1920, height: 1080, fps: 15, bitrateBps: 300_000, droppedFrames: 0, rttMs: 0,
      };
      expect(validateRemoteDesktopDataMessage(quality).ok).toBe(true);
      expect(validateRemoteDesktopDataMessage({ ...quality, preset: REMOTE_DESKTOP_QUALITY_PRESET.P1440_240, width: 2560, height: 1440, fps: 240, bitrateBps: 40_000_000 }).ok).toBe(true);
      expect(validateRemoteDesktopDataMessage({ ...quality, preset: '1440p999' }).ok).toBe(false);
      // The failure mode this design avoids: an extra key on the quality message.
      for (const extra of [{ codec: 'vp9' }, { encoderName: 'libvpx' }, { encoder: 'x' }]) {
        expect(validateRemoteDesktopDataMessage({ ...quality, ...extra }).ok).toBe(false);
      }
      expect(Object.keys(quality).sort()).toEqual(
        ['bitrateBps', 'droppedFrames', 'encoderClass', 'fps', 'height', 'preset', 'protocolVersion', 'rttMs', 'sequence', 'sessionId', 'type', 'width'].sort(),
      );
    });

    it('is not mistaken for a quality message, nor the reverse', () => {
      expect(validateRemoteDesktopDataMessage({ ...encoder, type: REMOTE_DESKTOP_DATA_MSG.QUALITY }).ok).toBe(false);
      expect(validateRemoteDesktopDataMessage({
        type: REMOTE_DESKTOP_DATA_MSG.ENCODER, protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION, sessionId, sequence: 1,
        preset: REMOTE_DESKTOP_QUALITY_PRESET.P1080_30, encoderClass: REMOTE_DESKTOP_ENCODER_CLASS.SOFTWARE,
        width: 1, height: 1, fps: 1, bitrateBps: 1, droppedFrames: 0, rttMs: 0,
      }).ok).toBe(false);
    });
  });

  describe('remote_desktop.ice_servers_update live authority update contract', () => {
    const validUpdate = {
      type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
      requestId,
      sessionId,
      capability,
      iceServers: [
        'stun:stun.example.test:3478',
        { urls: ['turn:turn.example.test:3478?transport=udp'], username: 'u', credential: 'p' },
      ],
      restartIce: true,
      relayBitrateCapBps: 2_000_000,
      expiresAt: 100_000,
      serverTime: 95_000,
    };

    it('accepts valid server-to-browser ICE_SERVERS_UPDATE with exact required and optional keys', () => {
      const minimal = {
        type: REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE,
        requestId,
        sessionId,
        capability,
        iceServers: ['stun:stun.example.test:3478'],
      };
      expect(validateRemoteDesktopIceServersUpdate(minimal)).toEqual({ ok: true, value: minimal });
      expect(validateRemoteDesktopServerMessage(validUpdate)).toEqual({ ok: true, value: validUpdate });
      expect(validateRemoteDesktopIceServersUpdate({
        ...validUpdate,
        relayBitrateCapBps: 30_000_000,
      })).toMatchObject({ ok: true });
      expect(validateRemoteDesktopIceServersUpdate({
        ...validUpdate,
        relayBitrateCapBps: REMOTE_DESKTOP_QUALITY_BITRATE_CAP.MAX_VIEWER_BPS,
      })).toMatchObject({ ok: true });
    });

    it('rejects extra keys, missing fields, bad iceServers/restartIce/cap, oversized lists, and daemon direction', () => {
      const tooManyIce = Array.from(
        { length: REMOTE_DESKTOP_LIMITS.ICE_SERVER_ENTRIES + 1 },
        (_, i) => `stun:stun${i}.example.test:3478`,
      );
      for (const bad of [
        { ...validUpdate, extraField: true },
        { ...validUpdate, requestId: undefined },
        { ...validUpdate, iceServers: 'stun:stun.example.test:3478' },
        { ...validUpdate, iceServers: [{ urls: ['http://not-ice.example.test'] }] },
        { ...validUpdate, iceServers: tooManyIce },
        { ...validUpdate, restartIce: 'yes' },
        { ...validUpdate, relayBitrateCapBps: 0 },
        { ...validUpdate, relayBitrateCapBps: REMOTE_DESKTOP_QUALITY_BITRATE_CAP.MIN_BPS - 1 },
        { ...validUpdate, relayBitrateCapBps: REMOTE_DESKTOP_QUALITY_BITRATE_CAP.MAX_VIEWER_BPS + 1 },
        { ...validUpdate, relayBitrateCapBps: 12.5 },
        { ...validUpdate, expiresAt: -1 },
        { ...validUpdate, serverTime: 1.5 },
      ]) {
        expect(validateRemoteDesktopIceServersUpdate(bad)).toEqual({
          ok: false,
          error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST,
        });
      }
      // Server -> browser only; daemons must never accept ICE_SERVERS_UPDATE as a daemon command.
      expect(validateRemoteDesktopDaemonCommand(validUpdate)).toEqual({
        ok: false,
        error: REMOTE_DESKTOP_ERROR.INVALID_REQUEST,
      });
    });
  });
});
