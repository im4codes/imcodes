import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import {
  KVM_ATX_ACTION,
  KVM_ERROR,
  KVM_INPUT_STATE,
  KVM_MOUSE_BUTTON,
  KVM_MSD_ACTION,
  KVM_MSD_DRIVE_MODE,
  KVM_PERFORMANCE_TIER,
  KVM_STREAM_STATE,
  KVM_VIDEO_CODEC,
  isValidKvmMsdImageUrl,
  type KvmAtxAction,
  type KvmMouseButton,
  type KvmMsdDriveMode,
} from '@shared/kvm.js';
import { mapRemoteDesktopVideoPoint } from '@shared/remote-desktop.js';
import type { RemoteDesktopPanelProps } from './RemoteDesktopPanel.js';
import {
  KvmRemoteDesktopClient,
  isWebCodecsH264Supported,
  type KvmClientDeps,
  type KvmSnapshot,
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
import { REMOTE_DESKTOP_OVERLAY_CLASS, REMOTE_DESKTOP_POINTER_OVERLAY_CLASS, isPointOverRemoteDesktopOverlay } from '../remote-desktop-pointer-overlay.js';
import { isMobileDevice, subscribeDeviceLayoutChange } from '../mobile-device.js';
import { useFullscreen } from '../hooks/useFullscreen.js';
import { formatByteSize } from '../util/byte-size.js';
import { resolveExplicitTargetAccountScope } from '../api.js';
import { getPcAppBridge } from '../native-platform.js';
import { FloatingPanel } from './FloatingPanel.js';
import { RemoteDesktopVirtualMouseBar, type VirtualMouseBarButton } from './RemoteDesktopVirtualMouseBar.js';
import {
  MobileComputerKeyboard,
  modifierFlagsForKeys,
  releaseHeldMobileModifiers,
  type HeldMobileModifier,
  type MobileKeyboardTab,
} from './MobileComputerKeyboard.js';
import { QuickInputPanel } from './QuickInputPanel.js';
import type { RemoteDesktopChordKey } from '../remote-desktop-keyboard.js';

export interface KvmRemoteDesktopViewProps extends RemoteDesktopPanelProps {
  clientFactory?: (deps: KvmClientDeps) => KvmRemoteDesktopClient;
}

export interface ParsedMsdImage {
  name: string;
  sizeBytes?: number;
  complete?: boolean;
}

export interface ParsedMsdState {
  enabled: boolean;
  connected: boolean;
  activeImage: string | null;
  mode: KvmMsdDriveMode;
  images: ParsedMsdImage[];
  storageFreeBytes?: number;
  storageSizeBytes?: number;
}

export interface ParsedAtxState {
  enabled: boolean;
  powerLed: boolean | null;
  hddLed: boolean | null;
}

export function parseKvmMsdState(raw: unknown): ParsedMsdState {
  const empty: ParsedMsdState = {
    enabled: true,
    connected: false,
    activeImage: null,
    mode: KVM_MSD_DRIVE_MODE.CDROM,
    images: [],
  };
  if (!raw || typeof raw !== 'object') return empty;
  const obj = raw as Record<string, unknown>;
  const root = (obj.result && typeof obj.result === 'object' ? obj.result : obj) as Record<string, unknown>;
  const drive = (root.drive && typeof root.drive === 'object' ? root.drive : null) as Record<string, unknown> | null;
  const storage = (root.storage && typeof root.storage === 'object' ? root.storage : null) as Record<string, unknown> | null;

  const connected = typeof drive?.connected === 'boolean'
    ? drive.connected
    : (typeof root.connected === 'boolean' ? root.connected : false);

  const rawImage = drive?.image ?? root.image;
  let activeImage: string | null = null;
  if (typeof rawImage === 'string' && rawImage.trim()) {
    activeImage = rawImage.trim();
  } else if (rawImage && typeof rawImage === 'object') {
    const imgObj = rawImage as Record<string, unknown>;
    const candidate = typeof imgObj.name === 'string'
      ? imgObj.name
      : (typeof imgObj.image === 'string' ? imgObj.image : '');
    if (candidate.trim()) activeImage = candidate.trim();
  }

  const cdromFlag = drive?.cdrom ?? root.cdrom;
  const rawMode = root.mode ?? drive?.mode;
  const mode: KvmMsdDriveMode = rawMode === KVM_MSD_DRIVE_MODE.FLASH || cdromFlag === false
    ? KVM_MSD_DRIVE_MODE.FLASH
    : KVM_MSD_DRIVE_MODE.CDROM;

  const images: ParsedMsdImage[] = [];
  const rawImages = storage?.images ?? root.images;
  if (Array.isArray(rawImages)) {
    for (const item of rawImages) {
      if (typeof item === 'string' && item.trim()) {
        images.push({ name: item.trim() });
      } else if (item && typeof item === 'object') {
        const entry = item as Record<string, unknown>;
        const name = typeof entry.name === 'string' ? entry.name : (typeof entry.image === 'string' ? entry.image : '');
        if (name.trim()) {
          images.push({
            name: name.trim(),
            ...(typeof entry.size === 'number' ? { sizeBytes: entry.size } : {}),
            ...(typeof entry.complete === 'boolean' ? { complete: entry.complete } : {}),
          });
        }
      }
    }
  } else if (rawImages && typeof rawImages === 'object') {
    for (const [name, meta] of Object.entries(rawImages as Record<string, unknown>)) {
      if (!name.trim()) continue;
      const m = (meta && typeof meta === 'object' ? meta : {}) as Record<string, unknown>;
      images.push({
        name: name.trim(),
        ...(typeof m.size === 'number' ? { sizeBytes: m.size } : {}),
        ...(typeof m.complete === 'boolean' ? { complete: m.complete } : {}),
      });
    }
  }

  return {
    enabled: root.enabled !== false,
    connected,
    activeImage,
    mode,
    images,
    ...(typeof storage?.free === 'number' ? { storageFreeBytes: storage.free } : {}),
    ...(typeof storage?.size === 'number' ? { storageSizeBytes: storage.size } : {}),
  };
}

export function parseKvmAtxState(raw: unknown): ParsedAtxState {
  if (!raw || typeof raw !== 'object') {
    return { enabled: true, powerLed: null, hddLed: null };
  }
  const obj = raw as Record<string, unknown>;
  const root = (obj.result && typeof obj.result === 'object' ? obj.result : obj) as Record<string, unknown>;
  const leds = (root.leds && typeof root.leds === 'object' ? root.leds : null) as Record<string, unknown> | null;
  return {
    enabled: root.enabled !== false,
    powerLed: typeof leds?.power === 'boolean' ? leds.power : null,
    hddLed: typeof leds?.hdd === 'boolean' ? leds.hdd : null,
  };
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
  const [snapshot, setSnapshot] = useState<KvmSnapshot>(() => ({
    connectionState: 'connecting',
    streamState: KVM_STREAM_STATE.IDLE,
    capabilities: (machine.capabilities ?? []).filter((c): c is typeof c & string => typeof c === 'string') as never[],
    hasLiveCapabilities: false,
    requestedCodec: KVM_VIDEO_CODEC.AUTO,
    width: 0,
    height: 0,
    fps: 0,
    measuredFps: 0,
    firstFramePresented: false,
    codecFallbackReason: null,
    error: null,
    message: null,
    reconnectAttempt: 0,
  }));

  const [storedZoom] = useState(() => loadRemoteDesktopZoomPreference(machine.serverId));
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
  const [msdDrawerOpen, setMsdDrawerOpen] = useState(false);
  const [atxMenuOpen, setAtxMenuOpen] = useState(false);
  const [atxConfirmAction, setAtxConfirmAction] = useState<KvmAtxAction | null>(null);

  const [msdState, setMsdState] = useState<ParsedMsdState | null>(null);
  const [msdBusy, setMsdBusy] = useState(false);
  const [msdError, setMsdError] = useState<string | null>(null);
  const [msdErrorCode, setMsdErrorCode] = useState<string | null>(null);
  const [msdUrlInput, setMsdUrlInput] = useState('');
  const [msdImageNameInput, setMsdImageNameInput] = useState('');

  const [atxState, setAtxState] = useState<ParsedAtxState | null>(null);
  const [atxBusy, setAtxBusy] = useState(false);
  const [atxError, setAtxError] = useState<string | null>(null);

  const [toastText, setToastText] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const quickTriggerRef = useRef<HTMLDivElement | null>(null);
  const atxTriggerRef = useRef<HTMLButtonElement | null>(null);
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
  const msdOpSeqRef = useRef(0);
  const atxOpSeqRef = useRef(0);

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
  const effectiveMenuBarHidden = menuBarHidden ?? false;

  const accountScope = resolveExplicitTargetAccountScope(
    machine.accountUserId,
    Boolean(machine.accountBadge),
  );

  useEffect(() => {
    onMobileKeyboardOpenChange?.(mobileTextOpen);
  }, [mobileTextOpen, onMobileKeyboardOpenChange]);

  useEffect(() => {
    saveRemoteDesktopZoomPreference(machine.serverId, {
      viewScale,
      scale: viewport.scale,
    });
  }, [machine.serverId, viewScale, viewport.scale]);

  useEffect(() => {
    const deps: KvmClientDeps = {
      serverId: machine.serverId,
      ...(accountScope?.accountUserId !== undefined ? { accountUserId: accountScope.accountUserId } : {}),
      initialCapabilities: (machine.capabilities ?? []).filter((c): c is typeof c & string => typeof c === 'string') as never[],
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
          setMsdError(msg.message ?? msg.error ?? t('kvm.msd_failed'));
        }
      },
      onAtxEvent: (msg) => {
        if (msg.ok && msg.result) {
          setAtxState(parseKvmAtxState(msg.result));
          setAtxError(null);
        } else if (!msg.ok) {
          setAtxError(msg.message ?? msg.error ?? t('kvm.atx_failed'));
        }
      },
    };
    const client = clientFactory ? clientFactory(deps) : new KvmRemoteDesktopClient(deps);
    clientRef.current = client;
    client.attachCanvas(canvasRef.current);
    client.start();
    return () => {
      activeMousePointersRef.current.clear();
      client.dispose();
      if (clientRef.current === client) clientRef.current = null;
    };
  }, [machine.serverId]);

  useEffect(() => {
    clientRef.current?.attachCanvas(canvasRef.current);
  }, []);

  useEffect(() => {
    if (!inputEnabled) {
      activeMousePointersRef.current.clear();
      clientRef.current?.sendReleaseAll();
    }
  }, [inputEnabled]);

  useEffect(() => {
    if (!surfaceOperable) {
      msdOpSeqRef.current += 1;
      atxOpSeqRef.current += 1;
      setMsdBusy(false);
      setAtxBusy(false);
      setMsdError(null);
      setAtxError(null);
      setAtxMenuOpen(false);
      setAtxConfirmAction(null);
      setQuickInputOpen(false);
    }
  }, [surfaceOperable]);

  useEffect(() => {
    if (!isSurfaceVisible || !inputActive) {
      setMsdDrawerOpen(false);
    }
  }, [isSurfaceVisible, inputActive]);

  useEffect(() => {
    if (!atxAllowedByDevice) {
      setAtxConfirmAction(null);
    }
  }, [atxAllowedByDevice]);

  useEffect(() => {
    if (!toastText) return;
    const timer = setTimeout(() => setToastText(null), 2_200);
    return () => clearTimeout(timer);
  }, [toastText]);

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

  const refreshMsd = useCallback(async () => {
    const client = clientRef.current;
    if (!client || !msdAllowedByDevice) return;
    const expectedServerId = machine.serverId;
    const expectedConnGen = client.connectionGeneration?.() ?? 0;
    const opSeq = ++msdOpSeqRef.current;
    setMsdBusy(true);
    setMsdError(null);
    setMsdErrorCode(null);
    try {
      const res = await client.sendMsdAction({ action: KVM_MSD_ACTION.LIST });
      if (
        msdOpSeqRef.current !== opSeq
        || clientRef.current !== client
        || machine.serverId !== expectedServerId
        || (client.connectionGeneration?.() ?? 0) !== expectedConnGen
      ) {
        return;
      }
      if (res.ok) {
        setMsdState(parseKvmMsdState(res.result));
      } else {
        setMsdErrorCode(res.error ?? null);
        setMsdError(res.error === KVM_ERROR.MSD_UNAVAILABLE_NON_OTG
          ? t('kvm.msd_non_otg_hint')
          : (res.message ?? res.error ?? t('kvm.msd_failed')));
      }
    } catch (err) {
      if (
        msdOpSeqRef.current === opSeq
        && clientRef.current === client
        && machine.serverId === expectedServerId
        && (client.connectionGeneration?.() ?? 0) === expectedConnGen
      ) {
        setMsdError(err instanceof Error ? err.message : t('kvm.msd_failed'));
      }
    } finally {
      if (
        msdOpSeqRef.current === opSeq
        && clientRef.current === client
        && machine.serverId === expectedServerId
        && (client.connectionGeneration?.() ?? 0) === expectedConnGen
      ) {
        setMsdBusy(false);
      }
    }
  }, [machine.serverId, msdAllowedByDevice, t]);

  const runMsdAction = useCallback(async (params: {
    action: typeof KVM_MSD_ACTION[keyof typeof KVM_MSD_ACTION];
    image?: string;
    url?: string;
    mode?: KvmMsdDriveMode;
  }) => {
    const client = clientRef.current;
    if (!client || !msdAllowedByDevice) return;
    const expectedServerId = machine.serverId;
    const expectedConnGen = client.connectionGeneration?.() ?? 0;
    const opSeq = ++msdOpSeqRef.current;
    setMsdBusy(true);
    setMsdError(null);
    setMsdErrorCode(null);
    try {
      const res = await client.sendMsdAction(params);
      if (
        msdOpSeqRef.current !== opSeq
        || clientRef.current !== client
        || machine.serverId !== expectedServerId
        || (client.connectionGeneration?.() ?? 0) !== expectedConnGen
      ) {
        return;
      }
      if (res.ok) {
        const parsed = parseKvmMsdState(res.result);
        if (params.action === KVM_MSD_ACTION.LIST || params.action === KVM_MSD_ACTION.STATUS || parsed.images.length > 0 || parsed.connected) {
          setMsdState(parsed);
        }
        if (params.action === KVM_MSD_ACTION.UPLOAD_URL || params.action === KVM_MSD_ACTION.BIND) {
          setMsdUrlInput('');
          setMsdImageNameInput('');
        }
        await refreshMsd();
      } else {
        setMsdErrorCode(res.error ?? null);
        setMsdError(res.error === KVM_ERROR.MSD_UNAVAILABLE_NON_OTG
          ? t('kvm.msd_non_otg_hint')
          : (res.message ?? res.error ?? t('kvm.msd_failed')));
      }
    } catch (err) {
      if (
        msdOpSeqRef.current === opSeq
        && clientRef.current === client
        && machine.serverId === expectedServerId
        && (client.connectionGeneration?.() ?? 0) === expectedConnGen
      ) {
        setMsdError(err instanceof Error ? err.message : t('kvm.msd_failed'));
      }
    } finally {
      if (
        msdOpSeqRef.current === opSeq
        && clientRef.current === client
        && machine.serverId === expectedServerId
        && (client.connectionGeneration?.() ?? 0) === expectedConnGen
      ) {
        setMsdBusy(false);
      }
    }
  }, [machine.serverId, msdAllowedByDevice, refreshMsd, t]);

  const refreshAtx = useCallback(async () => {
    const client = clientRef.current;
    if (!client || !surfaceOperable || !atxAllowedByDevice) return;
    const expectedServerId = machine.serverId;
    const expectedConnGen = client.connectionGeneration?.() ?? 0;
    const opSeq = ++atxOpSeqRef.current;
    setAtxBusy(true);
    setAtxError(null);
    try {
      const res = await client.sendAtxAction(KVM_ATX_ACTION.STATUS);
      if (
        atxOpSeqRef.current !== opSeq
        || clientRef.current !== client
        || machine.serverId !== expectedServerId
        || (client.connectionGeneration?.() ?? 0) !== expectedConnGen
      ) {
        return;
      }
      if (res.ok) setAtxState(parseKvmAtxState(res.result));
      else setAtxError(res.message ?? res.error ?? t('kvm.atx_failed'));
    } catch (err) {
      if (
        atxOpSeqRef.current === opSeq
        && clientRef.current === client
        && machine.serverId === expectedServerId
        && (client.connectionGeneration?.() ?? 0) === expectedConnGen
      ) {
        setAtxError(err instanceof Error ? err.message : t('kvm.atx_failed'));
      }
    } finally {
      if (
        atxOpSeqRef.current === opSeq
        && clientRef.current === client
        && machine.serverId === expectedServerId
        && (client.connectionGeneration?.() ?? 0) === expectedConnGen
      ) {
        setAtxBusy(false);
      }
    }
  }, [atxAllowedByDevice, machine.serverId, surfaceOperable, t]);

  const runAtxAction = useCallback(async (action: KvmAtxAction) => {
    const client = clientRef.current;
    if (!client || !surfaceOperable || !atxAllowedByDevice) return;
    if (client.current().connectionState !== 'connected') return;
    const expectedServerId = machine.serverId;
    const expectedConnGen = client.connectionGeneration?.() ?? 0;
    const opSeq = ++atxOpSeqRef.current;
    setAtxBusy(true);
    setAtxError(null);
    setAtxConfirmAction(null);
    try {
      const res = await client.sendAtxAction(action);
      if (
        atxOpSeqRef.current !== opSeq
        || clientRef.current !== client
        || machine.serverId !== expectedServerId
        || (client.connectionGeneration?.() ?? 0) !== expectedConnGen
      ) {
        return;
      }
      if (res.ok) {
        setToastText(t(`kvm.atx_done_${action}`));
        await refreshAtx();
      } else {
        setAtxError(res.message ?? res.error ?? t('kvm.atx_failed'));
      }
    } catch (err) {
      if (
        atxOpSeqRef.current === opSeq
        && clientRef.current === client
        && machine.serverId === expectedServerId
        && (client.connectionGeneration?.() ?? 0) === expectedConnGen
      ) {
        setAtxError(err instanceof Error ? err.message : t('kvm.atx_failed'));
      }
    } finally {
      if (
        atxOpSeqRef.current === opSeq
        && clientRef.current === client
        && machine.serverId === expectedServerId
        && (client.connectionGeneration?.() ?? 0) === expectedConnGen
      ) {
        setAtxBusy(false);
      }
    }
  }, [atxAllowedByDevice, machine.serverId, refreshAtx, surfaceOperable, t]);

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
    if (text && clientRef.current?.sendTypeText(text)) {
      setToastText(t('remote_desktop.clipboard_pasted'));
    }
  }, [inputEnabled, t]);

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
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v' && down) {
      // Allow browser onPaste event to deliver clipboard text cleanly without double-pasting.
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    clientRef.current.sendKey(
      event.code || event.key,
      down ? KVM_INPUT_STATE.PRESSED : KVM_INPUT_STATE.RELEASED,
    );
  };

  const handleTouchRingDown = (event: PointerEvent) => {
    event.stopPropagation();
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    const timer = setTimeout(() => {
      if (!ringDragRef.current || ringDragRef.current.pointerId !== event.pointerId || ringDragRef.current.moved) return;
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

  const panelClass = `remote-desktop-panel kvm-remote-desktop-panel${standalone ? ' is-standalone' : ''}${embedded ? ' is-embedded' : ''}${active ? '' : ' is-inactive'}`;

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
                onClick={() => clientRef.current?.setRequestedCodec(KVM_VIDEO_CODEC.AUTO)}
              >{t('kvm.codec_auto')}</button>
              <button
                type="button"
                disabled={!mjpegAllowedByDevice}
                aria-pressed={snapshot.requestedCodec === KVM_VIDEO_CODEC.MJPEG}
                onClick={() => clientRef.current?.setRequestedCodec(KVM_VIDEO_CODEC.MJPEG)}
              >{t('kvm.codec_mjpeg')}</button>
              <button
                type="button"
                disabled={!h264Selectable}
                title={!h264AllowedByDevice
                  ? t('kvm.h264_unavailable_node')
                  : (!webCodecsSupported ? t('kvm.h264_fallback_webcodecs') : t('kvm.codec_h264'))}
                aria-pressed={snapshot.requestedCodec === KVM_VIDEO_CODEC.H264}
                onClick={() => clientRef.current?.setRequestedCodec(KVM_VIDEO_CODEC.H264)}
              >{t('kvm.codec_h264')}</button>
            </div>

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
                    if (txt) clientRef.current?.sendTypeText(txt);
                    setQuickInputOpen(false);
                  }}
                  onSend={(txt) => {
                    if (txt) clientRef.current?.sendTypeText(txt);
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
              onClick={() => {
                setAtxMenuOpen(false);
                setAtxConfirmAction(null);
                const next = !msdDrawerOpen;
                setMsdDrawerOpen(next);
                if (next && msdAllowedByDevice && surfaceOperable) {
                  void refreshMsd();
                }
              }}
            >{t('kvm.msd_title')}</button>

            <button
              ref={atxTriggerRef}
              type="button"
              class="remote-desktop-files-trigger kvm-atx-trigger"
              disabled={!surfaceOperable}
              aria-expanded={atxMenuOpen && surfaceOperable}
              onClick={() => {
                setMsdDrawerOpen(false);
                const next = !atxMenuOpen;
                setAtxMenuOpen(next);
                setAtxConfirmAction(null);
                if (next && atxAllowedByDevice && surfaceOperable) {
                  void refreshAtx();
                }
              }}
            >{t('kvm.atx_title')}</button>

            <button
              type="button"
              class="remote-desktop-files-trigger"
              onClick={() => {
                msdOpSeqRef.current += 1;
                atxOpSeqRef.current += 1;
                setMsdBusy(false);
                setAtxBusy(false);
                setMsdError(null);
                setAtxError(null);
                clientRef.current?.reconnect();
              }}
            >{t('kvm.reconnect')}</button>

            <span class="kvm-telemetry-pill" data-testid="kvm-telemetry">
              {backendLabel} · {codecLabel}
              {encoderLabel ? ` (${encoderLabel})` : ''}
              {snapshot.performanceTier === KVM_PERFORMANCE_TIER.CONSTRAINED ? ` · ${t('kvm.tier_constrained')}` : ''}
              {snapshot.width > 0 && snapshot.height > 0 ? ` · ${snapshot.width}×${snapshot.height}` : ''}
              {fpsDisplay > 0 ? ` · ${fpsDisplay} fps` : ''}
            </span>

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
        {(toastText || snapshot.codecFallbackReason) && (
          <div class="remote-desktop-clipboard-toast" role="status">
            {toastText ?? (snapshot.codecFallbackReason === 'webcodecs_unsupported'
              ? t('kvm.h264_fallback_webcodecs')
              : t('kvm.h264_fallback_decoder'))}
          </div>
        )}
      </div>

      {atxMenuOpen && surfaceOperable && createPortal((
        <div
          class={`kvm-atx-popover ${REMOTE_DESKTOP_POINTER_OVERLAY_CLASS}`}
          role="dialog"
          aria-label={t('kvm.atx_title')}
          style={{
            position: 'fixed',
            top: `${(atxTriggerRef.current?.getBoundingClientRect().bottom ?? 56) + 6}px`,
            right: '16px',
            zIndex: 10095,
          }}
        >
          <div class="kvm-atx-head">
            <strong>{t('kvm.atx_title')}</strong>
            <button type="button" onClick={() => { setAtxMenuOpen(false); setAtxConfirmAction(null); }}>✕</button>
          </div>
          {!atxAllowedByDevice ? (
            <p class="kvm-unavailable-note">{t('kvm.atx_unavailable_hint')}</p>
          ) : (
            <>
              {atxState && (
                <div class="kvm-atx-leds">
                  <span>{t('kvm.atx_power_led')}: {atxState.powerLed === null ? '—' : (atxState.powerLed ? t('kvm.on') : t('kvm.off'))}</span>
                  <span>{t('kvm.atx_hdd_led')}: {atxState.hddLed === null ? '—' : (atxState.hddLed ? t('kvm.on') : t('kvm.off'))}</span>
                </div>
              )}
              {atxError && <p class="kvm-error-note" role="alert">{atxError}</p>}
              {atxConfirmAction ? (
                <div class="kvm-atx-confirm">
                  <p>{t('kvm.atx_confirm_prompt', { action: t(`kvm.atx_action_${atxConfirmAction}`) })}</p>
                  <div class="kvm-atx-confirm-actions">
                    <button type="button" disabled={atxBusy} onClick={() => { void runAtxAction(atxConfirmAction); }}>
                      {t('common.confirm')}
                    </button>
                    <button type="button" disabled={atxBusy} onClick={() => setAtxConfirmAction(null)}>
                      {t('common.cancel')}
                    </button>
                  </div>
                </div>
              ) : (
                <div class="kvm-atx-actions">
                  <button type="button" disabled={atxBusy} onClick={() => { void runAtxAction(KVM_ATX_ACTION.POWER); }}>
                    {t('kvm.atx_action_power')}
                  </button>
                  <button type="button" class="is-danger" disabled={atxBusy} onClick={() => setAtxConfirmAction(KVM_ATX_ACTION.POWER_LONG)}>
                    {t('kvm.atx_action_power_long')}
                  </button>
                  <button type="button" class="is-danger" disabled={atxBusy} onClick={() => setAtxConfirmAction(KVM_ATX_ACTION.RESET)}>
                    {t('kvm.atx_action_reset')}
                  </button>
                  <button type="button" disabled={atxBusy} onClick={() => { void refreshAtx(); }}>
                    {t('common.refresh')}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      ), document.fullscreenElement ?? document.body)}

      <div
        ref={stageRef}
        class={`remote-desktop-stage is-${viewScale} ${inputEnabled ? 'is-controlling' : 'is-viewing'}`}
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
          clientRef.current?.sendReleaseAll();
        }}
        onContextMenu={(e) => e.preventDefault()}
        onPaste={(e) => {
          if (!inputEnabled) return;
          const text = (e as ClipboardEvent).clipboardData?.getData('text/plain') ?? '';
          if (text) {
            e.preventDefault();
            clientRef.current?.sendTypeText(text);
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

        {!snapshot.firstFramePresented && (
          <div class="remote-desktop-stage-placeholder" role="status">
            <span>
              {snapshot.connectionState === 'reconnecting'
                ? t('common.reconnecting')
                : (snapshot.error
                    ? `${snapshot.message ?? snapshot.error}`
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
          targetPlatform="linux"
          onClose={closeMobileKeyboard}
          capitals={computerKeyboardCapitals}
          onCapitalsChange={setComputerKeyboardCapitals}
          tab={mobileKeyboardTab}
          onTabChange={setMobileKeyboardTab}
          onImeText={(text) => { clientRef.current?.sendTypeText(text); }}
          onImeEditingKey={(editingKey) => sendComputerKeyboardKey(editingKey, modifierFlagsForKeys(heldModifiers))}
          onKeyPress={(spec, held) => sendComputerKeyboardKey(spec, modifierFlagsForKeys(held))}
          onModifierKey={(code, _keyName, down) => {
            clientRef.current?.sendKey(code, down ? KVM_INPUT_STATE.PRESSED : KVM_INPUT_STATE.RELEASED);
          }}
          heldModifiers={heldModifiers}
          onHeldModifiersChange={commitHeldModifiers}
        />
      )}

      {msdDrawerOpen && isSurfaceVisible && inputActive && (
        <aside
          class={`remote-desktop-file-drawer kvm-msd-drawer ${mobileDevice ? 'is-mobile ' : ''}${REMOTE_DESKTOP_OVERLAY_CLASS}`}
          aria-label={t('kvm.msd_title')}
        >
          <div class="remote-desktop-file-drawer-head">
            <div class="remote-desktop-file-drawer-copy">
              <strong>{t('kvm.msd_title')}</strong>
              <span>{machine.displayName}</span>
            </div>
            <div class="remote-desktop-file-drawer-actions">
              <button
                type="button"
                class="remote-desktop-file-control"
                disabled={msdBusy || !msdAllowedByDevice || !surfaceOperable}
                onClick={() => { void refreshMsd(); }}
              >{t('common.refresh')}</button>
              <button
                type="button"
                class="remote-desktop-file-control is-close"
                onClick={() => setMsdDrawerOpen(false)}
              >{t('common.close')}</button>
            </div>
          </div>

          <div class="kvm-msd-body">
            {(!msdAllowedByDevice || msdErrorCode === KVM_ERROR.MSD_UNAVAILABLE_NON_OTG || msdState?.enabled === false) ? (
              <div class="kvm-msd-non-otg" role="status">
                <strong>{t('kvm.msd_unavailable_title')}</strong>
                <p>{t('kvm.msd_non_otg_hint')}</p>
              </div>
            ) : (
              <>
                {msdError && <p class="kvm-error-note" role="alert">{msdError}</p>}

                <div class="kvm-msd-status-card">
                  <div>
                    <strong>{t('kvm.msd_drive_status')}</strong>
                    <span>
                      {msdState?.connected
                        ? t('kvm.msd_mounted_detail', {
                            image: msdState.activeImage ?? t('kvm.msd_unknown_image'),
                            mode: t(`kvm.msd_mode_${msdState.mode}`),
                          })
                        : t('kvm.msd_unmounted')}
                    </span>
                  </div>
                  {msdState?.connected && (
                    <button
                      type="button"
                      class="remote-desktop-file-control"
                      disabled={msdBusy || !surfaceOperable}
                      onClick={() => { void runMsdAction({ action: KVM_MSD_ACTION.UNMOUNT }); }}
                    >{t('kvm.msd_unmount')}</button>
                  )}
                </div>

                <form
                  class="kvm-msd-url-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const url = msdUrlInput.trim();
                    if (!isValidKvmMsdImageUrl(url)) {
                      setMsdError(t('kvm.msd_invalid_url'));
                      return;
                    }
                    void runMsdAction({
                      action: KVM_MSD_ACTION.UPLOAD_URL,
                      url,
                      ...(msdImageNameInput.trim() ? { image: msdImageNameInput.trim() } : {}),
                    });
                  }}
                >
                  <label>
                    <span>{t('kvm.msd_remote_url_label')}</span>
                    <input
                      type="url"
                      value={msdUrlInput}
                      placeholder={t('kvm.msd_remote_url_placeholder')}
                      onInput={(e) => setMsdUrlInput((e.target as HTMLInputElement).value)}
                    />
                  </label>
                  <div class="kvm-msd-url-row">
                    <input
                      type="text"
                      value={msdImageNameInput}
                      placeholder={t('kvm.msd_image_name_placeholder')}
                      onInput={(e) => setMsdImageNameInput((e.target as HTMLInputElement).value)}
                    />
                    <button type="submit" disabled={msdBusy || !surfaceOperable || !msdUrlInput.trim()}>
                      {t('kvm.msd_pull_url')}
                    </button>
                  </div>
                </form>

                <div class="kvm-msd-list">
                  <div class="kvm-msd-list-head">
                    <strong>{t('kvm.msd_images_title')}</strong>
                    {typeof msdState?.storageFreeBytes === 'number' && (
                      <span>{t('kvm.msd_storage_free', { free: formatByteSize(msdState.storageFreeBytes) })}</span>
                    )}
                  </div>
                  {(!msdState || msdState.images.length === 0) ? (
                    <p class="remote-desktop-file-empty">{t('kvm.msd_no_images')}</p>
                  ) : (
                    <ul class="kvm-msd-image-items">
                      {msdState.images.map((img) => {
                        const isMounted = msdState.connected && msdState.activeImage === img.name;
                        return (
                          <li key={img.name} class={`kvm-msd-image-item${isMounted ? ' is-mounted' : ''}`}>
                            <div class="kvm-msd-image-meta">
                              <strong>{img.name}</strong>
                              {typeof img.sizeBytes === 'number' && <span>{formatByteSize(img.sizeBytes)}</span>}
                            </div>
                            <div class="kvm-msd-image-actions">
                              <button
                                type="button"
                                disabled={msdBusy || !surfaceOperable}
                                onClick={() => {
                                  void runMsdAction({
                                    action: KVM_MSD_ACTION.MOUNT,
                                    image: img.name,
                                    mode: KVM_MSD_DRIVE_MODE.CDROM,
                                  });
                                }}
                              >{t('kvm.msd_mount_cdrom')}</button>
                              <button
                                type="button"
                                disabled={msdBusy || !surfaceOperable}
                                onClick={() => {
                                  void runMsdAction({
                                    action: KVM_MSD_ACTION.MOUNT,
                                    image: img.name,
                                    mode: KVM_MSD_DRIVE_MODE.FLASH,
                                  });
                                }}
                              >{t('kvm.msd_mount_flash')}</button>
                              <button
                                type="button"
                                class="is-danger"
                                disabled={msdBusy || !surfaceOperable || isMounted}
                                onClick={() => {
                                  void runMsdAction({
                                    action: KVM_MSD_ACTION.REMOVE,
                                    image: img.name,
                                  });
                                }}
                              >{t('kvm.msd_remove')}</button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </>
            )}
          </div>
        </aside>
      )}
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
