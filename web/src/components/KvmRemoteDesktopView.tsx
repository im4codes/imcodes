import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  KVM_CAPABILITY,
  KVM_DIAG_HINT,
  KVM_DIAG_STATUS,
  KVM_ERROR,
  KVM_INPUT_STATE,
  KVM_MOUSE_BUTTON,
  KVM_MSD_ACTION,
  KVM_PERFORMANCE_TIER,
  KVM_STREAM_STATE,
  KVM_TARGET_OS,
  KVM_VIDEO_CODEC,
  type KvmDiagHint,
  type KvmDiagStatus,
  type KvmErrorCode,
  type KvmMouseButton,
  type KvmSubsystemDiagnostic,
  type KvmTargetOs,
} from '@shared/kvm.js';
import { mapRemoteDesktopVideoPoint } from '@shared/remote-desktop.js';
import { addTrafficBytes, formatRemoteDesktopBytes } from '@shared/remote-desktop-traffic.js';
import type { RemoteDesktopPanelProps } from './RemoteDesktopPanel.js';
import {
  KvmRemoteDesktopClient,
  formatKvmBitrate,
  isWebCodecsH264Supported,
  loadKvmCodecPreference,
  loadKvmTargetOsPreference,
  saveKvmCodecPreference,
  saveKvmTargetOsPreference,
  type KvmClientDeps,
  type KvmSnapshot,
  type KvmTargetOsPreference,
} from '../kvm-remote-desktop-client.js';
import { resolveAikvmCapabilities } from '../remote-desktop-profile.js';
import {
  clientPointToRectSpace,
  resolveCssZoomMetrics,
} from '../remote-desktop-coords.js';
import {
  INITIAL_REMOTE_DESKTOP_VIEWPORT,
  REMOTE_DESKTOP_MAX_ZOOM,
  REMOTE_DESKTOP_MIN_ZOOM,
  clampRemoteDesktopViewport,
  viewportFromRemoteDesktopPinch,
  type RemoteDesktopViewport,
} from '../remote-desktop-viewport.js';
import {
  loadRemoteDesktopZoomPreference,
  saveRemoteDesktopZoomPreference,
} from '../remote-desktop-zoom-preference.js';
import { REMOTE_DESKTOP_POINTER_OVERLAY_CLASS, isPointOverRemoteDesktopOverlay } from '../remote-desktop-pointer-overlay.js';
import { isMobileDevice, subscribeDeviceLayoutChange } from '../mobile-device.js';
import { useFullscreen } from '../hooks/useFullscreen.js';
import { resolveExplicitTargetAccountScope } from '../api.js';
import {
  KvmAtxPopover,
  KvmMsdDrawer,
  formatKvmErrorMessage,
  parseKvmAtxState,
  parseKvmMsdState,
  useKvmDeviceControls,
  type ParsedAtxState,
  type ParsedMsdImage,
  type ParsedMsdState,
} from './KvmDeviceControls.js';
import { getPcAppBridge } from '../native-platform.js';
import { FloatingPanel } from './FloatingPanel.js';
import { RemoteDesktopVirtualMouseBar, type VirtualMouseBarButton } from './RemoteDesktopVirtualMouseBar.js';
import {
  REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT,
  RemoteDesktopMacSpaceSwitcher,
} from './RemoteDesktopMacSpaceSwitcher.js';
import {
  MobileComputerKeyboard,
  modifierFlagsForKeys,
  releaseHeldMobileModifiers,
  type HeldMobileModifier,
  type MobileKeyboardTab,
} from './MobileComputerKeyboard.js';
import { QuickInputPanel } from './QuickInputPanel.js';
import {
  mapRemoteDesktopKeyboardEvent,
  readControllerPlatform,
  remoteDesktopCommandBridge,
  remoteDesktopMacosSpaceSwitchChord,
  remoteDesktopModifierKind,
  translateRemoteDesktopShortcut,
  type RemoteDesktopChordKey,
  type RemoteDesktopMacosSpaceDirection,
  type RemoteDesktopTargetPlatform,
} from '../remote-desktop-keyboard.js';

export {
  parseKvmAtxState,
  parseKvmMsdState,
  type ParsedAtxState,
  type ParsedMsdImage,
  type ParsedMsdState,
};

export interface KvmRemoteDesktopViewProps extends RemoteDesktopPanelProps {
  clientFactory?: (deps: KvmClientDeps) => KvmRemoteDesktopClient;
}

function mouseButtonFromDom(button: number): KvmMouseButton {
  switch (button) {
    case 1: return KVM_MOUSE_BUTTON.MIDDLE;
    case 2: return KVM_MOUSE_BUTTON.RIGHT;
    case 3: return KVM_MOUSE_BUTTON.BACK;
    case 4: return KVM_MOUSE_BUTTON.FORWARD;
    default: return KVM_MOUSE_BUTTON.LEFT;
  }
}

function normalizeWheelDelta(delta: number, deltaMode: number): number {
  const step = deltaMode === 1 ? delta * 3 : (deltaMode === 2 ? delta * 12 : delta / 32);
  const rounded = step === 0 ? 0 : (step > 0 ? Math.max(1, Math.round(step)) : Math.min(-1, Math.round(step)));
  // KVM HID mouse_wheel matches kvmd convention (positive up on web vs positive down in HID).
  return Math.max(-127, Math.min(127, -rounded));
}

export function KvmRemoteDesktopView({
  machine,
  ws,
  standalone = false,
  embedded = false,
  active = true,
  visible,
  inputActive = true,
  onClose,
  onAuthorityLost,
  zIndex,
  onFocus,
  quickData,
  onMobileKeyboardOpenChange,
  menuBarHidden,
  clientFactory,
}: KvmRemoteDesktopViewProps) {
  const { t } = useTranslation();
  const isSurfaceVisible = visible ?? active;
  const caps = useMemo(() => resolveAikvmCapabilities(machine.capabilities), [machine.capabilities]);
  const [userSelectedCodec, setUserSelectedCodec] = useState<KvmSnapshot['requestedCodec']>(
    () => loadKvmCodecPreference(machine.serverId) ?? KVM_VIDEO_CODEC.H264,
  );
  const [targetOsPref, setTargetOsPref] = useState<KvmTargetOsPreference>(
    () => loadKvmTargetOsPreference(machine.serverId),
  );
  const [targetOsPromptDismissed, setTargetOsPromptDismissed] = useState(false);
  const [snapshot, setSnapshot] = useState<KvmSnapshot>(() => ({
    connectionState: 'connecting',
    streamState: KVM_STREAM_STATE.IDLE,
    capabilities: (machine.capabilities ?? []).filter((c): c is typeof c & string => typeof c === 'string') as never[],
    hasLiveCapabilities: false,
    requestedCodec: loadKvmCodecPreference(machine.serverId) ?? KVM_VIDEO_CODEC.H264,
    targetOs: null,
    width: 0,
    height: 0,
    fps: 0,
    measuredFps: 0,
    bitrateBps: 0,
    bytesSent: 0,
    bytesReceived: 0,
    totalBytes: 0,
    droppedFrames: 0,
    rttMs: null,
    connectedAt: null,
    firstFramePresented: false,
    codecFallbackReason: null,
    error: null,
    message: null,
    reconnectAttempt: 0,
    reconnectCount: 0,
  }));

  const [storedZoom] = useState(() => loadRemoteDesktopZoomPreference(machine.serverId));
  const [loadedZoomServerId, setLoadedZoomServerId] = useState(machine.serverId);
  const [rawViewScale, setRawViewScale] = useState<'fit' | 'actual'>(() => storedZoom?.viewScale ?? 'fit');
  const [mobileDevice, setMobileDevice] = useState(() => isMobileDevice());
  useEffect(() => subscribeDeviceLayoutChange(() => setMobileDevice(isMobileDevice()), { includeResize: false }), []);
  const viewScale = mobileDevice ? 'fit' : rawViewScale;
  const [viewport, setViewport] = useState<RemoteDesktopViewport>(() => (
    storedZoom
      ? {
          ...INITIAL_REMOTE_DESKTOP_VIEWPORT,
          scale: Math.max(REMOTE_DESKTOP_MIN_ZOOM, Math.min(REMOTE_DESKTOP_MAX_ZOOM, storedZoom.scale)),
        }
      : INITIAL_REMOTE_DESKTOP_VIEWPORT
  ));

  const [controlMode, setControlMode] = useState<'control' | 'view'>('control');
  const [mobileInputMode, setMobileInputMode] = useState<'touch' | 'mouse'>('touch');
  const [virtualMouse, setVirtualMouse] = useState<{ x: number; y: number }>({ x: 160, y: 120 });
  const [touchRingArmed, setTouchRingArmed] = useState(false);

  const [mobileTextOpen, setMobileTextOpen] = useState(false);
  const [mobileKeyboardTab, setMobileKeyboardTab] = useState<MobileKeyboardTab>('keys');
  const [computerKeyboardCapitals, setComputerKeyboardCapitals] = useState(false);
  const [heldModifiers, setHeldModifiers] = useState<HeldMobileModifier[]>([]);

  const [quickInputOpen, setQuickInputOpen] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [nerdStatsOpen, setNerdStatsOpen] = useState(false);
  const [durationNowMs, setDurationNowMs] = useState(() => Date.now());

  const [toastText, setToastText] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const quickTriggerRef = useRef<HTMLDivElement | null>(null);
  const clientRef = useRef<KvmRemoteDesktopClient | null>(null);

  const touchPointsRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchStartRef = useRef<{
    viewport: RemoteDesktopViewport;
    dist: number;
    midX: number;
    midY: number;
  } | null>(null);
  const panStartRef = useRef<{ clientX: number; clientY: number; vpX: number; vpY: number } | null>(null);
  const ringDragRef = useRef<{ pointerId: number; startX: number; startY: number; moved: boolean; longPressTimer: ReturnType<typeof setTimeout> | null; firedRight: boolean } | null>(null);
  const virtualMouseDragRef = useRef<{ pointerId: number; lastX: number; lastY: number } | null>(null);
  const activeMousePointersRef = useRef(new Map<number, KvmMouseButton>());
  const wireModifiersDownRef = useRef(new Set<string>());
  const physicalModifierMapRef = useRef(new Map<string, string>());
  const syntheticCommandControlRef = useRef(false);
  const translatedKeyCodesRef = useRef(new Set<string>());
  const consumedPasteKeyCodesRef = useRef(new Set<string>());

  const clearTrackedKeyboardState = useCallback(() => {
    wireModifiersDownRef.current.clear();
    physicalModifierMapRef.current.clear();
    syntheticCommandControlRef.current = false;
    translatedKeyCodesRef.current.clear();
    consumedPasteKeyCodesRef.current.clear();
  }, []);

  const releaseWireModifiersForChord = useCallback(() => {
    for (const wireCode of wireModifiersDownRef.current) {
      clientRef.current?.sendKey(wireCode, KVM_INPUT_STATE.RELEASED);
    }
    wireModifiersDownRef.current.clear();
    syntheticCommandControlRef.current = false;
  }, []);

  const selectTargetOsPreference = useCallback((next: KvmTargetOsPreference) => {
    setTargetOsPref(next);
    saveKvmTargetOsPreference(machine.serverId, next);
    if (next !== 'auto') {
      setTargetOsPromptDismissed(true);
    }
  }, [machine.serverId]);

  const resolvedTargetOs: KvmTargetOs | undefined = targetOsPref !== 'auto'
    ? targetOsPref
    : (snapshot.targetOs ?? undefined);
  const effectiveTargetPlatform: Exclude<RemoteDesktopTargetPlatform, null> = resolvedTargetOs ?? KVM_TARGET_OS.WINDOWS;

  const fullscreen = useFullscreen(panelRef);
  const liveCaps = useMemo(
    () => resolveAikvmCapabilities(snapshot.capabilities),
    [snapshot.capabilities],
  );
  const effectiveCaps = snapshot.hasLiveCapabilities ? liveCaps : caps;
  const surfaceOperable = Boolean(isSurfaceVisible && inputActive && snapshot.connectionState === 'connected');
  const h264AllowedByDevice = effectiveCaps.aikvm && effectiveCaps.videoH264;
  const mjpegAllowedByDevice = effectiveCaps.aikvm && effectiveCaps.videoMjpeg;
  const autoCodecSelectable = effectiveCaps.aikvm && (effectiveCaps.videoMjpeg || effectiveCaps.videoH264);
  const msdAllowedByDevice = effectiveCaps.aikvm && effectiveCaps.msd;
  const atxAllowedByDevice = effectiveCaps.aikvm && effectiveCaps.atx;
  const inputEnabled = Boolean(
    surfaceOperable
    && controlMode === 'control'
    && effectiveCaps.aikvm
    && effectiveCaps.hid,
  );
  const inputEnabledRef = useRef(inputEnabled);
  inputEnabledRef.current = inputEnabled;
  const clearTouchRingDrag = useCallback(() => {
    const existing = ringDragRef.current;
    if (existing?.longPressTimer) clearTimeout(existing.longPressTimer);
    ringDragRef.current = null;
    setTouchRingArmed(false);
  }, []);
  const effectiveMenuBarHidden = menuBarHidden ?? false;

  const deviceControls = useKvmDeviceControls({
    serverId: machine.serverId,
    accountUserId: machine.accountUserId,
    ws,
    msdAllowedByDevice,
    atxAllowedByDevice,
    surfaceOperable,
    connected: snapshot.connectionState === 'connected',
    connectionGeneration: clientRef.current?.connectionGeneration?.() ?? 0,
    sendMsdAction: (params) => {
      const client = clientRef.current;
      if (!client) return Promise.reject(new Error(KVM_ERROR.OFFLINE));
      return client.sendMsdAction(params);
    },
    sendAtxAction: (action) => {
      const client = clientRef.current;
      if (!client) return Promise.reject(new Error(KVM_ERROR.OFFLINE));
      return client.sendAtxAction(action);
    },
    onToast: setToastText,
  });
  const {
    msdDrawerOpen,
    setMsdDrawerOpen,
    atxMenuOpen,
    setAtxMenuOpen,
    atxConfirmAction,
    setAtxConfirmAction,
    msdState,
    setMsdState,
    msdBusy,
    msdError,
    setMsdError,
    msdErrorCode,
    setMsdErrorCode,
    msdUrlInput,
    setMsdUrlInput,
    msdImageNameInput,
    setMsdImageNameInput,
    localUpload,
    startLocalMsdUpload,
    cancelLocalMsdUpload,
    atxState,
    setAtxState,
    atxBusy,
    atxError,
    setAtxError,
    atxTriggerRef,
    resetForReconnect,
    refreshMsd,
    runMsdAction,
    refreshAtx,
    runAtxAction,
    toggleMsdDrawer,
    toggleAtxMenu,
  } = deviceControls;

  const accountScope = resolveExplicitTargetAccountScope(
    machine.accountUserId,
    Boolean(machine.accountBadge),
  );
  const accountUserId = accountScope?.accountUserId ?? null;
  const hasMountedClientRef = useRef(false);

  useEffect(() => {
    onMobileKeyboardOpenChange?.(mobileTextOpen);
  }, [mobileTextOpen, onMobileKeyboardOpenChange]);

  useEffect(() => {
    if (loadedZoomServerId === machine.serverId) return;
    const savedZoom = loadRemoteDesktopZoomPreference(machine.serverId);
    setRawViewScale(savedZoom?.viewScale ?? 'fit');
    setViewport(
      savedZoom
        ? {
            ...INITIAL_REMOTE_DESKTOP_VIEWPORT,
            scale: Math.max(REMOTE_DESKTOP_MIN_ZOOM, Math.min(REMOTE_DESKTOP_MAX_ZOOM, savedZoom.scale)),
          }
        : INITIAL_REMOTE_DESKTOP_VIEWPORT,
    );
    setLoadedZoomServerId(machine.serverId);
  }, [loadedZoomServerId, machine.serverId]);

  useEffect(() => {
    if (loadedZoomServerId !== machine.serverId) return;
    saveRemoteDesktopZoomPreference(machine.serverId, {
      viewScale,
      scale: viewport.scale,
    });
  }, [loadedZoomServerId, machine.serverId, viewScale, viewport.scale]);

  useEffect(() => {
    setTargetOsPref(loadKvmTargetOsPreference(machine.serverId));
    setTargetOsPromptDismissed(false);
  }, [machine.serverId]);

  useEffect(() => {
    const initialCodec = loadKvmCodecPreference(machine.serverId) ?? KVM_VIDEO_CODEC.H264;
    const initialCaps = (machine.capabilities ?? []).filter((c): c is typeof c & string => typeof c === 'string') as never[];
    if (hasMountedClientRef.current) {
      setHeldModifiers([]);
      clearTouchRingDrag();
      setSnapshot({
        connectionState: 'connecting',
        streamState: KVM_STREAM_STATE.IDLE,
        capabilities: initialCaps,
        hasLiveCapabilities: false,
        requestedCodec: initialCodec,
        targetOs: null,
        width: 0,
        height: 0,
        fps: 0,
        measuredFps: 0,
        bitrateBps: 0,
        bytesSent: 0,
        bytesReceived: 0,
        totalBytes: 0,
        droppedFrames: 0,
        rttMs: null,
        connectedAt: null,
        firstFramePresented: false,
        codecFallbackReason: null,
        error: null,
        message: null,
        reconnectAttempt: 0,
        reconnectCount: 0,
      });
    } else {
      hasMountedClientRef.current = true;
    }
    const deps: KvmClientDeps = {
      serverId: machine.serverId,
      ...(accountScope?.accountUserId !== undefined ? { accountUserId: accountScope.accountUserId } : {}),
      initialCapabilities: initialCaps,
      initialCodec,
      onSnapshot: (next) => setSnapshot(next),
      onAuthorityLost: () => onAuthorityLost?.(),
      onMsdEvent: (msg) => {
        if (msg.ok && msg.result) {
          const parsed = parseKvmMsdState(msg.result);
          if (msg.action === KVM_MSD_ACTION.LIST || msg.action === KVM_MSD_ACTION.STATUS || parsed.images.length > 0 || parsed.connected) {
            setMsdState(parsed);
          }
          setMsdError(null);
          setMsdErrorCode(null);
        } else if (!msg.ok) {
          setMsdErrorCode(msg.error ?? KVM_ERROR.KVM_UNAVAILABLE);
          setMsdError(formatKvmErrorMessage(msg.error, msg.message, 'kvm.msd_failed', t));
        }
      },
      onAtxEvent: (msg) => {
        if (msg.ok && msg.result) {
          setAtxState(parseKvmAtxState(msg.result));
          setAtxError(null);
        } else if (!msg.ok) {
          setAtxError(formatKvmErrorMessage(msg.error, msg.message, 'kvm.atx_failed', t));
        }
      },
    };
    const client = clientFactory ? clientFactory(deps) : new KvmRemoteDesktopClient(deps);
    clientRef.current = client;
    client.attachCanvas(canvasRef.current);
    client.start();
    return () => {
      activeMousePointersRef.current.clear();
      clearTrackedKeyboardState();
      clearTouchRingDrag();
      client.dispose();
      if (clientRef.current === client) clientRef.current = null;
    };
  }, [machine.serverId, accountUserId]);

  useEffect(() => {
    clientRef.current?.attachCanvas(canvasRef.current);
  }, []);

  useEffect(() => {
    if (!inputEnabled) {
      activeMousePointersRef.current.clear();
      clearTrackedKeyboardState();
      clearTouchRingDrag();
      setHeldModifiers([]);
      clientRef.current?.sendReleaseAll();
    }
  }, [inputEnabled, clearTrackedKeyboardState, clearTouchRingDrag]);

  useEffect(() => {
    if (wireModifiersDownRef.current.size > 0 || syntheticCommandControlRef.current) {
      clearTrackedKeyboardState();
      clientRef.current?.sendReleaseAll();
    }
  }, [effectiveTargetPlatform, clearTrackedKeyboardState]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const handleVisibilityOrBlur = () => {
      if (document.visibilityState === 'hidden' || wireModifiersDownRef.current.size > 0 || syntheticCommandControlRef.current) {
        activeMousePointersRef.current.clear();
        clearTrackedKeyboardState();
        clientRef.current?.sendReleaseAll();
      }
    };
    window.addEventListener('blur', handleVisibilityOrBlur);
    document.addEventListener('visibilitychange', handleVisibilityOrBlur);
    return () => {
      window.removeEventListener('blur', handleVisibilityOrBlur);
      document.removeEventListener('visibilitychange', handleVisibilityOrBlur);
    };
  }, [clearTrackedKeyboardState]);

  useEffect(() => {
    if (!surfaceOperable) {
      setQuickInputOpen(false);
    }
  }, [surfaceOperable]);

  useEffect(() => {
    if (!isSurfaceVisible || !inputActive) {
      setMsdDrawerOpen(false);
    }
  }, [isSurfaceVisible, inputActive]);

  useEffect(() => {
    if (!toastText) return;
    const timer = setTimeout(() => setToastText(null), 2_200);
    return () => clearTimeout(timer);
  }, [toastText]);

  useEffect(() => {
    if (snapshot.connectionState !== 'connected' || snapshot.connectedAt === null || !isSurfaceVisible) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const arm = () => {
      stopTimer();
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      setDurationNowMs(Date.now());
      timer = setInterval(() => {
        setDurationNowMs(Date.now());
      }, 1_000);
    };
    arm();
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', arm);
    }
    return () => {
      stopTimer();
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', arm);
      }
    };
  }, [snapshot.connectionState, snapshot.connectedAt, isSurfaceVisible]);

  const mapClientToNormalized = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    if (!canvas || !stage) return null;
    const rect = canvas.getBoundingClientRect();
    const metrics = resolveCssZoomMetrics(document, window, stage);
    const rectPt = clientPointToRectSpace(clientX, clientY, metrics);
    return mapRemoteDesktopVideoPoint({
      clientX: rectPt.x,
      clientY: rectPt.y,
      viewportLeft: rect.left,
      viewportTop: rect.top,
      viewportWidth: rect.width,
      viewportHeight: rect.height,
      videoWidth: snapshot.width || canvas.width || 1,
      videoHeight: snapshot.height || canvas.height || 1,
    });
  }, [snapshot.height, snapshot.width]);

  const mapStagePointToNormalized = useCallback((stageLocalX: number, stageLocalY: number) => {
    const stage = stageRef.current;
    if (!stage) return null;
    const rect = stage.getBoundingClientRect();
    return mapClientToNormalized(rect.left + stageLocalX, rect.top + stageLocalY);
  }, [mapClientToNormalized]);

  const clampCurrentViewport = useCallback((next: RemoteDesktopViewport) => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return next;
    const stageRect = stage.getBoundingClientRect();
    const baseW = canvas.clientWidth || stageRect.width;
    const baseH = canvas.clientHeight || stageRect.height;
    return clampRemoteDesktopViewport(next, {
      stageWidth: stageRect.width,
      stageHeight: stageRect.height,
      contentWidth: baseW,
      contentHeight: baseH,
    });
  }, []);

  const pasteLocalClipboard = useCallback(async () => {
    if (!inputEnabled) return;
    let text = '';
    try {
      const pcBridge = getPcAppBridge();
      if (typeof pcBridge?.clipboard?.readText === 'function') {
        text = (await pcBridge.clipboard.readText()) ?? '';
      } else if (typeof navigator?.clipboard?.readText === 'function') {
        text = (await navigator.clipboard.readText()) ?? '';
      }
    } catch {
      text = '';
    }
    if (text && clientRef.current?.sendTypeText(text, resolvedTargetOs)) {
      setToastText(t('remote_desktop.clipboard_pasted'));
    }
  }, [inputEnabled, resolvedTargetOs, t]);

  const sendComputerKeyboardKey = useCallback((keySpec: RemoteDesktopChordKey, modifiers: { control: boolean; alt: boolean }) => {
    if (!inputEnabled || !clientRef.current) return;
    if (modifiers.control || modifiers.alt) {
      const keys = [
        ...(modifiers.control ? ['ControlLeft'] : []),
        ...(modifiers.alt ? ['AltLeft'] : []),
        keySpec.code,
      ];
      clientRef.current.sendKeyCombo(keys);
    } else {
      clientRef.current.sendKey(keySpec.code, KVM_INPUT_STATE.CLICK);
    }
  }, [inputEnabled]);

  const closeMobileKeyboard = useCallback(() => {
    if (heldModifiers.length > 0 && clientRef.current) {
      releaseHeldMobileModifiers(heldModifiers, heldModifiers, (code, _key, down) => {
        clientRef.current?.sendKey(code, down ? KVM_INPUT_STATE.PRESSED : KVM_INPUT_STATE.RELEASED);
      });
      setHeldModifiers([]);
    }
    setMobileTextOpen(false);
  }, [heldModifiers]);

  const commitHeldModifiers = useCallback((next: readonly HeldMobileModifier[]) => {
    setHeldModifiers([...next]);
  }, []);

  const handleStagePointerDown = (event: PointerEvent) => {
    if (isPointOverRemoteDesktopOverlay(event.clientX, event.clientY)) return;
    stageRef.current?.focus();

    if (event.pointerType === 'touch') {
      touchPointsRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (touchPointsRef.current.size === 2 && stageRef.current) {
        const pts = [...touchPointsRef.current.values()];
        const dx = pts[1]!.x - pts[0]!.x;
        const dy = pts[1]!.y - pts[0]!.y;
        const stageRect = stageRef.current.getBoundingClientRect();
        pinchStartRef.current = {
          viewport,
          dist: Math.hypot(dx, dy) || 1,
          midX: (pts[0]!.x + pts[1]!.x) / 2 - stageRect.left,
          midY: (pts[0]!.y + pts[1]!.y) / 2 - stageRect.top,
        };
        panStartRef.current = null;
        return;
      }
      if (viewport.scale > 1) {
        panStartRef.current = {
          clientX: event.clientX,
          clientY: event.clientY,
          vpX: viewport.x,
          vpY: viewport.y,
        };
      }
      return;
    }

    if (!inputEnabled) return;
    const pt = mapClientToNormalized(event.clientX, event.clientY);
    if (!pt) return;
    const btn = mouseButtonFromDom(event.button);
    try {
      (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore pointer capture errors on synthetic events.
    }
    activeMousePointersRef.current.set(event.pointerId, btn);
    clientRef.current?.sendMouseButton(
      btn,
      KVM_INPUT_STATE.PRESSED,
      pt.x,
      pt.y,
    );
  };

  const handleStagePointerMove = (event: PointerEvent) => {
    const hasCapturedPointer = activeMousePointersRef.current.has(event.pointerId);
    if (!hasCapturedPointer && isPointOverRemoteDesktopOverlay(event.clientX, event.clientY)) return;

    if (event.pointerType === 'touch') {
      if (!touchPointsRef.current.has(event.pointerId)) return;
      touchPointsRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (touchPointsRef.current.size === 2 && pinchStartRef.current && stageRef.current) {
        const pts = [...touchPointsRef.current.values()];
        const dx = pts[1]!.x - pts[0]!.x;
        const dy = pts[1]!.y - pts[0]!.y;
        const dist = Math.hypot(dx, dy) || 1;
        const nextScale = Math.max(
          REMOTE_DESKTOP_MIN_ZOOM,
          Math.min(REMOTE_DESKTOP_MAX_ZOOM, pinchStartRef.current.viewport.scale * (dist / pinchStartRef.current.dist)),
        );
        const stageRect = stageRef.current.getBoundingClientRect();
        const midX = (pts[0]!.x + pts[1]!.x) / 2 - stageRect.left;
        const midY = (pts[0]!.y + pts[1]!.y) / 2 - stageRect.top;
        const baseW = canvasRef.current?.clientWidth || stageRect.width;
        const baseH = canvasRef.current?.clientHeight || stageRect.height;
        setViewport(viewportFromRemoteDesktopPinch(
          pinchStartRef.current.viewport,
          { x: pinchStartRef.current.midX, y: pinchStartRef.current.midY },
          { x: midX, y: midY },
          nextScale,
          { stageWidth: stageRect.width, stageHeight: stageRect.height, contentWidth: baseW, contentHeight: baseH },
        ));
        return;
      }
      if (panStartRef.current) {
        const dx = event.clientX - panStartRef.current.clientX;
        const dy = event.clientY - panStartRef.current.clientY;
        setViewport((cur) => clampCurrentViewport({
          ...cur,
          x: panStartRef.current!.vpX + dx,
          y: panStartRef.current!.vpY + dy,
        }));
      }
      return;
    }

    if (!inputEnabled) return;
    const pt = mapClientToNormalized(event.clientX, event.clientY);
    if (!pt) return;
    clientRef.current?.sendMouseMoveAbs(pt.x, pt.y);
  };

  const handleStagePointerUp = (event: PointerEvent, cancel = false) => {
    if (event.pointerType === 'touch') {
      touchPointsRef.current.delete(event.pointerId);
      if (touchPointsRef.current.size < 2) pinchStartRef.current = null;
      if (touchPointsRef.current.size === 0) panStartRef.current = null;
      return;
    }
    const trackedBtn = activeMousePointersRef.current.get(event.pointerId);
    activeMousePointersRef.current.delete(event.pointerId);
    try {
      const targetEl = event.currentTarget as HTMLElement;
      if (targetEl?.hasPointerCapture?.(event.pointerId)) {
        targetEl.releasePointerCapture?.(event.pointerId);
      }
    } catch {
      // Ignore pointer capture release errors.
    }
    if (trackedBtn) {
      if (snapshot.connectionState !== 'connected' || !surfaceOperable) return;
      const pt = mapClientToNormalized(event.clientX, event.clientY);
      clientRef.current?.sendMouseButton(
        trackedBtn,
        KVM_INPUT_STATE.RELEASED,
        pt?.x,
        pt?.y,
      );
      return;
    }
    if (!inputEnabled || cancel) return;
    const pt = mapClientToNormalized(event.clientX, event.clientY);
    if (!pt) return;
    clientRef.current?.sendMouseButton(
      mouseButtonFromDom(event.button),
      KVM_INPUT_STATE.RELEASED,
      pt.x,
      pt.y,
    );
  };

  const handleStageWheel = (event: WheelEvent) => {
    if (event.ctrlKey && stageRef.current) {
      event.preventDefault();
      const stageRect = stageRef.current.getBoundingClientRect();
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      const anchor = {
        x: event.clientX - stageRect.left,
        y: event.clientY - stageRect.top,
      };
      const baseW = canvasRef.current?.clientWidth || stageRect.width;
      const baseH = canvasRef.current?.clientHeight || stageRect.height;
      setViewport((cur) => {
        const nextScale = Math.max(
          REMOTE_DESKTOP_MIN_ZOOM,
          Math.min(REMOTE_DESKTOP_MAX_ZOOM, cur.scale * factor),
        );
        return viewportFromRemoteDesktopPinch(
          cur,
          anchor,
          anchor,
          nextScale,
          { stageWidth: stageRect.width, stageHeight: stageRect.height, contentWidth: baseW, contentHeight: baseH },
        );
      });
      return;
    }
    if (!inputEnabled) return;
    event.preventDefault();
    const pt = mapClientToNormalized(event.clientX, event.clientY);
    clientRef.current?.sendMouseWheel(
      normalizeWheelDelta(event.deltaX, event.deltaMode),
      normalizeWheelDelta(event.deltaY, event.deltaMode),
      pt?.x,
      pt?.y,
    );
  };

  const handleStageKey = (event: KeyboardEvent, down: boolean) => {
    if (!inputEnabled || !clientRef.current) return;
    const client = clientRef.current;
    const code = event.code || event.key;
    const hasGetMod = typeof event.getModifierState === 'function';
    const authoritativeEvent = {
      code,
      key: event.key,
      ctrlKey: hasGetMod ? event.getModifierState('Control') : Boolean(event.ctrlKey),
      altKey: hasGetMod ? event.getModifierState('Alt') : Boolean(event.altKey),
      shiftKey: hasGetMod ? event.getModifierState('Shift') : Boolean(event.shiftKey),
      metaKey: hasGetMod ? event.getModifierState('Meta') : Boolean(event.metaKey),
    };
    const controllerPlatform = readControllerPlatform();
    const commandBridge = remoteDesktopCommandBridge(controllerPlatform, effectiveTargetPlatform);
    const mapped = mapRemoteDesktopKeyboardEvent(
      authoritativeEvent,
      controllerPlatform,
      effectiveTargetPlatform,
    );
    if (!mapped) {
      // Non-Apple controller's local Meta/Windows key is intentionally not forwarded.
      return;
    }

    if (consumedPasteKeyCodesRef.current.has(code)) {
      if (!down) consumedPasteKeyCodesRef.current.delete(code);
      return;
    }
    const isPasteShortcut = down
      && !authoritativeEvent.altKey
      && !authoritativeEvent.shiftKey
      && (authoritativeEvent.metaKey || authoritativeEvent.ctrlKey)
      && (code === 'KeyV' || event.key.toLowerCase() === 'v');
    if (isPasteShortcut) {
      // Allow browser onPaste event to deliver clipboard text cleanly without double-pasting
      // and release any held modifiers so pasted input never collides with a stuck Ctrl/Cmd.
      releaseWireModifiersForChord();
      consumedPasteKeyCodesRef.current.add(code);
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    if (!down && translatedKeyCodesRef.current.delete(code)) {
      return;
    }
    if (down) {
      const translated = translateRemoteDesktopShortcut(
        authoritativeEvent,
        controllerPlatform,
        effectiveTargetPlatform,
      );
      if (translated) {
        releaseWireModifiersForChord();
        translatedKeyCodesRef.current.add(code);
        if (typeof client.tapChords === 'function') {
          client.tapChords(translated);
        } else {
          for (const chord of translated) {
            const keys = chord.map((k) => k.code);
            if (keys.length === 1) client.sendKey(keys[0]!, KVM_INPUT_STATE.CLICK);
            else if (keys.length > 1) client.sendKeyCombo(keys);
          }
        }
        return;
      }
    }

    const sendModDown = (wireCode: string) => {
      if (!wireModifiersDownRef.current.has(wireCode)) {
        const sent = client.sendKey(wireCode, KVM_INPUT_STATE.PRESSED);
        if (sent !== false) wireModifiersDownRef.current.add(wireCode);
      }
    };
    const sendModUp = (wireCode: string) => {
      if (wireModifiersDownRef.current.delete(wireCode)) {
        client.sendKey(wireCode, KVM_INPUT_STATE.RELEASED);
      }
    };

    const modKind = remoteDesktopModifierKind(code);
    const isCommandEvent = code === 'MetaLeft' || code === 'MetaRight';
    if (modKind !== null) {
      if (down) {
        physicalModifierMapRef.current.set(code, mapped.code);
        if (isCommandEvent && mapped.usesCommandBridge && syntheticCommandControlRef.current) {
          syntheticCommandControlRef.current = false;
        }
        sendModDown(mapped.code);
      } else {
        const prevWireCode = physicalModifierMapRef.current.get(code) ?? mapped.code;
        physicalModifierMapRef.current.delete(code);
        sendModUp(prevWireCode);
        if (isCommandEvent && mapped.usesCommandBridge && syntheticCommandControlRef.current) {
          sendModUp(commandBridge.code);
          syntheticCommandControlRef.current = false;
        }
      }
      return;
    }

    if (down && mapped.usesCommandBridge && authoritativeEvent.metaKey
      && !wireModifiersDownRef.current.has(commandBridge.code)) {
      sendModDown(commandBridge.code);
      syntheticCommandControlRef.current = wireModifiersDownRef.current.has(commandBridge.code);
    } else if (down && !mapped.usesCommandBridge && effectiveTargetPlatform === KVM_TARGET_OS.MACOS
      && authoritativeEvent.ctrlKey
      && !wireModifiersDownRef.current.has('MetaLeft')
      && !wireModifiersDownRef.current.has('MetaRight')) {
      sendModDown('MetaLeft');
      syntheticCommandControlRef.current = wireModifiersDownRef.current.has('MetaLeft');
    } else if (!authoritativeEvent.metaKey && mapped.usesCommandBridge && syntheticCommandControlRef.current) {
      sendModUp(commandBridge.code);
      syntheticCommandControlRef.current = false;
    } else if (!authoritativeEvent.ctrlKey && !mapped.usesCommandBridge && effectiveTargetPlatform === KVM_TARGET_OS.MACOS && syntheticCommandControlRef.current) {
      sendModUp('MetaLeft');
      syntheticCommandControlRef.current = false;
    }

    if (down) {
      if (authoritativeEvent.shiftKey
        && !wireModifiersDownRef.current.has('ShiftLeft')
        && !wireModifiersDownRef.current.has('ShiftRight')) {
        sendModDown('ShiftLeft');
      }
      if (authoritativeEvent.altKey
        && !wireModifiersDownRef.current.has('AltLeft')
        && !wireModifiersDownRef.current.has('AltRight')) {
        sendModDown('AltLeft');
      }
    }

    client.sendKey(mapped.code, down ? KVM_INPUT_STATE.PRESSED : KVM_INPUT_STATE.RELEASED);

    if (!down && mapped.usesCommandBridge && !authoritativeEvent.metaKey && syntheticCommandControlRef.current) {
      sendModUp(commandBridge.code);
      syntheticCommandControlRef.current = false;
    }
  };

  const handleTouchRingDown = (event: PointerEvent) => {
    event.stopPropagation();
    if (!inputEnabled) return;
    if (ringDragRef.current?.longPressTimer) {
      clearTimeout(ringDragRef.current.longPressTimer);
    }
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    const timer = setTimeout(() => {
      if (
        !inputEnabledRef.current
        || !ringDragRef.current
        || ringDragRef.current.pointerId !== event.pointerId
        || ringDragRef.current.moved
      ) return;
      ringDragRef.current.firedRight = true;
      setTouchRingArmed(true);
      const norm = mapStagePointToNormalized(virtualMouse.x, virtualMouse.y);
      if (norm) clientRef.current?.sendMouseButton(KVM_MOUSE_BUTTON.RIGHT, KVM_INPUT_STATE.CLICK, norm.x, norm.y);
    }, 450);
    ringDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      longPressTimer: timer,
      firedRight: false,
    };
  };

  const handleTouchRingMove = (event: PointerEvent) => {
    const drag = ringDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !stageRef.current) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.hypot(dx, dy) > 4) {
      drag.moved = true;
      if (drag.longPressTimer) {
        clearTimeout(drag.longPressTimer);
        drag.longPressTimer = null;
      }
    }
    drag.startX = event.clientX;
    drag.startY = event.clientY;
    const rect = stageRef.current.getBoundingClientRect();
    const nextX = Math.max(0, Math.min(rect.width, virtualMouse.x + dx));
    const nextY = Math.max(0, Math.min(rect.height, virtualMouse.y + dy));
    setVirtualMouse({ x: nextX, y: nextY });
    const norm = mapStagePointToNormalized(nextX, nextY);
    if (norm && inputEnabled) clientRef.current?.sendMouseMoveAbs(norm.x, norm.y);
  };

  const handleTouchRingUp = (event: PointerEvent, cancel = false) => {
    const drag = ringDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.longPressTimer) clearTimeout(drag.longPressTimer);
    ringDragRef.current = null;
    setTouchRingArmed(false);
    if (!cancel && !drag.moved && !drag.firedRight && inputEnabled) {
      const norm = mapStagePointToNormalized(virtualMouse.x, virtualMouse.y);
      if (norm) clientRef.current?.sendMouseButton(KVM_MOUSE_BUTTON.LEFT, KVM_INPUT_STATE.CLICK, norm.x, norm.y);
    }
  };

  const onVirtualMouseButton = (event: PointerEvent, button: VirtualMouseBarButton, down: boolean) => {
    event.stopPropagation();
    if (!inputEnabled) return;
    const norm = mapStagePointToNormalized(virtualMouse.x, virtualMouse.y);
    clientRef.current?.sendMouseButton(
      button === 'right' ? KVM_MOUSE_BUTTON.RIGHT : KVM_MOUSE_BUTTON.LEFT,
      down ? KVM_INPUT_STATE.PRESSED : KVM_INPUT_STATE.RELEASED,
      norm?.x,
      norm?.y,
    );
  };

  const webCodecsSupported = isWebCodecsH264Supported();
  const h264Selectable = h264AllowedByDevice && webCodecsSupported;

  const backendLabel = snapshot.backend
    ? t(`kvm.backend_${snapshot.backend}`, { defaultValue: snapshot.backend })
    : t('kvm.backend_auto');
  const encoderLabel = snapshot.encoder
    ? t(`kvm.encoder_${snapshot.encoder}`, { defaultValue: snapshot.encoder })
    : null;
  const codecLabel = snapshot.activeCodec
    ? t(`kvm.codec_${snapshot.activeCodec}`, { defaultValue: snapshot.activeCodec.toUpperCase() })
    : t(`kvm.codec_${snapshot.requestedCodec}`, { defaultValue: snapshot.requestedCodec.toUpperCase() });
  const fpsDisplay = snapshot.measuredFps > 0 ? snapshot.measuredFps : snapshot.fps;
  const totalTrafficBytes = addTrafficBytes(snapshot.bytesSent, snapshot.bytesReceived);
  const hasTrafficMeasurement = snapshot.bytesSent > 0 || snapshot.bytesReceived > 0;
  const bitrateDisplay = snapshot.bitrateBps > 0 ? formatKvmBitrate(snapshot.bitrateBps) : null;
  const trafficDisplay = totalTrafficBytes > 0 ? formatRemoteDesktopBytes(totalTrafficBytes) : null;
  const isConnected = snapshot.connectionState === 'connected';
  const targetOsLabel = (os: KvmTargetOs) => t(`kvm.target_os_${os}`);
  const targetOsAutoLabel = snapshot.targetOs
    ? t('kvm.target_os_auto_detected', { os: targetOsLabel(snapshot.targetOs) })
    : t('kvm.target_os_auto');
  const showTargetOsPrompt = Boolean(
    isConnected
    && snapshot.hasLiveCapabilities
    && snapshot.targetOs === null
    && targetOsPref === 'auto'
    && !targetOsPromptDismissed,
  );
  const h264UnavailableFallback = snapshot.hasLiveCapabilities
    && !h264AllowedByDevice
    && userSelectedCodec !== KVM_VIDEO_CODEC.MJPEG
    && snapshot.activeCodec === KVM_VIDEO_CODEC.MJPEG;
  const footerViewerCount = typeof snapshot.viewerCount === 'number'
    ? snapshot.viewerCount
    : (isConnected ? 1 : 0);
  const footerControllerCount = isConnected && inputEnabled ? 1 : 0;
  const footerRoute = isConnected ? 'WS' : '—';
  const footerStateLabel = (() => {
    if (isConnected) {
      return (snapshot.streamState === KVM_STREAM_STATE.STREAMING || snapshot.firstFramePresented)
        ? t('kvm.state_connected')
        : t('remote_desktop.state.connecting');
    }
    if (snapshot.connectionState === 'reconnecting') return t('remote_desktop.state.reconnecting');
    if (snapshot.connectionState === 'error') return t('remote_desktop.state.failed');
    if (snapshot.connectionState === 'closed') return t('remote_desktop.state.stopped');
    return t('remote_desktop.state.connecting');
  })();
  const durationSeconds = snapshot.connectedAt !== null
    ? Math.max(0, Math.floor(((isConnected ? durationNowMs : snapshot.connectedAt) - snapshot.connectedAt) / 1_000))
    : 0;
  const advertisedCapsVersion = snapshot.capabilities.length > 0
    ? snapshot.capabilities.join(', ')
    : KVM_CAPABILITY.AIKVM;
  const tierLabel = snapshot.performanceTier === KVM_PERFORMANCE_TIER.CONSTRAINED
    ? t('kvm.tier_constrained')
    : (snapshot.performanceTier === KVM_PERFORMANCE_TIER.STANDARD
        ? t('kvm.tier_standard')
        : t('kvm.diag_unknown'));
  const encodePathLabel = encoderLabel ? `${codecLabel} (${encoderLabel})` : codecLabel;

  const diag = snapshot.diagnostics ?? null;
  const fallbackSubsystem = (
    ready: boolean,
    errCode?: KvmErrorCode,
  ): KvmSubsystemDiagnostic => ({
    status: ready ? KVM_DIAG_STATUS.OK : KVM_DIAG_STATUS.UNAVAILABLE,
    ...(errCode ? { code: errCode } : {}),
  });
  const videoDiag: KvmSubsystemDiagnostic = diag?.video ?? fallbackSubsystem(
    effectiveCaps.videoMjpeg || effectiveCaps.videoH264,
    snapshot.error === KVM_ERROR.NO_SIGNAL
      || snapshot.error === KVM_ERROR.CAPTURE_DEVICE_NOT_FOUND
      || snapshot.error === KVM_ERROR.WEBRTC_SESSION_REQUIRED
      ? snapshot.error
      : undefined,
  );
  const hidDiag: KvmSubsystemDiagnostic = diag?.hid ?? fallbackSubsystem(
    effectiveCaps.hid,
    !effectiveCaps.hid ? KVM_ERROR.HID_UNAVAILABLE : undefined,
  );
  const msdDiag: KvmSubsystemDiagnostic = diag?.msd ?? fallbackSubsystem(
    effectiveCaps.msd,
    !effectiveCaps.msd ? KVM_ERROR.MSD_UNAVAILABLE_NON_OTG : undefined,
  );
  const atxDiag: KvmSubsystemDiagnostic = diag?.atx ?? fallbackSubsystem(
    effectiveCaps.atx,
    !effectiveCaps.atx ? KVM_ERROR.ATX_UNAVAILABLE : undefined,
  );
  const diagHints: KvmDiagHint[] = (() => {
    const out: KvmDiagHint[] = [];
    const push = (h: KvmDiagHint) => {
      if (!out.includes(h)) out.push(h);
    };
    if (diag?.hints) {
      for (const h of diag.hints) push(h);
    } else {
      if (snapshot.error === KVM_ERROR.NO_SIGNAL) push(KVM_DIAG_HINT.NO_SIGNAL_EDID);
      if (snapshot.error === KVM_ERROR.CAPTURE_DEVICE_NOT_FOUND) push(KVM_DIAG_HINT.WRONG_PORT_OR_NO_CAPTURE);
      if (snapshot.error === KVM_ERROR.AUTH_FAILED) push(KVM_DIAG_HINT.AUTH_FAILED);
      if (snapshot.error === KVM_ERROR.BACKEND_UNREACHABLE) push(KVM_DIAG_HINT.BACKEND_UNREACHABLE);
      if (snapshot.error === KVM_ERROR.WEBRTC_SESSION_REQUIRED) push(KVM_DIAG_HINT.WEBRTC_SESSION_REQUIRED);
      if (!effectiveCaps.msd) push(KVM_DIAG_HINT.NON_OTG_MSD);
      if (!effectiveCaps.atx) push(KVM_DIAG_HINT.ATX_UNAVAILABLE);
      if (!effectiveCaps.hid) push(KVM_DIAG_HINT.HID_DEVICE_MISSING);
      if (snapshot.performanceTier === KVM_PERFORMANCE_TIER.CONSTRAINED) push(KVM_DIAG_HINT.CONSTRAINED_ENCODER);
    }
    return out;
  })();
  const diagRows: Array<{ key: 'video' | 'hid' | 'msd' | 'atx'; entry: KvmSubsystemDiagnostic }> = [
    { key: 'video', entry: videoDiag },
    { key: 'hid', entry: hidDiag },
    { key: 'msd', entry: msdDiag },
    { key: 'atx', entry: atxDiag },
  ];
  const diagHasAlert = Boolean(
    snapshot.error
    || diagRows.some((r) => r.entry.status === KVM_DIAG_STATUS.ERROR || r.entry.status === KVM_DIAG_STATUS.WARNING),
  );
  const diagStatusClass = (status: KvmDiagStatus) => `is-${status}`;
  const renderDiagDetails = () => (
    <>
      <div class="kvm-diag-grid">
        {diagRows.map(({ key, entry }) => (
          <div key={key} class="kvm-diag-row">
            <span class="kvm-diag-name">{t(`kvm.diag_sub_${key}`)}</span>
            <span class={`kvm-diag-status ${diagStatusClass(entry.status)}`}>
              {t(`kvm.diag_status_${entry.status}`, { defaultValue: entry.status })}
            </span>
            {entry.mode && <span class="kvm-diag-mode">{entry.mode}</span>}
            {entry.code && (
              <span class="kvm-diag-code">
                {formatKvmErrorMessage(entry.code, entry.detail ?? entry.code, 'kvm.diag_unknown', t)}
              </span>
            )}
            {!entry.code && entry.detail && <span class="kvm-diag-detail">{entry.detail}</span>}
          </div>
        ))}
      </div>
      {diagHints.length > 0 && (
        <ul class="kvm-diag-hints">
          {diagHints.map((hint) => (
            <li key={hint}>{t(`kvm.diag_hint_${hint}`, { defaultValue: hint })}</li>
          ))}
        </ul>
      )}
    </>
  );

  const panelClass = `remote-desktop-panel kvm-remote-desktop-panel${standalone ? ' is-standalone' : ''}${embedded ? ' is-embedded' : ''}${active ? '' : ' is-inactive'}`;
  const showMacSpaceSwitcher = effectiveTargetPlatform === KVM_TARGET_OS.MACOS
    && snapshot.firstFramePresented
    && inputEnabled;
  const handleSwitchMacSpace = (direction: RemoteDesktopMacosSpaceDirection) => {
    const client = clientRef.current;
    if (!client || !inputEnabled) return;
    client.tapChords([remoteDesktopMacosSpaceSwitchChord(direction)]);
  };

  const body = (
    <section
      ref={panelRef}
      class={panelClass}
      hidden={embedded && !isSurfaceVisible}
      aria-hidden={embedded && !isSurfaceVisible ? 'true' : undefined}
      onMouseDown={() => onFocus?.()}
      data-testid={`kvm-panel-${machine.serverId}`}
    >
      <div class="remote-desktop-toolbar-shell" hidden={effectiveMenuBarHidden}>
        <div class="remote-desktop-toolbar">
          <div class="remote-desktop-toolbar-primary">
            <div class="remote-desktop-mode-switch" role="group" aria-label={t('remote_desktop.mode_label')}>
              <button
                type="button"
                aria-pressed={controlMode === 'view'}
                onClick={() => setControlMode('view')}
              >{t('remote_desktop.view_mode')}</button>
              <button
                type="button"
                aria-pressed={controlMode === 'control'}
                onClick={() => setControlMode('control')}
              >{t('remote_desktop.control_mode')}</button>
            </div>

            <div class="remote-desktop-quality-switch kvm-codec-switch" role="group" aria-label={t('kvm.codec_label')}>
              <button
                type="button"
                disabled={!autoCodecSelectable}
                aria-pressed={snapshot.requestedCodec === KVM_VIDEO_CODEC.AUTO}
                onClick={() => {
                  setUserSelectedCodec(KVM_VIDEO_CODEC.AUTO);
                  saveKvmCodecPreference(machine.serverId, KVM_VIDEO_CODEC.AUTO);
                  clientRef.current?.setRequestedCodec(KVM_VIDEO_CODEC.AUTO);
                }}
              >{t('kvm.codec_auto')}</button>
              <button
                type="button"
                disabled={!mjpegAllowedByDevice}
                title={t('kvm.mjpeg_high_traffic_warning')}
                aria-pressed={snapshot.requestedCodec === KVM_VIDEO_CODEC.MJPEG}
                onClick={() => {
                  setUserSelectedCodec(KVM_VIDEO_CODEC.MJPEG);
                  saveKvmCodecPreference(machine.serverId, KVM_VIDEO_CODEC.MJPEG);
                  clientRef.current?.setRequestedCodec(KVM_VIDEO_CODEC.MJPEG);
                  setToastText(t('kvm.mjpeg_high_traffic_warning'));
                }}
              >{t('kvm.codec_mjpeg')}</button>
              <button
                type="button"
                disabled={!h264Selectable}
                title={!h264AllowedByDevice
                  ? t('kvm.h264_unavailable_node')
                  : (!webCodecsSupported ? t('kvm.h264_fallback_webcodecs') : t('kvm.codec_h264'))}
                aria-pressed={snapshot.requestedCodec === KVM_VIDEO_CODEC.H264}
                onClick={() => {
                  setUserSelectedCodec(KVM_VIDEO_CODEC.H264);
                  saveKvmCodecPreference(machine.serverId, KVM_VIDEO_CODEC.H264);
                  clientRef.current?.setRequestedCodec(KVM_VIDEO_CODEC.H264);
                }}
              >{t('kvm.codec_h264')}</button>
            </div>

            <div
              class="remote-desktop-quality-switch kvm-target-os-switch"
              role="group"
              aria-label={t('kvm.target_os_label')}
              data-testid="kvm-target-os-selector"
            >
              <button
                type="button"
                aria-pressed={targetOsPref === 'auto'}
                onClick={() => selectTargetOsPreference('auto')}
              >{targetOsAutoLabel}</button>
              <button
                type="button"
                aria-pressed={targetOsPref === KVM_TARGET_OS.WINDOWS}
                onClick={() => selectTargetOsPreference(KVM_TARGET_OS.WINDOWS)}
              >{targetOsLabel(KVM_TARGET_OS.WINDOWS)}</button>
              <button
                type="button"
                aria-pressed={targetOsPref === KVM_TARGET_OS.MACOS}
                onClick={() => selectTargetOsPreference(KVM_TARGET_OS.MACOS)}
              >{targetOsLabel(KVM_TARGET_OS.MACOS)}</button>
              <button
                type="button"
                aria-pressed={targetOsPref === KVM_TARGET_OS.LINUX}
                onClick={() => selectTargetOsPreference(KVM_TARGET_OS.LINUX)}
              >{targetOsLabel(KVM_TARGET_OS.LINUX)}</button>
            </div>

            {!mobileDevice && showMacSpaceSwitcher && (
              <RemoteDesktopMacSpaceSwitcher
                placement={REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT.TOOLBAR}
                inputEnabled={inputEnabled}
                onSwitchSpace={handleSwitchMacSpace}
              />
            )}

            {!mobileDevice && (
              <div class="remote-desktop-view-switch" role="group" aria-label={t('remote_desktop.scale_label')}>
                <button
                  type="button"
                  aria-pressed={viewScale === 'fit'}
                  onClick={() => {
                    setRawViewScale('fit');
                    setViewport(INITIAL_REMOTE_DESKTOP_VIEWPORT);
                  }}
                >{t('remote_desktop.fit')}</button>
                <button
                  type="button"
                  aria-pressed={viewScale === 'actual'}
                  onClick={() => {
                    setRawViewScale('actual');
                    setViewport(INITIAL_REMOTE_DESKTOP_VIEWPORT);
                  }}
                >{t('remote_desktop.actual_size')}</button>
              </div>
            )}

            {(viewport.scale !== 1 || viewport.x !== 0 || viewport.y !== 0) && (
              <button
                type="button"
                class="remote-desktop-files-trigger"
                onClick={() => setViewport(INITIAL_REMOTE_DESKTOP_VIEWPORT)}
              >{t('kvm.reset_zoom')}</button>
            )}

            <div class="remote-desktop-mobile-input-switch" role="group" aria-label={t('remote_desktop.mobile_input_mode')}>
              <button
                type="button"
                aria-pressed={mobileInputMode === 'touch'}
                onClick={() => setMobileInputMode('touch')}
              >{t('remote_desktop.touch_mode')}</button>
              <button
                type="button"
                aria-pressed={mobileInputMode === 'mouse'}
                onClick={() => setMobileInputMode('mouse')}
              >{t('remote_desktop.mouse_mode')}</button>
            </div>

            {quickData && (
              <div class="remote-desktop-quick-input" ref={quickTriggerRef}>
                <button
                  type="button"
                  disabled={!inputEnabled}
                  aria-expanded={quickInputOpen}
                  onClick={() => setQuickInputOpen((v) => !v)}
                >{t('remote_desktop.quick_input')}</button>
                <QuickInputPanel
                  open={quickInputOpen}
                  onClose={() => setQuickInputOpen(false)}
                  onSelect={(txt) => {
                    if (txt) clientRef.current?.sendTypeText(txt, resolvedTargetOs);
                    setQuickInputOpen(false);
                  }}
                  onSend={(txt) => {
                    if (txt) clientRef.current?.sendTypeText(txt, resolvedTargetOs);
                    setQuickInputOpen(false);
                  }}
                  agentType="claude-code"
                  sessionName={`kvm:${machine.serverId}`}
                  data={quickData.data}
                  loaded={quickData.loaded}
                  onAddCommand={quickData.addCommand}
                  onAddPhrase={quickData.addPhrase}
                  onRemoveCommand={quickData.removeCommand}
                  onRemovePhrase={quickData.removePhrase}
                  onRemoveHistory={quickData.removeHistory}
                  onRemoveSessionHistory={quickData.removeSessionHistory}
                  onClearHistory={quickData.clearHistory}
                  onClearSessionHistory={quickData.clearSessionHistory}
                  anchorRef={quickTriggerRef}
                  quickOnly
                  portalZIndex={10090}
                />
              </div>
            )}

            <button
              type="button"
              class="remote-desktop-files-trigger"
              disabled={!inputEnabled}
              onClick={() => { void pasteLocalClipboard(); }}
            >{t('remote_desktop.paste_local_clipboard')}</button>

            <button
              type="button"
              class="remote-desktop-files-trigger kvm-msd-trigger"
              aria-expanded={msdDrawerOpen}
              onClick={toggleMsdDrawer}
            >{t('kvm.msd_title')}</button>

            <button
              ref={atxTriggerRef}
              type="button"
              class="remote-desktop-files-trigger kvm-atx-trigger"
              disabled={!surfaceOperable}
              aria-expanded={atxMenuOpen && surfaceOperable}
              onClick={toggleAtxMenu}
            >{t('kvm.atx_title')}</button>

            <button
              type="button"
              class="remote-desktop-files-trigger"
              onClick={() => {
                resetForReconnect();
                clientRef.current?.reconnect();
              }}
            >{t('kvm.reconnect')}</button>

            <span class="kvm-telemetry-pill" data-testid="kvm-telemetry">
              {backendLabel} · {encodePathLabel}
              {snapshot.performanceTier === KVM_PERFORMANCE_TIER.CONSTRAINED ? ` · ${t('kvm.tier_constrained')}` : ''}
              {snapshot.width > 0 && snapshot.height > 0 ? ` · ${snapshot.width}×${snapshot.height}` : ''}
              {fpsDisplay > 0 ? ` · ${fpsDisplay} fps` : ''}
              {bitrateDisplay ? ` · ${bitrateDisplay}` : ''}
              {trafficDisplay ? ` · ${trafficDisplay}` : ''}
            </span>

            <button
              type="button"
              class={`remote-desktop-files-trigger kvm-diag-toggle${diagOpen ? ' is-active' : ''}${diagHasAlert ? ' has-alert' : ''}`}
              data-testid="kvm-diag-toggle"
              aria-expanded={diagOpen}
              onClick={() => setDiagOpen((v) => !v)}
            >{t('kvm.diag_toggle')}</button>

            {fullscreen.supported && (
              <button
                type="button"
                class="remote-desktop-files-trigger"
                aria-pressed={fullscreen.active}
                onClick={() => { void fullscreen.toggle(); }}
              >{t(fullscreen.active ? 'remote_desktop.exit_fullscreen' : 'remote_desktop.fullscreen')}</button>
            )}

            <button
              type="button"
              class="remote-desktop-files-trigger"
              aria-label={t('common.close')}
              onClick={onClose}
            >{t('common.close')}</button>
          </div>
        </div>
        {diagOpen && (
          <div class="kvm-diag-panel" data-testid="kvm-diag-panel" role="region" aria-label={t('kvm.diag_title')}>
            <div class="kvm-diag-summary">
              <span><strong>{t('kvm.diag_backend')}:</strong> {backendLabel}</span>
              <span><strong>{t('kvm.diag_tier')}:</strong> {tierLabel}</span>
              <span><strong>{t('kvm.diag_encoding')}:</strong> {encodePathLabel}</span>
              <span><strong>{t('kvm.diag_bitrate')}:</strong> {formatKvmBitrate(snapshot.bitrateBps)}</span>
              <span><strong>{t('kvm.diag_traffic')}:</strong> {formatRemoteDesktopBytes(totalTrafficBytes)}</span>
            </div>
            {renderDiagDetails()}
          </div>
        )}
        {(toastText || snapshot.codecFallbackReason || h264UnavailableFallback) && (
          <div class="remote-desktop-clipboard-toast" role="status">
            {toastText ?? (snapshot.codecFallbackReason === 'webcodecs_unsupported'
              ? t('kvm.h264_fallback_webcodecs')
              : (snapshot.codecFallbackReason === 'decoder_failed'
                  ? t('kvm.h264_fallback_decoder')
                  : t('kvm.h264_unavailable_node')))}
          </div>
        )}
      </div>

      <KvmAtxPopover
        open={atxMenuOpen}
        surfaceOperable={surfaceOperable}
        atxAllowedByDevice={atxAllowedByDevice}
        atxTriggerRef={atxTriggerRef}
        atxState={atxState}
        atxBusy={atxBusy}
        atxError={atxError}
        atxConfirmAction={atxConfirmAction}
        setAtxConfirmAction={setAtxConfirmAction}
        onClose={() => { setAtxMenuOpen(false); setAtxConfirmAction(null); }}
        onRefresh={() => { void refreshAtx(); }}
        onRunAction={(action) => { void runAtxAction(action); }}
      />

      <div
        ref={stageRef}
        class={`remote-desktop-stage is-${viewScale} ${inputEnabled ? 'is-controlling' : 'is-viewing'}`}
        data-target-platform={effectiveTargetPlatform}
        tabIndex={inputEnabled ? 0 : -1}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={(e) => handleStagePointerUp(e, false)}
        onPointerCancel={(e) => handleStagePointerUp(e, true)}
        onLostPointerCapture={(e) => handleStagePointerUp(e, true)}
        onWheel={handleStageWheel}
        onKeyDown={(e) => handleStageKey(e, true)}
        onKeyUp={(e) => handleStageKey(e, false)}
        onBlur={() => {
          activeMousePointersRef.current.clear();
          clearTrackedKeyboardState();
          clientRef.current?.sendReleaseAll();
        }}
        onContextMenu={(e) => e.preventDefault()}
        onPaste={(e) => {
          if (!inputEnabled) return;
          const text = (e as ClipboardEvent).clipboardData?.getData('text/plain') ?? '';
          if (text) {
            e.preventDefault();
            clientRef.current?.sendTypeText(text, resolvedTargetOs);
            setToastText(t('remote_desktop.clipboard_pasted'));
          }
        }}
      >
        <canvas
          ref={canvasRef}
          class="kvm-video-canvas"
          aria-label={t('remote_desktop.video_label', { machine: machine.displayName })}
          style={{
            ...(viewScale === 'actual' && snapshot.width > 0 && snapshot.height > 0
              ? { width: `${snapshot.width}px`, height: `${snapshot.height}px` }
              : {}),
            transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.scale})`,
            transformOrigin: 'center center',
          }}
        />

        {showTargetOsPrompt && (
          <div
            class={REMOTE_DESKTOP_POINTER_OVERLAY_CLASS}
            data-testid="kvm-target-os-prompt"
            role="region"
            aria-label={t('kvm.target_os_prompt_label')}
            style={{
              position: 'absolute',
              top: '8px',
              left: '50%',
              transform: 'translateX(-50%)',
              zIndex: 36,
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '6px',
              maxWidth: 'calc(100% - 16px)',
              padding: '5px 8px',
              borderRadius: '8px',
              border: '1px solid rgb(148 163 184 / 28%)',
              background: 'rgb(9 15 26 / 92%)',
              color: '#e2e8f0',
              fontSize: '12px',
              boxShadow: '0 6px 18px rgb(0 0 0 / 48%)',
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            onKeyUp={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
          >
            <span>{t('kvm.target_os_prompt_title')}</span>
            <div class="remote-desktop-quality-switch" role="group" aria-label={t('kvm.target_os_label')}>
              <button
                type="button"
                onClick={() => selectTargetOsPreference(KVM_TARGET_OS.WINDOWS)}
              >{targetOsLabel(KVM_TARGET_OS.WINDOWS)}</button>
              <button
                type="button"
                onClick={() => selectTargetOsPreference(KVM_TARGET_OS.MACOS)}
              >{targetOsLabel(KVM_TARGET_OS.MACOS)}</button>
              <button
                type="button"
                onClick={() => selectTargetOsPreference(KVM_TARGET_OS.LINUX)}
              >{targetOsLabel(KVM_TARGET_OS.LINUX)}</button>
            </div>
            <button
              type="button"
              class="remote-desktop-files-trigger"
              onClick={() => setTargetOsPromptDismissed(true)}
            >{t('kvm.target_os_prompt_later')}</button>
          </div>
        )}

        {!snapshot.firstFramePresented && (
          <div class="remote-desktop-stage-placeholder" role="status">
            <span>
              {snapshot.connectionState === 'reconnecting'
                ? t('common.reconnecting')
                : (snapshot.error
                    ? formatKvmErrorMessage(
                        (snapshot.error === KVM_ERROR.KVM_UNAVAILABLE || snapshot.error === KVM_ERROR.STREAMER_UNAVAILABLE)
                          ? (snapshot.diagnostics?.video?.code ?? snapshot.diagnostics?.backend?.code ?? snapshot.error)
                          : snapshot.error,
                        snapshot.message,
                        'kvm.connecting',
                        t,
                      )
                    : t('kvm.connecting'))}
            </span>
            {(snapshot.connectionState === 'error'
              || snapshot.connectionState === 'reconnecting'
              || snapshot.streamState === KVM_STREAM_STATE.ERROR
              || snapshot.streamState === KVM_STREAM_STATE.UNAVAILABLE) && (
              <button type="button" onClick={() => clientRef.current?.reconnect()}>
                {t('kvm.reconnect')}
              </button>
            )}
          </div>
        )}

        {mobileInputMode === 'mouse' && (
          <>
            <div
              class="remote-desktop-virtual-pointer"
              aria-hidden="true"
              style={{ left: `${virtualMouse.x}px`, top: `${virtualMouse.y}px` }}
            />
            <RemoteDesktopVirtualMouseBar
              inputEnabled={inputEnabled}
              onButtonPointer={onVirtualMouseButton}
              onWheelPointerDown={(e) => {
                e.stopPropagation();
                if (inputEnabled) clientRef.current?.sendMouseWheel(0, -3);
              }}
              onHandlePointerDown={(e) => {
                e.stopPropagation();
                (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
                virtualMouseDragRef.current = { pointerId: e.pointerId, lastX: e.clientX, lastY: e.clientY };
              }}
              onPointerMove={(e) => {
                const drag = virtualMouseDragRef.current;
                if (!drag || drag.pointerId !== e.pointerId || !stageRef.current) return;
                const rect = stageRef.current.getBoundingClientRect();
                const nextX = Math.max(0, Math.min(rect.width, virtualMouse.x + (e.clientX - drag.lastX)));
                const nextY = Math.max(0, Math.min(rect.height, virtualMouse.y + (e.clientY - drag.lastY)));
                drag.lastX = e.clientX;
                drag.lastY = e.clientY;
                setVirtualMouse({ x: nextX, y: nextY });
                const norm = mapStagePointToNormalized(nextX, nextY);
                if (norm && inputEnabled) clientRef.current?.sendMouseMoveAbs(norm.x, norm.y);
              }}
              onPointerUp={() => { virtualMouseDragRef.current = null; }}
              onPointerCancel={() => { virtualMouseDragRef.current = null; }}
              onLostPointerCapture={() => { virtualMouseDragRef.current = null; }}
            />
          </>
        )}

        {mobileInputMode === 'touch' && inputEnabled && (
          <>
            <div
              class="remote-desktop-virtual-pointer is-touch-ring-marker"
              aria-hidden="true"
              style={{ left: `${virtualMouse.x}px`, top: `${virtualMouse.y}px` }}
            />
            <button
              type="button"
              class={`remote-desktop-touch-ring ${touchRingArmed ? 'is-right' : ''}`.trim()}
              aria-label={t('remote_desktop.touch_ring')}
              style={{
                '--touch-ring-x': `${virtualMouse.x}px`,
                '--touch-ring-y': `${virtualMouse.y + 42}px`,
              }}
              onTouchStart={(e) => e.preventDefault()}
              onPointerDown={handleTouchRingDown}
              onPointerMove={handleTouchRingMove}
              onPointerUp={(e) => handleTouchRingUp(e, false)}
              onPointerCancel={(e) => handleTouchRingUp(e, true)}
              onLostPointerCapture={(e) => handleTouchRingUp(e, true)}
            />
          </>
        )}

        {mobileDevice && showMacSpaceSwitcher && !mobileTextOpen && (
          <RemoteDesktopMacSpaceSwitcher
            inputEnabled={inputEnabled}
            elevated={mobileInputMode === 'mouse'}
            onSwitchSpace={handleSwitchMacSpace}
          />
        )}

        <button
          type="button"
          class="remote-desktop-keyboard-trigger"
          aria-label={t('remote_desktop.mobile_keyboard')}
          aria-expanded={mobileTextOpen}
          disabled={!inputEnabled}
          hidden={mobileTextOpen}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            setMobileTextOpen(true);
          }}
        ><span aria-hidden="true">⌨</span></button>
      </div>

      {mobileTextOpen && (
        <MobileComputerKeyboard
          inputEnabled={inputEnabled}
          targetPlatform={effectiveTargetPlatform}
          onClose={closeMobileKeyboard}
          capitals={computerKeyboardCapitals}
          onCapitalsChange={setComputerKeyboardCapitals}
          tab={mobileKeyboardTab}
          onTabChange={setMobileKeyboardTab}
          onImeText={(text) => { clientRef.current?.sendTypeText(text, resolvedTargetOs); }}
          onImeEditingKey={(editingKey) => sendComputerKeyboardKey(editingKey, modifierFlagsForKeys(heldModifiers))}
          onKeyPress={(spec, held) => sendComputerKeyboardKey(spec, modifierFlagsForKeys(held))}
          onModifierKey={(code, _keyName, down) => {
            clientRef.current?.sendKey(code, down ? KVM_INPUT_STATE.PRESSED : KVM_INPUT_STATE.RELEASED);
          }}
          heldModifiers={heldModifiers}
          onHeldModifiersChange={commitHeldModifiers}
        />
      )}

      <KvmMsdDrawer
        open={msdDrawerOpen}
        isSurfaceVisible={isSurfaceVisible}
        inputActive={inputActive}
        mobileDevice={mobileDevice}
        displayName={machine.displayName}
        msdAllowedByDevice={msdAllowedByDevice}
        surfaceOperable={surfaceOperable}
        msdState={msdState}
        msdBusy={msdBusy}
        msdError={msdError}
        msdErrorCode={msdErrorCode}
        msdUrlInput={msdUrlInput}
        setMsdUrlInput={setMsdUrlInput}
        msdImageNameInput={msdImageNameInput}
        setMsdImageNameInput={setMsdImageNameInput}
        setMsdError={setMsdError}
        localUpload={localUpload}
        onUploadLocalFile={(file) => { void startLocalMsdUpload(file); }}
        onCancelLocalUpload={cancelLocalMsdUpload}
        onRefresh={() => { void refreshMsd(); }}
        onClose={() => setMsdDrawerOpen(false)}
        onRunAction={(params) => { void runMsdAction(params); }}
      />

      <footer class="remote-desktop-footer" hidden={mobileTextOpen}>
        <div class="remote-desktop-connection-summary">
          <div class="remote-desktop-stats" aria-label={t('remote_desktop.diagnostics')}>
            <span class="remote-desktop-diagnostic-machine">{machine.displayName}</span>
            <span>{footerStateLabel}</span>
            <span aria-live="polite" data-viewer-count={footerViewerCount}>{t('remote_desktop.viewers', { count: footerViewerCount })}</span>
            <span aria-live="polite" data-controller-count={footerControllerCount}>{t('remote_desktop.controllers', { count: footerControllerCount })}</span>
            <span>{t('remote_desktop.route', { route: footerRoute })}</span>
            {snapshot.width > 0 && snapshot.height > 0 && (
              <span>{snapshot.width}×{snapshot.height} · {fpsDisplay.toFixed(0)} FPS</span>
            )}
            <span title={t('kvm.diag_bitrate')}>
              {formatKvmBitrate(snapshot.bitrateBps)} · {snapshot.rttMs !== null ? `${snapshot.rttMs.toFixed(0)} ms` : '—'}
            </span>
            <span data-encoder-codec={snapshot.activeCodec ?? snapshot.requestedCodec}>
              {encodePathLabel} · {backendLabel}
            </span>
            {snapshot.performanceTier && (
              <span>{t('remote_desktop.quality', { preset: tierLabel })}</span>
            )}
            <span>{t('remote_desktop.dropped_frames', { count: snapshot.droppedFrames })}</span>
            <span>{t('remote_desktop.duration', { seconds: durationSeconds })}</span>
            <span
              data-remote-desktop-traffic
              data-bytes-sent={snapshot.bytesSent}
              data-bytes-received={snapshot.bytesReceived}
              title={t('kvm.traffic_definition')}
            >
              {hasTrafficMeasurement ? t('remote_desktop.traffic_usage', {
                sent: formatRemoteDesktopBytes(snapshot.bytesSent),
                received: formatRemoteDesktopBytes(snapshot.bytesReceived),
                total: formatRemoteDesktopBytes(totalTrafficBytes),
              }) : t('remote_desktop.traffic_pending')}
            </span>
          </div>
          <button
            type="button"
            class="remote-desktop-nerd-toggle"
            aria-label={t(nerdStatsOpen
              ? 'remote_desktop.nerd_stats_hide'
              : 'remote_desktop.nerd_stats_show')}
            aria-expanded={nerdStatsOpen}
            aria-controls={`remote-desktop-diagnostics-${machine.serverId}`}
            onClick={() => setNerdStatsOpen((open) => !open)}
          >{t('remote_desktop.nerd_stats')}</button>
        </div>
        {nerdStatsOpen && (
          <div
            id={`remote-desktop-diagnostics-${machine.serverId}`}
            class="remote-desktop-diagnostics"
            aria-label={t('remote_desktop.diagnostics')}
          >
            <span>{t('remote_desktop.reconnects', { count: snapshot.reconnectCount })}</span>
            <span>{t('remote_desktop.capability', { version: advertisedCapsVersion })}</span>
            <span>{t('kvm.diag_backend')}: {backendLabel}</span>
            <span>{t('kvm.diag_tier')}: {tierLabel}</span>
            <span>{t('kvm.diag_encoding')}: {encodePathLabel}</span>
            <span>{t('kvm.diag_bitrate')}: {formatKvmBitrate(snapshot.bitrateBps)}</span>
            <span>{t('kvm.diag_traffic')}: {formatRemoteDesktopBytes(totalTrafficBytes)}</span>
            {renderDiagDetails()}
          </div>
        )}
      </footer>
    </section>
  );

  if (embedded || standalone) return body;

  return (
    <FloatingPanel
      id={`kvm-remote-desktop:${machine.serverId}`}
      title={t('remote_desktop.title', { machine: machine.displayName })}
      onClose={onClose}
      zIndex={zIndex ?? 10020}
      onFocus={onFocus}
      defaultW={960}
      defaultH={640}
      minW={340}
      minH={260}
      className="remote-desktop-floating-shell"
      dragHandleSelector=".remote-desktop-toolbar"
    >
      {body}
    </FloatingPanel>
  );
}
